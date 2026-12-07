import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BridgeEvent, FlatRecord } from "../types.js";

export interface PollState {
  source: string;
  databaseId: string;
  baselined: boolean;
  lastPollAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  recordCount: number;
}

export interface OutboxRow {
  eventId: string;
  payload: BridgeEvent;
  status: "pending" | "delivered" | "dead";
  attempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

interface PollRow {
  source: string;
  database_id: string;
  baselined: number;
  last_poll_at: string | null;
  last_success_at: string | null;
  last_error: string | null;
  record_count: number;
}

interface OutboxSqlRow {
  event_id: string;
  payload: string;
  status: string;
  attempts: number;
  next_attempt_at: string;
  last_error: string | null;
  created_at: string;
  delivered_at: string | null;
}

export class Store {
  private constructor(private readonly db: DatabaseSync) {}

  static open(filePath: string): Store {
    mkdirSync(path.dirname(filePath), { recursive: true });
    const db = new DatabaseSync(filePath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS snapshots (
        source TEXT NOT NULL,
        database_id TEXT NOT NULL,
        record_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        last_edited_time TEXT NOT NULL,
        PRIMARY KEY (source, database_id, record_id)
      );

      CREATE TABLE IF NOT EXISTS poll_state (
        source TEXT NOT NULL,
        database_id TEXT NOT NULL,
        baselined INTEGER NOT NULL DEFAULT 0,
        last_poll_at TEXT,
        last_success_at TEXT,
        last_error TEXT,
        record_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (source, database_id)
      );

      CREATE TABLE IF NOT EXISTS outbox (
        event_id TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT NOT NULL,
        last_error TEXT,
        created_at TEXT NOT NULL,
        delivered_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox (status, next_attempt_at);
    `);
    return new Store(db);
  }

  close(): void {
    this.db.close();
  }

  getPollState(source: string, databaseId: string): PollState | null {
    const row = this.db
      .prepare(
        `SELECT source, database_id, baselined, last_poll_at, last_success_at, last_error, record_count
         FROM poll_state WHERE source = ? AND database_id = ?`,
      )
      .get(source, databaseId) as PollRow | undefined;
    return row ? toPollState(row) : null;
  }

  listPollStates(): PollState[] {
    const rows = this.db
      .prepare(
        `SELECT source, database_id, baselined, last_poll_at, last_success_at, last_error, record_count
         FROM poll_state ORDER BY source, database_id`,
      )
      .all() as unknown as PollRow[];
    return rows.map(toPollState);
  }

  getSnapshot(source: string, databaseId: string, recordId: string): FlatRecord | null {
    const row = this.db
      .prepare(
        `SELECT payload FROM snapshots WHERE source = ? AND database_id = ? AND record_id = ?`,
      )
      .get(source, databaseId, recordId) as { payload: string } | undefined;
    if (!row) return null;
    return JSON.parse(row.payload) as FlatRecord;
  }

  snapshotCount(source: string, databaseId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS c FROM snapshots WHERE source = ? AND database_id = ?`)
      .get(source, databaseId) as { c: number };
    return row.c;
  }

  applyBaseline(input: {
    source: string;
    databaseId: string;
    records: FlatRecord[];
    polledAt: string;
  }): void {
    this.transaction(() => {
      for (const record of input.records) this.upsertSnapshot(input.source, record);
      this.writePollState({
        source: input.source,
        databaseId: input.databaseId,
        baselined: 1,
        lastPollAt: input.polledAt,
        lastSuccessAt: input.polledAt,
        lastError: null,
      });
    });
  }

  /**
   * Enqueue events and advance the snapshot in one transaction.
   * A crash cannot leave a delivered-looking snapshot without the outbox row,
   * and the event id primary key ignores a retry of the same event.
   */
  applyChanges(input: {
    source: string;
    databaseId: string;
    records: FlatRecord[];
    events: BridgeEvent[];
    polledAt: string;
  }): { inserted: number } {
    let inserted = 0;
    this.transaction(() => {
      for (const event of input.events) {
        if (this.enqueue(event, input.polledAt)) inserted += 1;
      }
      for (const record of input.records) this.upsertSnapshot(input.source, record);
      this.writePollState({
        source: input.source,
        databaseId: input.databaseId,
        baselined: 1,
        lastPollAt: input.polledAt,
        lastSuccessAt: input.polledAt,
        lastError: null,
      });
    });
    return { inserted };
  }

  markError(source: string, databaseId: string, message: string, polledAt: string): void {
    const existing = this.getPollState(source, databaseId);
    this.db
      .prepare(
        `INSERT INTO poll_state (source, database_id, baselined, last_poll_at, last_success_at, last_error, record_count)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(source, database_id) DO UPDATE SET
           last_poll_at = excluded.last_poll_at,
           last_error = excluded.last_error`,
      )
      .run(
        source,
        databaseId,
        existing?.baselined ? 1 : 0,
        polledAt,
        existing?.lastSuccessAt ?? null,
        message.slice(0, 500),
        existing?.recordCount ?? 0,
      );
  }

  /** Insert the event unless this id was already queued. Returns true when a new row was written. */
  enqueue(event: BridgeEvent, nowIso: string): boolean {
    const result = this.db
      .prepare(
        `INSERT INTO outbox (event_id, payload, status, attempts, next_attempt_at, last_error, created_at, delivered_at)
         VALUES (?, ?, 'pending', 0, ?, NULL, ?, NULL)
         ON CONFLICT(event_id) DO NOTHING`,
      )
      .run(event.id, JSON.stringify(event), nowIso, nowIso);
    return result.changes > 0;
  }

  getOutbox(eventId: string): OutboxRow | null {
    const row = this.db.prepare(`SELECT * FROM outbox WHERE event_id = ?`).get(eventId) as OutboxSqlRow | undefined;
    return row ? toOutbox(row) : null;
  }

  listDue(nowIso: string, limit: number): OutboxRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM outbox
         WHERE status = 'pending' AND next_attempt_at <= ?
         ORDER BY created_at, event_id
         LIMIT ?`,
      )
      .all(nowIso, limit) as unknown as OutboxSqlRow[];
    return rows.map(toOutbox);
  }

  nextPendingAt(): string | null {
    const row = this.db
      .prepare(
        `SELECT next_attempt_at FROM outbox WHERE status = 'pending' ORDER BY next_attempt_at LIMIT 1`,
      )
      .get() as { next_attempt_at: string } | undefined;
    return row?.next_attempt_at ?? null;
  }

  markDelivered(eventId: string, nowIso: string): void {
    this.db
      .prepare(
        `UPDATE outbox
         SET status = 'delivered', delivered_at = ?, last_error = NULL
         WHERE event_id = ? AND status = 'pending'`,
      )
      .run(nowIso, eventId);
  }

  markFailed(eventId: string, error: string, attempts: number, status: "pending" | "dead", nextAttemptAt: string): void {
    this.db
      .prepare(
        `UPDATE outbox
         SET status = ?, attempts = ?, last_error = ?, next_attempt_at = ?
         WHERE event_id = ? AND status = 'pending'`,
      )
      .run(status, attempts, error.slice(0, 500), nextAttemptAt, eventId);
  }

  /** Operator replay. Resets a known event, including one already delivered or dead-lettered. */
  resetForReplay(eventId: string, nowIso: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE outbox
         SET status = 'pending', attempts = 0, next_attempt_at = ?, last_error = NULL, delivered_at = NULL
         WHERE event_id = ?`,
      )
      .run(nowIso, eventId);
    return result.changes > 0;
  }

  counts(): { pending: number; delivered: number; dead: number } {
    const rows = this.db
      .prepare(`SELECT status, COUNT(*) AS c FROM outbox GROUP BY status`)
      .all() as Array<{ status: string; c: number }>;
    const counts = { pending: 0, delivered: 0, dead: 0 };
    for (const row of rows) {
      if (row.status === "pending" || row.status === "delivered" || row.status === "dead") {
        counts[row.status] = row.c;
      }
    }
    return counts;
  }

  listDead(limit: number): OutboxRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM outbox WHERE status = 'dead' ORDER BY created_at, event_id LIMIT ?`,
      )
      .all(limit) as unknown as OutboxSqlRow[];
    return rows.map(toOutbox);
  }

  private upsertSnapshot(source: string, record: FlatRecord): void {
    this.db
      .prepare(
        `INSERT INTO snapshots (source, database_id, record_id, payload, last_edited_time)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(source, database_id, record_id) DO UPDATE SET
           payload = excluded.payload,
           last_edited_time = excluded.last_edited_time`,
      )
      .run(source, record.databaseId, record.id, JSON.stringify(record), record.lastEditedTime);
  }

  private writePollState(input: {
    source: string;
    databaseId: string;
    baselined: number;
    lastPollAt: string;
    lastSuccessAt: string;
    lastError: string | null;
  }): void {
    const count = this.snapshotCount(input.source, input.databaseId);
    this.db
      .prepare(
        `INSERT INTO poll_state (source, database_id, baselined, last_poll_at, last_success_at, last_error, record_count)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(source, database_id) DO UPDATE SET
           baselined = excluded.baselined,
           last_poll_at = excluded.last_poll_at,
           last_success_at = excluded.last_success_at,
           last_error = excluded.last_error,
           record_count = excluded.record_count`,
      )
      .run(
        input.source,
        input.databaseId,
        input.baselined,
        input.lastPollAt,
        input.lastSuccessAt,
        input.lastError,
        count,
      );
  }

  private transaction(fn: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // The original error is the one to surface.
      }
      throw err;
    }
  }
}

export function stateDbPath(stateDir: string): string {
  return path.join(stateDir, "bridge.sqlite");
}

function toPollState(row: PollRow): PollState {
  return {
    source: row.source,
    databaseId: row.database_id,
    baselined: row.baselined === 1,
    lastPollAt: row.last_poll_at,
    lastSuccessAt: row.last_success_at,
    lastError: row.last_error,
    recordCount: row.record_count,
  };
}

function toOutbox(row: OutboxSqlRow): OutboxRow {
  return {
    eventId: row.event_id,
    payload: JSON.parse(row.payload) as BridgeEvent,
    status: row.status as OutboxRow["status"],
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
  };
}

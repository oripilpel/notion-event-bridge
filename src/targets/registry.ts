import type { DatabaseSync } from "node:sqlite";

export interface TargetRegistration {
  targetId: string;
  name: string;
  url: string;
  secret: string;
  registeredAt: string;
}

export interface TargetListEntry {
  targetId: string;
  name: string;
  url: string;
  registeredAt: string;
}

export function ensureTargetsSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS delivery_targets (
      target_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      secret TEXT NOT NULL,
      registered_at TEXT NOT NULL
    );
  `);
}

export class TargetRegistry {
  constructor(private readonly db: DatabaseSync) {}

  register(input: { targetId: string; name: string; url: string; secret: string; registeredAt: string }): void {
    ensureTargetsSchema(this.db);
    this.db
      .prepare(
        `INSERT INTO delivery_targets (target_id, name, url, secret, registered_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(target_id) DO UPDATE SET
           name = excluded.name,
           url = excluded.url,
           secret = excluded.secret,
           registered_at = excluded.registered_at`,
      )
      .run(input.targetId, input.name, input.url, input.secret, input.registeredAt);
  }

  remove(targetId: string): boolean {
    ensureTargetsSchema(this.db);
    const result = this.db.prepare(`DELETE FROM delivery_targets WHERE target_id = ?`).run(targetId);
    return result.changes > 0;
  }

  list(): TargetListEntry[] {
    ensureTargetsSchema(this.db);
    const rows = this.db
      .prepare(`SELECT target_id, name, url, registered_at FROM delivery_targets ORDER BY target_id`)
      .all() as Array<{ target_id: string; name: string; url: string; registered_at: string }>;
    return rows.map((row) => ({
      targetId: row.target_id,
      name: row.name,
      url: row.url,
      registeredAt: row.registered_at,
    }));
  }

  /** Fresh read on every delivery so register-target takes effect without restart. */
  get(targetId: string): TargetRegistration | null {
    ensureTargetsSchema(this.db);
    const row = this.db
      .prepare(`SELECT target_id, name, url, secret, registered_at FROM delivery_targets WHERE target_id = ?`)
      .get(targetId) as
      | { target_id: string; name: string; url: string; secret: string; registered_at: string }
      | undefined;
    if (!row) return null;
    return {
      targetId: row.target_id,
      name: row.name,
      url: row.url,
      secret: row.secret,
      registeredAt: row.registered_at,
    };
  }
}
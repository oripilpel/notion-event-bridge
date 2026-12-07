import type { Logger } from "../log.js";
import type { Store } from "../snapshot/store.js";
import { postWebhook } from "./webhook.js";

export const BACKOFF_BASE_MS = 1000;
export const BACKOFF_CAP_MS = 15 * 60 * 1000;

/** Exponential delay plus up to 25% jitter. `attempt` is 1 for the first failure. */
export function backoffDelayMs(attempt: number, random: () => number): number {
  const exponent = Math.max(0, attempt - 1);
  const exp = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** exponent);
  const jitter = Math.floor(Math.max(0, Math.min(1, random())) * exp * 0.25);
  return exp + jitter;
}

export interface DeliveryReport {
  delivered: number;
  failed: number;
  dead: number;
}

/**
 * Deliver due outbox rows. A row that is already delivered is never selected.
 * After `maxAttempts` failures the row is dead-lettered and left alone.
 */
export async function processOutbox(options: {
  store: Store;
  url: string;
  secret: string;
  maxAttempts: number;
  now: () => Date;
  random: () => number;
  log: Logger;
  fetchImpl?: typeof fetch;
  onlyEventId?: string;
  limit?: number;
}): Promise<DeliveryReport> {
  const nowIso = options.now().toISOString();
  const due = options.store.listDue(nowIso, options.limit ?? 50);
  const rows = options.onlyEventId ? due.filter((row) => row.eventId === options.onlyEventId) : due;
  const report: DeliveryReport = { delivered: 0, failed: 0, dead: 0 };
  for (const row of rows) {
    if (row.status !== "pending") continue;
    const result = await postWebhook(row.payload, {
      url: options.url,
      secret: options.secret,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    if (result.ok) {
      options.store.markDelivered(row.eventId, options.now().toISOString());
      options.log.info("delivered", { eventId: row.eventId, ruleId: row.payload.ruleId, status: result.status });
      report.delivered += 1;
      continue;
    }
    const attempts = row.attempts + 1;
    if (attempts >= options.maxAttempts) {
      options.store.markFailed(row.eventId, result.error, attempts, "dead", row.nextAttemptAt);
      options.log.error("dead-letter", { eventId: row.eventId, ruleId: row.payload.ruleId, attempts });
      report.dead += 1;
      continue;
    }
    const delay = backoffDelayMs(attempts, options.random);
    const nextAttemptAt = new Date(options.now().getTime() + delay).toISOString();
    options.store.markFailed(row.eventId, result.error, attempts, "pending", nextAttemptAt);
    options.log.error("delivery failed", {
      eventId: row.eventId,
      ruleId: row.payload.ruleId,
      attempts,
      nextAttemptAt,
    });
    report.failed += 1;
  }
  return report;
}

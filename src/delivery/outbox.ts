import type { BridgeEnv } from "../env.js";
import { resolveDestination } from "./resolve.js";
import type { Logger } from "../log.js";
import { dedupKeyForEvent, type Store } from "../snapshot/store.js";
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
  throttled: number;
}

/**
 * Deliver due outbox rows. Resolves URL/secret per target on each attempt.
 * When deliveryMinIntervalMs > 0, at most one successful delivery per call (global throttle).
 */
export async function processOutbox(options: {
  store: Store;
  env: BridgeEnv;
  maxAttempts: number;
  deliveryMinIntervalMs: number;
  now: () => Date;
  random: () => number;
  log: Logger;
  fetchImpl?: typeof fetch;
  onlyEventId?: string;
  limit?: number;
}): Promise<DeliveryReport> {
  const registry = options.store.targetRegistry();
  const nowIso = options.now().toISOString();
  const minInterval = options.deliveryMinIntervalMs;
  if (minInterval > 0) {
    const last = options.store.getLastDeliverySuccessAt();
    if (last) {
      const elapsed = options.now().getTime() - Date.parse(last);
      if (elapsed < minInterval) {
        return { delivered: 0, failed: 0, dead: 0, throttled: 1 };
      }
    }
  }

  const batchLimit = minInterval > 0 ? 1 : (options.limit ?? 50);
  const due = options.store.listDue(nowIso, batchLimit);
  const rows = options.onlyEventId ? due.filter((row) => row.eventId === options.onlyEventId) : due;
  const report: DeliveryReport = { delivered: 0, failed: 0, dead: 0, throttled: 0 };
  for (const row of rows) {
    if (row.status !== "pending") continue;
    const destination = resolveDestination(row.payload, options.env, registry);
    if (!destination) {
      options.store.markFailed(row.eventId, "no webhook destination configured", row.attempts + 1, "dead", row.nextAttemptAt);
      options.log.error("dead-letter", { eventId: row.eventId, ruleId: row.payload.ruleId, reason: "no destination" });
      report.dead += 1;
      continue;
    }
    const result = await postWebhook(row.payload, {
      url: destination.url,
      secret: destination.secret,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    if (result.ok) {
      const deliveredAt = options.now().toISOString();
      const dedupKey = row.dedupKey ?? dedupKeyForEvent(row.payload);
      options.store.markDelivered(row.eventId, deliveredAt, {
        deliveryUrl: destination.url,
        dedupKey: row.payload.idempotencySuffix ? undefined : dedupKey,
      });
      if (minInterval > 0) options.store.setLastDeliverySuccessAt(deliveredAt);
      options.log.info("delivered", {
        eventId: row.eventId,
        ruleId: row.payload.ruleId,
        status: result.status,
        url: destination.url,
        targetKey: destination.targetKey,
      });
      report.delivered += 1;
      if (minInterval > 0) break;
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
    if (minInterval > 0) break;
  }
  return report;
}
import { normalizeId } from "../canonical.js";
import type { Logger } from "../log.js";
import { matchRules } from "../rules/engine.js";
import type { Store } from "../snapshot/store.js";
import type { SourceAdapter } from "../sources/types.js";
import type { AppConfig, BridgeEvent, FlatRecord } from "../types.js";

export interface CycleResult {
  events: BridgeEvent[];
  baselines: number;
  errors: string[];
  inserted: number;
}

/**
 * One poll of every configured database.
 * The first successful poll of a database stores a snapshot and emits nothing.
 * Dry-run returns the events it would enqueue and does not write.
 */
export async function runCycle(input: {
  config: AppConfig;
  store: Store | null;
  adapters: Map<string, SourceAdapter>;
  dryRun: boolean;
  now: () => Date;
  log: Logger;
}): Promise<CycleResult> {
  const result: CycleResult = { events: [], baselines: 0, errors: [], inserted: 0 };
  for (const source of input.config.sources) {
    const adapter = input.adapters.get(source.id);
    if (!adapter) {
      result.errors.push(`No adapter for source ${source.id}`);
      continue;
    }
    const rules = input.config.rules.filter((rule) => rule.source === source.id);
    for (const database of source.databases) {
      const databaseId = normalizeId(database.id);
      const polledAt = input.now().toISOString();
      const state = input.store?.getPollState(source.id, databaseId) ?? null;
      const baselined = state?.baselined === true;
      const since = baselined ? state?.lastSuccessAt ?? null : null;
      let records: FlatRecord[];
      try {
        records = await adapter.poll(databaseId, since);
      } catch (err) {
        const message = err instanceof Error ? err.message : "poll failed";
        result.errors.push(`${source.id}/${database.name}: ${message}`);
        input.log.error("poll failed", { source: source.id, database: database.name, error: message });
        if (!input.dryRun && input.store) input.store.markError(source.id, databaseId, message, polledAt);
        continue;
      }
      records = dedupe(records).map((record) => ({ ...record, databaseId }));
      if (!baselined) {
        result.baselines += 1;
        input.log.info("baseline", {
          source: source.id,
          database: database.name,
          records: records.length,
          dryRun: input.dryRun,
        });
        if (!input.dryRun && input.store) {
          input.store.applyBaseline({ source: source.id, databaseId, records, polledAt });
        }
        continue;
      }
      const events: BridgeEvent[] = [];
      for (const record of records) {
        const previous = input.store?.getSnapshot(source.id, databaseId, record.id) ?? null;
        events.push(...matchRules(rules, previous, record));
      }
      result.events.push(...events);
      input.log.info("poll", {
        source: source.id,
        database: database.name,
        records: records.length,
        events: events.length,
        dryRun: input.dryRun,
      });
      if (!input.dryRun && input.store) {
        const applied = input.store.applyChanges({
          source: source.id,
          databaseId,
          records,
          events,
          polledAt,
        });
        result.inserted += applied.inserted;
      }
    }
  }
  return result;
}

function dedupe(records: FlatRecord[]): FlatRecord[] {
  const byId = new Map<string, FlatRecord>();
  for (const record of records) byId.set(record.id, record);
  return [...byId.values()].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

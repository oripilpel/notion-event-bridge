import { describe, expect, it } from "vitest";
import { runCycle } from "../src/poll/cycle.js";
import type { SourceAdapter } from "../src/sources/types.js";
import type { AppConfig, FlatRecord } from "../src/types.js";
import { createLogger } from "../src/log.js";
import { DB, record, rule, tempStore } from "./helpers.js";

function config(databaseId = DB): AppConfig {
  return {
    pollIntervalSeconds: 60,
    maxDeliveryAttempts: 8,
    stateDir: "./state",
    sources: [{ id: "notion", kind: "mock", databases: [{ id: databaseId, name: "Job Bot Tasks" }] }],
    rules: [
      rule({ id: "created", kind: "created" }),
      rule({
        id: "ready",
        kind: "transition",
        property: "Status",
        to: "Ready",
        where: [{ property: "Owner", in: ["Grok backend reviewer"] }],
      }),
    ],
  };
}

describe("baseline", () => {
  it("stores the first poll and emits nothing, then emits on a later change", async () => {
    const { store, cleanup } = tempStore();
    const rows: FlatRecord[] = [
      record({ id: "rec-1", properties: { Status: "Ready", Owner: "Grok backend reviewer" } }),
      record({ id: "rec-2", properties: { Status: "Claimed", Owner: "Codex collector" } }),
    ];
    const adapter: SourceAdapter = {
      id: "notion",
      async poll(resourceId) {
        return rows.filter((row) => row.databaseId === resourceId);
      },
    };
    const log = createLogger(() => undefined);
    const now = () => new Date("2026-03-01T00:00:00.000Z");
    try {
      const first = await runCycle({
        config: config(),
        store,
        adapters: new Map([["notion", adapter]]),
        dryRun: false,
        now,
        log,
      });
      expect(first.events).toEqual([]);
      expect(first.baselines).toBe(1);
      expect(first.inserted).toBe(0);
      expect(store.snapshotCount("notion", DB)).toBe(2);
      expect(store.getPollState("notion", DB)?.baselined).toBe(true);
      expect(store.counts().pending).toBe(0);

      rows[1] = record({
        id: "rec-2",
        lastEditedTime: "2026-03-02T00:00:00.000Z",
        properties: { Status: "Ready", Owner: "Grok backend reviewer" },
      });
      const before = store.getSnapshot("notion", DB, "rec-2");
      const preview = await runCycle({
        config: config(),
        store,
        adapters: new Map([["notion", adapter]]),
        dryRun: true,
        now: () => new Date("2026-03-02T00:00:00.000Z"),
        log,
      });
      expect(preview.events.map((event) => event.ruleId)).toEqual(["ready"]);
      expect(preview.inserted).toBe(0);
      expect(store.getSnapshot("notion", DB, "rec-2")).toEqual(before);
      expect(store.counts().pending).toBe(0);
      expect(store.getPollState("notion", DB)?.lastSuccessAt).toBe("2026-03-01T00:00:00.000Z");

      const second = await runCycle({
        config: config(),
        store,
        adapters: new Map([["notion", adapter]]),
        dryRun: false,
        now: () => new Date("2026-03-02T00:00:00.000Z"),
        log,
      });
      expect(second.events).toHaveLength(1);
      expect(second.inserted).toBe(1);
      expect(store.getSnapshot("notion", DB, "rec-2")?.properties.Status).toBe("Ready");

      const third = await runCycle({
        config: config(),
        store,
        adapters: new Map([["notion", adapter]]),
        dryRun: false,
        now: () => new Date("2026-03-03T00:00:00.000Z"),
        log,
      });
      expect(third.events).toEqual([]);
      expect(third.inserted).toBe(0);
      expect(store.counts()).toEqual({ pending: 1, delivered: 0, dead: 0 });
    } finally {
      cleanup();
    }
  });
});

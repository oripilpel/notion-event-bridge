import { describe, expect, it } from "vitest";
import { dedupKeyForEvent } from "../src/snapshot/store.js";
import { processOutbox } from "../src/delivery/outbox.js";
import { createLogger } from "../src/log.js";
import { buildEvent } from "../src/rules/engine.js";
import { cloneEventForReplay } from "../src/delivery/replay.js";
import { record, rule, tempStore } from "./helpers.js";

const change = { property: "Status", from: "Claimed", to: "Ready" };

function env(secret = "secret") {
  return {
    notionToken: undefined,
    webhookUrl: "https://hooks.example/bridge",
    webhookSecret: secret,
    stateDir: undefined,
    configPath: undefined,
    deliveryMinIntervalMs: undefined,
  };
}

describe("delivery deduplication", () => {
  it("does not enqueue the same transition twice after delivery", async () => {
    const { store, cleanup } = tempStore();
    try {
      const ready = rule({ id: "ready", kind: "transition", property: "Status", to: "Ready" });
      const current = record({ properties: { Status: "Ready" } });
      const event = buildEvent(ready, current, change);
      expect(store.enqueue(event, "2026-01-02T00:00:00.000Z")).toBe(true);

      const log = createLogger(() => undefined);
      await processOutbox({
        store,
        env: env(),
        maxAttempts: 3,
        deliveryMinIntervalMs: 0,
        now: () => new Date("2026-01-02T00:00:01.000Z"),
        random: () => 0,
        log,
        fetchImpl: async () => new Response("ok", { status: 200 }),
      });

      expect(store.hasDeliveryDedup(dedupKeyForEvent(event))).toBe(true);
      expect(store.enqueue(event, "2026-01-02T00:00:02.000Z")).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("allows replay --since clones with a suffix", () => {
    const ready = rule({ id: "ready", kind: "transition", property: "Status", to: "Ready" });
    const current = record({ properties: { Status: "Ready" } });
    const original = buildEvent(ready, current, change);
    const cloned = cloneEventForReplay(original, "replay-2026-01-03T00:00:00.000Z");
    expect(cloned.id).not.toBe(original.id);
    expect(cloned.idempotencySuffix).toBe("replay-2026-01-03T00:00:00.000Z");
    const { store, cleanup } = tempStore();
    try {
      expect(store.enqueue(cloned, "2026-01-03T00:00:00.000Z")).toBe(true);
    } finally {
      cleanup();
    }
  });
});
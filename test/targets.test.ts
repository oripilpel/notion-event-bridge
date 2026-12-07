import { describe, expect, it } from "vitest";
import { resolveDestination, targetRegistryKey } from "../src/delivery/resolve.js";
import { buildEvent } from "../src/rules/engine.js";
import { botTarget, record, rule, tempStore } from "./helpers.js";

describe("per-target delivery registry", () => {
  it("resolves registered bot urls and falls back to default webhook", () => {
    const { store, cleanup } = tempStore();
    try {
      const registry = store.targetRegistry();
      registry.register({
        targetId: "bot-a",
        name: "Bot A",
        url: "https://a.example/hook",
        secret: "a-secret",
        registeredAt: "2026-01-01T00:00:00.000Z",
      });
      const event = buildEvent(
        rule({ id: "r", kind: "created", target: botTarget("Bot A", "bot-a") }),
        record(),
        { property: null, from: null, to: null },
      );
      expect(targetRegistryKey(event)).toBe("bot-a");
      const dest = resolveDestination(event, { webhookUrl: "https://default/hook", webhookSecret: "d" }, registry);
      expect(dest?.url).toBe("https://a.example/hook");
      expect(dest?.secret).toBe("a-secret");

      const ownerEvent = buildEvent(rule({ id: "o", kind: "created" }), record(), {
        property: null,
        from: null,
        to: null,
      });
      expect(targetRegistryKey(ownerEvent)).toBe("owner");
      const ownerDest = resolveDestination(
        ownerEvent,
        { webhookUrl: "https://default/hook", webhookSecret: "d" },
        registry,
      );
      expect(ownerDest?.url).toBe("https://default/hook");
    } finally {
      cleanup();
    }
  });
});
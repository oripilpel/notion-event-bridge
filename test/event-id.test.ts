import { describe, expect, it } from "vitest";
import { eventId } from "../src/canonical.js";
import { ROUTING_VERSION } from "../src/routing.js";
import { buildEvent } from "../src/rules/engine.js";
import { botTarget, record, rule, tempStore } from "./helpers.js";

const change = { property: "Status", from: "Claimed", to: "Ready" };

describe("event ids", () => {
  it("is a stable sha256 of source, record, rule, change, and last edited time", () => {
    const input = {
      source: "notion",
      recordId: "rec-1",
      ruleId: "ready",
      change,
      lastEditedTime: "2026-01-02T00:00:00.000Z",
    };
    const first = eventId(input);
    const second = eventId(input);
    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(eventId({ ...input, lastEditedTime: "2026-01-03T00:00:00.000Z" })).not.toBe(first);
    expect(eventId({ ...input, change: { ...change, to: "Blocked" } })).not.toBe(first);
    expect(eventId({ ...input, ruleId: "other" })).not.toBe(first);
    expect(eventId({ ...input, recordId: "rec-2" })).not.toBe(first);
    expect(eventId({ ...input, source: "github" })).not.toBe(first);
  });

  it("builds the same event object for the same input", () => {
    const ready = rule({
      id: "ready",
      kind: "transition",
      property: "Status",
      to: "Ready",
      target: botTarget(),
    });
    const current = record({ properties: { Status: "Ready", Owner: "Grok backend reviewer" } });
    const first = buildEvent(ready, current, change);
    const second = buildEvent(ready, current, change);
    expect(first).toEqual(second);
    expect(first.occurredAt).toBe(current.lastEditedTime);
    expect(first.record.Status).toBe("Ready");
    expect(first.target).toEqual(botTarget());
    expect(first.routingVersion).toBe(ROUTING_VERSION);
  });

  it("does not enqueue the same event id twice", () => {
    const { store, cleanup } = tempStore();
    try {
      const ready = rule({ id: "ready", kind: "transition", property: "Status", to: "Ready" });
      const current = record({ properties: { Status: "Ready" } });
      const event = buildEvent(ready, current, change);
      expect(store.enqueue(event, "2026-01-02T00:00:00.000Z")).toBe(true);
      expect(store.enqueue(event, "2026-01-02T00:00:01.000Z")).toBe(false);
      expect(store.counts()).toEqual({ pending: 1, delivered: 0, dead: 0 });
    } finally {
      cleanup();
    }
  });
});

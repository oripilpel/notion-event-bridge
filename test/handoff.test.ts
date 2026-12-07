import { describe, expect, it } from "vitest";
import { STAFFSTEP_HANDOFFS_DATABASE } from "../src/rules/handoff.js";
import { matchRules } from "../src/rules/engine.js";
import { record, rule } from "./helpers.js";

const handoffDb = STAFFSTEP_HANDOFFS_DATABASE;

describe("Staffstep handoff routing", () => {
  it("routes Ready to Bass bot when Owner is Bass Transcriptions even if Mission is Music Research", () => {
    const before = record({
      databaseId: handoffDb,
      properties: { Status: "In progress", Owner: "Staffstep Bass Transcriptions", Mission: "Music Research" },
    });
    const after = record({
      databaseId: handoffDb,
      lastEditedTime: "2026-02-01T00:00:00.000Z",
      properties: { Status: "Ready", Owner: "Staffstep Bass Transcriptions", Mission: "Music Research" },
    });
    const yamlNoise = rule({
      id: "handoff-ready-music-research",
      database: handoffDb,
      kind: "transition",
      property: "Status",
      to: "Ready",
      where: [{ property: "Mission", equals: "Music Research" }],
      target: { kind: "bot", name: "Music Research", id: "96c159f5-e320-4961-b470-c4791ffa7a55" },
    });
    const events = matchRules([yamlNoise], before, after);
    const ownerEvent = events.find((event) => event.ruleId === "handoff-ready-by-owner");
    expect(ownerEvent).toBeDefined();
    expect(ownerEvent?.target).toMatchObject({
      kind: "bot",
      id: "a4e90e90-8305-4d11-8775-b77b73b5839d",
    });
    expect(events.some((event) => event.ruleId === "handoff-ready-music-research")).toBe(false);
  });

  it("emits handoff-owner-unmapped when Owner is present but unknown", () => {
    const before = record({
      databaseId: handoffDb,
      properties: { Status: "In progress", Owner: "Unknown Squad", Mission: "Music Research" },
    });
    const after = record({
      databaseId: handoffDb,
      properties: { Status: "Ready", Owner: "Unknown Squad", Mission: "Music Research" },
    });
    const events = matchRules([], before, after);
    expect(events).toHaveLength(1);
    expect(events[0]?.ruleId).toBe("handoff-owner-unmapped");
    expect(events[0]?.target).toEqual({ kind: "owner" });
    expect(events[0]?.routing?.unmappedOwner).toBe("Unknown Squad");
    expect(events[0]?.routingVersion).toBe("1.1.0");
  });

  it("falls back to mission only when Owner is empty", () => {
    const before = record({
      databaseId: handoffDb,
      properties: { Status: "In progress", Mission: "Music Research" },
    });
    const after = record({
      databaseId: handoffDb,
      properties: { Status: "Ready", Mission: "Music Research" },
    });
    const events = matchRules([], before, after);
    expect(events).toHaveLength(1);
    expect(events[0]?.ruleId).toBe("handoff-ready-music-research");
    expect(events[0]?.target).toMatchObject({ id: "96c159f5-e320-4961-b470-c4791ffa7a55" });
  });
});
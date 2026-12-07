import { describe, expect, it } from "vitest";
import { matchRules } from "../src/rules/engine.js";
import { botTarget, DB, record, rule } from "./helpers.js";

const reviewers = rule({
  id: "ready-reviewers",
  kind: "transition",
  property: "Status",
  to: "Ready",
  where: [{ property: "Owner", in: ["Grok backend reviewer", "Grok full-stack reviewer"] }],
  target: botTarget(),
});

describe("rule matching", () => {
  it("fires created only for a record that was not in the snapshot", () => {
    const created = rule({ id: "created", kind: "created" });
    const current = record({ properties: { Employer: "Acme" } });
    expect(matchRules([created], null, current)).toHaveLength(1);
    expect(matchRules([created], current, { ...current, title: "Renamed" })).toHaveLength(0);
  });

  it("fires changed only when an existing record's property differs", () => {
    const fit = rule({
      id: "fit",
      kind: "changed",
      property: "Fit",
      target: botTarget("Job Finder Ranker", "ranker"),
    });
    const before = record({ properties: { Fit: "Possible" } });
    const after = record({
      lastEditedTime: "2026-01-03T00:00:00.000Z",
      properties: { Fit: "Strong" },
    });
    const events = matchRules([fit], before, after);
    expect(events).toHaveLength(1);
    expect(events[0]?.change).toEqual({ property: "Fit", from: "Possible", to: "Strong" });
    expect(matchRules([fit], null, after)).toHaveLength(0);
    expect(matchRules([fit], after, after)).toHaveLength(0);
  });

  it("fires a transition from an optional previous value and applies where", () => {
    const before = record({ properties: { Status: "Claimed", Owner: "Grok backend reviewer" } });
    const after = record({
      lastEditedTime: "2026-01-03T00:00:00.000Z",
      properties: { Status: "Ready", Owner: "Grok backend reviewer" },
    });
    const events = matchRules([reviewers], before, after);
    expect(events).toHaveLength(1);
    expect(events[0]?.change).toEqual({ property: "Status", from: "Claimed", to: "Ready" });
    expect(events[0]?.target).toEqual(botTarget());

    const otherOwner = record({
      properties: { Status: "Ready", Owner: "Codex collector" },
    });
    expect(matchRules([reviewers], before, otherOwner)).toHaveLength(0);
    expect(matchRules([reviewers], after, after)).toHaveLength(0);
  });

  it("requires the configured from value when it is set", () => {
    const blocked = rule({
      id: "blocked",
      kind: "transition",
      property: "Status",
      from: "Claimed",
      to: "Blocked",
    });
    const fromClaimed = record({ properties: { Status: "Blocked" } });
    const previous = record({ properties: { Status: "Claimed" } });
    const fromReady = record({ properties: { Status: "Ready" } });
    expect(matchRules([blocked], previous, fromClaimed)).toHaveLength(1);
    expect(matchRules([blocked], fromReady, fromClaimed)).toHaveLength(0);
  });

  it("treats a new row as a transition from empty", () => {
    const reconciler = rule({
      id: "reconciler",
      kind: "transition",
      property: "Owner",
      to: "Grok reconciler",
      target: botTarget(),
    });
    const createdReady = record({ properties: { Owner: "Grok reconciler", Status: "Ready" } });
    expect(matchRules([reconciler], null, createdReady)).toHaveLength(1);
  });

  it("matches equals, in, isEmpty, and notEmpty", () => {
    const selected = rule({
      id: "cv",
      kind: "transition",
      property: "Selected for CV",
      to: true,
      where: [{ property: "CV URL", isEmpty: true }],
      target: botTarget("Job Finder CV Tailor", "tailor"),
    });
    const emptyUrl = record({ properties: { "Selected for CV": true, "CV URL": null } });
    const filled = record({ properties: { "Selected for CV": true, "CV URL": "https://cv.example" } });
    expect(matchRules([selected], null, emptyUrl)).toHaveLength(1);
    expect(matchRules([selected], null, filled)).toHaveLength(0);

    const noted = rule({
      id: "noted",
      kind: "changed",
      property: "Blocker",
      where: [
        { property: "Blocker", notEmpty: true },
        { property: "Status", equals: "Blocked" },
      ],
    });
    const before = record({ properties: { Blocker: "", Status: "Ready" } });
    const after = record({ properties: { Blocker: "needs login", Status: "Blocked" } });
    expect(matchRules([noted], before, after)).toHaveLength(1);

    const people = rule({
      id: "people",
      kind: "changed",
      property: "Watchers",
      where: [{ property: "Watchers", in: ["user-b"] }],
    });
    const withPeople = record({ properties: { Watchers: ["user-a", "user-b"] } });
    const without = record({ properties: { Watchers: ["user-a"] } });
    expect(matchRules([people], without, withPeople)).toHaveLength(1);
    expect(matchRules([people], without, without)).toHaveLength(0);
  });

  it("does not treat false or zero as empty", () => {
    const flag = rule({
      id: "flag",
      kind: "transition",
      property: "Selected for CV",
      to: true,
      where: [{ property: "Selected for CV", isEmpty: true }],
    });
    const checked = record({ properties: { "Selected for CV": false } });
    expect(matchRules([flag], null, checked)).toHaveLength(0);
  });

  it("emits one event per matching rule in file order and copies the target", () => {
    const extra = { kind: "bot", name: "Job Finder Ranker", id: "ranker", queue: "jobs" };
    const stage = rule({
      id: "stage",
      kind: "transition",
      property: "Stage",
      to: "Sent",
      target: extra,
    });
    const fit = rule({
      id: "fit",
      kind: "changed",
      property: "Fit",
      target: extra,
    });
    const before = record({ databaseId: "leads", properties: { Stage: "Ready for CV preparation", Fit: "Possible" } });
    const after = record({
      databaseId: "leads",
      lastEditedTime: "2026-02-01T00:00:00.000Z",
      properties: { Stage: "Sent", Fit: "Strong" },
    });
    const events = matchRules(
      [
        { ...stage, database: "leads" },
        { ...fit, database: "leads" },
      ],
      before,
      after,
    );
    expect(events.map((event) => event.ruleId)).toEqual(["stage", "fit"]);
    expect(events[0]?.target).toBe(extra);
    expect(events[0]?.database).toBe("leads");
  });

  it("ignores rules for a different database", () => {
    const created = rule({ id: "created", kind: "created", database: "other-db" });
    expect(matchRules([created], null, record())).toHaveLength(0);
    expect(DB).not.toBe("other-db");
  });
});

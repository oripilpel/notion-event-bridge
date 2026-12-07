import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../src/main.js";
import { stateDbPath, Store } from "../src/snapshot/store.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function readSnapshot(cwd: string, databaseId: string) {
  const store = Store.open(stateDbPath(path.join(cwd, "state")));
  try {
    return {
      success: store.getPollState("notion", databaseId)?.lastSuccessAt,
      stage: store.getSnapshot("notion", databaseId, "lead-1")?.properties.Stage,
      pending: store.counts().pending,
    };
  } finally {
    store.close();
  }
}

describe("dry-run command", () => {
  it("prints the events a mocked adapter would fire and does not advance the snapshot", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "bridge-cli-"));
    dirs.push(cwd);
    const databaseId = "db-leads";
    writeFileSync(
      path.join(cwd, "fixture.json"),
      JSON.stringify({
        records: [
          {
            id: "lead-1",
            databaseId,
            url: "https://www.notion.so/lead-1",
            title: "Backend role",
            lastEditedTime: "2026-04-01T00:00:00.000Z",
            properties: {
              Job: "Backend role",
              Stage: "New job openings",
              Fit: "Possible",
              "CV URL": null,
              url: "https://www.notion.so/lead-1",
              last_edited_time: "2026-04-01T00:00:00.000Z",
            },
          },
        ],
      }),
    );
    writeFileSync(
      path.join(cwd, "rules.yaml"),
      `
pollIntervalSeconds: 60
stateDir: ./state
sources:
  - id: notion
    kind: mock
    fixture: fixture.json
    databases:
      - id: ${databaseId}
        name: Job Leads
rules:
  - id: stage-sent
    source: notion
    database: ${databaseId}
    kind: transition
    property: Stage
    to: Sent
    target:
      kind: bot
      name: Job Finder Ranker
      id: ranker
`,
    );
    const stderr: string[] = [];
    const env = { WEBHOOK_URL: "https://hooks.example/bridge", WEBHOOK_SECRET: "test-secret" };
    const first = await run(["dry-run"], {
      cwd,
      env,
      stdout: () => undefined,
      stderr: (line) => stderr.push(line),
      now: () => new Date("2026-04-01T00:00:00.000Z"),
    });
    expect(first).toBe(0);
    const baselineOut: string[] = [];
    await run(["once"], {
      cwd,
      env,
      stdout: (line) => baselineOut.push(line),
      stderr: () => undefined,
      now: () => new Date("2026-04-01T00:00:00.000Z"),
      fetchImpl: async () => new Response("ok", { status: 200 }),
    });
    expect(baselineOut.join("")).toContain("baselines=1");
    expect(baselineOut.join("")).toContain("events=0");

    const fixturePath = path.join(cwd, "fixture.json");
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
      records: Array<{ lastEditedTime: string; properties: Record<string, unknown> }>;
    };
    const row = fixture.records[0];
    if (!row) throw new Error("missing fixture row");
    row.lastEditedTime = "2026-04-02T00:00:00.000Z";
    row.properties.Stage = "Sent";
    row.properties.last_edited_time = row.lastEditedTime;
    writeFileSync(fixturePath, JSON.stringify(fixture));

    const before = readSnapshot(cwd, databaseId);
    const printed: string[] = [];
    const code = await run(["dry-run"], {
      cwd,
      env,
      stdout: (line) => printed.push(line),
      stderr: () => undefined,
      now: () => new Date("2026-04-02T00:00:00.000Z"),
    });
    expect(code).toBe(0);
    const events = JSON.parse(printed.join("")) as Array<{ ruleId: string; change: { to: string }; target: { id: string } }>;
    expect(events).toHaveLength(1);
    expect(events[0]?.ruleId).toBe("stage-sent");
    expect(events[0]?.change.to).toBe("Sent");
    expect(events[0]?.target.id).toBe("ranker");
    expect(readSnapshot(cwd, databaseId)).toEqual(before);
    expect(stderr.join("")).not.toContain("test-secret");
  });
});

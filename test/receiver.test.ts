import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createReceiver, renderPrompt } from "../src/receiver/server.js";

const SECRET = "test-secret-123456";

function fakeSpawn(calls: Array<{ bin: string; args: string[] }>) {
  return ((bin: string, args: string[]) => {
    calls.push({ bin, args });
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => undefined;
    setImmediate(() => child.emit("close", 0));
    return child;
  }) as never;
}

const event = {
  id: "evt-1",
  ruleId: "job-leads-stage-cv-preparation",
  recordId: "page-1",
  recordUrl: "https://www.notion.so/page-1",
  title: "Integration Developer",
};

describe("claude receiver", () => {
  const servers: Array<{ close: () => void }> = [];
  afterEach(() => servers.splice(0).forEach((s) => s.close()));

  async function start() {
    const calls: Array<{ bin: string; args: string[] }> = [];
    const stateDir = mkdtempSync(path.join(tmpdir(), "receiver-"));
    const receiver = createReceiver({
      secret: SECRET,
      promptTemplate: "Card {{title}} {{recordUrl}} {{recordId}}",
      claudeBin: "claude",
      claudeArgs: ["--flag"],
      stateDir,
      timeoutMs: 5000,
      spawnImpl: fakeSpawn(calls),
      log: () => undefined,
    });
    await new Promise<void>((resolve) => receiver.server.listen(0, "127.0.0.1", resolve));
    servers.push(receiver.server);
    const url = `http://127.0.0.1:${(receiver.server.address() as AddressInfo).port}/`;
    const post = (body: unknown, token: string | null = SECRET) =>
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
      });
    return { receiver, calls, post, stateDir };
  }

  it("renders the prompt placeholders", () => {
    expect(renderPrompt("{{title}}|{{recordUrl}}|{{recordId}}", { id: "i", recordId: "r", recordUrl: "u", title: "t" })).toBe("t|u|r");
  });

  it("rejects a wrong or missing token", async () => {
    const { post, calls } = await start();
    expect((await post(event, "wrong-secret-xxxxxx")).status).toBe(401);
    expect((await post(event, null)).status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("starts one claude run for a CV preparation event and ignores a repeat", async () => {
    const { post, calls, receiver, stateDir } = await start();
    expect((await post(event)).status).toBe(202);
    expect((await post(event)).status).toBe(409);
    await receiver.idle();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.bin).toBe("claude");
    expect(calls[0]?.args).toEqual(["-p", "Card Integration Developer https://www.notion.so/page-1 page-1", "--flag"]);
    expect(readFileSync(path.join(stateDir, "receiver-seen.log"), "utf8")).toContain("evt-1");
  });

  it("acknowledges but ignores other rules", async () => {
    const { post, calls, receiver } = await start();
    expect((await post({ ...event, id: "evt-2", ruleId: "job-leads-stage-sent" })).status).toBe(200);
    await receiver.idle();
    expect(calls).toHaveLength(0);
  });

  it("rejects an event with missing fields", async () => {
    const { post } = await start();
    expect((await post({ ruleId: event.ruleId })).status).toBe(400);
  });
});

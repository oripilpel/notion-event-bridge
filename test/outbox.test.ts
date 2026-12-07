import { describe, expect, it } from "vitest";
import { backoffDelayMs, processOutbox } from "../src/delivery/outbox.js";
import { postWebhook } from "../src/delivery/webhook.js";
import { createLogger } from "../src/log.js";
import { buildEvent } from "../src/rules/engine.js";
import { record, rule, tempStore } from "./helpers.js";

function event() {
  return buildEvent(
    rule({ id: "ready", kind: "transition", property: "Status", to: "Ready" }),
    record({ properties: { Status: "Ready" } }),
    { property: "Status", from: "Claimed", to: "Ready" },
  );
}

function webhookEnv(secret = "super-secret-value") {
  return {
    notionToken: undefined,
    webhookUrl: "https://hooks.example/bridge",
    webhookSecret: secret,
    stateDir: undefined,
    configPath: undefined,
    deliveryMinIntervalMs: undefined,
  };
}

describe("outbox delivery", () => {
  it("backs off exponentially and adds jitter", () => {
    expect(backoffDelayMs(1, () => 0)).toBe(1000);
    expect(backoffDelayMs(2, () => 0)).toBe(2000);
    expect(backoffDelayMs(3, () => 0)).toBe(4000);
    expect(backoffDelayMs(1, () => 1)).toBe(1250);
    expect(backoffDelayMs(20, () => 0)).toBe(15 * 60 * 1000);
  });

  it("sends the bearer token and idempotency key, then will not send that id again", async () => {
    const { store, cleanup } = tempStore();
    const payload = event();
    const secret = "super-secret-value";
    let calls = 0;
    let authorization = "";
    let idempotency = "";
    const fetchImpl: typeof fetch = async (_url, init) => {
      calls += 1;
      const headers = new Headers(init?.headers);
      authorization = headers.get("authorization") ?? "";
      idempotency = headers.get("idempotency-key") ?? "";
      return new Response("ok", { status: 200 });
    };
    try {
      store.enqueue(payload, "2026-01-01T00:00:00.000Z");
      const log = createLogger(() => undefined);
      const now = () => new Date("2026-01-01T00:00:00.000Z");
      const first = await processOutbox({
        store,
        env: webhookEnv(secret),
        maxAttempts: 4,
        deliveryMinIntervalMs: 0,
        now,
        random: () => 0,
        log,
        fetchImpl,
      });
      expect(first).toEqual({ delivered: 1, failed: 0, dead: 0, throttled: 0 });
      expect(authorization).toBe(`Bearer ${secret}`);
      expect(idempotency).toBe(payload.id);
      expect(store.getOutbox(payload.id)?.status).toBe("delivered");

      const second = await processOutbox({
        store,
        env: webhookEnv(secret),
        maxAttempts: 4,
        deliveryMinIntervalMs: 0,
        now,
        random: () => 0,
        log,
        fetchImpl,
      });
      expect(second.delivered).toBe(0);
      expect(calls).toBe(1);
    } finally {
      cleanup();
    }
  });

  it("retries with backoff and dead-letters after the attempt budget", async () => {
    const { store, cleanup } = tempStore();
    const payload = event();
    const secret = "super-secret-value";
    let clock = Date.parse("2026-01-01T00:00:00.000Z");
    let calls = 0;
    const lines: string[] = [];
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response(`nope Bearer ${secret}`, { status: 503 });
    };
    try {
      store.enqueue(payload, new Date(clock).toISOString());
      const log = createLogger((line) => lines.push(line));
      const run = () =>
        processOutbox({
          store,
          env: webhookEnv(secret),
          maxAttempts: 3,
          deliveryMinIntervalMs: 0,
          now: () => new Date(clock),
          random: () => 0,
          log,
          fetchImpl,
        });

      const first = await run();
      expect(first).toEqual({ delivered: 0, failed: 1, dead: 0, throttled: 0 });
      const waiting = store.getOutbox(payload.id);
      expect(waiting?.attempts).toBe(1);
      expect(waiting?.status).toBe("pending");
      expect(Date.parse(waiting?.nextAttemptAt ?? "") - clock).toBe(1000);
      expect(waiting?.lastError).not.toContain(secret);
      expect(lines.join("")).not.toContain(secret);

      clock = Date.parse(waiting?.nextAttemptAt ?? "");
      await run();
      expect(store.getOutbox(payload.id)?.attempts).toBe(2);

      clock = Date.parse(store.getOutbox(payload.id)?.nextAttemptAt ?? "");
      const third = await run();
      expect(third.dead).toBe(1);
      expect(store.getOutbox(payload.id)?.status).toBe("dead");
      expect(calls).toBe(3);

      clock += 60_000;
      await run();
      expect(calls).toBe(3);
    } finally {
      cleanup();
    }
  });

  it("succeeds on a later attempt and then stops", async () => {
    const { store, cleanup } = tempStore();
    const payload = event();
    let clock = Date.parse("2026-01-01T00:00:00.000Z");
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) return new Response("busy", { status: 503 });
      return new Response("ok", { status: 200 });
    };
    try {
      store.enqueue(payload, new Date(clock).toISOString());
      const log = createLogger(() => undefined);
      const run = () =>
        processOutbox({
          store,
          env: webhookEnv("secret"),
          maxAttempts: 5,
          deliveryMinIntervalMs: 0,
          now: () => new Date(clock),
          random: () => 0,
          log,
          fetchImpl,
        });
      await run();
      clock = Date.parse(store.getOutbox(payload.id)?.nextAttemptAt ?? "");
      const second = await run();
      expect(second.delivered).toBe(1);
      await run();
      expect(calls).toBe(2);
    } finally {
      cleanup();
    }
  });

  it("throttles to one delivery per interval", async () => {
    const { store, cleanup } = tempStore();
    const a = event();
    const b = buildEvent(
      rule({ id: "other", kind: "transition", property: "Status", to: "Blocked" }),
      record({ id: "rec-2", properties: { Status: "Blocked" } }),
      { property: "Status", from: "Ready", to: "Blocked" },
    );
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response("ok", { status: 200 });
    };
    try {
      store.enqueue(a, "2026-01-01T00:00:00.000Z");
      store.enqueue(b, "2026-01-01T00:00:00.001Z");
      const log = createLogger(() => undefined);
      const now = () => new Date("2026-01-01T00:00:00.000Z");
      const first = await processOutbox({
        store,
        env: webhookEnv(),
        maxAttempts: 3,
        deliveryMinIntervalMs: 20_000,
        now,
        random: () => 0,
        log,
        fetchImpl,
      });
      expect(first.delivered).toBe(1);
      expect(first.throttled).toBe(0);
      expect(calls).toBe(1);
      const second = await processOutbox({
        store,
        env: webhookEnv(),
        maxAttempts: 3,
        deliveryMinIntervalMs: 20_000,
        now,
        random: () => 0,
        log,
        fetchImpl,
      });
      expect(second.throttled).toBe(1);
      expect(calls).toBe(1);
    } finally {
      cleanup();
    }
  });

  it("does not follow redirects", async () => {
    let redirect: RequestRedirect | undefined;
    const result = await postWebhook(event(), {
      url: "https://hooks.example/bridge",
      secret: "secret",
      fetchImpl: async (_url, init) => {
        redirect = init?.redirect;
        return new Response("", { status: 302, headers: { location: "https://evil.example" } });
      },
    });
    expect(redirect).toBe("manual");
    expect(result.ok).toBe(false);
  });
});

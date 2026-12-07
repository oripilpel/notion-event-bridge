import { randomInt } from "node:crypto";
import { existsSync } from "node:fs";
import { stdin as input } from "node:process";
import path from "node:path";
import { assertSafeStateDir } from "./canonical.js";
import { applyEnvOverrides, loadConfig } from "./config.js";
import { destinationForTarget } from "./delivery/resolve.js";
import { processOutbox } from "./delivery/outbox.js";
import { cloneEventForReplay } from "./delivery/replay.js";
import { defaultEnvPath, loadDotEnv, readBridgeEnv, type BridgeEnv } from "./env.js";
import { createLogger, type Logger } from "./log.js";
import { runCycle } from "./poll/cycle.js";
import { ROUTING_VERSION } from "./routing.js";
import { stateDbPath, Store } from "./snapshot/store.js";
import { buildAdapters } from "./sources/factory.js";
import type { AppConfig } from "./types.js";

export interface Io {
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
  env: NodeJS.ProcessEnv;
  cwd: string;
  fetchImpl?: typeof fetch;
  now: () => Date;
  random: () => number;
  /** Test hook. The long-running loop stops after this many polls. */
  maxCycles?: number;
}

interface Command {
  name:
    | "start"
    | "once"
    | "dry-run"
    | "status"
    | "replay"
    | "register-target"
    | "list-targets"
    | "remove-target"
    | "help";
  configPath?: string;
  eventId?: string;
  replayForce?: boolean;
  replaySince?: string;
  targetId?: string;
  targetName?: string;
  targetUrl?: string;
  targetTest?: boolean;
}

export async function run(argv: string[], io: Partial<Io> = {}): Promise<number> {
  const full = fillIo(io);
  let command: Command;
  try {
    command = parseArgs(argv);
  } catch (err) {
    full.stderr(`${messageOf(err)}\n`);
    full.stderr(`${helpText()}\n`);
    return 1;
  }
  if (command.name === "help") {
    full.stdout(`${helpText()}\n`);
    return 0;
  }

  loadDotEnv(defaultEnvPath(full.cwd), full.env);
  const env = readBridgeEnv(full.env);
  const configPath = path.resolve(full.cwd, command.configPath ?? env.configPath ?? "rules.yaml");
  let config: AppConfig;
  try {
    config = applyEnvOverrides(loadConfig(configPath), full.env);
  } catch (err) {
    full.stderr(`${messageOf(err)}\n`);
    return 1;
  }

  const stateDir = path.resolve(full.cwd, env.stateDir ?? config.stateDir);
  try {
    assertSafeStateDir(stateDir);
  } catch (err) {
    full.stderr(`${messageOf(err)}\n`);
    return 1;
  }

  const log = createLogger(full.stderr, [env.notionToken, env.webhookSecret].filter((item): item is string => Boolean(item)));
  const dbPath = stateDbPath(stateDir);

  try {
    if (command.name === "status") return statusCommand(config, dbPath, full);
    if (command.name === "dry-run") return await dryRunCommand(config, env, dbPath, full, log);
    if (command.name === "list-targets") return listTargetsCommand(dbPath, full);
    if (command.name === "register-target") {
      return await registerTargetCommand(dbPath, command, env, full, log);
    }
    if (command.name === "remove-target") return removeTargetCommand(dbPath, command.targetId ?? "", full);
    if (command.name === "replay") {
      return await replayCommand(config, env, dbPath, command, full, log);
    }
    if (command.name === "once") return await onceCommand(config, env, dbPath, full, log);
    return await startCommand(config, env, dbPath, full, log);
  } catch (err) {
    log.error(messageOf(err));
    return 1;
  }
}

async function dryRunCommand(config: AppConfig, env: BridgeEnv, dbPath: string, io: Io, log: Logger): Promise<number> {
  const adapters = buildAdapters(config, env, io.cwd);
  const store = existsSync(dbPath) ? Store.open(dbPath) : null;
  try {
    const cycle = await runCycle({ config, store, adapters, dryRun: true, now: io.now, log });
    io.stdout(`${JSON.stringify(cycle.events, null, 2)}\n`);
    log.info("dry-run finished", { events: cycle.events.length, baselines: cycle.baselines, errors: cycle.errors.length });
    return cycle.errors.length > 0 ? 1 : 0;
  } finally {
    store?.close();
  }
}

async function onceCommand(config: AppConfig, env: BridgeEnv, dbPath: string, io: Io, log: Logger): Promise<number> {
  requireWebhook(env);
  const adapters = buildAdapters(config, env, io.cwd);
  const store = Store.open(dbPath);
  try {
    const cycle = await runCycle({ config, store, adapters, dryRun: false, now: io.now, log });
    const delivery = await processOutbox(deliveryOptions(store, env, config, io, log));
    io.stdout(
      `baselines=${cycle.baselines} events=${cycle.events.length} enqueued=${cycle.inserted} delivered=${delivery.delivered} failed=${delivery.failed} dead=${delivery.dead}\n`,
    );
    return cycle.errors.length > 0 ? 1 : 0;
  } finally {
    store.close();
  }
}

async function startCommand(config: AppConfig, env: BridgeEnv, dbPath: string, io: Io, log: Logger): Promise<number> {
  requireWebhook(env);
  const adapters = buildAdapters(config, env, io.cwd);
  const store = Store.open(dbPath);
  const intervalMs = config.pollIntervalSeconds * 1000;
  let stopped = false;
  const stop = () => {
    stopped = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  let cycles = 0;
  let nextPollAt = 0;
  try {
    while (!stopped) {
      if (io.maxCycles !== undefined && cycles >= io.maxCycles) break;
      const nowMs = io.now().getTime();
      if (nowMs >= nextPollAt) {
        cycles += 1;
        await runCycle({ config, store, adapters, dryRun: false, now: io.now, log });
        nextPollAt = io.now().getTime() + intervalMs;
      }
      await processOutbox(deliveryOptions(store, env, config, io, log));
      if (stopped) break;
      if (io.maxCycles !== undefined && cycles >= io.maxCycles) break;
      const pendingAt = store.nextPendingAt();
      const pendingMs = pendingAt ? Date.parse(pendingAt) : Number.POSITIVE_INFINITY;
      const waitMs = Math.max(0, Math.min(nextPollAt, pendingMs) - io.now().getTime());
      await sleep(waitMs, () => stopped);
    }
    log.info("stopped");
    return 0;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    store.close();
  }
}

async function replayCommand(
  config: AppConfig,
  env: BridgeEnv,
  dbPath: string,
  command: Command,
  io: Io,
  log: Logger,
): Promise<number> {
  requireWebhook(env);
  if (!existsSync(dbPath)) {
    io.stderr(`No state database at ${dbPath}\n`);
    return 1;
  }
  const store = Store.open(dbPath);
  try {
    if (command.replaySince) {
      const since = command.replaySince;
      const rows = store.listDeliveredSince(since);
      const suffix = `replay-${io.now().toISOString()}`;
      let enqueued = 0;
      for (const row of rows) {
        const cloned = cloneEventForReplay(row.payload, suffix);
        if (store.enqueue(cloned, io.now().toISOString(), { force: true })) enqueued += 1;
      }
      log.info("replay-since", { since, enqueued, suffix });
      const delivery = await processOutbox({
        ...deliveryOptions(store, env, config, io, log),
        limit: enqueued || 50,
      });
      io.stdout(
        `since=${since} enqueued=${enqueued} delivered=${delivery.delivered} failed=${delivery.failed} dead=${delivery.dead}\n`,
      );
      return delivery.failed === 0 && delivery.dead === 0 ? 0 : 1;
    }

    const eventId = command.eventId ?? "";
    if (!eventId) {
      io.stderr("replay requires an event id, or --since <ISO>\n");
      return 1;
    }
    const existing = store.getOutbox(eventId);
    if (!existing) {
      io.stderr(`Event ${eventId} is not in the outbox\n`);
      return 1;
    }
    if (existing.status === "delivered" && !command.replayForce) {
      io.stderr(`Event ${eventId} was already delivered; pass --force to send again\n`);
      return 1;
    }
    const nowIso = io.now().toISOString();
    store.resetForReplay(eventId, nowIso);
    log.info("replay", { eventId, force: command.replayForce === true });
    const delivery = await processOutbox({
      ...deliveryOptions(store, env, config, io, log),
      onlyEventId: eventId,
    });
    io.stdout(`replayed=${eventId} delivered=${delivery.delivered} failed=${delivery.failed} dead=${delivery.dead}\n`);
    return delivery.delivered === 1 ? 0 : 1;
  } finally {
    store.close();
  }
}

async function registerTargetCommand(
  dbPath: string,
  command: Command,
  env: BridgeEnv,
  io: Io,
  log: Logger,
): Promise<number> {
  const targetId = command.targetId?.trim();
  const name = command.targetName?.trim();
  const url = command.targetUrl?.trim();
  if (!targetId || !name || !url) {
    io.stderr("register-target requires --id, --name, and --url\n");
    return 1;
  }
  const secret = await readStdin(io);
  if (!secret) {
    io.stderr("register-target reads the webhook secret from stdin (pipe or heredoc)\n");
    return 1;
  }
  const store = Store.open(dbPath);
  try {
    const registeredAt = io.now().toISOString();
    store.targetRegistry().register({ targetId, name, url, secret, registeredAt });
    log.info("register-target", { targetId, url });
    if (command.targetTest) {
      requireWebhook(env);
      const dest = destinationForTarget({ kind: "bot", name, id: targetId }, env, store.targetRegistry());
      if (!dest) {
        io.stderr("No destination to test (register-target URL is used when bot id matches)\n");
        return 1;
      }
      const fetchImpl = io.fetchImpl ?? fetch;
      const response = await fetchImpl(dest.url, {
        method: "POST",
        redirect: "manual",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${dest.secret}`,
        },
        body: JSON.stringify({ type: "bridge.test", target: { id: targetId, name } }),
      });
      const result =
        response.status >= 200 && response.status < 300
          ? ({ ok: true as const, status: response.status } as const)
          : ({ ok: false as const, status: response.status } as const);
      io.stdout(`test ok=${result.ok} status=${result.ok ? result.status : result.status}\n`);
      return result.ok ? 0 : 1;
    }
    io.stdout(`registered ${targetId}\n`);
    return 0;
  } finally {
    store.close();
  }
}

function listTargetsCommand(dbPath: string, io: Io): number {
  if (!existsSync(dbPath)) {
    io.stdout("(no targets; state database does not exist yet)\n");
    return 0;
  }
  const store = Store.open(dbPath);
  try {
    const rows = store.targetRegistry().list();
    if (rows.length === 0) {
      io.stdout("(no registered targets)\n");
      return 0;
    }
    for (const row of rows) {
      io.stdout(`${row.targetId}\t${row.name}\t${row.url}\t${row.registeredAt}\n`);
    }
    return 0;
  } finally {
    store.close();
  }
}

function removeTargetCommand(dbPath: string, targetId: string, io: Io): number {
  if (!targetId) {
    io.stderr("remove-target requires --id\n");
    return 1;
  }
  if (!existsSync(dbPath)) {
    io.stderr(`No state database at ${dbPath}\n`);
    return 1;
  }
  const store = Store.open(dbPath);
  try {
    const removed = store.targetRegistry().remove(targetId);
    if (!removed) {
      io.stderr(`No target registered with id ${targetId}\n`);
      return 1;
    }
    io.stdout(`removed ${targetId}\n`);
    return 0;
  } finally {
    store.close();
  }
}

function readStdin(io: Io): Promise<string> {
  if (!input.isTTY) {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      input.on("data", (chunk: Buffer | string) => {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      });
      input.on("end", () => resolve(Buffer.concat(chunks).toString("utf8").replace(/\n$/, "")));
      input.on("error", reject);
    });
  }
  const fromEnv = io.env.WEBHOOK_SECRET?.trim();
  return Promise.resolve(fromEnv ?? "");
}

function statusCommand(config: AppConfig, dbPath: string, io: Io): number {
  const lines: string[] = [];
  lines.push(`Routing version ${ROUTING_VERSION}`);
  lines.push(`Delivery min interval ms ${config.deliveryMinIntervalMs}`);
  lines.push("Polls");
  if (!existsSync(dbPath)) {
    for (const source of config.sources) {
      for (const database of source.databases) {
        lines.push(`  ${source.id}  ${database.name}  ${database.id}  never polled`);
      }
    }
    lines.push("Outbox");
    lines.push("  pending=0 delivered=0 dead=0");
    lines.push("Dead letters");
    lines.push("  (none)");
    io.stdout(`${lines.join("\n")}\n`);
    return 0;
  }
  const store = Store.open(dbPath);
  try {
    const states = store.listPollStates();
    for (const source of config.sources) {
      for (const database of source.databases) {
        const state = states.find((item) => item.source === source.id && item.databaseId === database.id);
        if (!state) {
          lines.push(`  ${source.id}  ${database.name}  ${database.id}  never polled`);
          continue;
        }
        lines.push(
          `  ${source.id}  ${database.name}  ${database.id}  baselined=${state.baselined ? "yes" : "no"}  last_success=${state.lastSuccessAt ?? "-"}  records=${state.recordCount}  error=${state.lastError ?? "-"}`,
        );
      }
    }
    const counts = store.counts();
    lines.push("Outbox");
    lines.push(`  pending=${counts.pending} delivered=${counts.delivered} dead=${counts.dead}`);
    const dead = store.listDead(20);
    lines.push("Dead letters");
    if (dead.length === 0) lines.push("  (none)");
    for (const row of dead) {
      lines.push(`  ${row.eventId}  rule=${row.payload.ruleId}  attempts=${row.attempts}  error=${row.lastError ?? "-"}`);
    }
    io.stdout(`${lines.join("\n")}\n`);
    return 0;
  } finally {
    store.close();
  }
}

function deliveryOptions(store: Store, env: BridgeEnv, config: AppConfig, io: Io, log: Logger) {
  if (!env.webhookUrl || !env.webhookSecret) {
    throw new Error("WEBHOOK_URL and WEBHOOK_SECRET are required");
  }
  return {
    store,
    env,
    maxAttempts: config.maxDeliveryAttempts,
    deliveryMinIntervalMs: config.deliveryMinIntervalMs,
    now: io.now,
    random: io.random,
    log,
    ...(io.fetchImpl ? { fetchImpl: io.fetchImpl } : {}),
  };
}

function requireWebhook(env: BridgeEnv): void {
  if (!env.webhookUrl || !env.webhookSecret) {
    throw new Error("WEBHOOK_URL and WEBHOOK_SECRET are required");
  }
}

function fillIo(io: Partial<Io>): Io {
  return {
    stdout: io.stdout ?? ((chunk) => process.stdout.write(chunk)),
    stderr: io.stderr ?? ((chunk) => process.stderr.write(chunk)),
    env: io.env ?? process.env,
    cwd: io.cwd ?? process.cwd(),
    now: io.now ?? (() => new Date()),
    random: io.random ?? defaultRandom,
    ...(io.fetchImpl ? { fetchImpl: io.fetchImpl } : {}),
    ...(io.maxCycles !== undefined ? { maxCycles: io.maxCycles } : {}),
  };
}

function defaultRandom(): number {
  return randomInt(0, 1_000_000) / 1_000_000;
}

function parseArgs(argv: string[]): Command {
  const positionals: string[] = [];
  let configPath: string | undefined;
  let replayForce = false;
  let replaySince: string | undefined;
  let targetId: string | undefined;
  let targetName: string | undefined;
  let targetUrl: string | undefined;
  let targetTest = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") return { name: "help" };
    if (arg === "--config") {
      const next = argv[index + 1];
      if (!next) throw new Error("--config requires a path");
      configPath = next;
      index += 1;
      continue;
    }
    if (arg.startsWith("--config=")) {
      configPath = arg.slice("--config=".length);
      continue;
    }
    if (arg === "--force") {
      replayForce = true;
      continue;
    }
    if (arg === "--since") {
      const next = argv[index + 1];
      if (!next) throw new Error("--since requires an ISO timestamp");
      replaySince = next;
      index += 1;
      continue;
    }
    if (arg.startsWith("--since=")) {
      replaySince = arg.slice("--since=".length);
      continue;
    }
    if (arg === "--id") {
      const next = argv[index + 1];
      if (!next) throw new Error("--id requires a value");
      targetId = next;
      index += 1;
      continue;
    }
    if (arg.startsWith("--id=")) {
      targetId = arg.slice("--id=".length);
      continue;
    }
    if (arg === "--name") {
      const next = argv[index + 1];
      if (!next) throw new Error("--name requires a value");
      targetName = next;
      index += 1;
      continue;
    }
    if (arg.startsWith("--name=")) {
      targetName = arg.slice("--name=".length);
      continue;
    }
    if (arg === "--url") {
      const next = argv[index + 1];
      if (!next) throw new Error("--url requires a value");
      targetUrl = next;
      index += 1;
      continue;
    }
    if (arg.startsWith("--url=")) {
      targetUrl = arg.slice("--url=".length);
      continue;
    }
    if (arg === "--test") {
      targetTest = true;
      continue;
    }
    if (arg.startsWith("-")) throw new Error(`Unknown flag ${arg}`);
    positionals.push(arg);
  }
  const name = positionals[0];
  if (name === undefined) throw new Error("Missing command");
  const withConfig = configPath ? { configPath } : {};
  if (name === "start" || name === "once" || name === "dry-run" || name === "status") {
    return { name, ...withConfig };
  }
  if (name === "register-target") {
    return { name, ...withConfig, targetId, targetName, targetUrl, targetTest };
  }
  if (name === "list-targets") return { name, ...withConfig };
  if (name === "remove-target") return { name, ...withConfig, targetId };
  if (name === "replay") {
    const eventId = positionals[1];
    return { name, ...withConfig, ...(eventId ? { eventId } : {}), replayForce, replaySince };
  }
  throw new Error(`Unknown command ${name}`);
}

function helpText(): string {
  return [
    "Usage: bridge <command> [--config rules.yaml]",
    "",
    "  start             Poll on the configured interval until SIGINT or SIGTERM",
    "  once              Poll once, then try to deliver due outbox rows",
    "  dry-run           Print events that would fire. Deliver nothing and do not advance the snapshot",
    "  status            Last poll per database, outbox counts, and dead letters",
    "  replay <eventId>  Send one outbox event again (--force if already delivered)",
    "  replay --since <ISO>  Re-enqueue delivered events since timestamp (new idempotency suffix)",
    "  register-target --id <botId> --name <name> --url <url> [--test]  Secret on stdin",
    "  list-targets       Registered per-target webhook URLs (secrets not shown)",
    "  remove-target --id <botId>",
    "",
    "Env: NOTION_API_TOKEN, WEBHOOK_URL, WEBHOOK_SECRET, optional STATE_DIR, CONFIG_PATH, DELIVERY_MIN_INTERVAL_MS.",
  ].join("\n");
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : "unknown error";
}

function sleep(ms: number, shouldStop: () => boolean): Promise<void> {
  if (ms <= 0 || shouldStop()) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      clearInterval(poll);
      resolve();
    }, ms);
    const poll = setInterval(() => {
      if (shouldStop()) {
        clearTimeout(timer);
        clearInterval(poll);
        resolve();
      }
    }, Math.min(250, ms));
  });
}

import { randomInt } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { assertSafeStateDir } from "./canonical.js";
import { loadConfig } from "./config.js";
import { processOutbox } from "./delivery/outbox.js";
import { defaultEnvPath, loadDotEnv, readBridgeEnv, type BridgeEnv } from "./env.js";
import { createLogger, type Logger } from "./log.js";
import { runCycle } from "./poll/cycle.js";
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
  name: "start" | "once" | "dry-run" | "status" | "replay" | "help";
  configPath?: string;
  eventId?: string;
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
    config = loadConfig(configPath);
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
    if (command.name === "replay") return await replayCommand(config, env, dbPath, command.eventId ?? "", full, log);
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
  eventId: string,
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
    const existing = store.getOutbox(eventId);
    if (!existing) {
      io.stderr(`Event ${eventId} is not in the outbox\n`);
      return 1;
    }
    const nowIso = io.now().toISOString();
    store.resetForReplay(eventId, nowIso);
    log.info("replay", { eventId });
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

function statusCommand(config: AppConfig, dbPath: string, io: Io): number {
  const lines: string[] = [];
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
    url: env.webhookUrl,
    secret: env.webhookSecret,
    maxAttempts: config.maxDeliveryAttempts,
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
    if (arg.startsWith("-")) throw new Error(`Unknown flag ${arg}`);
    positionals.push(arg);
  }
  const name = positionals[0];
  if (name === undefined) throw new Error("Missing command");
  if (name === "start" || name === "once" || name === "dry-run" || name === "status") {
    return { name, ...(configPath ? { configPath } : {}) };
  }
  if (name === "replay") {
    const eventId = positionals[1];
    if (!eventId) throw new Error("replay requires an event id");
    return { name, eventId, ...(configPath ? { configPath } : {}) };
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
    "  replay <eventId>  Send one outbox event again",
    "",
    "Env: NOTION_API_TOKEN, WEBHOOK_URL, WEBHOOK_SECRET, optional STATE_DIR and CONFIG_PATH.",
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

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import path from "node:path";

/** Rule ids this receiver turns into a Claude run. Everything else is acknowledged and ignored. */
export const HANDLED_RULES = new Set(["job-leads-stage-cv-preparation"]);

export interface ReceiverOptions {
  secret: string;
  promptTemplate: string;
  claudeBin: string;
  claudeArgs: string[];
  stateDir: string;
  timeoutMs: number;
  spawnImpl?: typeof nodeSpawn;
  log?: (line: string) => void;
}

export interface Receiver {
  server: Server;
  /** Resolves when every accepted run has finished. */
  idle: () => Promise<void>;
}

interface Accepted {
  id: string;
  recordId: string;
  recordUrl: string;
  title: string;
}

export function renderPrompt(template: string, event: Accepted): string {
  return template
    .replaceAll("{{recordUrl}}", event.recordUrl)
    .replaceAll("{{recordId}}", event.recordId)
    .replaceAll("{{title}}", event.title);
}

function bearerMatches(header: string | undefined, secret: string): boolean {
  if (!header || !header.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice("Bearer ".length));
  const wanted = Buffer.from(secret);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

async function readJson(req: IncomingMessage, limit = 1_000_000): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function seenPath(stateDir: string): string {
  return path.join(stateDir, "receiver-seen.log");
}

function loadSeen(stateDir: string): Set<string> {
  const file = seenPath(stateDir);
  if (!existsSync(file)) return new Set();
  return new Set(readFileSync(file, "utf8").split("\n").filter(Boolean));
}

/**
 * Local webhook receiver. The bridge POSTs events here; a `job-leads-stage-cv-preparation`
 * event starts one headless Claude Code run per lead. Runs are serial. Claude is told in the
 * prompt not to send applications; this process never does.
 */
export function createReceiver(options: ReceiverOptions): Receiver {
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const spawnImpl = options.spawnImpl ?? nodeSpawn;
  mkdirSync(options.stateDir, { recursive: true });
  const seen = loadSeen(options.stateDir);
  let queue: Promise<void> = Promise.resolve();

  const runClaude = (event: Accepted): Promise<void> =>
    new Promise((resolve) => {
      const prompt = renderPrompt(options.promptTemplate, event);
      const args = ["-p", prompt, ...options.claudeArgs];
      let child: ChildProcess;
      try {
        child = spawnImpl(options.claudeBin, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      } catch (err) {
        log(`spawn failed for ${event.id}: ${err instanceof Error ? err.message : String(err)}`);
        resolve();
        return;
      }
      const logFile = path.join(options.stateDir, "claude-runs.log");
      const write = (chunk: Buffer) => appendFileSync(logFile, `[${event.recordId}] ${chunk.toString("utf8")}`);
      child.stdout?.on("data", write);
      child.stderr?.on("data", write);
      const timer = setTimeout(() => {
        log(`timeout for ${event.id}; killing claude`);
        child.kill();
      }, options.timeoutMs);
      child.on("error", (err) => {
        clearTimeout(timer);
        log(`claude error for ${event.id}: ${err.message}`);
        resolve();
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        log(`claude finished for ${event.id} with code ${code}`);
        resolve();
      });
    });

  const server = createServer(async (req, res) => {
    const reply = (status: number, body: Record<string, unknown>) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method !== "POST") return reply(405, { error: "method not allowed" });
    if (!bearerMatches(req.headers.authorization, options.secret)) return reply(401, { error: "unauthorized" });
    let body: unknown;
    try {
      body = await readJson(req);
    } catch {
      return reply(400, { error: "invalid json" });
    }
    const event = body as Record<string, unknown>;
    const id = typeof event.id === "string" ? event.id : "";
    const ruleId = typeof event.ruleId === "string" ? event.ruleId : "";
    const recordId = typeof event.recordId === "string" ? event.recordId : "";
    const recordUrl = typeof event.recordUrl === "string" ? event.recordUrl : "";
    if (!id || !recordId || !recordUrl) return reply(400, { error: "missing id, recordId or recordUrl" });
    if (!HANDLED_RULES.has(ruleId)) return reply(200, { ignored: ruleId });
    if (seen.has(id)) return reply(409, { duplicate: id });
    seen.add(id);
    appendFileSync(seenPath(options.stateDir), `${id}\n`);
    const title = typeof event.title === "string" ? event.title : "";
    const accepted: Accepted = { id, recordId, recordUrl, title };
    queue = queue.then(() => runClaude(accepted));
    return reply(202, { accepted: id });
  });

  return { server, idle: () => queue };
}

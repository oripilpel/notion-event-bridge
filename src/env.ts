import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

export interface BridgeEnv {
  notionToken: string | undefined;
  webhookUrl: string | undefined;
  webhookSecret: string | undefined;
  stateDir: string | undefined;
  configPath: string | undefined;
  deliveryMinIntervalMs: string | undefined;
}

/** Load KEY=VALUE lines from `.env` without overriding variables that are already set. */
export function loadDotEnv(filePath: string, target: NodeJS.ProcessEnv = process.env): void {
  if (!existsSync(filePath)) return;
  const text = readFileSync(filePath, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const stripped = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
    const eq = stripped.indexOf("=");
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (target[key] !== undefined && target[key] !== "") continue;
    let value = stripped.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    target[key] = value;
  }
}

export function readBridgeEnv(env: NodeJS.ProcessEnv): BridgeEnv {
  return {
    notionToken: blankToUndefined(env.NOTION_API_TOKEN),
    webhookUrl: blankToUndefined(env.WEBHOOK_URL),
    webhookSecret: blankToUndefined(env.WEBHOOK_SECRET),
    stateDir: blankToUndefined(env.STATE_DIR),
    configPath: blankToUndefined(env.CONFIG_PATH),
    deliveryMinIntervalMs: blankToUndefined(env.DELIVERY_MIN_INTERVAL_MS),
  };
}

function blankToUndefined(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

export function defaultEnvPath(cwd: string): string {
  return path.join(cwd, ".env");
}

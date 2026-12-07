import { createHash } from "node:crypto";
import { ROUTING_VERSION } from "./routing.js";
import type { Change, PropertyValue } from "./types.js";

/** Lowercase dashed id when `value` is a Notion UUID. Other ids are trimmed. */
export function normalizeId(value: string): string {
  const trimmed = value.trim().toLowerCase();
  const hex = trimmed.replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/.test(hex)) return trimmed;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => sortValue(item));
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      sorted[key] = sortValue(source[key]);
    }
    return sorted;
  }
  return value;
}

export function valuesEqual(left: PropertyValue | null | undefined, right: PropertyValue | null | undefined): boolean {
  return stableStringify(left ?? null) === stableStringify(right ?? null);
}

/** null, missing, "", and [] are empty. false and 0 are not. */
export function isEmptyValue(value: PropertyValue | null | undefined): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.length === 0;
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

export function eventId(parts: {
  source: string;
  recordId: string;
  ruleId: string;
  change: Change;
  lastEditedTime: string;
  routingVersion?: string;
  idempotencySuffix?: string;
}): string {
  const material = [
    parts.source,
    parts.recordId,
    parts.ruleId,
    stableStringify(parts.change),
    parts.lastEditedTime,
    parts.routingVersion ?? ROUTING_VERSION,
    parts.idempotencySuffix ?? "",
  ].join("\n");
  return createHash("sha256").update(material).digest("hex");
}

/** Stable key for "this record underwent this rule transition" (no replay suffix). */
export function deliveryDedupKey(parts: {
  source: string;
  recordId: string;
  ruleId: string;
  change: Change;
  routingVersion?: string;
}): string {
  const material = [
    parts.source,
    parts.recordId,
    parts.ruleId,
    stableStringify(parts.change),
    parts.routingVersion ?? ROUTING_VERSION,
  ].join("\n");
  return createHash("sha256").update(material).digest("hex");
}

const FORBIDDEN_STATE_DIRS = new Set(["dist", "build", "out", ".cache"]);

export function assertSafeStateDir(stateDir: string): void {
  const base = stateDir.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
  if (FORBIDDEN_STATE_DIRS.has(base)) {
    throw new Error(`stateDir "${stateDir}" is not allowed. Use a directory such as ./state.`);
  }
}

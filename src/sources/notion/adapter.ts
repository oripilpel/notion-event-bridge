import { Client, APIResponseError } from "@notionhq/client";
import { normalizeId } from "../../canonical.js";
import type { Logger } from "../../log.js";
import type { FlatRecord } from "../../types.js";
import type { SourceAdapter } from "../types.js";
import { normalizePage, type NotionPage } from "./normalize.js";

/** Databases query endpoint shipped with this Notion API version. */
export const NOTION_VERSION = "2022-06-28";

/** Stay under Notion's average of about 3 requests per second. */
export const MIN_REQUEST_INTERVAL_MS = 350;

/** Re-read a short window so a clock skew cannot skip an edit. Idempotent ids drop duplicates. */
export const POLL_OVERLAP_MS = 2 * 60 * 1000;

const PAGE_SIZE = 100;
const MAX_RATE_LIMIT_RETRIES = 5;

export interface NotionQueryArgs {
  database_id: string;
  page_size: number;
  start_cursor?: string;
  filter?: Record<string, unknown>;
  sorts?: Array<Record<string, unknown>>;
}

export interface NotionQueryResult {
  results: unknown[];
  has_more: boolean;
  next_cursor: string | null;
}

export interface NotionQuerier {
  query(args: NotionQueryArgs): Promise<NotionQueryResult>;
}

export class RateLimitedError extends Error {
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number) {
    super("Notion rate limited");
    this.name = "RateLimitedError";
    this.retryAfterMs = retryAfterMs;
  }
}

export function parseRetryAfter(raw: string | null, nowMs: number): number {
  if (!raw) return 1000;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  const when = Date.parse(raw);
  if (Number.isFinite(when)) return Math.max(0, when - nowMs);
  return 1000;
}

export function notionClientOptions(token: string): { auth: string; notionVersion: string } {
  return { auth: token, notionVersion: NOTION_VERSION };
}

export function createNotionQuerier(token: string, now: () => number = Date.now): NotionQuerier {
  const client = new Client({
    auth: token,
    notionVersion: NOTION_VERSION,
    // The SDK's default logger can include request details. Keep the token out of logs.
    logger() {
      return;
    },
  });
  return {
    async query(args: NotionQueryArgs): Promise<NotionQueryResult> {
      try {
        const response = await client.databases.query({
          database_id: args.database_id,
          page_size: args.page_size,
          ...(args.start_cursor ? { start_cursor: args.start_cursor } : {}),
          ...(args.filter ? { filter: args.filter as never } : {}),
          ...(args.sorts ? { sorts: args.sorts as never } : {}),
        });
        return {
          results: response.results,
          has_more: response.has_more,
          next_cursor: response.next_cursor,
        };
      } catch (err) {
        if (APIResponseError.isAPIResponseError(err) && err.status === 429) {
          throw new RateLimitedError(parseRetryAfter(headerValue(err.headers, "retry-after"), now()));
        }
        const status = APIResponseError.isAPIResponseError(err) ? err.status : "error";
        const code = APIResponseError.isAPIResponseError(err) ? err.code : "unknown";
        throw new Error(`Notion query failed for database ${args.database_id} (${status} ${code})`);
      }
    },
  };
}

export function createNotionAdapter(
  id: string,
  options: {
    query: NotionQuerier;
    minIntervalMs?: number;
    maxRateLimitRetries?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    log?: Logger;
  },
): SourceAdapter {
  const minIntervalMs = options.minIntervalMs ?? MIN_REQUEST_INTERVAL_MS;
  const maxRateLimitRetries = options.maxRateLimitRetries ?? MAX_RATE_LIMIT_RETRIES;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const pacer = createPacer(minIntervalMs, now);

  return {
    id,
    async poll(resourceId: string, since: string | null): Promise<FlatRecord[]> {
      const databaseId = normalizeId(resourceId);
      const records: FlatRecord[] = [];
      let cursor: string | undefined;
      const filter = sinceFilter(since);
      do {
        const page = await queryWithRetry(
          options.query,
          {
            database_id: databaseId,
            page_size: PAGE_SIZE,
            ...(cursor ? { start_cursor: cursor } : {}),
            ...(filter ? { filter } : {}),
            sorts: [{ timestamp: "last_edited_time", direction: "ascending" }],
          },
          {
            pacer,
            sleep,
            maxRateLimitRetries,
            log: options.log,
            databaseId,
          },
        );
        for (const result of page.results) {
          if (!isPage(result)) continue;
          records.push(normalizePage(result, databaseId));
        }
        cursor = page.has_more && page.next_cursor ? page.next_cursor : undefined;
      } while (cursor);
      return records;
    },
  };
}

function sinceFilter(since: string | null): Record<string, unknown> | undefined {
  if (!since) return undefined;
  const parsed = Date.parse(since);
  const timestamp = Number.isFinite(parsed) ? new Date(parsed - POLL_OVERLAP_MS).toISOString() : since;
  return {
    timestamp: "last_edited_time",
    last_edited_time: { on_or_after: timestamp },
  };
}

async function queryWithRetry(
  query: NotionQuerier,
  args: NotionQueryArgs,
  options: {
    pacer: Pacer;
    sleep: (ms: number) => Promise<void>;
    maxRateLimitRetries: number;
    log?: Logger;
    databaseId: string;
  },
): Promise<NotionQueryResult> {
  let rateLimits = 0;
  while (true) {
    await options.pacer.wait(options.sleep);
    try {
      return await query.query(args);
    } catch (err) {
      if (err instanceof RateLimitedError && rateLimits < options.maxRateLimitRetries) {
        rateLimits += 1;
        options.log?.info("notion rate limited", {
          database: options.databaseId,
          retryAfterMs: err.retryAfterMs,
          attempt: rateLimits,
        });
        options.pacer.push(err.retryAfterMs);
        await options.sleep(err.retryAfterMs);
        continue;
      }
      if (err instanceof RateLimitedError) {
        throw new Error(`Notion rate limit exceeded for database ${options.databaseId}`);
      }
      throw err;
    }
  }
}

interface Pacer {
  wait(sleep: (ms: number) => Promise<void>): Promise<void>;
  push(ms: number): void;
}

function createPacer(minIntervalMs: number, now: () => number): Pacer {
  let nextSlot = 0;
  return {
    async wait(sleep) {
      const current = now();
      const delay = Math.max(0, nextSlot - current);
      nextSlot = Math.max(nextSlot, current) + minIntervalMs;
      if (delay > 0) await sleep(delay);
    },
    push(ms: number) {
      nextSlot = Math.max(nextSlot, now() + ms);
    },
  };
}

function isPage(value: unknown): value is NotionPage {
  if (!value || typeof value !== "object") return false;
  const page = value as Partial<NotionPage>;
  return page.object === "page" && typeof page.id === "string";
}

function headerValue(headers: unknown, name: string): string | null {
  if (!headers || typeof headers !== "object") return null;
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name);
  }
  const record = headers as Record<string, string | undefined>;
  const found = record[name] ?? record[name.toLowerCase()] ?? record[toHeaderCase(name)];
  return found ?? null;
}

function toHeaderCase(name: string): string {
  return name
    .split("-")
    .map((part) => part.slice(0, 1).toUpperCase() + part.slice(1).toLowerCase())
    .join("-");
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

import { describe, expect, it } from "vitest";
import { POLL_OVERLAP_MS, RateLimitedError, createNotionAdapter, notionClientOptions, NOTION_VERSION } from "../src/sources/notion/adapter.js";
import { normalizePage, type NotionPage } from "../src/sources/notion/normalize.js";

const databaseId = "42ede16f-b762-811e-8a0a-fb0bf80690e1";

function page(overrides: Partial<NotionPage> = {}): NotionPage {
  return {
    object: "page",
    id: "ABCDEFABCDEFABCDEFABCDEFABCDEFAB",
    url: "https://www.notion.so/Example-abcdef",
    last_edited_time: "2026-04-01T03:04:05.000Z",
    properties: {
      Job: { type: "title", title: [{ plain_text: "Acme" }, { plain_text: " role" }] },
      Notes: { type: "rich_text", rich_text: [{ plain_text: "hello" }] },
      Fit: { type: "select", select: { name: "Strong" } },
      Stage: { type: "status", status: { name: "Sent" } },
      Empty: { type: "select", select: null },
      Tags: { type: "multi_select", multi_select: [{ name: "B" }, { name: "A" }] },
      "Selected for CV": { type: "checkbox", checkbox: true },
      "CV URL": { type: "url", url: null },
      Score: { type: "number", number: 4 },
      When: { type: "date", date: { start: "2026-05-01" } },
      Owners: {
        type: "people",
        people: [
          { id: "BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB" },
          { id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" },
        ],
      },
      Lead: { type: "relation", relation: [{ id: "22222222222222222222222222222222" }] },
      Mail: { type: "email", email: "a@b.c" },
      Phone: { type: "phone_number", phone_number: "+1" },
      Weird: { type: "formula", formula: { type: "unsupported" } },
    },
    ...overrides,
  };
}

describe("Notion normalizer", () => {
  it("flattens a databases.query page into stable property values", () => {
    const record = normalizePage(page(), databaseId);
    expect(record.id).toBe("abcdefab-cdef-abcd-efab-cdefabcdefab");
    expect(record.databaseId).toBe(databaseId);
    expect(record.title).toBe("Acme role");
    expect(record.url).toBe("https://www.notion.so/Example-abcdef");
    expect(record.lastEditedTime).toBe("2026-04-01T03:04:05.000Z");
    expect(record.properties).toMatchObject({
      Job: "Acme role",
      Notes: "hello",
      Fit: "Strong",
      Stage: "Sent",
      Empty: null,
      Tags: ["A", "B"],
      "Selected for CV": true,
      "CV URL": null,
      Score: 4,
      When: "2026-05-01",
      Owners: ["aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"],
      Lead: ["22222222-2222-2222-2222-222222222222"],
      Mail: "a@b.c",
      Phone: "+1",
      Weird: null,
      url: "https://www.notion.so/Example-abcdef",
      last_edited_time: "2026-04-01T03:04:05.000Z",
    });
    expect(Object.keys(record.properties)).toEqual([...Object.keys(record.properties)].sort());
  });

  it("keeps an unchecked box false and a missing status null", () => {
    const record = normalizePage(
      page({
        properties: {
          "Selected for CV": { type: "checkbox", checkbox: false },
          Stage: { type: "status", status: null },
        },
      }),
      databaseId,
    );
    expect(record.properties["Selected for CV"]).toBe(false);
    expect(record.properties.Stage).toBeNull();
  });
});

describe("Notion adapter", () => {
  it("uses Notion-Version 2022-06-28", () => {
    expect(NOTION_VERSION).toBe("2022-06-28");
    expect(notionClientOptions("token")).toEqual({ auth: "token", notionVersion: "2022-06-28" });
  });

  it("follows pagination and asks the databases query endpoint for edits since the cursor", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const adapter = createNotionAdapter("notion", {
      minIntervalMs: 0,
      now: () => 0,
      sleep: async () => undefined,
      query: {
        async query(args) {
          calls.push(args as unknown as Record<string, unknown>);
          if (!args.start_cursor) {
            return { results: [page({ id: "11111111111111111111111111111111" })], has_more: true, next_cursor: "cursor-2" };
          }
          return { results: [page({ id: "33333333333333333333333333333333" })], has_more: false, next_cursor: null };
        },
      },
    });
    const since = "2026-01-01T00:02:00.000Z";
    const records = await adapter.poll(databaseId, since);
    expect(records.map((item) => item.id)).toEqual([
      "11111111-1111-1111-1111-111111111111",
      "33333333-3333-3333-3333-333333333333",
    ]);
    expect(calls[0]).toMatchObject({
      database_id: databaseId,
      page_size: 100,
      filter: {
        timestamp: "last_edited_time",
        last_edited_time: { on_or_after: new Date(Date.parse(since) - POLL_OVERLAP_MS).toISOString() },
      },
    });
    expect(calls[1]).toMatchObject({ start_cursor: "cursor-2" });
  });

  it("omits the time filter on the baseline poll", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const adapter = createNotionAdapter("notion", {
      minIntervalMs: 0,
      now: () => 0,
      sleep: async () => undefined,
      query: {
        async query(args) {
          calls.push(args as unknown as Record<string, unknown>);
          return { results: [], has_more: false, next_cursor: null };
        },
      },
    });
    await adapter.poll(databaseId, null);
    expect(calls[0]).not.toHaveProperty("filter");
  });

  it("waits for Retry-After and then reads the page", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    let clock = 0;
    const adapter = createNotionAdapter("notion", {
      minIntervalMs: 350,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      query: {
        async query() {
          calls += 1;
          if (calls === 1) throw new RateLimitedError(25);
          return { results: [page()], has_more: false, next_cursor: null };
        },
      },
    });
    const records = await adapter.poll(databaseId, null);
    expect(records).toHaveLength(1);
    expect(calls).toBe(2);
    expect(sleeps).toContain(25);
  });
});

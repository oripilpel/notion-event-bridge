import type { BridgeEnv } from "../env.js";
import type { AppConfig } from "../types.js";
import { createNotionAdapter, createNotionQuerier } from "./notion/adapter.js";
import { loadFixtureAdapter } from "./mock.js";
import type { SourceAdapter } from "./types.js";

export function buildAdapters(config: AppConfig, env: BridgeEnv, cwd: string): Map<string, SourceAdapter> {
  const adapters = new Map<string, SourceAdapter>();
  for (const source of config.sources) {
    if (source.kind === "mock") {
      adapters.set(source.id, loadFixtureAdapter(source.id, source.fixture ?? "", cwd));
      continue;
    }
    if (!env.notionToken) {
      throw new Error("NOTION_API_TOKEN is required for Notion sources");
    }
    adapters.set(
      source.id,
      createNotionAdapter(source.id, { query: createNotionQuerier(env.notionToken) }),
    );
  }
  return adapters;
}

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Store } from "../src/snapshot/store.js";
import type { FlatRecord, PropertyValue, Rule, Target } from "../src/types.js";

export const DB = "42ede16f-b762-81ab-9b0c-cc91afbc962d";

export function record(overrides: Partial<FlatRecord> & { properties?: Record<string, PropertyValue> } = {}): FlatRecord {
  const lastEditedTime = overrides.lastEditedTime ?? "2026-01-02T00:00:00.000Z";
  const url = overrides.url ?? "https://www.notion.so/rec-1";
  return {
    id: overrides.id ?? "rec-1",
    databaseId: overrides.databaseId ?? DB,
    url,
    title: overrides.title ?? "Task",
    lastEditedTime,
    properties: {
      url,
      last_edited_time: lastEditedTime,
      ...overrides.properties,
    },
  };
}

export function ownerTarget(): Target {
  return { kind: "owner" };
}

export function botTarget(name = "Grok Bot", id = "a65551f8-71bb-4b6f-a215-917aac9dd86d"): Target {
  return { kind: "bot", name, id };
}

export function rule(overrides: Partial<Rule> & Pick<Rule, "id" | "kind">): Rule {
  return {
    source: "notion",
    database: DB,
    target: ownerTarget(),
    ...overrides,
  };
}

export function tempStore(): { store: Store; dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), "bridge-"));
  const store = Store.open(path.join(dir, "bridge.sqlite"));
  return {
    store,
    dir,
    cleanup: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

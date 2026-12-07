import { readFileSync } from "node:fs";
import path from "node:path";
import { normalizeId } from "../canonical.js";
import type { FlatRecord, PropertyValue } from "../types.js";
import type { SourceAdapter } from "./types.js";

interface FixtureFile {
  records: FlatRecord[];
}

/** In-memory source used by tests and `dry-run` against a fixture file. */
export class MemoryAdapter implements SourceAdapter {
  constructor(
    readonly id: string,
    private readonly records: FlatRecord[],
  ) {}

  async poll(resourceId: string, since: string | null): Promise<FlatRecord[]> {
    const databaseId = normalizeId(resourceId);
    const sinceMs = since === null ? null : Date.parse(since);
    return this.records.filter((record) => {
      if (normalizeId(record.databaseId) !== databaseId) return false;
      if (sinceMs === null || !Number.isFinite(sinceMs)) return true;
      return Date.parse(record.lastEditedTime) >= sinceMs;
    });
  }
}

export function loadFixtureAdapter(id: string, fixturePath: string, cwd: string): SourceAdapter {
  const absolute = path.resolve(cwd, fixturePath);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(absolute, "utf8"));
  } catch {
    throw new Error(`Cannot read mock fixture ${absolute}`);
  }
  const records = parseFixture(raw, absolute);
  return new MemoryAdapter(id, records);
}

function parseFixture(raw: unknown, filePath: string): FlatRecord[] {
  if (!raw || typeof raw !== "object" || !Array.isArray((raw as FixtureFile).records)) {
    throw new Error(`Mock fixture ${filePath} must be an object with a records array`);
  }
  return (raw as FixtureFile).records.map((record, index) => {
    if (!record || typeof record.id !== "string" || typeof record.databaseId !== "string") {
      throw new Error(`Mock fixture ${filePath} record ${index} needs id and databaseId`);
    }
    const properties: Record<string, PropertyValue> = {};
    for (const [key, value] of Object.entries(record.properties ?? {})) {
      if (isPropertyValue(value)) properties[key] = value;
    }
    return {
      id: normalizeId(record.id),
      databaseId: normalizeId(record.databaseId),
      url: typeof record.url === "string" ? record.url : "",
      title: typeof record.title === "string" ? record.title : "",
      lastEditedTime: typeof record.lastEditedTime === "string" ? record.lastEditedTime : "",
      properties,
    };
  });
}

function isPropertyValue(value: unknown): value is PropertyValue {
  if (value === null) return true;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return true;
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

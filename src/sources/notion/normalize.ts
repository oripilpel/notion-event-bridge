import { normalizeId } from "../../canonical.js";
import type { FlatRecord, PropertyValue } from "../../types.js";

interface RichText {
  plain_text?: string;
}

interface Named {
  name?: string;
}

interface NotionProperty {
  type?: string;
  title?: RichText[];
  rich_text?: RichText[];
  select?: Named | null;
  status?: Named | null;
  multi_select?: Named[];
  checkbox?: boolean;
  url?: string | null;
  number?: number | null;
  email?: string | null;
  phone_number?: string | null;
  date?: { start?: string | null } | null;
  people?: Array<{ id?: string }>;
  relation?: Array<{ id?: string }>;
  formula?: { type?: string; string?: string | null; number?: number | null; boolean?: boolean | null; date?: { start?: string | null } | null };
  rollup?: { type?: string; number?: number | null; date?: { start?: string | null } | null };
  unique_id?: { prefix?: string | null; number?: number | null };
  files?: Array<{ name?: string; external?: { url?: string }; file?: { url?: string } }>;
  created_by?: { id?: string };
  last_edited_by?: { id?: string };
}

export interface NotionPage {
  object?: string;
  id: string;
  url?: string;
  last_edited_time?: string;
  properties?: Record<string, NotionProperty>;
}

/**
 * Turn one Notion page from the 2022-06-28 databases query API into a flat record.
 * People and relations become sorted id lists. Select, status, and multi-select
 * become names. Unknown property types become null so a new column cannot crash a poll.
 */
export function normalizePage(page: NotionPage, databaseId: string): FlatRecord {
  const properties: Record<string, PropertyValue> = {};
  let title = "";
  for (const [name, property] of Object.entries(page.properties ?? {})) {
    const value = normalizeProperty(property);
    properties[name] = value;
    if (property?.type === "title" && typeof value === "string") title = value;
  }
  const url = page.url ?? "";
  const lastEditedTime = page.last_edited_time ?? "";
  properties.url = url;
  properties.last_edited_time = lastEditedTime;

  return {
    id: normalizeId(page.id),
    databaseId: normalizeId(databaseId),
    url,
    title,
    lastEditedTime,
    properties: sortKeys(properties),
  };
}

export function normalizeProperty(property: NotionProperty | undefined): PropertyValue {
  if (!property || typeof property.type !== "string") return null;
  switch (property.type) {
    case "title":
      return plainText(property.title);
    case "rich_text":
      return plainText(property.rich_text);
    case "select":
      return property.select?.name ?? null;
    case "status":
      return property.status?.name ?? null;
    case "multi_select":
      return sortStrings((property.multi_select ?? []).map((item) => item.name ?? "").filter((name) => name.length > 0));
    case "checkbox":
      return property.checkbox === true;
    case "url":
      return property.url ?? null;
    case "email":
      return property.email ?? null;
    case "phone_number":
      return property.phone_number ?? null;
    case "number":
      return typeof property.number === "number" ? property.number : null;
    case "date":
      return property.date?.start ?? null;
    case "people":
      return sortStrings(idsOf(property.people));
    case "relation":
      return sortStrings(idsOf(property.relation));
    case "formula":
      return unwrapTyped(property.formula);
    case "rollup":
      return unwrapTyped(property.rollup);
    case "unique_id": {
      const number = property.unique_id?.number;
      if (typeof number !== "number") return null;
      const prefix = property.unique_id?.prefix;
      return prefix ? `${prefix}-${number}` : String(number);
    }
    case "files":
      return sortStrings(
        (property.files ?? [])
          .map((file) => file.external?.url ?? file.file?.url ?? file.name ?? "")
          .filter((item) => item.length > 0),
      );
    case "created_by":
    case "last_edited_by": {
      const id = property.type === "created_by" ? property.created_by?.id : property.last_edited_by?.id;
      return id ? normalizeId(id) : null;
    }
    default:
      return null;
  }
}

function unwrapTyped(value: { type?: string; string?: string | null; number?: number | null; boolean?: boolean | null; date?: { start?: string | null } | null } | undefined): PropertyValue {
  if (!value?.type) return null;
  if (value.type === "string") return value.string ?? null;
  if (value.type === "number") return typeof value.number === "number" ? value.number : null;
  if (value.type === "boolean") return value.boolean === true;
  if (value.type === "date") return value.date?.start ?? null;
  return null;
}

function plainText(parts: RichText[] | undefined): string {
  return (parts ?? []).map((part) => part.plain_text ?? "").join("");
}

function idsOf(items: Array<{ id?: string }> | undefined): string[] {
  const ids: string[] = [];
  for (const item of items ?? []) {
    if (item.id) ids.push(normalizeId(item.id));
  }
  return ids;
}

function sortStrings(values: string[]): string[] {
  return [...values].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

function sortKeys(properties: Record<string, PropertyValue>): Record<string, PropertyValue> {
  const sorted: Record<string, PropertyValue> = {};
  for (const key of Object.keys(properties).sort()) {
    const value = properties[key];
    if (value !== undefined) sorted[key] = value;
  }
  return sorted;
}

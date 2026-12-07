import { eventId, isEmptyValue, valuesEqual } from "../canonical.js";
import { ROUTING_VERSION } from "../routing.js";
import type { BridgeEvent, Change, FlatRecord, PropertyValue, Rule, WhereCondition } from "../types.js";
import {
  shouldSkipYamlHandoffReadyRule,
  staffstepHandoffReadyEvents,
} from "./handoff.js";

/**
 * Match one record against the rules for its source and database.
 *
 * `created` fires only when the record was not in the snapshot.
 * `changed` fires only when it was, and the named property differs.
 * `transition` fires when the property arrives at `to`. A missing previous
 * value counts as empty, so a page that first appears already at `to` matches
 * when `from` is omitted. `where` is evaluated against the new property bag.
 */
export function matchRules(rules: readonly Rule[], previous: FlatRecord | null, current: FlatRecord): BridgeEvent[] {
  const events: BridgeEvent[] = [];
  const source = rules[0]?.source ?? "notion";
  for (const rule of rules) {
    if (rule.database !== current.databaseId) continue;
    if (shouldSkipYamlHandoffReadyRule(rule.id, current.databaseId)) continue;
    if (!matchesWhere(current.properties, rule.where)) continue;
    const change = changeFor(rule, previous, current);
    if (!change) continue;
    events.push(buildEvent(rule, current, change));
  }
  const handoffSource = rules.find((rule) => rule.database === current.databaseId)?.source ?? source;
  events.push(...staffstepHandoffReadyEvents(handoffSource, previous, current));
  return events;
}

export function buildEvent(
  rule: Pick<Rule, "id" | "source" | "target">,
  record: FlatRecord,
  change: Change,
  options?: { idempotencySuffix?: string; routing?: BridgeEvent["routing"] },
): BridgeEvent {
  const routingVersion = ROUTING_VERSION;
  const idempotencySuffix = options?.idempotencySuffix;
  const event: BridgeEvent = {
    id: eventId({
      source: rule.source,
      recordId: record.id,
      ruleId: rule.id,
      change,
      lastEditedTime: record.lastEditedTime,
      routingVersion,
      idempotencySuffix,
    }),
    ruleId: rule.id,
    source: rule.source,
    database: record.databaseId,
    recordId: record.id,
    recordUrl: record.url,
    title: record.title,
    change,
    record: record.properties,
    target: rule.target,
    occurredAt: record.lastEditedTime,
    routingVersion,
    ...(idempotencySuffix ? { idempotencySuffix } : {}),
    ...(options?.routing ? { routing: options.routing } : {}),
  };
  return event;
}

function changeFor(rule: Rule, previous: FlatRecord | null, current: FlatRecord): Change | null {
  if (rule.kind === "created") {
    if (previous) return null;
    return { property: null, from: null, to: null };
  }
  const property = rule.property;
  if (!property) return null;
  const next = readProp(current, property);
  const prev = readProp(previous, property);
  if (rule.kind === "changed") {
    if (!previous) return null;
    if (valuesEqual(prev, next)) return null;
    return { property, from: prev, to: next };
  }
  if (rule.to === undefined || !valuesEqual(next, rule.to)) return null;
  if (rule.from !== undefined) {
    if (!valuesEqual(prev, rule.from)) return null;
  } else if (valuesEqual(prev, next)) {
    return null;
  }
  return { property, from: prev, to: next };
}

function readProp(record: FlatRecord | null, property: string): PropertyValue | null {
  if (!record) return null;
  const value = record.properties[property];
  return value === undefined ? null : value;
}

function matchesWhere(properties: Record<string, PropertyValue>, where: WhereCondition[] | undefined): boolean {
  if (!where || where.length === 0) return true;
  return where.every((condition) => matchesCondition(properties, condition));
}

function matchesCondition(properties: Record<string, PropertyValue>, condition: WhereCondition): boolean {
  const value = properties[condition.property];
  const current = value === undefined ? null : value;
  if (condition.isEmpty === true) return isEmptyValue(current);
  if (condition.notEmpty === true) return !isEmptyValue(current);
  if (condition.equals !== undefined) return valuesEqual(current, condition.equals);
  if (condition.in !== undefined) return inList(current, condition.in);
  return false;
}

function inList(value: PropertyValue | null, candidates: PropertyValue[]): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => candidates.some((candidate) => valuesEqual(item, candidate)));
  }
  return candidates.some((candidate) => valuesEqual(value, candidate));
}

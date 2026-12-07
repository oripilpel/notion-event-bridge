import { buildEvent } from "../rules/engine.js";
import type { BridgeEvent, FlatRecord } from "../types.js";

export function eventFromOutboxPayload(payload: BridgeEvent): FlatRecord {
  const lastEditedTime = payload.occurredAt;
  return {
    id: payload.recordId,
    databaseId: payload.database,
    url: payload.recordUrl,
    title: payload.title,
    lastEditedTime,
    properties: payload.record,
  };
}

/** Clone a delivered event with a new idempotency suffix (replay --since). */
export function cloneEventForReplay(original: BridgeEvent, suffix: string): BridgeEvent {
  const record = eventFromOutboxPayload(original);
  return buildEvent(
    { id: original.ruleId, source: original.source, target: original.target },
    record,
    original.change,
    {
      idempotencySuffix: suffix,
      ...(original.routing ? { routing: original.routing } : {}),
    },
  );
}
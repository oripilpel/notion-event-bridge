/** Values the normalizer and the rules engine compare. Arrays are sorted lists of strings. */
export type PropertyValue = string | number | boolean | null | string[];

export interface FlatRecord {
  id: string;
  databaseId: string;
  url: string;
  title: string;
  /** ISO-8601 time from the source. Copied to the event as occurredAt. */
  lastEditedTime: string;
  /**
   * Flat property bag, including `last_edited_time` and `url`.
   * Keys are sorted so the same page always serializes the same way.
   */
  properties: Record<string, PropertyValue>;
}

export interface Change {
  property: string | null;
  from: PropertyValue | null;
  to: PropertyValue | null;
}

/** Target object from the rules file. Copied into the event unchanged. */
export interface Target {
  kind: string;
  [key: string]: unknown;
}

export interface WhereCondition {
  property: string;
  equals?: PropertyValue;
  in?: PropertyValue[];
  isEmpty?: true;
  notEmpty?: true;
}

export type RuleKind = "created" | "changed" | "transition";

export interface Rule {
  id: string;
  source: string;
  database: string;
  kind: RuleKind;
  property?: string;
  from?: PropertyValue;
  to?: PropertyValue;
  where?: WhereCondition[];
  target: Target;
}

export interface DatabaseConfig {
  id: string;
  name: string;
}

export interface SourceConfig {
  id: string;
  kind: "notion" | "mock";
  fixture?: string;
  databases: DatabaseConfig[];
}

export interface AppConfig {
  pollIntervalSeconds: number;
  maxDeliveryAttempts: number;
  /** Minimum milliseconds between successful webhook posts (global FIFO). */
  deliveryMinIntervalMs: number;
  stateDir: string;
  sources: SourceConfig[];
  rules: Rule[];
}

export interface EventRoutingMeta {
  unmappedOwner?: string;
}

export interface BridgeEvent {
  id: string;
  ruleId: string;
  source: string;
  database: string;
  recordId: string;
  recordUrl: string;
  title: string;
  change: Change;
  record: Record<string, PropertyValue>;
  target: Target;
  occurredAt: string;
  routingVersion: string;
  /** When set, distinguishes replays from the original delivery for idempotency. */
  idempotencySuffix?: string;
  routing?: EventRoutingMeta;
}

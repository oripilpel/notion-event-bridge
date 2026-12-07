import type { BridgeEnv } from "../env.js";
import type { TargetRegistry } from "../targets/registry.js";
import type { BridgeEvent, Target } from "../types.js";

export interface DeliveryDestination {
  url: string;
  secret: string;
  /** Registry key or "default". */
  targetKey: string;
}

export function targetRegistryKey(event: BridgeEvent): string {
  const target = event.target;
  if (target.kind === "owner") return "owner";
  if (target.kind === "bot" && typeof target.id === "string" && target.id.length > 0) {
    return target.id;
  }
  return "default";
}

export function resolveDestination(
  event: BridgeEvent,
  env: BridgeEnv,
  registry: TargetRegistry,
): DeliveryDestination | null {
  const key = targetRegistryKey(event);
  if (key !== "default") {
    const registered = registry.get(key);
    if (registered) {
      return { url: registered.url, secret: registered.secret, targetKey: key };
    }
  }
  if (!env.webhookUrl || !env.webhookSecret) return null;
  return { url: env.webhookUrl, secret: env.webhookSecret, targetKey: "default" };
}

export function destinationForTarget(target: Target, env: BridgeEnv, registry: TargetRegistry): DeliveryDestination | null {
  const fake: BridgeEvent = {
    id: "probe",
    ruleId: "probe",
    source: "probe",
    database: "probe",
    recordId: "probe",
    recordUrl: "",
    title: "",
    change: { property: null, from: null, to: null },
    record: {},
    target,
    occurredAt: new Date(0).toISOString(),
    routingVersion: "0.0.0",
  };
  return resolveDestination(fake, env, registry);
}
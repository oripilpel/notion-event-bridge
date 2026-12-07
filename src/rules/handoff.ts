import { normalizeId } from "../canonical.js";
import type { BridgeEvent, Change, FlatRecord, PropertyValue, Target } from "../types.js";
import { buildEvent } from "./engine.js";

export const STAFFSTEP_HANDOFFS_DATABASE = "42dde16f-b762-81d5-8e63-e003a8391f79";

/** Owner label → bot target. Names are matched case-insensitively; a leading "Staffstep " prefix is optional. */
export const STAFFSTEP_OWNER_BOTS: ReadonlyArray<{ names: string[]; target: Target }> = [
  {
    names: ["Staffstep Bass Transcriptions", "Bass Transcriptions"],
    target: {
      kind: "bot",
      name: "Staffstep Bass Transcriptions",
      id: "a4e90e90-8305-4d11-8775-b77b73b5839d",
    },
  },
  {
    names: ["Staffstep Music Research", "Music Research"],
    target: {
      kind: "bot",
      name: "Staffstep Music Research",
      id: "96c159f5-e320-4961-b470-c4791ffa7a55",
    },
  },
  {
    names: ["Staffstep Musician UX", "Musician UX"],
    target: {
      kind: "bot",
      name: "Staffstep Musician UX",
      id: "3d710d5e-fbf0-4935-b151-3fa37abdf0e4",
    },
  },
  {
    names: ["Staffstep Product and Lessons", "Product & Lessons", "Product and Lessons"],
    target: {
      kind: "bot",
      name: "Staffstep Product and Lessons",
      id: "be6588e8-5877-462b-8788-dd49cd21ffc5",
    },
  },
  {
    names: ["Staffstep Functional Review", "Functional Review"],
    target: {
      kind: "bot",
      name: "Staffstep Functional Review",
      id: "6828acb7-9fa9-4f74-a60a-9a8f5ca75b67",
    },
  },
  {
    names: ["Staffstep Release Review", "Release Review"],
    target: {
      kind: "bot",
      name: "Staffstep Release Review",
      id: "5dbffd36-f89f-49cf-b382-def1e2d253c9",
    },
  },
];

const MISSION_OWNER_RULES: ReadonlyArray<{ mission: string; ruleId: string; target: Target }> = [
  { mission: "Development", ruleId: "handoff-ready-development", target: { kind: "owner" } },
  { mission: "Orchestration", ruleId: "handoff-ready-orchestration", target: { kind: "owner" } },
];

const MISSION_BOT_RULES: ReadonlyArray<{ mission: string; ruleId: string; target: Target }> = [
  {
    mission: "Music Research",
    ruleId: "handoff-ready-music-research",
    target: { kind: "bot", name: "Music Research", id: "96c159f5-e320-4961-b470-c4791ffa7a55" },
  },
  {
    mission: "Musician UX",
    ruleId: "handoff-ready-musician-ux",
    target: { kind: "bot", name: "Musician UX", id: "3d710d5e-fbf0-4935-b151-3fa37abdf0e4" },
  },
  {
    mission: "Product & Lessons",
    ruleId: "handoff-ready-product-lessons",
    target: { kind: "bot", name: "Product & Lessons", id: "be6588e8-5877-462b-8788-dd49cd21ffc5" },
  },
  {
    mission: "Functional Review",
    ruleId: "handoff-ready-functional-review",
    target: { kind: "bot", name: "Functional Review", id: "6828acb7-9fa9-4f74-a60a-9a8f5ca75b67" },
  },
  {
    mission: "Release Review",
    ruleId: "handoff-ready-release-review",
    target: { kind: "bot", name: "Release Review", id: "5dbffd36-f89f-49cf-b382-def1e2d253c9" },
  },
];

export function normalizeStaffstepOwnerName(owner: string): string {
  const trimmed = owner.trim();
  const without = trimmed.replace(/^staffstep\s+/i, "");
  return without.trim().toLowerCase();
}

export function lookupStaffstepOwnerBot(owner: string): Target | null {
  const needle = normalizeStaffstepOwnerName(owner);
  for (const entry of STAFFSTEP_OWNER_BOTS) {
    for (const name of entry.names) {
      if (normalizeStaffstepOwnerName(name) === needle) return entry.target;
    }
  }
  return null;
}

function statusReadyChange(previous: FlatRecord | null, current: FlatRecord): Change | null {
  const property = "Status";
  const prev = readProp(previous, property);
  const next = readProp(current, property);
  if (next !== "Ready") return null;
  if (prev === "Ready") return null;
  return { property, from: prev, to: next };
}

function readProp(record: FlatRecord | null, property: string): PropertyValue | null {
  if (!record) return null;
  const value = record.properties[property];
  return value === undefined ? null : value;
}

/**
 * Status → Ready on Staffstep handoffs: owner-known bot wins; owner present but unknown →
 * handoff-owner-unmapped; mission routing only when Owner is empty.
 */
export function staffstepHandoffReadyEvents(
  source: string,
  previous: FlatRecord | null,
  current: FlatRecord,
): BridgeEvent[] {
  if (normalizeId(current.databaseId) !== STAFFSTEP_HANDOFFS_DATABASE) return [];
  const change = statusReadyChange(previous, current);
  if (!change) return [];

  const ownerRaw = readProp(current, "Owner");
  const ownerText = typeof ownerRaw === "string" ? ownerRaw.trim() : "";

  if (ownerText.length > 0) {
    const bot = lookupStaffstepOwnerBot(ownerText);
    if (bot) {
      return [
        buildEvent({ id: "handoff-ready-by-owner", source, target: bot }, current, change),
      ];
    }
    return [
      buildEvent(
        { id: "handoff-owner-unmapped", source, target: { kind: "owner" } },
        current,
        change,
        { routing: { unmappedOwner: ownerText } },
      ),
    ];
  }

  const mission = readProp(current, "Mission");
  if (typeof mission !== "string" || mission.length === 0) return [];

  for (const entry of [...MISSION_BOT_RULES, ...MISSION_OWNER_RULES]) {
    if (mission === entry.mission) {
      return [buildEvent({ id: entry.ruleId, source, target: entry.target }, current, change)];
    }
  }
  return [];
}

/** Drop YAML handoff-ready mission rules when code routing handles this transition. */
export function shouldSkipYamlHandoffReadyRule(ruleId: string, databaseId: string): boolean {
  if (normalizeId(databaseId) !== STAFFSTEP_HANDOFFS_DATABASE) return false;
  return ruleId.startsWith("handoff-ready-");
}
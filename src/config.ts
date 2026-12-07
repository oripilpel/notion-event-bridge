import { readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { assertSafeStateDir, normalizeId } from "./canonical.js";
import type {
  AppConfig,
  PropertyValue,
  Rule,
  SourceConfig,
  Target,
  WhereCondition,
} from "./types.js";

const propertyValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(z.string()),
]);

const whereSchema = z
  .object({
    property: z.string().min(1),
    equals: propertyValueSchema.optional(),
    in: z.array(propertyValueSchema).min(1).optional(),
    isEmpty: z.literal(true).optional(),
    notEmpty: z.literal(true).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const ops = [
      value.equals !== undefined,
      value.in !== undefined,
      value.isEmpty === true,
      value.notEmpty === true,
    ].filter(Boolean).length;
    if (ops !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "condition needs exactly one of equals, in, isEmpty, notEmpty",
      });
    }
  });

const targetSchema = z
  .object({
    kind: z.string().min(1),
  })
  .passthrough()
  .superRefine((value, ctx) => {
    if (value.kind === "bot") {
      if (typeof value.name !== "string" || value.name.length === 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["name"], message: "bot target requires name" });
      }
      if (typeof value.id !== "string" || value.id.length === 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["id"], message: "bot target requires id" });
      }
    }
  });

const ruleSchema = z
  .object({
    id: z.string().min(1),
    source: z.string().min(1),
    database: z.string().min(1),
    kind: z.enum(["created", "changed", "transition"]),
    property: z.string().min(1).optional(),
    from: propertyValueSchema.optional(),
    to: propertyValueSchema.optional(),
    where: z.array(whereSchema).optional(),
    target: targetSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.kind === "created") {
      if (value.property !== undefined || value.from !== undefined || value.to !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "created rules do not take property, from, or to",
        });
      }
    }
    if (value.kind === "changed") {
      if (value.property === undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["property"], message: "changed rules require property" });
      }
      if (value.from !== undefined || value.to !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "changed rules do not take from or to",
        });
      }
    }
    if (value.kind === "transition") {
      if (value.property === undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["property"], message: "transition rules require property" });
      }
      if (value.to === undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["to"], message: "transition rules require to" });
      }
    }
  });

const sourceSchema = z
  .object({
    id: z.string().min(1),
    kind: z.enum(["notion", "mock"]).default("notion"),
    fixture: z.string().min(1).optional(),
    databases: z
      .array(
        z
          .object({
            id: z.string().min(1),
            name: z.string().min(1),
          })
          .strict(),
      )
      .min(1),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.kind === "mock" && value.fixture === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["fixture"], message: "mock sources require fixture" });
    }
  });

const fileSchema = z
  .object({
    pollIntervalSeconds: z.number().positive().default(60),
    maxDeliveryAttempts: z.number().int().positive().default(8),
    deliveryMinIntervalMs: z.number().int().nonnegative().default(20_000),
    stateDir: z.string().min(1).default("./state"),
    sources: z.array(sourceSchema).min(1),
    rules: z.array(ruleSchema),
  })
  .strict();

export function loadConfig(filePath: string): AppConfig {
  const absolute = path.resolve(filePath);
  let text: string;
  try {
    text = readFileSync(absolute, "utf8");
  } catch {
    throw new Error(`Cannot read config file ${absolute}`);
  }

  let raw: unknown;
  try {
    raw = absolute.endsWith(".json") ? JSON.parse(text) : parseYaml(text);
  } catch (err) {
    const message = err instanceof Error ? err.message : "parse error";
    throw new Error(`Config file is not valid: ${message}`);
  }

  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid config:\n${details}`);
  }

  assertSafeStateDir(parsed.data.stateDir);

  const sources: SourceConfig[] = parsed.data.sources.map((source) => ({
    id: source.id,
    kind: source.kind,
    ...(source.fixture !== undefined ? { fixture: source.fixture } : {}),
    databases: source.databases.map((database) => ({
      id: normalizeId(database.id),
      name: database.name,
    })),
  }));

  const sourceIds = new Set<string>();
  for (const source of sources) {
    if (sourceIds.has(source.id)) throw new Error(`Duplicate source id "${source.id}"`);
    sourceIds.add(source.id);
    const databaseIds = new Set<string>();
    for (const database of source.databases) {
      if (databaseIds.has(database.id)) {
        throw new Error(`Duplicate database "${database.id}" on source "${source.id}"`);
      }
      databaseIds.add(database.id);
    }
  }

  const rawRules = Array.isArray((raw as { rules?: unknown }).rules)
    ? ((raw as { rules: unknown[] }).rules)
    : [];

  const rules: Rule[] = parsed.data.rules.map((rule, index) => {
    const source = sources.find((item) => item.id === rule.source);
    if (!source) throw new Error(`Rule "${rule.id}" references unknown source "${rule.source}"`);
    const database = normalizeId(rule.database);
    if (!source.databases.some((item) => item.id === database)) {
      throw new Error(`Rule "${rule.id}" references unknown database "${rule.database}"`);
    }
    const originalTarget = (rawRules[index] as { target?: unknown } | undefined)?.target;
    return {
      id: rule.id,
      source: rule.source,
      database,
      kind: rule.kind,
      ...(rule.property !== undefined ? { property: rule.property } : {}),
      ...(rule.from !== undefined ? { from: rule.from as PropertyValue } : {}),
      ...(rule.to !== undefined ? { to: rule.to as PropertyValue } : {}),
      ...(rule.where !== undefined ? { where: rule.where.map(toWhere) } : {}),
      target: (originalTarget ?? rule.target) as Target,
    };
  });

  const ruleIds = new Set<string>();
  for (const rule of rules) {
    if (ruleIds.has(rule.id)) throw new Error(`Duplicate rule id "${rule.id}"`);
    ruleIds.add(rule.id);
  }

  return {
    pollIntervalSeconds: parsed.data.pollIntervalSeconds,
    maxDeliveryAttempts: parsed.data.maxDeliveryAttempts,
    deliveryMinIntervalMs: parsed.data.deliveryMinIntervalMs,
    stateDir: parsed.data.stateDir,
    sources,
    rules,
  };
}

export function applyEnvOverrides(config: AppConfig, env: NodeJS.ProcessEnv): AppConfig {
  const interval = env.DELIVERY_MIN_INTERVAL_MS?.trim();
  if (interval !== undefined && interval.length > 0) {
    const ms = Number(interval);
    if (!Number.isFinite(ms) || ms < 0) {
      throw new Error("DELIVERY_MIN_INTERVAL_MS must be a non-negative number");
    }
    return { ...config, deliveryMinIntervalMs: ms };
  }
  return config;
}

function toWhere(value: z.infer<typeof whereSchema>): WhereCondition {
  const condition: WhereCondition = { property: value.property };
  if (value.equals !== undefined) condition.equals = value.equals as PropertyValue;
  if (value.in !== undefined) condition.in = value.in as PropertyValue[];
  if (value.isEmpty === true) condition.isEmpty = true;
  if (value.notEmpty === true) condition.notEmpty = true;
  return condition;
}

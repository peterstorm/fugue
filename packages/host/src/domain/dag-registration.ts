/**
 * DagRegistration — the contract DAG authors export from dag.ts: a DagDef plus
 * its input schema, optional route (default `/dags/${dag.id}/run`), config and
 * meta. The host validates each dynamically imported export with
 * DagRegistrationSchema before registering it.
 */

import type { DagDef } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { ok, err, dagId as makeDagId, tryDagId } from "@fuguejs/framework";
import type { DagId } from "@fuguejs/framework";
import { z } from "zod";
import type { HostError } from "./host-error.js";
import type { FugueYaml } from "./config.js";
import type { LlmBudgetDeclaration } from "./llm-budget.js";
import { LlmBudgetDeclarationSchema, carryLlmBudget } from "./llm-budget.js";

/**
 * Registration defaults (FR-013). The effective timeout is decided in
 * dag-factory, which falls an omitted per-DAG timeout back to the host default
 * and clamps it to the host maximum.
 */
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_CONCURRENT = 10;

// FR-010, FR-011, FR-012
export interface DagRegistrationConfig extends LlmBudgetDeclaration {
  readonly timeoutMs?: number;
  readonly maxConcurrent?: number;
  /** Falls back to host DEFAULT_CACHE_TTL_MS. (FR-041) */
  readonly cacheTtlMs?: number;
  /** Falls back to host DEFAULT_CHECKPOINT_TTL_MS. (FR-041) */
  readonly checkpointTtlMs?: number;
  /**
   * Each subfield falls back independently to the host config (merged in
   * run-dag.ts); `windowMs` is host-only. fugue.yaml cannot set this.
   */
  readonly circuitBreaker?: {
    readonly failureThreshold?: number;
    readonly resetTimeoutMs?: number;
  };
}

export interface DagRegistrationMeta {
  readonly description?: string;
  readonly version?: string;
}

export interface DagRegistration {
  readonly dag: DagDef;
  readonly inputSchema: z.ZodType<unknown>;
  readonly route?: string | undefined;
  readonly config?: DagRegistrationConfig | undefined;
  readonly meta?: DagRegistrationMeta;
}

export interface ResolvedDagRegistration {
  readonly dag: DagDef;
  readonly inputSchema: z.ZodType<unknown>;
  readonly route: string;
  readonly config: LlmBudgetDeclaration & {
    readonly timeoutMs: number;
    readonly maxConcurrent: number;
    /** Carried as declared: dag-factory applies the host TTL fallback, having HostConfig. */
    readonly cacheTtlMs?: number;
    readonly checkpointTtlMs?: number;
    readonly circuitBreaker?: {
      readonly failureThreshold?: number;
      readonly resetTimeoutMs?: number;
    };
  };
  readonly meta: {
    readonly description: string;
    readonly version: string;
  };
}

/**
 * Merge a sibling fugue.yaml over a dag.ts DagRegistration: every field the
 * yaml (the ops layer) specifies wins. `team`/`owner`/`env` are threaded by the
 * loader separately; `circuitBreaker` is not mergeable from fugue.yaml.
 */
export const applyFugueYaml = (registration: DagRegistration, yaml: FugueYaml): DagRegistration => {
  const config: DagRegistrationConfig = {
    ...registration.config,
    ...(yaml.timeoutMs !== undefined ? { timeoutMs: yaml.timeoutMs } : {}),
    ...(yaml.maxConcurrent !== undefined ? { maxConcurrent: yaml.maxConcurrent } : {}),
    ...(yaml.cacheTtlMs !== undefined ? { cacheTtlMs: yaml.cacheTtlMs } : {}),
    ...(yaml.checkpointTtlMs !== undefined ? { checkpointTtlMs: yaml.checkpointTtlMs } : {}),
    ...carryLlmBudget(yaml),
  };
  return {
    ...registration,
    route: yaml.route ?? registration.route,
    config,
  };
};

/** Fail-closed env policy: the `required` names absent or empty in `env`. */
export const missingEnvVars = (
  required: readonly string[],
  env: Record<string, string | undefined>,
): string[] => required.filter((name) => env[name] === undefined || env[name] === "");

/** Fill the optional fields with defaults (FR-013). */
export const resolveDefaults = (reg: DagRegistration): ResolvedDagRegistration => ({
  dag: reg.dag,
  inputSchema: reg.inputSchema,
  route: reg.route ?? `/dags/${reg.dag.id}/run`,
  config: {
    timeoutMs: reg.config?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxConcurrent: reg.config?.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
    ...(reg.config?.cacheTtlMs !== undefined ? { cacheTtlMs: reg.config.cacheTtlMs } : {}),
    ...(reg.config?.checkpointTtlMs !== undefined ? { checkpointTtlMs: reg.config.checkpointTtlMs } : {}),
    ...carryLlmBudget(reg.config ?? {}),
    ...(reg.config?.circuitBreaker !== undefined ? { circuitBreaker: reg.config.circuitBreaker } : {}),
  },
  meta: {
    description: reg.meta?.description ?? "",
    version: reg.meta?.version ?? "0.0.0",
  },
});

/**
 * Runtime schema for a dynamically imported DagRegistration. DagDef and
 * inputSchema are checked structurally (the DagDef brand is compile-time only),
 * and `dag.id` is refined through tryDagId so the `as DagRegistration` cast in
 * validateDagRegistration is earned: a colon-bearing id (Redis namespace
 * escape) is rejected here.
 */
export const DagRegistrationSchema = z
  .object({
    dag: z.custom<DagDef>(
      (v): v is DagDef =>
        v != null &&
        typeof v === "object" &&
        "id" in v &&
        typeof (v as Record<string, unknown>).id === "string" &&
        "nodes" in v &&
        Array.isArray((v as Record<string, unknown>).nodes) &&
        "edges" in v &&
        Array.isArray((v as Record<string, unknown>).edges),
      { message: "dag must be a valid DagDef with id (string), nodes (array), and edges (array)" },
    ),
    inputSchema: z.custom<z.ZodType<unknown>>(
      (v): v is z.ZodType<unknown> =>
        v != null &&
        typeof v === "object" &&
        "parse" in v &&
        typeof (v as Record<string, unknown>).parse === "function",
      { message: "inputSchema must be a Zod schema (object with .parse method)" },
    ),
    route: z.string().optional(),
    config: LlmBudgetDeclarationSchema
      .extend({
        timeoutMs: z.number().positive().optional(),
        maxConcurrent: z.number().int().positive().optional(),
        cacheTtlMs: z.number().positive().optional(),
        checkpointTtlMs: z.number().positive().optional(),
        circuitBreaker: z
          .object({
            failureThreshold: z.number().int().positive().optional(),
            resetTimeoutMs: z.number().int().positive().optional(),
          })
          .optional(),
      })
      .optional(),
    meta: z
      .object({
        description: z.string().optional(),
        version: z.string().optional(),
      })
      .optional(),
  })
  .superRefine((reg, ctx) => {
    const id = (reg.dag as { id?: unknown }).id;
    if (typeof id === "string") {
      const parsed = tryDagId(id);
      if (!parsed.ok) {
        ctx.addIssue({ code: "custom", path: ["dag", "id"], message: parsed.error });
      }
    }
  });

/** Validate a module loader's dynamically imported export against the contract. */
export const validateDagRegistration = (
  value: unknown,
): Result<DagRegistration, HostError> => {
  const result = DagRegistrationSchema.safeParse(value);
  if (!result.success) {
    const reason = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    return err({
      kind: "dag-validation-failed",
      dagId: extractDagId(value),
      reason,
      message: `DagRegistration validation failed: ${reason}`,
    });
  }
  return ok(result.data as DagRegistration);
};

/** The export's `dag.id` when it is a valid DagId, else `unknown`. */
const extractDagId = (value: unknown): DagId => {
  if (value != null && typeof value === "object" && "dag" in value) {
    const dag = (value as Record<string, unknown>).dag;
    if (dag != null && typeof dag === "object" && "id" in dag) {
      const id = (dag as Record<string, unknown>).id;
      if (typeof id === "string") {
        const parsed = tryDagId(id);
        if (parsed.ok) return parsed.value;
      }
    }
  }
  return makeDagId("unknown");
};

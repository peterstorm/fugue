/**
 * Immutable Registry — the current set of loaded DAGs. A registry is never
 * mutated: each sync builds a new one through the pure builders below.
 *
 * @satisfies FR-004 — Only validated DAGs appear in the registry
 * @satisfies FR-007 — Each DAG version identified by git commit SHA
 * @satisfies NFR-010 — Failing DAG import cannot corrupt existing registry
 */

import type { DagId, DagDef, GitSha } from "@fuguejs/framework";
import type { z } from "zod";
import type { Team } from "./auth.js";
import type { LlmBudgetDeclaration } from "./llm-budget.js";

/**
 * Per-DAG configuration, resolved against host defaults in dag-factory.
 * `circuitBreaker` is a partial override, present only when the DAG declares
 * one; run-dag merges it over the host-level CIRCUIT_BREAKER_* config.
 */
export interface ResolvedDagConfig extends LlmBudgetDeclaration {
  readonly timeout: number;
  readonly maxConcurrency: number;
  readonly cacheTtlMs: number;
  readonly checkpointTtlMs: number;
  readonly circuitBreaker?: {
    readonly failureThreshold?: number;
    readonly resetTimeoutMs?: number;
  };
}

export type DagStatus =
  | { readonly kind: "healthy" }
  | { readonly kind: "disabled"; readonly reason: string };

export interface RegisteredDag {
  readonly id: DagId;
  readonly team: Team;
  readonly route: string;
  readonly dag: DagDef;
  readonly inputSchema: z.ZodType;
  readonly config: ResolvedDagConfig;
  readonly meta: { readonly description: string; readonly version: string; readonly owner?: string };
  readonly loadedAt: number;
  readonly sha: GitSha;
  readonly status: DagStatus;
  /** Absolute filesystem path of the dag.ts module that was imported. */
  readonly modulePath: string;
  /** Prompt templates keyed by name, from the sibling prompts/ dir. */
  readonly prompts: ReadonlyMap<string, string>;
}

/** `sha` is `null` only for the pre-boot empty registry ("never synced"). */
export interface Registry {
  readonly dags: ReadonlyMap<DagId, RegisteredDag>;
  readonly loadedAt: number;
  readonly sha: GitSha | null;
}

export const emptyRegistry = (): Registry => Object.freeze({
  dags: new Map() as ReadonlyMap<DagId, RegisteredDag>,
  loadedAt: 0,
  sha: null,
});

/** A new registry with `dag` added, replacing any with the same id. */
export const withDag = (r: Registry, dag: RegisteredDag): Registry => {
  const newDags = new Map(r.dags);
  newDags.set(dag.id, dag);
  return Object.freeze({
    dags: newDags as ReadonlyMap<DagId, RegisteredDag>,
    loadedAt: r.loadedAt,
    sha: r.sha,
  });
};

/** A new registry without `id` (a structurally identical copy if absent). */
export const withoutDag = (r: Registry, id: DagId): Registry => {
  const newDags = new Map(r.dags);
  newDags.delete(id);
  return Object.freeze({
    dags: newDags as ReadonlyMap<DagId, RegisteredDag>,
    loadedAt: r.loadedAt,
    sha: r.sha,
  });
};

/**
 * An immutable registry snapshot of validated DAGs. Only the outer object is
 * frozen; the Map is protected by its ReadonlyMap type alone.
 */
export const freeze = (dags: readonly RegisteredDag[], sha: GitSha, now: number): Registry =>
  Object.freeze({
    dags: new Map(dags.map((dag) => [dag.id, dag])) as ReadonlyMap<DagId, RegisteredDag>,
    loadedAt: now,
    sha,
  });

export const lookupDag = (r: Registry, id: DagId): RegisteredDag | undefined =>
  r.dags.get(id);

export const healthyCount = (r: Registry): number =>
  [...r.dags.values()].filter((dag) => dag.status.kind === "healthy").length;

export const isEmpty = (r: Registry): boolean => r.dags.size === 0;

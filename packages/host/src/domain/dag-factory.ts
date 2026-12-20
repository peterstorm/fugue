/** DAG Factory — pure builders converting ModuleLoader's LoadResult into the Registry's RegisteredDag. */

import type { RegisteredDag } from "./registry.js";
import { canonicalTeam } from "./auth.js";
import type { LoadResult } from "../ports.js";
import type { GitSha } from "@fuguejs/framework";
import { resolveDefaults } from "./dag-registration.js";
import { carryLlmBudget } from "./llm-budget.js";

/**
 * Host-level defaults from HostConfig: per-DAG timeouts are clamped against the
 * host maximum and unset values fall back to these.
 */
export interface HostTimeoutDefaults {
  readonly defaultTimeoutMs: number;
  readonly maxTimeoutMs: number;
  readonly defaultMaxConcurrent: number;
  /** (FR-040) */
  readonly defaultCacheTtlMs: number;
  /** (FR-040) */
  readonly defaultCheckpointTtlMs: number;
}

/** Fallback when no HostConfig is available (e.g. tests); mirrors HostConfigSchema's defaults. */
export const DEFAULT_HOST_TIMEOUT_DEFAULTS: HostTimeoutDefaults = {
  defaultTimeoutMs: 60_000,
  maxTimeoutMs: 120_000,
  defaultMaxConcurrent: 10,
  defaultCacheTtlMs: 300_000,
  defaultCheckpointTtlMs: 86_400_000,
};

/**
 * The team from a `dags/{team}/.../{name}/dag.ts` module path: the first folder
 * under the first exact "dags" segment (intermediate folders are intra-team
 * grouping). Requiring the `{team}/{name}/{file}` tail stops a stray leaf named
 * "dags" from misattributing a team. Returns "unknown" otherwise: team drives
 * authorization isolation, so a wrong-but-plausible team must not slip through.
 * A fugue.yaml `team` field overrides this.
 */
export const extractTeam = (modulePath: string): string => {
  const parts = modulePath.split("/");
  const dagsIdx = parts.indexOf("dags");
  if (dagsIdx >= 0 && dagsIdx + 3 < parts.length) {
    const team = parts[dagsIdx + 1];
    if (team.length > 0) return team;
  }
  return "unknown";
};

/** A healthy RegisteredDag from a LoadResult, with host defaults applied and the timeout clamped to the host maximum. */
export const loadResultToRegisteredDag = (
  result: LoadResult,
  sha: GitSha,
  now: number,
  hostDefaults: HostTimeoutDefaults = DEFAULT_HOST_TIMEOUT_DEFAULTS,
): RegisteredDag => {
  const resolved = resolveDefaults(result.registration);
  // The DAG-ownership team boundary: canonicalised so `canAccessDag` `===`-matches
  // the registered team — a fugue.yaml `team: Foo` must not mismatch tenant foo.
  const team = canonicalTeam(result.team && result.team.length > 0 ? result.team : extractTeam(result.modulePath));
  const regConfig = result.registration.config;

  const effectiveTimeout = Math.min(
    regConfig?.timeoutMs ?? hostDefaults.defaultTimeoutMs,
    hostDefaults.maxTimeoutMs,
  );
  const effectiveConcurrency = regConfig?.maxConcurrent ?? hostDefaults.defaultMaxConcurrent;

  // TTLs fall back to host defaults so every entry carries an expiry (FR-040/FR-041).
  const cacheTtlMs = regConfig?.cacheTtlMs ?? hostDefaults.defaultCacheTtlMs;
  const checkpointTtlMs = regConfig?.checkpointTtlMs ?? hostDefaults.defaultCheckpointTtlMs;

  return {
    id: result.id,
    team,
    route: resolved.route,
    dag: resolved.dag,
    inputSchema: resolved.inputSchema,
    config: {
      timeout: effectiveTimeout,
      maxConcurrency: effectiveConcurrency,
      cacheTtlMs,
      checkpointTtlMs,
      // Per-run LLM budget (FR-101): no host default; absent means no enforcement (FR-106).
      ...carryLlmBudget(regConfig ?? {}),
      // A partial override run-dag merges over the host CIRCUIT_BREAKER_* config.
      ...(regConfig?.circuitBreaker !== undefined
        ? { circuitBreaker: regConfig.circuitBreaker }
        : {}),
    },
    meta: {
      description: resolved.meta.description,
      version: resolved.meta.version,
      ...(result.owner !== undefined ? { owner: result.owner } : {}),
    },
    loadedAt: now,
    sha,
    status: { kind: "healthy" },
    modulePath: result.modulePath,
    prompts: result.prompts,
  };
};

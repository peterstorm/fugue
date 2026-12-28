/**
 * The lifecycle manager's functional core: pure decisions (spawn clearance,
 * drain deadline, crash budget, durable record, re-adoption, stop plan, spawn
 * env). `worker-lifecycle-manager.ts` performs the I/O they describe.
 */

import { match, P } from "ts-pattern";
import type { WorkerState, ProcessState } from "./worker-lifecycle.js";
import { adoptLive, adoptDraining, holdsProcess } from "./worker-lifecycle.js";
import type { WorkerRecord } from "./worker-registry-redis.js";
import { initialRestartBudget, decideSupervisorRestart } from "./thin-init.js";
import type { RestartBudget } from "./thin-init.js";
import { WORKER_REDIS_ACL_USERNAME_ENV, WORKER_REDIS_ACL_PASSWORD_ENV } from "../secrets/redis-acl.js";
import type { EntraClientId } from "../../domain/run-authority-contract.js";
import type { AppliedAclCredential } from "../secrets/redis-acl-provisioner.js";

/** A process-holding phase: the worker still runs and still owns the tenant's socket. */
export type ProcessPhase = ProcessState["phase"];

export type SpawnClearance =
  | { readonly kind: "clear" }
  | { readonly kind: "blocked"; readonly by: ProcessPhase };

const CLEAR: SpawnClearance = { kind: "clear" };

/**
 * A tenant has one socket (multi-tenant spec FR-004) and one table entry, so a
 * worker may be spawned only when the entry holds no process. Superseding a
 * draining entry would drop its process from the table: slot uncounted (FR-033),
 * exit unobserved.
 */
export const spawnClearance = (current: WorkerState | undefined): SpawnClearance =>
  current !== undefined && holdsProcess(current) ? { kind: "blocked", by: current.phase } : CLEAR;

/**
 * A worker still draining past `killAfterMs` ignored or never received its
 * SIGTERM; it blocks its tenant's replacement, so the manager hard-stops it.
 */
export const drainOverdue = (
  state: Extract<WorkerState, { readonly phase: "draining" }>,
  killAfterMs: number,
  now: number,
): boolean => now - state.drainStartedAt >= killAfterMs;

export interface RestartPolicy {
  readonly maxRestartsPerWindow: number;
  readonly restartWindowMs: number;
}

export type CrashRestartDecision = ReturnType<typeof decideSupervisorRestart>;

/**
 * `give-up` returns the budget unchanged, so an exhausted tenant stays exhausted
 * until the window slides: the budget is never reset on `live`.
 */
export const decideCrashRestart = (
  prior: RestartBudget | undefined,
  policy: RestartPolicy,
  now: number,
): CrashRestartDecision =>
  decideSupervisorRestart(prior ?? initialRestartBudget(policy.maxRestartsPerWindow, policy.restartWindowMs, now), now);

/**
 * `undefined` for a phase with no process. A draining record stores its drain
 * start as `startedAt`; `adoptedState` reads it back as such.
 */
export const workerRecordOf = (state: WorkerState): WorkerRecord | undefined =>
  match(state)
    .with({ phase: "live" }, (s): WorkerRecord => ({
      tenant: s.tenant, pid: s.pid, udsPath: s.udsPath, startedAt: s.startedAt, health: "live", eagerPin: s.eagerPin,
    }))
    .with({ phase: "draining" }, (s): WorkerRecord => ({
      tenant: s.tenant, pid: s.pid, udsPath: s.udsPath, startedAt: s.drainStartedAt, health: "draining", eagerPin: s.eagerPin,
    }))
    .with({ phase: P.union("spawning", "crashed", "evicted") }, () => undefined)
    .exhaustive();

/**
 * The phase is the record's own health: a worker persisted as draining must never
 * become routable again (multi-tenant spec FR-017).
 *
 * C3 / AD-7: `registryEagerPin` is authoritative (`undefined` when the tenant has
 * no active config); the record's value is only the fallback, never a default of
 * false. `now` seeds a live adoption's idle clock.
 */
export const adoptedState = (record: WorkerRecord, registryEagerPin: boolean | undefined, now: number): WorkerState => {
  const { tenant, pid, udsPath, startedAt } = record;
  const eagerPin = registryEagerPin ?? record.eagerPin;
  return match(record.health)
    .with("draining", () => adoptDraining(tenant, eagerPin, pid, udsPath, startedAt))
    .with("live", () => adoptLive(tenant, eagerPin, pid, udsPath, startedAt, now))
    .exhaustive();
};

export type WorkerSignal = "SIGTERM" | "SIGKILL";

/**
 * How loudly a failed signal is reported (a dead pid is not a failure).
 * `orphan-risk` (error): the slot is released and a registry record may have
 * existed, so a surviving process would hold the tenant's socket while the
 * live-worker count (multi-tenant spec FR-033) excludes it. `best-effort`
 * (warning): no record was ever written, a later signal still follows, or the
 * entry still holds its slot (the drain SIGTERM).
 */
export type SignalFailureSeverity = "best-effort" | "orphan-risk";

export interface SignalStep {
  readonly sig: WorkerSignal;
  readonly onFailure: SignalFailureSeverity;
}

/** `hard-stop`: evict, idle-evict or an overdue drain; entry and record are already gone. */
export type StopReason = "drain" | "abort-unannounced-spawn" | "abort-announced-spawn" | "hard-stop";

const POLITE: SignalStep = { sig: "SIGTERM", onFailure: "best-effort" };
const KILL_UNANNOUNCED: SignalStep = { sig: "SIGKILL", onFailure: "best-effort" };
const KILL_RECLAIMED: SignalStep = { sig: "SIGKILL", onFailure: "orphan-risk" };

export const stopPlan = (reason: StopReason): readonly SignalStep[] =>
  match(reason)
    .with("drain", () => [POLITE])
    .with("abort-unannounced-spawn", () => [KILL_UNANNOUNCED])
    .with("abort-announced-spawn", () => [KILL_RECLAIMED])
    .with("hard-stop", () => [POLITE, KILL_RECLAIMED])
    .exhaustive();

/** The `TenantSpawnConfig` fields that become worker env, overriding any pod-wide value. */
export interface SpawnEnvSources {
  /** → `DAGS_LOCAL_PATH`: the at-rest DAG-isolation boundary (ADR-0061). Unset only off the registry path. */
  readonly dagsRoot?: string;
  /** `admission.maxQueuedRuns` → `FUGUE_MAX_QUEUED_RUNS`, enforced at `startRun` (ADR-0074). */
  readonly maxQueuedRuns?: number;
  /** → `FUGUE_TEAMS_BOT_APP_ID`: the bot the supervisor forwards clicks for (ADR-0132). */
  readonly teamsBotAppId?: EntraClientId | undefined;
  /**
   * Per-tenant overrides, laid under every platform binding so none can be
   * replaced. Platform-wide config is inherited, not carried here. No override is
   * sourced today.
   */
  readonly extraEnv?: Readonly<Record<string, string>>;
}

export const MAX_QUEUED_RUNS_ENV = "FUGUE_MAX_QUEUED_RUNS";
export const TEAMS_BOT_APP_ID_ENV = "FUGUE_TEAMS_BOT_APP_ID";
export const DAGS_LOCAL_PATH_ENV = "DAGS_LOCAL_PATH";

/**
 * Precedence: `extraEnv` < the ACL credential (ADR-0067), HITL ceiling, Teams bot
 * and DAG root. `undefined` when no source applies; with only an `extraEnv`, that same
 * record is returned.
 */
export const composeSpawnEnv = (
  sources: SpawnEnvSources,
  aclCredential: AppliedAclCredential | undefined,
): Readonly<Record<string, string>> | undefined => {
  const platform: Readonly<Record<string, string>> = {
    ...(aclCredential !== undefined
      ? {
          [WORKER_REDIS_ACL_USERNAME_ENV]: aclCredential.username,
          [WORKER_REDIS_ACL_PASSWORD_ENV]: aclCredential.password,
        }
      : {}),
    ...(sources.maxQueuedRuns !== undefined ? { [MAX_QUEUED_RUNS_ENV]: String(sources.maxQueuedRuns) } : {}),
    ...(sources.teamsBotAppId !== undefined ? { [TEAMS_BOT_APP_ID_ENV]: sources.teamsBotAppId } : {}),
    ...(sources.dagsRoot !== undefined ? { [DAGS_LOCAL_PATH_ENV]: sources.dagsRoot } : {}),
  };
  if (Object.keys(platform).length === 0) return sources.extraEnv;
  return { ...sources.extraEnv, ...platform };
};

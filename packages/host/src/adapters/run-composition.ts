/**
 * The per-run factories for the host's two run paths, the synchronous route
 * and the durable HITL engine, kept out of host.ts so they compose without
 * booting a host (host.ts imports them, never the reverse).
 *
 * INV-6: neither executor builds a minting handle; the run-authority lifecycle
 * builds one per bracket inside its `AuthorizedRun`. An unbrokered run carries
 * none, so every node runs on its static clients.
 * INV-4: custody is established, re-established and ended only through the
 * lifecycle; nothing here releases it.
 */

import { runDag } from "@fuguejs/framework";
import type {
  DagDef,
  DagId,
  FanConcurrencyCap,
  FrameworkError,
  NodeContext,
  QueueBackend,
  Result,
  RunId,
  RunOptions,
  ScopedLlmMeter,
} from "@fuguejs/framework";
import type { HostConfig } from "../domain/config.js";
import type { RunContinuityWiring } from "../domain/delegated-custody-contract.js";
import { durationOfSeconds } from "../domain/duration.js";
import type { HostState } from "../domain/host-state.js";
import { getRegistry } from "../domain/host-state.js";
import type { RegisteredDag } from "../domain/registry.js";
import { lookupDag } from "../domain/registry.js";
import type { AuthorizedRun } from "../domain/run-authority-contract.js";
import type { ConcurrencyState } from "../domain/concurrency.js";
import type { CircuitConfig, CircuitPort } from "../domain/circuit-guard.js";
import { effectiveCircuitConfig } from "../domain/circuit-guard.js";
import type { NodeContextForDag } from "../domain/run-context.js";
import type { TenantId } from "../domain/tenant.js";
import { createRedisDecisionStore } from "../hitl/adapters/decision-store.js";
import { createRunExecutor } from "../hitl/adapters/run-executor.js";
import { createRunQueue } from "../hitl/adapters/run-queue.js";
import { createRedisRunStore } from "../hitl/adapters/run-store.js";
import { createRunLeaseAuthority } from "../hitl/ports.js";
import type { HumanReviewNotifierPort, RunExecutorPort } from "../hitl/ports.js";
import { runRetentionSecOf } from "../hitl/review-window.js";
import { createHitlRunService } from "../hitl/service.js";
import type { HitlRunService } from "../hitl/service.js";
import type { LogPort, SharedInfra } from "../ports.js";
import { createNodeContextForDag } from "./node-context-factory.js";
import { requireHitlRedisPort } from "./redis-connectivity.js";
import { mintingAuthorityOf } from "./run-authority-lifecycle.js";

/**
 * Structurally `RunDagDeps["createContext"]`, spelled here because adapters
 * never import the HTTP shell; host.ts assigns it there, so drift fails to compile.
 */
type CreateRunContext = (
  registered: RegisteredDag,
  runId: RunId,
  signal: AbortSignal,
) => Promise<NodeContextForDag>;

/** The route's `executeDag` dependency, structurally `RunDagDeps["executeDag"]` (see `CreateRunContext`). */
type ExecuteDag = <I, O>(
  dag: DagDef,
  input: I,
  ctx: NodeContext,
  run: AuthorizedRun,
  meterMintedLlm: ScopedLlmMeter,
) => Promise<Result<O, FrameworkError>>;

/**
 * The operator fan cap is required, so a sync run cannot start without the
 * host-wide ceiling (FR-030); it is never a per-run input (FR-034).
 */
export const syncRunOptions = (
  operatorFanCap: FanConcurrencyCap,
  minting: RunOptions["minting"],
): Pick<RunOptions, "minting" | "fanConcurrencyCap"> => ({
  minting,
  fanConcurrencyCap: operatorFanCap,
});

/** Every Redis key the context produces is under `fugue:<routedTenant>:` (FR-013). */
export const createRunContextFactory = (sharedInfra: SharedInfra, routedTenant: TenantId): CreateRunContext =>
  (registered: RegisteredDag, rid: RunId, signal: AbortSignal): Promise<NodeContextForDag> =>
    createNodeContextForDag(sharedInfra, registered, rid, signal, { routedTenant });

/** The kernel mints each node's declared scopes per node at dispatch through the bracket's handle. */
export const createDagExecutor = (config: HostConfig): ExecuteDag =>
  async <I, O>(
    dag: DagDef,
    input: I,
    ctx: NodeContext,
    run: AuthorizedRun,
    meterMintedLlm: ScopedLlmMeter,
  ): Promise<Result<O, FrameworkError>> =>
    runDag<I, O>(dag, input, ctx, syncRunOptions(
      // FR-030 / FR-032: the same value every resumable slice gets.
      config.FAN_CHILD_CONCURRENCY_MAX,
      mintingAuthorityOf(run, meterMintedLlm),
    ));

export interface HitlWiringArgs {
  readonly config: HostConfig;
  readonly sharedInfra: SharedInfra;
  readonly routedTenant: TenantId;
  readonly runAuthority: Pick<RunContinuityWiring, "lifecycle" | "verifyReauthorization" | "delegatedAudience">;
  readonly getHostState: () => HostState;
  /**
   * Where hitl-decision records go, one per approval attempt (FR-028). Required,
   * so no caller falls back to a log that does not count its refusals (ADR-0129).
   */
  readonly audit: LogPort;
  /** The host's shared execution limits (FR-050/FR-051), so durable slices count against the same caps. */
  readonly concurrency?: { readonly get: () => ConcurrencyState; readonly set: (state: ConcurrencyState) => void };
  /** The host's shared circuit-breaker state, so durable slices resolve a half-open probe. */
  readonly circuit?: CircuitPort;
  /** Host-level breaker defaults; per-DAG overrides are read from the current registry. */
  readonly circuitConfig?: CircuitConfig;
  /** Base requeue delay when admission defers a slice. */
  readonly deferDelayMs?: number;
}

/** `getHostState` is read at run time so DAGs resolve against the current registry. */
const createHitlExecutor = (args: HitlWiringArgs, runRetentionTtlSec: number): RunExecutorPort => {
  const { config, sharedInfra, routedTenant, runAuthority, getHostState } = args;
  return createRunExecutor({
    sharedInfra,
    getRegisteredDag: (id) => {
      const reg = getRegistry(getHostState());
      return reg ? lookupDag(reg, id as DagId) : undefined;
    },
    runAuthority: runAuthority.lifecycle,
    agentClientMap: config.AGENT_CLIENT_MAP,
    tenant: routedTenant,
    runRetentionTtlSec,
    // FR-030
    fanConcurrencyCap: config.FAN_CHILD_CONCURRENCY_MAX,
    logger: sharedInfra.logger,
  });
};

/** Every HITL store is bound to `routedTenant` (FR-013 / SC-001), so its keys stay under that tenant's Redis ACL. */
export const composeHitlRunService = (
  args: HitlWiringArgs,
  queueBackend: QueueBackend,
  notifier: HumanReviewNotifierPort,
): { readonly service: HitlRunService; readonly runQueue: ReturnType<typeof createRunQueue> } => {
  const { config, sharedInfra, routedTenant, runAuthority } = args;
  const hostCircuitConfig: CircuitConfig = args.circuitConfig ?? {
    threshold: config.CIRCUIT_BREAKER_THRESHOLD,
    windowMs: config.CIRCUIT_BREAKER_WINDOW_MS,
    cooldownMs: config.CIRCUIT_BREAKER_COOLDOWN_MS,
  };
  // Incomplete wiring fails here, before a queue worker can acquire any run.
  const hitlRedis = requireHitlRedisPort(sharedInfra.redis);
  const retention = { ttlSec: runRetentionSecOf(config.HITL_RUN_TTL_SEC) };
  const leaseAuthority = createRunLeaseAuthority();
  const runStore = createRedisRunStore(
    hitlRedis,
    routedTenant,
    retention,
    leaseAuthority.verifier,
    sharedInfra.logger,
  );
  const decisions = createRedisDecisionStore(hitlRedis, routedTenant, retention, sharedInfra.logger);
  const executor = createHitlExecutor(args, retention.ttlSec);
  const runQueue = createRunQueue({
    backend: queueBackend,
    redis: hitlRedis,
    leaseIssuer: leaseAuthority.issuer,
    tenant: routedTenant,
    lockTtlSec: config.HITL_LOCK_TTL_SEC,
    logger: sharedInfra.logger,
  });
  const service = createHitlRunService({
    runStore,
    runQueue: runQueue.queue,
    decisions,
    notifier,
    executor,
    clock: Date.now,
    runAuthority,
    runTtl: durationOfSeconds(config.HITL_RUN_TTL_SEC),
    // ADR-0074: per-tenant outstanding-run quota at `startRun`; unset is unlimited.
    tenant: routedTenant,
    ...(config.FUGUE_MAX_QUEUED_RUNS !== undefined ? { maxQueuedRuns: config.FUGUE_MAX_QUEUED_RUNS } : {}),
    logger: sharedInfra.logger,
    audit: args.audit,
    ...(args.concurrency !== undefined ? { concurrency: args.concurrency } : {}),
    ...(args.circuit !== undefined
      ? {
          circuit: args.circuit,
          circuitConfigOf: (dagId: DagId): CircuitConfig => {
            const reg = getRegistry(args.getHostState());
            const registered = reg ? lookupDag(reg, dagId) : undefined;
            return effectiveCircuitConfig(registered?.config.circuitBreaker, hostCircuitConfig);
          },
        }
      : {}),
    ...(args.deferDelayMs !== undefined ? { deferDelayMs: args.deferDelayMs } : {}),
  });
  return { service, runQueue };
};

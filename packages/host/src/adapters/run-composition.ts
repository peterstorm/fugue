/**
 * Run composition: the per-run factories the host wires into its two run
 * paths, the synchronous route (`createRunContextFactory`, `createDagExecutor`)
 * and the durable HITL engine (`composeHitlRunService`), all over the one
 * run-authority wiring host.ts composes (`composeRunAuthorityWiring`).
 *
 * They live outside host.ts so the composition can be built without booting a
 * host. This module imports no boot code: host.ts imports these factories,
 * never the reverse.
 *
 * INV-6 sibling: neither executor builds a minting handle. The run-authority
 * lifecycle (`run-authority-lifecycle.ts`) builds one per bracket and hands it
 * over inside the bracket's `AuthorizedRun`; `createDagExecutor` mints through
 * `mintingAuthorityOf` that run, and the HITL executor does the same per slice
 * inside `withRecordedAuthority`. An unbrokered run (no realm configured, so
 * nothing is brokered) carries no handle: the kernel is given no minting
 * authority and every node runs on its static clients.
 *
 * INV-4 sibling: the HITL service establishes each record, re-establishes a
 * parked run's custody and ends each run through the same lifecycle
 * (`establishForRecord`, `reauthorize`, `endRun`); nothing here releases
 * custody. It is also handed the wiring's re-authorization verifier and its
 * delegated audience (INV-5: the wiring's `delegatedAudienceFor` answer).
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
import type { AuthorizedRun, RunAuthority } from "../domain/run-authority-contract.js";
import type { NodeContextForDag } from "../domain/run-context.js";
import type { TenantId } from "../domain/tenant.js";
import { createRedisDecisionStore } from "../hitl/adapters/decision-store.js";
import { createRunExecutor } from "../hitl/adapters/run-executor.js";
import { createRunQueue } from "../hitl/adapters/run-queue.js";
import { createRedisRunStore } from "../hitl/adapters/run-store.js";
import { createRunLeaseAuthority } from "../hitl/ports.js";
import type { HumanReviewNotifierPort, RunExecutorPort } from "../hitl/ports.js";
import { createHitlRunService } from "../hitl/service.js";
import type { HitlRunService } from "../hitl/service.js";
import type { LogPort, SharedInfra } from "../ports.js";
import { createNodeContextForDag } from "./node-context-factory.js";
import { requireHitlRedisPort } from "./redis-connectivity.js";
import { mintingAuthorityOf } from "./run-authority-lifecycle.js";

/**
 * The route's `createContext` dependency. Structurally the HTTP route's own
 * `RunDagDeps["createContext"]`, spelled here because adapters never import
 * the HTTP shell; host.ts assigns it to that field, so a drift fails to compile.
 */
type CreateRunContext = (
  registered: RegisteredDag,
  runId: RunId,
  signal: AbortSignal,
  authority: RunAuthority,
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
 * Kernel options for a synchronous (non-HITL) HTTP run. The operator fan cap is
 * a REQUIRED argument, so `executeDag` cannot start a run without it: the
 * host-wide `FAN_CHILD_CONCURRENCY_MAX` ceiling (FR-030) applies to sync runs
 * exactly as it does to resumable ones, and is never a per-run input (FR-034).
 * `minting` is passed through unchanged (`undefined` for an unbrokered run).
 *
 * Pure and exported so the cap-reaches-the-kernel wiring is asserted directly.
 */
export const syncRunOptions = (
  operatorFanCap: FanConcurrencyCap,
  minting: RunOptions["minting"],
): Pick<RunOptions, "minting" | "fanConcurrencyCap"> => ({
  minting,
  fanConcurrencyCap: operatorFanCap,
});

/**
 * Build the per-run NodeContext factory over the routed tenant (FR-013): every
 * Redis key the context produces is under `fugue:<routedTenant>:`. The run's
 * authority is handed through by identity; the factory derives no origin from
 * it (the lifecycle's handle carries `originOf` that same authority, CT-4).
 * `config` keeps the composition's one `(config, …)` shape; context building
 * reads nothing from it.
 */
export const createRunContextFactory = (
  _config: HostConfig,
  sharedInfra: SharedInfra,
  routedTenant: TenantId,
): CreateRunContext =>
  (registered: RegisteredDag, rid: RunId, signal: AbortSignal, authority: RunAuthority): Promise<NodeContextForDag> =>
    createNodeContextForDag(sharedInfra, registered, rid, signal, authority, { routedTenant });

/**
 * Build the synchronous DAG executor: the kernel mints each node's declared
 * scopes PER NODE at dispatch through `mintingAuthorityOf` the bracket's run,
 * the lifecycle's one handle with the run's LLM meter. An unbrokered run
 * yields no minting authority, so the kernel mints nothing.
 */
export const createDagExecutor = (config: HostConfig): ExecuteDag =>
  async <I, O>(
    dag: DagDef,
    input: I,
    ctx: NodeContext,
    run: AuthorizedRun,
    meterMintedLlm: ScopedLlmMeter,
  ): Promise<Result<O, FrameworkError>> =>
    runDag<I, O>(dag, input, ctx, syncRunOptions(
      // FR-030 / FR-032: the operator fan cap, branded by the host config
      // parse (its only mint site) — the same value every resumable slice gets.
      config.FAN_CHILD_CONCURRENCY_MAX,
      mintingAuthorityOf(run, meterMintedLlm),
    ));

/**
 * The inputs the HITL composition reads. The queue backend is
 * `composeHitlRunService`'s own required argument, and diagnostics go to
 * `sharedInfra.logger`, so neither is held here.
 */
export interface HitlWiringArgs {
  readonly config: HostConfig;
  readonly sharedInfra: SharedInfra;
  readonly routedTenant: TenantId;
  /**
   * The run-authority wiring's continuity view: its lifecycle (the HITL
   * service's and executor's one owner of each run's authority), the
   * re-authorization verifier and the delegated audience a parked run names.
   */
  readonly runAuthority: Pick<RunContinuityWiring, "lifecycle" | "verifyReauthorization" | "delegatedAudience">;
  readonly getHostState: () => HostState;
  /**
   * The identity audit channel the service's hitl-decision records go to, one
   * per approval attempt (FR-028). Defaults to `sharedInfra.logger`: the host's
   * identity audit records are structured lines on its log channel.
   */
  readonly audit?: LogPort;
}

/**
 * Compose the HITL run executor over the host's DAG registry. FR-013 / SC-001
 * tenancy: it is bound to the `routedTenant`. `getHostState` is read at RUN time
 * so the executor always resolves DAGs against the current registry.
 */
const createHitlExecutor = (args: HitlWiringArgs): RunExecutorPort => {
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
    runRetentionTtlSec: config.HITL_RUN_TTL_SEC,
    // FR-030: the operator ceiling on map-fan child concurrency, branded by
    // the config parse; the executor applies it to every resumable slice.
    fanConcurrencyCap: config.FAN_CHILD_CONCURRENCY_MAX,
    logger: sharedInfra.logger,
  });
};

/**
 * Compose the HITL stores, executor, queue and service. Every HITL store is
 * bound to the `routedTenant` (FR-013 / SC-001) so every `fugue:<tenant>:hitl:*`
 * key stays under that tenant's Redis ACL.
 */
export const composeHitlRunService = (
  args: HitlWiringArgs,
  queueBackend: QueueBackend,
  notifier: HumanReviewNotifierPort,
): { readonly service: HitlRunService; readonly runQueue: ReturnType<typeof createRunQueue> } => {
  const { config, sharedInfra, routedTenant, runAuthority } = args;
  // Parse the generic Redis adapter once at composition. Every HITL adapter
  // below receives a required transaction capability; incomplete wiring fails
  // before a queue worker can acquire or execute any run.
  const hitlRedis = requireHitlRedisPort(sharedInfra.redis);
  const leaseAuthority = createRunLeaseAuthority();
  const runStore = createRedisRunStore(
    hitlRedis,
    routedTenant,
    { ttlSec: config.HITL_RUN_TTL_SEC },
    leaseAuthority.verifier,
    sharedInfra.logger,
  );
  const decisions = createRedisDecisionStore(hitlRedis, routedTenant, { ttlSec: config.HITL_RUN_TTL_SEC }, sharedInfra.logger);
  const executor = createHitlExecutor(args);
  const runQueue = createRunQueue({
    backend: queueBackend,
    redis: hitlRedis,
    leaseIssuer: leaseAuthority.issuer,
    // FR-013 / SC-001: scope the single-flight lock key to the `routedTenant`
    // (`fugue:<tenant>:hitl:lock:*`).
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
    runAuthority: runAuthority.lifecycle,
    verifyReauthorization: runAuthority.verifyReauthorization,
    delegatedAudience: runAuthority.delegatedAudience,
    // The establishment window of a durable run is its record's retention.
    runTtl: durationOfSeconds(config.HITL_RUN_TTL_SEC),
    // ADR-0074: gate per-tenant outstanding HITL runs at `startRun`. `tenant` is
    // the worker's resolved id (names its OWN over-quota error); `maxQueuedRuns`
    // arrives via the spawn env from the tenant registry config. Unset → unlimited
    // (single-tenant `main.ts` path, or a worker spawned before the field is set).
    tenant: routedTenant,
    ...(config.FUGUE_MAX_QUEUED_RUNS !== undefined ? { maxQueuedRuns: config.FUGUE_MAX_QUEUED_RUNS } : {}),
    logger: sharedInfra.logger,
    audit: args.audit ?? sharedInfra.logger,
  });
  return { service, runQueue };
};

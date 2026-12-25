/**
 * NodeContext factory: per-run contexts over shared clients, with per-run
 * metering and budget state.
 *
 * @satisfies FR-013 — cache keys under fugue:<tenant>:<dagId>:cache:<key>; checkpoint
 *   keys under fugue:<tenant>:<dagId>:<runId>:<nodeId> or a mapped
 *   `<map>@<node>@<index>@<epoch>` address (F1 PR-B), plus the checkpointer's
 *   `$meta` / `$nodes` aggregates beneath the same prefix
 * @satisfies FR-032 — caller-created runId and AbortSignal are threaded unchanged
 * @satisfies FR-041 — per-DAG TTL overrides apply to cache/checkpoint entries
 * @satisfies SC-008 (host spec: cross-DAG cache isolation; not the
 *   identity-scoped-capabilities SC-008, token-mint dedup)
 */

import type {
  ContextCacheAdapter,
  CheckpointWriter,
  MappedChildScope,
  CacheLookup,
  DagId,
  RunId,
  NodeId,
  Result,
  FrameworkError,
  PromptAccess,
  Ceilings,
} from "@fuguejs/framework";
import {
  CHECKPOINTER_CAPABILITY,
  err,
  makeNodeContext,
  ok,
  isErr,
  parseSpend,
  safeErrorMessage,
} from "@fuguejs/framework";
import { encodeNodeCheckpoint } from "./node-checkpoint-encoding.js";
import type { RegisteredDag } from "../domain/registry.js";
import type { RunAuthority } from "../domain/run-authority-contract.js";
import type { RedisPort, SharedInfra, LogPort, SpendLedgerPort } from "../ports.js";
import {
  extractClients,
  runScopedLlmFacade,
} from "../domain/capability-manager.js";
import type { NodeContextForDag } from "../domain/run-context.js";
import { createMeteredLlm } from "./metered-llm.js";
import { createRunSpendAuthority } from "./run-spend-authority.js";
import type { HydratedSpend } from "./run-spend-authority.js";
import { ceilingsOf } from "../domain/llm-budget.js";
import { createRedisSpendLedger, spendLedgerRedis } from "./spend-ledger-redis.js";
import { asCheckpointerRedisPort, createNamespacedCheckpointer } from "./redis-checkpointer.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";

/** One DAG's TTLs in seconds. Both always exist: the DAG factory fills an absent one from the host defaults. */
interface ResolvedTtl {
  readonly cacheTtlSec: number;
  readonly checkpointTtlSec: number;
}

import { buildCacheKey, buildCheckpointKey, buildSpendKey } from "../domain/cache-keys.js";
import type { TenantId } from "../domain/cache-keys.js";
import { tenantId } from "../domain/tenant.js";
import { formatHostError } from "../domain/host-error.js";
import type { HostError } from "../domain/host-error.js";

/** Consecutive Redis failures at which diagnostics escalate from warn to error. */
const FAILURE_ESCALATION_THRESHOLD = 10;

/**
 * Counts consecutive failures of one Redis-backed operation: one failed call is
 * noise and warns; a run of them means Redis is down and reaches `error`, where
 * alerting looks. A success resets the run.
 */
const failureEscalator = (opts: {
  readonly warnMessage: string;
  readonly errorMessage: string;
  readonly report: (
    level: "warn" | "error",
    message: string,
    context: Record<string, unknown>,
  ) => void;
}) => {
  let consecutiveFailures = 0;
  return {
    failed: (context: Record<string, unknown>): void => {
      consecutiveFailures++;
      const escalated = consecutiveFailures >= FAILURE_ESCALATION_THRESHOLD;
      opts.report(escalated ? "error" : "warn", escalated ? opts.errorMessage : opts.warnMessage, {
        ...context,
        consecutiveFailures,
      });
    },
    succeeded: (): void => {
      consecutiveFailures = 0;
    },
  };
};

/** A failing log port must never take down the operation it was describing. */
const guardedReporter = (logger: LogPort) =>
  (level: "warn" | "error", message: string, context: Record<string, unknown>): void =>
    logWithoutThrowing(logger, level, message, context);

/** A cache value as its JSON text, or why it has none (a throw, or a top-level `undefined`). */
const serializeCacheValue = (value: unknown): Result<string, string> => {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined
      ? err("JSON.stringify returned undefined for the top-level value")
      : ok(serialized);
  } catch (error) {
    return err(safeErrorMessage(error));
  }
};

type GuardedReport = ReturnType<typeof guardedReporter>;
type FailureEscalator = ReturnType<typeof failureEscalator>;

/** Reads degrade to a miss on any Redis failure or corrupted entry. */
const namespacedCacheGet = (
  redis: RedisPort,
  keyOf: (key: string) => string,
  dagId: DagId,
  report: GuardedReport,
): ContextCacheAdapter["get"] => {
  const failures = failureEscalator({
    warnMessage: "Cache get failed — graceful degradation to miss",
    errorMessage: "Cache get failures exceeded threshold — Redis may be degraded",
    report,
  });
  return async (key: string): Promise<CacheLookup> => {
    const fullKey = keyOf(key);
    let result: Awaited<ReturnType<RedisPort["get"]>>;
    try {
      result = await redis.get(fullKey);
    } catch (error) {
      failures.failed({ key: fullKey, dagId, error: safeErrorMessage(error) });
      return { hit: false };
    }
    if (!result.ok) {
      failures.failed({ key: fullKey, dagId, error: result.error.kind });
      return { hit: false };
    }
    failures.succeeded();
    const raw = result.value;
    if (raw === null) return { hit: false };
    try {
      return { hit: true, value: JSON.parse(raw) };
    } catch (e) {
      report("warn", "Cache entry corrupted — treating as miss", {
        key: fullKey,
        dagId,
        rawPreview: raw.slice(0, 100),
        parseError: safeErrorMessage(e),
      });
      return { hit: false };
    }
  };
};

/**
 * Writes are best-effort: failures are logged, and the framework-mandated
 * `Result` is always ok, since aborting a run over a cache write is worse than
 * stale data.
 */
const namespacedCacheSet = (
  redis: RedisPort,
  keyOf: (key: string) => string,
  dagId: DagId,
  defaultTtlSec: number,
  report: GuardedReport,
): ContextCacheAdapter["set"] => {
  const failures = failureEscalator({
    warnMessage: "Cache set failed — Redis error",
    errorMessage: "Cache set failures exceeded threshold — Redis may be degraded",
    report,
  });
  return async (key: string, value: unknown, ttlSec?: number): Promise<Result<void, FrameworkError>> => {
    const fullKey = keyOf(key);
    const serialized = serializeCacheValue(value);
    if (!serialized.ok) {
      report("warn", "Cache set failed — value not serializable", {
        key: fullKey,
        dagId,
        error: serialized.error,
      });
      return ok(undefined);
    }
    let setResult: Awaited<ReturnType<RedisPort["set"]>>;
    try {
      setResult = await redis.set(fullKey, serialized.value, { expiresInSec: ttlSec ?? defaultTtlSec });
    } catch (error) {
      failures.failed({ key: fullKey, error: safeErrorMessage(error) });
      return ok(undefined);
    }
    if (setResult.ok) failures.succeeded();
    else failures.failed({ key: fullKey, error: setResult.error.kind });
    return ok(undefined);
  };
};

/**
 * Cache under the tenant + DAG namespace; the DAG's TTL applies when `set` gets none.
 *
 * @satisfies FR-013, FR-041
 */
export const createNamespacedCache = (
  redis: RedisPort,
  tenant: TenantId,
  dagId: DagId,
  defaultTtlSec: number,
  logger: LogPort,
): ContextCacheAdapter => {
  const report = guardedReporter(logger);
  const keyOf = (key: string): string => buildCacheKey(tenant, dagId, key);
  return {
    get: namespacedCacheGet(redis, keyOf, dagId, report),
    set: namespacedCacheSet(redis, keyOf, dagId, defaultTtlSec, report),
  };
};

/**
 * Checkpoint writer under the tenant + DAG + run namespace, with the DAG's checkpoint TTL.
 *
 * @satisfies FR-013, FR-041
 */
export const createNamespacedCheckpointWriter = (
  redis: RedisPort,
  tenant: TenantId,
  dagId: DagId,
  runId: RunId,
  checkpointTtlSec: number,
  logger: LogPort,
  commitCheckpointAndRetainSpend?: (
    checkpointKey: string,
    checkpointValue: string,
  ) => Promise<Result<string | null, HostError>>,
): CheckpointWriter => {
  const report = guardedReporter(logger);
  const writeFailures = failureEscalator({
    warnMessage: "Checkpoint write failed — Redis error",
    errorMessage: "Checkpoint write failures exceeded threshold — Redis may be degraded",
    report,
  });
  const persist = checkpointPersister(redis, checkpointTtlSec, commitCheckpointAndRetainSpend);
  return {
    write: namespacedCheckpointWrite({ tenant, dagId, runId }, persist, report, writeFailures),
  };
};

interface RunKeyspace {
  readonly tenant: TenantId;
  readonly dagId: DagId;
  readonly runId: RunId;
}

/** The spend-retaining commit when one is wired, else a set with the checkpoint TTL. */
const checkpointPersister = (
  redis: RedisPort,
  checkpointTtlSec: number,
  commit: CheckpointCommit | undefined,
): CheckpointCommit =>
  commit ?? ((key, value) => redis.set(key, value, { expiresInSec: checkpointTtlSec }));

const namespacedCheckpointWrite = (
  { tenant, dagId, runId }: RunKeyspace,
  persist: CheckpointCommit,
  report: GuardedReport,
  writeFailures: FailureEscalator,
) => {
  /**
   * Logs the full context and returns a generic error: driver text and
   * `formatHostError` output carry the checkpoint key (tenant/dag/run/node), and
   * the thrown error is rendered into HTTP responses.
   */
  const persistenceFailed = (key: string, nodeId: NodeId, error: string): Error => {
    writeFailures.failed({ key, dagId, runId, nodeId: nodeId as string, error });
    return new Error("Checkpoint persistence failed");
  };

  return async (
    askedRunId: RunId,
    nodeId: NodeId,
    value: unknown,
    scope?: MappedChildScope,
  ): Promise<void> => {
    if (askedRunId !== runId) {
      throw new Error(`checkpoint writer is scoped to run ${runId} and was asked for ${askedRunId}`);
    }
    const fullKey = buildCheckpointKey(tenant, dagId, runId, nodeId, scope);
    const encoded = encodeNodeCheckpoint(value);
    if (!encoded.ok) {
      report("warn", "Checkpoint write failed — value not serializable", {
        key: fullKey, dagId, runId, nodeId: nodeId as string, error: encoded.error,
      });
      // Generic on purpose: run-node.ts surfaces this message in API
      // responses; the detail goes to the report() above.
      throw new Error("Checkpoint value is not serializable");
    }
    let setResult: Awaited<ReturnType<CheckpointCommit>>;
    try {
      setResult = await persist(fullKey, encoded.value);
    } catch (error) {
      throw persistenceFailed(fullKey, nodeId, safeErrorMessage(error));
    }
    if (!setResult.ok) {
      throw persistenceFailed(fullKey, nodeId, formatHostError(setResult.error));
    }
    writeFailures.succeeded();
  };
};

/**
 * The DAG's TTLs (its own, else the host defaults), converted from config ms to Redis EX seconds.
 *
 * @satisfies FR-041
 */
export const resolveTtl = (dag: RegisteredDag): ResolvedTtl => ({
  cacheTtlSec: Math.ceil(dag.config.cacheTtlMs / 1000),
  checkpointTtlSec: Math.ceil(dag.config.checkpointTtlMs / 1000),
});

const resolveTenantForDag = (
  dag: RegisteredDag,
  routedTenant: TenantId | undefined,
): TenantId => {
  if (routedTenant !== undefined) return routedTenant;
  const parsed = tenantId(dag.team);
  if (isErr(parsed)) {
    throw new Error(
      `createNodeContextForDag: DAG "${dag.id}" has an invalid owning team ` +
        `"${dag.team}" that cannot be used as a tenant key namespace: ${formatHostError(parsed.error)}`,
    );
  }
  return parsed.value;
};

type LedgerReadResult = Awaited<ReturnType<SpendLedgerPort["read"]>>;

/** Enforce the ledger's Result policy at the injected I/O boundary. */
const readSpendLedger = async (
  ledger: SpendLedgerPort,
  runId: RunId,
): Promise<LedgerReadResult> => {
  try {
    const read = await ledger.read(runId);
    if (!read.ok) return read;
    const parsed = parseSpend(read.value);
    return parsed.ok
      ? ok(parsed.value)
      : err({
          kind: "internal-invariant-violated",
          message: `SpendLedgerPort.read returned invalid Spend: ${parsed.error}`,
          context: { operation: "spend-ledger read", error: parsed.error },
        });
  } catch (error) {
    const message = safeErrorMessage(error);
    return err({
      kind: "internal-invariant-violated",
      message: `SpendLedgerPort.read threw across the port boundary: ${message}`,
      context: { operation: "spend-ledger read", error: message },
    });
  }
};

type CheckpointCommit = (
  checkpointKey: string,
  checkpointValue: string,
) => Promise<Result<string | null, HostError>>;

type HydratedLedger = (
  | {
      readonly ledger: SpendLedgerPort;
      readonly limits?: undefined;
      readonly hydrated: HydratedSpend;
    }
  | {
      readonly ledger: SpendLedgerPort;
      readonly limits: Ceilings;
      readonly hydrated: Extract<HydratedSpend, { readonly kind: "known" }>;
    }
) & { readonly checkpointCommit?: CheckpointCommit };

type SpendLedgerSelectionArgs = {
  readonly shared: SharedInfra;
  readonly tenant: TenantId;
  readonly dagId: DagId;
  readonly runId: RunId;
  readonly ttl: ResolvedTtl;
  readonly limits: Ceilings | undefined;
  readonly resumableRunTtlSec?: number;
};

/**
 * The shared spend ledger, unless it is the redis fallback and the Redis port
 * can back a durable per-run ledger: then that ledger, plus the commit that
 * writes a checkpoint and retains its spend together.
 */
const selectSpendLedger = ({
  shared,
  tenant,
  dagId,
  runId,
  ttl,
  resumableRunTtlSec,
}: SpendLedgerSelectionArgs): {
  readonly ledger: SpendLedgerPort;
  readonly checkpointCommit?: CheckpointCommit;
} => {
  if (shared.spendLedger.metadata.role !== "redis-fallback") return { ledger: shared.spendLedger };
  const ledgerRedis = spendLedgerRedis(shared.redis);
  if (!ledgerRedis.ok) {
    logWithoutThrowing(
      shared.logger,
      "error",
      "Spend ledger is NOT durable — falling back to the in-process backend",
      {
        dagId: dagId as string,
        runId: runId as string,
        backend: shared.spendLedger.metadata.backend,
        durability: shared.spendLedger.metadata.durability,
        reason: formatHostError(ledgerRedis.error),
        consequence: "per-run LLM budgets reset when this process restarts",
      },
    );
    return { ledger: shared.spendLedger };
  }
  const checkpointTtlSec = ttl.checkpointTtlSec;
  const spendTtlSec = Math.max(checkpointTtlSec, resumableRunTtlSec ?? checkpointTtlSec);
  const ledger = createRedisSpendLedger({ redis: ledgerRedis.value, tenant, dagId, ttlSec: spendTtlSec });
  const spendKey = buildSpendKey(tenant, dagId, runId);
  const checkpointCommit: CheckpointCommit = (checkpointKey, checkpointValue) =>
    ledgerRedis.value.commitCheckpointAndRetainSpend({
      checkpointKey,
      checkpointValue,
      spendKey,
      checkpointTtlSec,
      spendTtlSec,
    });
  return { ledger, checkpointCommit };
};

const selectAndHydrateSpendLedger = async (
  args: SpendLedgerSelectionArgs,
): Promise<HydratedLedger> => {
  const { shared, dagId, runId, limits } = args;
  const { ledger, checkpointCommit } = selectSpendLedger(args);

  const commit = checkpointCommit !== undefined ? { checkpointCommit } : {};

  const prior = await readSpendLedger(ledger, runId);
  if (!prior.ok && limits !== undefined) {
    throw new Error(
      `createNodeContextForDag: DAG '${dagId}' declares an LLM budget but its spend ledger ` +
        `could not be read for run '${runId}' — refusing to run a budgeted slice with ` +
        `unknown prior spend: ${formatHostError(prior.error)}`,
    );
  }
  if (!prior.ok) {
    logWithoutThrowing(shared.logger, "warn", "Spend ledger unreadable — metering from zero", {
      dagId: dagId as string,
      runId: runId as string,
      error: formatHostError(prior.error),
    });
    return { ledger, hydrated: { kind: "unknown" }, ...commit };
  }

  const hydrated = { kind: "known" as const, spend: prior.value };
  return limits === undefined
    ? { ledger, hydrated, ...commit }
    : { ledger, limits, hydrated, ...commit };
};

/** Meter each LLM handle minted under the run's minting authority against the run's one spend authority. */
const meterMintedLlmThrough = (
  authority: ReturnType<typeof createRunSpendAuthority>,
): NodeContextForDag["meterMintedLlm"] =>
  (clientKey, binding, nodeId) => {
    try {
      const metered = createMeteredLlm(
        binding.client,
        clientKey,
        authority,
        binding.pricingModel,
      );
      return ok(runScopedLlmFacade(metered, binding.runScopedOperations));
    } catch (error) {
      return err({
        kind: "validation",
        nodeId,
        message:
          `broker-delivered LLM capability '${clientKey}' could not be metered: ` +
          safeErrorMessage(error),
      });
    }
  };

const createSpendBindings = (
  shared: SharedInfra,
  dagId: DagId,
  runId: RunId,
  selection: HydratedLedger,
) => {
  const meterBase = {
    dagId,
    runId,
    ledger: selection.ledger,
    logger: shared.logger,
  };
  const authority = selection.limits === undefined
    ? createRunSpendAuthority({ ...meterBase, hydrated: selection.hydrated })
    : createRunSpendAuthority({
        ...meterBase,
        limits: selection.limits,
        hydrated: selection.hydrated,
      });

  return {
    authority,
    meterMintedLlm: meterMintedLlmThrough(authority),
    llm: createMeteredLlm(
      shared.llm,
      "llm",
      authority,
      shared.llmPricingModel,
    ),
    capabilities: extractClients(shared.capabilities, {
      llm: (clientKey, client, pricingModel) =>
        createMeteredLlm(client, clientKey, authority, pricingModel),
    }),
  };
};

/** Optional arguments; every default is the safe one. */
export interface CreateNodeContextOptions {
  /**
   * The worker's routed `Tenant.id` (FR-013 / SC-001 / ADR-0067): when given, the
   * tenant axis of every Redis key this context produces, matching the token /
   * HITL / run-lock stores. Omitted (single-tenant `main.ts`, tests), the tenant
   * derives from `dag.team`.
   */
  readonly routedTenant?: TenantId | undefined;
  /** Retention of authoritative resumable state (for example HITL run TTL). */
  readonly resumableRunTtlSec?: number | undefined;
}

/**
 * The base NodeContext for one DAG run, returned with the run's authority
 * handed through by identity.
 *
 * The base carries boot-scoped static clients plus run-scoped metered LLM
 * facades (`extractClients` is the single trust-boundary cast). Per-node
 * authority is layered on top by the framework at dispatch: declared
 * `"<provider>:<operation>"` scopes are minted from the run's minting authority
 * (`mintingAuthorityOf`, INV-6) and merged over this base. Nothing here reads
 * the authority; an unmapped DAG was already refused at admission.
 *
 * @satisfies FR-013, FR-032, FR-041, SC-008 (host spec)
 * @satisfies FR-205 — pools (connect/close/healthCheck) remain boot-scoped
 */
export const createNodeContextForDag = async (
  shared: SharedInfra,
  dag: RegisteredDag,
  runId: RunId,
  signal: AbortSignal,
  runAuthority: RunAuthority,
  options: CreateNodeContextOptions = {},
): Promise<NodeContextForDag> => {
  const { routedTenant, resumableRunTtlSec } = options;
  const dagId = dag.id;
  const ttl = resolveTtl(dag);

  const tenant = resolveTenantForDag(dag, routedTenant);
  const hydratedLedger = await selectAndHydrateSpendLedger({
    shared,
    tenant,
    dagId,
    runId,
    ttl,
    limits: ceilingsOf(dag.config),
    ...(resumableRunTtlSec !== undefined ? { resumableRunTtlSec } : {}),
  });
  const { authority, meterMintedLlm, llm, capabilities } = createSpendBindings(
    shared,
    dagId,
    runId,
    hydratedLedger,
  );
  const { cache, checkpointWriter, checkpointer } = createRunStorage(
    shared,
    { tenant, dagId, runId },
    ttl,
    hydratedLedger.checkpointCommit,
  );

  const ctx = makeNodeContext({
    runId,
    dagId,
    tracer: shared.tracer,
    observer: shared.observer,
    llm,
    budget: authority.budget,
    cache,
    checkpointWriter,
    signal,
    contentFilter: shared.contentFilter,
    idempotencyNamespace: tenant,
    prompts: promptAccess(dag, shared),
    capabilities: withRunCheckpointer(capabilities, checkpointer),
  });

  return { ctx, authority: runAuthority, meterMintedLlm };
};

/**
 * The run's Redis-backed storage under `fugue:<tenant>:<dagId>:<runId>`: cache,
 * checkpoint writer, and the checkpointer a map node reads back through.
 */
const createRunStorage = (
  shared: SharedInfra,
  { tenant, dagId, runId }: RunKeyspace,
  ttl: ResolvedTtl,
  checkpointCommit: CheckpointCommit | undefined,
) => {
  const cache = createNamespacedCache(shared.redis, tenant, dagId, ttl.cacheTtlSec, shared.logger);
  const checkpointWriter = createNamespacedCheckpointWriter(
    shared.redis,
    tenant,
    dagId,
    runId,
    ttl.checkpointTtlSec,
    shared.logger,
    checkpointCommit,
  );

  // A map node requires "checkpointer" (F1 PR-B) so a partial fan can be read
  // back on resume. Per-run because its key namespace is. A Redis port without
  // hash primitives yields no capability at all, so the capability gate refuses
  // map DAGs before the first node instead of a TypeError mid-fan.
  const checkpointerRedis = asCheckpointerRedisPort(shared.redis);
  if (checkpointerRedis === null) {
    logWithoutThrowing(
      shared.logger,
      "warn",
      "checkpointer capability unavailable — the Redis port implements no hash primitives; " +
        "DAGs containing a map node will be refused at the capability gate",
      { dagId, runId },
    );
  }
  const checkpointer = checkpointerRedis === null
    ? null
    : createNamespacedCheckpointer(
        checkpointerRedis,
        tenant,
        dagId,
        runId,
        ttl.checkpointTtlSec,
        shared.logger,
      );
  return { cache, checkpointWriter, checkpointer };
};

/** Per-DAG prompts take precedence; fall back to shared (host-level) prompts. */
export const promptAccess = (dag: Pick<RegisteredDag, "prompts">, shared: Pick<SharedInfra, "prompts">): PromptAccess => {
  const dagPrompts = dag.prompts;
  return dagPrompts.size > 0
    ? { get: (name: string) => dagPrompts.get(name) ?? null }
    : shared.prompts ?? { get: () => null };
};

/** The static client set plus the run-scoped checkpointer. */
const withRunCheckpointer = (
  capabilities: ReturnType<typeof extractClients>,
  checkpointer: ReturnType<typeof createNamespacedCheckpointer> | null,
) =>
  checkpointer === null
    ? capabilities
    : { ...capabilities, [CHECKPOINTER_CAPABILITY]: checkpointer };

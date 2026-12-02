/**
 * NodeContext Factory — constructs per-request NodeContext instances.
 *
 * Key responsibilities:
 * - Tenant-and-DAG-namespaced Redis key prefixes for cache and checkpoint isolation (FR-013)
 * - Caller-supplied run identity + AbortSignal threaded into each context (FR-032)
 * - Per-DAG TTL overrides for cache/checkpoint entries (FR-041)
 * - Shared underlying clients reused; per-run metering decorators and budget state allocated
 *
 * @satisfies FR-013 — Cache keys prefixed fugue:<tenant>:<dagId>:cache:<key>
 * @satisfies FR-013 — Checkpoint keys prefixed fugue:<tenant>:<dagId>:<runId>:<nodeId>,
 *   or a mapped `<map>@<node>@<index>@<epoch>` address (F1 PR-B),
 *   and the `$meta` / `$nodes` aggregates the readable
 *   checkpointer keeps beneath the same prefix
 * @satisfies FR-032 — Caller-created runId and AbortSignal are threaded unchanged
 * @satisfies FR-041 — Per-DAG TTL overrides apply to cache/checkpoint entries
 * @satisfies SC-008 (host spec: cross-DAG cache isolation) — Two DAGs using the
 *   same cache key string are isolated. NOT the identity-scoped-capabilities
 *   spec's SC-008 (token-mint dedup), which lives in token-cache.ts /
 *   token-cell.ts — same tag, different spec namespace.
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
import { logWithoutThrowing } from "../hitl/diagnostic-logging.js";


// ── Types ──────────────────────────────────────────────────────────────────

/**
 * TTL configuration resolved solely from one DAG's fugue.yaml overrides.
 */
interface ResolvedTtl {
  readonly cacheTtlSec: number | undefined;
  readonly checkpointTtlSec: number | undefined;
}

// ── Key Prefixing (delegated to domain/cache-keys.ts) ─────────────────────

export { cacheKeyPrefix, buildCacheKey, checkpointKeyPrefix, buildCheckpointKey } from "../domain/cache-keys.js";
import { buildCacheKey, buildCheckpointKey, buildSpendKey } from "../domain/cache-keys.js";
import type { TenantId } from "../domain/cache-keys.js";
import { tenantId } from "../domain/tenant.js";
import { formatHostError } from "../domain/host-error.js";
import type { HostError } from "../domain/host-error.js";

// ── Adapters (wrap Redis with namespacing) ─────────────────────────────────

/** Failure count at which consecutive Redis diagnostics escalate from warn to error. */
const FAILURE_ESCALATION_THRESHOLD = 10;

/**
 * Track consecutive failures of one Redis-backed operation and escalate the log
 * level once they stop looking like a blip.
 *
 * ONE definition for the three sites that need it (cache `get`, cache `set`,
 * checkpoint `write`), which each declared their own counter, threshold constant
 * and warn/error branch. The distinction it encodes is the point: a single failed
 * Redis call is normal operational noise and warns; ten in a row is Redis being
 * down and must reach `error`, where alerting looks. Three hand-maintained copies
 * of that rule could drift to three different thresholds — and a counter that a
 * copy forgot to RESET on success would escalate forever after one bad minute.
 */
const failureEscalator = (opts: {
  /** Logged while the failure still looks transient. */
  readonly warnMessage: string;
  /** Logged once consecutive failures say the dependency is down. */
  readonly errorMessage: string;
  readonly report: (
    level: "warn" | "error",
    message: string,
    context: Record<string, unknown>,
  ) => void;
}) => {
  let consecutiveFailures = 0;
  return {
    /** Record a failure and report it at the level the current run length earns. */
    failed: (context: Record<string, unknown>): void => {
      consecutiveFailures++;
      const escalated = consecutiveFailures >= FAILURE_ESCALATION_THRESHOLD;
      opts.report(escalated ? "error" : "warn", escalated ? opts.errorMessage : opts.warnMessage, {
        ...context,
        consecutiveFailures,
      });
    },
    /** Record a success — the run of failures is over, so the next one starts at 1. */
    succeeded: (): void => {
      consecutiveFailures = 0;
    },
  };
};

/**
 * One guarded logger binding for an adapter's diagnostics: a failing log port
 * must never take down the operation it was describing. Both namespaced
 * adapters below take theirs from here so neither can quietly lose the guard.
 */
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

/** A diagnostic report that can never throw into the operation it describes. */
type GuardedReport = ReturnType<typeof guardedReporter>;
type FailureEscalator = ReturnType<typeof failureEscalator>;

/** The tenant + DAG key namespace one cache adapter reads and writes under. */
interface CacheNamespace {
  readonly redis: RedisPort;
  readonly tenant: TenantId;
  readonly dagId: DagId;
  readonly report: GuardedReport;
}

/**
 * Create a ContextCacheAdapter that prefixes all keys with the tenant + DAG
 * namespace. Applies per-DAG TTL override when set is called without an explicit TTL.
 *
 * @satisfies FR-013 — Keys prefixed with tenant + DAG namespace
 * @satisfies FR-041 — Per-DAG TTL override applied
 */
export const createNamespacedCache = (
  redis: RedisPort,
  tenant: TenantId,
  dagId: DagId,
  defaultTtlSec: number | undefined,
  logger: LogPort,
): ContextCacheAdapter => {
  const namespace: CacheNamespace = { redis, tenant, dagId, report: guardedReporter(logger) };
  return {
    get: namespacedCacheGet(namespace, failureEscalator({
      warnMessage: "Cache get failed — graceful degradation to miss",
      errorMessage: "Cache get failures exceeded threshold — Redis may be degraded",
      report: namespace.report,
    })),
    set: namespacedCacheSet(namespace, defaultTtlSec, failureEscalator({
      warnMessage: "Cache set failed — Redis error",
      errorMessage: "Cache set failures exceeded threshold — Redis may be degraded",
      report: namespace.report,
    })),
  };
};

/** Cache reads degrade to a miss on any Redis failure or corrupted entry. */
const namespacedCacheGet = (
  { redis, tenant, dagId, report }: CacheNamespace,
  getFailures: FailureEscalator,
) =>
  async (key: string): Promise<CacheLookup> => {
    const fullKey = buildCacheKey(tenant, dagId, key);
    let result: Awaited<ReturnType<RedisPort["get"]>>;
    try {
      result = await redis.get(fullKey);
    } catch (error) {
      getFailures.failed({ key: fullKey, dagId, error: safeErrorMessage(error) });
      return { hit: false };
    }
    if (!result.ok) {
      getFailures.failed({ key: fullKey, dagId, error: result.error.kind });
      return { hit: false };
    }
    getFailures.succeeded();
    const raw = result.value;
    if (raw === null) return { hit: false };
    try {
      return { hit: true, value: JSON.parse(raw) };
    } catch (e) {
      // Corrupted entry — treat as miss
      report("warn", "Cache entry corrupted — treating as miss", {
        key: fullKey,
        dagId,
        rawPreview: raw?.slice(0, 100),
        parseError: safeErrorMessage(e),
      });
      return { hit: false };
    }
  };

/**
 * DESIGN: Cache writes are best-effort. Failures are logged but never propagated
 * to callers via the Result return. Returning err() would abort the DAG run for
 * a non-critical cache failure — worse than stale data.
 *
 * The return type `Promise<Result<void, FrameworkError>>` is dictated by the
 * framework's ContextCacheAdapter interface — we cannot narrow it to `Promise<void>`.
 * Callers should NOT pattern-match on the error branch; it is never populated.
 */
const namespacedCacheSet = (
  { redis, tenant, dagId, report }: CacheNamespace,
  defaultTtlSec: number | undefined,
  setFailures: FailureEscalator,
) =>
  async (
    key: string,
    value: unknown,
    ttlSec?: number,
  ): Promise<Result<void, FrameworkError>> => {
    const fullKey = buildCacheKey(tenant, dagId, key);
    const serialized = serializeCacheValue(value);
    if (!serialized.ok) {
      report("warn", "Cache set failed — value not serializable", {
        key: fullKey,
        dagId,
        error: serialized.error,
      });
      return ok(undefined); // Don't kill the request for a cache write failure
    }
    const effectiveTtl = ttlSec ?? defaultTtlSec;
    let setResult: Awaited<ReturnType<RedisPort["set"]>>;
    try {
      setResult = effectiveTtl !== undefined
        ? await redis.set(fullKey, serialized.value, { expiresInSec: effectiveTtl })
        : await redis.set(fullKey, serialized.value);
    } catch (error) {
      setFailures.failed({ key: fullKey, error: safeErrorMessage(error) });
      return ok(undefined);
    }
    if (!setResult.ok) {
      setFailures.failed({ key: fullKey, error: setResult.error.kind });
    } else {
      setFailures.succeeded();
    }
    return ok(undefined);
  };

/**
 * Create a CheckpointWriter that prefixes all keys with the tenant + DAG + run
 * namespace. Applies per-DAG checkpoint TTL.
 *
 * @satisfies FR-013 — Keys prefixed with tenant + DAG + run namespace
 * @satisfies FR-041 — Per-DAG checkpoint TTL applied
 */
export const createNamespacedCheckpointWriter = (
  redis: RedisPort,
  tenant: TenantId,
  dagId: DagId,
  runId: RunId,
  checkpointTtlSec: number | undefined,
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

/** The tenant + DAG + run key namespace one checkpoint writer is scoped to. */
interface CheckpointRunNamespace {
  readonly tenant: TenantId;
  readonly dagId: DagId;
  readonly runId: RunId;
}

/**
 * How one writer persists an encoded checkpoint, chosen once: through the
 * spend-retaining commit when one is wired, else a plain set (TTL'd when the
 * DAG declares a checkpoint TTL).
 */
const checkpointPersister = (
  redis: RedisPort,
  checkpointTtlSec: number | undefined,
  commit: CheckpointCommit | undefined,
): CheckpointCommit => {
  if (commit !== undefined) return commit;
  return checkpointTtlSec !== undefined
    ? (key, value) => redis.set(key, value, { expiresInSec: checkpointTtlSec })
    : (key, value) => redis.set(key, value);
};

const namespacedCheckpointWrite = (
  { tenant, dagId, runId }: CheckpointRunNamespace,
  persist: CheckpointCommit,
  report: GuardedReport,
  writeFailures: FailureEscalator,
) => {
  /**
   * Log a persistence failure with its full context, and return the GENERIC
   * error to throw: the raw driver text and `formatHostError` output carry the
   * full checkpoint key (tenant/dag/run/node) and must not reach the
   * DAG-visible error, which is rendered into HTTP responses. Triage reads the
   * structured log line, not this string. Pinned by `node-context-factory.test.ts`.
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
      // DELIBERATELY generic, and deliberately NOT `message`. `run-node.ts`
      // turns whatever is thrown here into the DAG-visible
      // `checkpoint-write-failed` via `safeErrorMessage`, so this string
      // crosses the disclosure boundary into API responses. The actionable
      // detail is emitted server-side instead, by the `report()` call above
      // with full structured context. See `persistenceFailed` and
      // `node-context-factory.test.ts` ("throws no key or driver detail").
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

// ── Factory ────────────────────────────────────────────────────────────────

/**
 * Resolve TTL values for a DAG — per-DAG overrides (from fugue.yaml) take
 * precedence. Values converted from ms (config) to seconds (Redis EX).
 *
 * @satisfies FR-041
 */
export const resolveTtl = (dag: RegisteredDag): ResolvedTtl => {
  const cacheTtlMs = dag.config.cacheTtlMs;
  const checkpointTtlMs = dag.config.checkpointTtlMs;

  return {
    cacheTtlSec: cacheTtlMs !== undefined ? Math.ceil(cacheTtlMs / 1000) : undefined,
    checkpointTtlSec: checkpointTtlMs !== undefined ? Math.ceil(checkpointTtlMs / 1000) : undefined,
  };
};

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
 * The run's spend ledger: the shared one, unless it is the redis fallback and
 * the Redis port can back a durable per-run ledger — then that ledger, plus
 * the commit that writes a checkpoint and retains its spend together when the
 * DAG declares a checkpoint TTL.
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
  const spendTtlSec = checkpointTtlSec === undefined
    ? undefined
    : Math.max(checkpointTtlSec, resumableRunTtlSec ?? checkpointTtlSec);
  const ledger = createRedisSpendLedger({
    redis: ledgerRedis.value,
    tenant,
    dagId,
    ...(spendTtlSec !== undefined ? { ttlSec: spendTtlSec } : {}),
  });
  if (checkpointTtlSec === undefined || spendTtlSec === undefined) return { ledger };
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

  // One binding for the optional field: all three exits below carry it
  // identically, and `checkpointCommit` is fully resolved by this point.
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

// `NodeContextForDag` lives in `domain/run-context.ts`: the contract of the
// `createContext` port belongs to the domain, not this adapter (the HTTP layer
// names it without importing adapter modules).

/**
 * Everything beyond the five arguments a caller always has in hand, as named
 * fields so a transposition is a type error. Every field is optional, and
 * every default is the safe one.
 */
export interface CreateNodeContextOptions {
  /**
   * The worker's resolved routed `Tenant.id` (FR-013 / SC-001 / ADR-0067). When
   * provided it is the AUTHORITATIVE tenant axis for EVERY Redis key this context
   * produces — the SAME `routedTenant` the token / HITL / run-lock stores key on
   * (`host.ts`), so all of a tenant's keys share ONE `fugue:<tenant>:` namespace.
   * Already a branded `TenantId` (shape-validated at the supervisor boundary), so
   * no re-derivation/parse is needed. When OMITTED (the single-tenant `main.ts`
   * path and unit tests that exercise the derivation directly) the tenant falls
   * back to the `dag.team` derivation below.
   */
  readonly routedTenant?: TenantId;
  /** Retention of authoritative resumable state (for example HITL run TTL). */
  readonly resumableRunTtlSec?: number;
}

/**
 * Construct the BASE NodeContext for a specific DAG execution, returned with
 * the run's authority, handed through by identity.
 *
 * The base context carries boot-scoped static non-LLM clients plus run-scoped
 * metered facades built from boot-scoped LLM authority (`extractClients` over
 * registered handles is the single trust-boundary cast; see
 * capability-manager.ts). Per-invocation AUTHORITY is layered on TOP of this
 * base, per node, by the framework when the run's minting authority is wired
 * into the kernel: the run-authority lifecycle builds that one handle per
 * bracket (`mintingAuthorityOf`, INV-6), and each node's declared
 * `"<provider>:<operation>"` scopes are minted into narrowed handles AT
 * DISPATCH and merged over this base, while plain capabilities
 * (`http`/`db`/`llm`/…) keep their static client. An unbrokered run is given
 * no minting authority and uses the base context unchanged.
 *
 * Nothing here reads the authority: who a node acts as is the lifecycle's
 * decision, and an unmapped DAG was already refused at admission
 * (`agent-client-unmapped`), so building a context never fails closed on the
 * agent client map.
 *
 * Pools stay boot-scoped (FR-205).
 *
 * @satisfies FR-013 — Cache key isolation
 * @satisfies FR-013 — Checkpoint key isolation, canonical and mapped alike
 * @satisfies FR-032 — Caller-supplied runId + AbortSignal
 * @satisfies FR-041 — Per-DAG TTL overrides
 * @satisfies SC-008 (host spec: cross-DAG cache isolation — not the
 *   identity-scoped-capabilities token-dedup SC-008)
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
    llm,
    budget: authority.budget,
    cache,
    checkpointWriter,
    signal,
    contentFilter: shared.contentFilter,
    prompts: promptAccess(dag, shared),
    capabilities: withRunCheckpointer(capabilities, checkpointer),
  });

  return { ctx, authority: runAuthority, meterMintedLlm };
};

/**
 * The run's Redis-backed storage, all under its `fugue:<tenant>:<dagId>:<runId>`
 * namespace: the cache, the checkpoint writer, and the checkpointer a map node
 * reads back through (`null` when the Redis port cannot serve one).
 */
const createRunStorage = (
  shared: SharedInfra,
  { tenant, dagId, runId }: CheckpointRunNamespace,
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

  // The READ side of the same boundary (F1 PR-B). A `map` node declares
  // `requires: ["checkpointer"]` unconditionally, because a partial fan is only
  // resumable if the completed indices can be read back — the write-only
  // `checkpointWriter` above cannot do that.
  //
  // Per-run, not boot-scoped, for exactly the reason the writer is: the key
  // namespace is `fugue:<tenant>:<dagId>:<runId>:…` and none of those three are
  // known until the run is. `buildRuntimeCapabilities` therefore cannot hold it.
  //
  // A `RedisPort` without the two hash primitives yields no capability rather
  // than a half-wired one. That is deliberate and it is the SAFE branch: the
  // framework's capability gate then refuses any DAG containing a map node
  // before its first node runs, with a `missing-capability` error naming the
  // node — instead of a `TypeError` mid-fan, after the run has already spent.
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
const promptAccess = (dag: RegisteredDag, shared: SharedInfra) => {
  const dagPrompts = dag.prompts;
  return dagPrompts.size > 0
    ? { get: (name: string) => dagPrompts.get(name) ?? null }
    : shared.prompts ?? { get: () => null };
};

/**
 * The boot-scoped static client set, plus the one capability that cannot be
 * boot-scoped because its identity is the run itself (see `createRunStorage`).
 * Per-node minted scope handles (when the run has a minting authority) are merged OVER this
 * by the framework at dispatch.
 */
const withRunCheckpointer = (
  capabilities: ReturnType<typeof extractClients>,
  checkpointer: ReturnType<typeof createNamespacedCheckpointer> | null,
) =>
  checkpointer === null
    ? capabilities
    : { ...capabilities, [CHECKPOINTER_CAPABILITY]: checkpointer };

/**
 * RunStore adapters (ADR-0060), in-memory (tests/dev) and Redis. The run store
 * is the durable source of truth for a HITL run; the queue is only a wake-up
 * trigger. Both stores encode and read metadata through run-record-codec.ts,
 * the one minter of CT-1's RecordedRun.
 *
 * Redis key layout (checkpoint split from metadata so per-transition checkpoint
 * writes never race the status writes), tenant-prefixed (AD-4 / FR-013 / SC-001):
 *   fugue:<tenant>:hitl:run:<runId>   →  JSON RunMetadata (record minus checkpoint)
 *   fugue:<tenant>:hitl:ckpt:<runId>  →  initially a complete creation intent;
 *                                        then the envelope `{checkpoint, approvals}`
 *                                        (the framework `toJson` checkpoint and every
 *                                        consumed decision's ApprovalRecord, FR-028)
 *   fugue:<tenant>:hitl:active        →  SET of non-terminal run ids
 *   fugue:<tenant>:hitl:lock:<runId>  →  queue-worker lease-fence token
 *   fugue:<tenant>:hitl:exec:<runId>  →  TTL-bound execution-generation token
 *
 * Security (AD-4 / FR-013 / SC-001): the Redis store is bound to one
 * `TenantId`; under the per-tenant Redis ACL (`~fugue:<tenant>:*`) it cannot
 * name another tenant's keys.
 */

import { isJsonObject } from "../json-object.js";
import { runLeaseKey } from "./run-lease-key.js";
import { DecidedAtMsSchema, NodeIdSchema, persistedPerChannel } from "./persisted-approval.js";
import {
  encodeReadable,
  parseRunCreationIntent,
  parseStoredMeta,
  serializeRunCreationIntent,
  serializeRunMeta,
  type StoredMetaFault,
} from "./run-record-codec.js";
import { z } from "zod";
import { ok, err, safeErrorMessage, tryRunId, fromJson } from "@fuguejs/framework";
import type { HumanAction, Result, RunId } from "@fuguejs/framework";
import type { HostError } from "../../domain/host-error.js";
import { internalInvariantViolated } from "../../domain/host-error.js";
import { createReauthorizationCommit } from "../../adapters/delegated-custody-store-redis.js";
import type {
  CommitReauthorization,
  ReauthorizationCommitFault,
  ReauthorizedRecord,
  RecordVersion,
  Reestablished,
} from "../../domain/delegated-custody-contract.js";
import { parseRecordTtlSeconds, planReauthorizedRecord } from "../../domain/delegated-custody.js";
import { decideReauthorizationCommit } from "../../domain/port/delegated-custody-store.js";
import type { ExpiringBytes } from "../../domain/port/delegated-custody-store.js";
import type { ReauthorizedRecordRefusal } from "../../domain/delegated-custody.js";
import { match } from "ts-pattern";
import type { TenantId } from "../../domain/tenant.js";
import type { HitlRedisPort, LogPort } from "../../ports.js";
import { createRunExecutionFenceAuthority, createRunLeaseAuthority } from "../ports.js";
import { logWithoutThrowing } from "../../diagnostic-logging.js";
import type {
  ReauthorizationMark,
  RunCancelOutcome,
  RunCreationOutcome,
  RunExecutionFence,
  RunExecutionFenceAuthority,
  RunLease,
  RunLeaseVerifier,
  RunStorePort,
  VersionedRun,
} from "../ports.js";
import { tryRunTimestampMs } from "../types.js";
import type {
  ApprovalRecord,
  CheckpointEnvelope,
  QueuedRunRecord,
  RunMetadata,
  RunMetadataFields,
  RunRecord,
  RunTimestampMs,
} from "../types.js";
import { epochMsOf } from "../../domain/duration.js";
import { delegatedBoundOf } from "../../domain/run-authority.js";
import { describeRunStatusRefusal, isTerminalRunStatus, transitionRunStatus } from "../run-status.js";
import type { RunStatusRefusal, WorkerStatusUpdate } from "../run-status.js";

/** Every `HumanAction` kind, keyed by itself: the mapped type makes the list exhaustive. */
const HUMAN_ACTION_KINDS: { readonly [K in HumanAction["kind"]]: K } = {
  approve: "approve",
  "approve-with-edit": "approve-with-edit",
  reject: "reject",
  reroute: "reroute",
};

const approvalRecordFields = { nodeId: NodeIdSchema, action: z.enum(HUMAN_ACTION_KINDS), decidedAtMs: DecidedAtMsSchema } as const;

const ApprovalRecordSchema: z.ZodType<ApprovalRecord> = persistedPerChannel(approvalRecordFields);

/** What the checkpoint key holds once a slice has written it: the framework checkpoint and the run's approvals. */
const CheckpointEnvelopeSchema: z.ZodType<CheckpointEnvelope> = z.strictObject({
  checkpoint: z.string(),
  approvals: z.array(ApprovalRecordSchema).readonly(),
});

const envelopeOfCreation = (checkpoint: string): CheckpointEnvelope => ({ checkpoint, approvals: [] });

const parseCheckpointEnvelope = (raw: unknown): Result<CheckpointEnvelope, string> => {
  const parsed = CheckpointEnvelopeSchema.safeParse(raw);
  return parsed.success ? ok(parsed.data) : err(parsed.error.message);
};

const serializeCheckpointEnvelope = (envelope: CheckpointEnvelope): Result<string, HostError> =>
  encodeReadable(envelope, envelope, parseCheckpointEnvelope, {
    operation: "serializeCheckpointEnvelope",
    root: "checkpoint",
    subject: "checkpoint envelope",
  });

const lifecycleUpdateRefused = (runId: RunId, refusal: RunStatusRefusal): Result<never, HostError> =>
  err({
    kind: "internal-invariant-violated",
    message: `invalid run '${runId}' lifecycle update: ${describeRunStatusRefusal(refusal)}`,
    context: {},
  });

const runAlreadyExists = (runId: RunId): Result<never, HostError> =>
  err({ kind: "internal-invariant-violated", message: `run '${runId}' already exists`, context: {} });

const metadataOf = ({ checkpoint: _checkpoint, approvals: _approvals, ...metadata }: RunRecord): RunMetadata => metadata;

const leaseLost = (lease: RunLease): Result<never, HostError> =>
  err({ kind: "run-lease-lost", runId: lease.runId });

const parseExecutionTimeout = (timeoutMs: number): Result<number, HostError> =>
  Number.isSafeInteger(timeoutMs) && timeoutMs > 0
    ? ok(timeoutMs)
    : err({
        kind: "internal-invariant-violated",
        message: "HITL execution timeout must be a positive safe integer",
        context: {},
      });

const readRunTimestamp = (now: () => number): Result<RunTimestampMs, HostError> => {
  try {
    const timestamp = tryRunTimestampMs(now());
    return timestamp.ok
      ? timestamp
      : err({
          kind: "internal-invariant-violated",
          message: `HITL clock returned an invalid timestamp: ${timestamp.error}`,
          context: {},
        });
  } catch (error) {
    return err({
      kind: "internal-invariant-violated",
      message: `HITL clock threw while stamping run status: ${safeErrorMessage(error)}`,
      context: {},
    });
  }
};

const readExecutionToken = (source: () => string): Result<string, HostError> => {
  try {
    const token = source();
    return typeof token === "string" && token.length > 0
      ? ok(token)
      : err({
          kind: "internal-invariant-violated",
          message: "HITL execution token source returned an empty or non-string token",
          context: {},
        });
  } catch (error) {
    return err({
      kind: "internal-invariant-violated",
      message: `HITL execution token source threw: ${safeErrorMessage(error)}`,
      context: {},
    });
  }
};

/**
 * Whether persisted run metadata carries a terminal status, for the
 * active-index self-heal (ADR-0074). Total: a corrupt record is reported so
 * the caller logs it and still counts it as live, so one corrupt record never
 * blocks the whole gate.
 */
type PersistedStatusVerdict =
  | { readonly kind: "terminal" }
  | { readonly kind: "live" }
  | { readonly kind: "corrupt"; readonly parseError: string };

const parsePersistedStatus = (raw: string): PersistedStatusVerdict => {
  const parsed = parseStoredMeta(raw);
  if (!parsed.ok) return { kind: "corrupt", parseError: parsed.error.error };
  return isTerminalRunStatus(parsed.value.status) ? { kind: "terminal" } : { kind: "live" };
};

/** The one issuer of a `RecordVersion` (CT-3): always called with the bytes a store just read. */
const recordVersionOf = (runId: RunId, key: string, raw: string): RecordVersion =>
  ({ runId, key, raw }) as RecordVersion;

/**
 * In-memory counterpart of Redis lease-token ownership: acquiring a successor
 * replaces the prior token, so a stale lease is fenced as in production.
 */
export interface InMemoryRunLeaseAuthority {
  acquire(runId: RunId, ownerToken?: string, signal?: AbortSignal): RunLease;
  owns(lease: RunLease): boolean;
}

export const createInMemoryRunLeaseAuthority = (
  newOwnerToken: () => string = () => crypto.randomUUID(),
): InMemoryRunLeaseAuthority => {
  const owners = new Map<RunId, string>();
  const authority = createRunLeaseAuthority();
  return {
    acquire(runId, ownerToken = newOwnerToken(), signal = new AbortController().signal) {
      owners.set(runId, ownerToken);
      return authority.issuer.issue(runId, ownerToken, signal, new AbortController().signal);
    },
    owns(lease) {
      const ownerToken = authority.verifier.ownerToken(lease);
      return ownerToken !== null && owners.get(lease.runId) === ownerToken;
    },
  };
};

/**
 * The record TTL the in-memory store plans a re-authorization against: the
 * host's default `HITL_RUN_TTL_SEC`, so it refuses what the Redis store would.
 */
const IN_MEMORY_RECORD_TTL_SEC = 604_800;

/**
 * In-memory run store with the Redis adapter's semantics. Exposes `_runs`,
 * `_active` and `_custody` (what a re-authorization committed) for assertions.
 */
export const createInMemoryRunStore = (
  leases: Pick<InMemoryRunLeaseAuthority, "owns">,
  now: () => number = Date.now,
): RunStorePort & {
  readonly _runs: ReadonlyMap<string, RunRecord>;
  readonly _active: ReadonlySet<string>;
  /** The at-rest bytes and TTL each re-authorization committed, as the Redis commit would write them. */
  readonly _custody: ReadonlyMap<string, ExpiringBytes>;
} => {
  const state: InMemoryRunStoreState = {
    runs: new Map<string, RunRecord>(),
    active: new Set<string>(),
    custody: new Map<string, ExpiringBytes>(),
    leases,
    now,
    executionFences: createRunExecutionFenceAuthority(),
    executionDeadlines: new WeakMap<RunExecutionFence, number>(),
  };
  const { runs, active, custody } = state;
  return {
    _runs: runs,
    _active: active,
    _custody: custody,
    async create(record) {
      if (runs.has(record.runId)) return runAlreadyExists(record.runId);
      // The Redis store's encoding (its refusals first), then its read of the metadata bytes.
      const encoded = encodeRunCreation(record);
      if (!encoded.ok) return encoded;
      const metadata = readStoredMeta(record.runId, encoded.value.meta, undefined);
      if (!metadata.ok) return metadata;
      runs.set(record.runId, { ...metadata.value, checkpoint: record.checkpoint, approvals: [] });
      active.add(record.runId);
      return ok({ kind: "created" });
    },
    async get(runId) {
      return ok(runs.get(runId) ?? null);
    },
    async getMetadata(runId) {
      const record = runs.get(runId);
      return ok(record === undefined ? null : metadataOf(record));
    },
    async cancel(runId) {
      const r = runs.get(runId);
      if (r === undefined) return err({ kind: "run-not-found", runId });
      if (r.status.kind === "cancelled") {
        active.delete(runId);
        return ok({ kind: "already-cancelled", record: metadataOf(r) });
      }
      if (isTerminalRunStatus(r.status)) {
        active.delete(runId);
        return ok({ kind: "already-ended", record: metadataOf(r) });
      }
      const updatedAtMs = readRunTimestamp(now);
      if (!updatedAtMs.ok) return updatedAtMs;
      const updated = withStoredMetadata(r, { ...metadataOf(r), status: { kind: "cancelled" }, updatedAtMs: updatedAtMs.value });
      if (!updated.ok) return updated;
      runs.set(runId, updated.value);
      active.delete(runId);
      return ok({ kind: "cancelled", record: metadataOf(updated.value) });
    },
    beginExecution: (lease, timeoutMs) => beginInMemoryExecution(state, lease, timeoutMs),
    saveCheckpoint: (lease, fence, envelope) => saveInMemoryCheckpoint(state, lease, fence, envelope),
    setStatus: (lease, status) => setInMemoryStatus(state, lease, status),
    async countActiveRuns() {
      return ok(inspectInMemoryActiveIndex(state).length);
    },
    async listActiveRunIds() {
      return ok(inspectInMemoryActiveIndex(state));
    },
    getRunVersioned: async (runId) => readInMemoryRunVersioned(state, runId),
    markReauthorized: (version, reestablished) =>
      markReauthorized(
        { keyOf: inMemoryKey, ttlSec: IN_MEMORY_RECORD_TTL_SEC, now, logger: undefined, commit: inMemoryReauthorizationCommit(state) },
        version,
        reestablished,
      ),
  };
};

const inMemoryKey = (runId: RunId): string => `memory:hitl:run:${runId}`;

const inMemoryBytesOf = (record: RunRecord): Result<string, HostError> => serializeRunMeta(metadataOf(record));

/** `record` with its metadata replaced by `fields`, encoded and parsed back, so every held record is a parse's value. */
const withStoredMetadata = (record: RunRecord, fields: RunMetadataFields): Result<RunRecord, HostError> => {
  const encoded = serializeRunMeta(fields);
  if (!encoded.ok) return encoded;
  const metadata = readStoredMeta(record.runId, encoded.value, undefined);
  return metadata.ok ? ok({ ...record, ...metadata.value }) : metadata;
};

const readInMemoryRunVersioned = (
  { runs }: InMemoryRunStoreState,
  runId: RunId,
): Result<VersionedRun | undefined, HostError> => {
  const record = runs.get(runId);
  if (record === undefined) return ok(undefined);
  const raw = inMemoryBytesOf(record);
  return raw.ok ? ok({ record: metadataOf(record), version: recordVersionOf(runId, inMemoryKey(runId), raw.value) }) : raw;
};

/**
 * The metadata `next` reads back as, when `stored` still encodes to `expected`.
 * Every record held was written through the encoding, so it encodes again; were
 * one not to, that is an Err, never folded into a lost race.
 */
const replaceInMemoryBytes = (stored: RunRecord, expected: string, next: string): Result<RunMetadata | "not-current", HostError> => {
  const held = inMemoryBytesOf(stored);
  if (!held.ok) return held;
  return held.value === expected ? readStoredMeta(stored.runId, next, undefined) : ok("not-current");
};

/**
 * The re-authorization commit in memory: what the Redis commit decides, then
 * compared and written with nothing awaited between, so nothing interleaves.
 */
export const inMemoryReauthorizationCommit =
  ({ runs, custody }: Pick<InMemoryRunStoreState, "runs" | "custody">): CommitReauthorization =>
  async (record, reestablished, nowMs) => {
    const decided = decideReauthorizationCommit(record, reestablished, nowMs);
    if (!decided.ok) return decided;
    const { replaces, record: recordBytes, custody: custodyBytes } = decided.value;
    const { runId } = replaces;
    const stored = runs.get(runId);
    if (stored === undefined) return ok("not-current");
    const marked = replaceInMemoryBytes(stored, replaces.raw, recordBytes.value);
    if (!marked.ok) return err({ kind: "store-failed", error: marked.error });
    if (marked.value === "not-current") return ok("not-current");
    runs.set(runId, { ...stored, ...marked.value });
    custody.set(runId, custodyBytes);
    return ok("committed");
  };

interface InMemoryRunStoreState {
  readonly runs: Map<string, RunRecord>;
  readonly active: Set<string>;
  readonly custody: Map<string, ExpiringBytes>;
  readonly leases: Pick<InMemoryRunLeaseAuthority, "owns">;
  readonly now: () => number;
  readonly executionFences: RunExecutionFenceAuthority;
  readonly executionDeadlines: WeakMap<RunExecutionFence, number>;
}

/** Drop settled or vanished runs from the index, then list what is left. */
const inspectInMemoryActiveIndex = ({ runs, active }: InMemoryRunStoreState): readonly RunId[] => {
  for (const id of [...active]) {
    const record = runs.get(id);
    if (record === undefined || isTerminalRunStatus(record.status)) active.delete(id);
  }
  return [...active] as RunId[];
};

const beginInMemoryExecution = async (
  state: InMemoryRunStoreState,
  lease: RunLease,
  timeoutMs: number,
): Promise<Result<RunExecutionFence, HostError>> => {
  if (!state.leases.owns(lease)) return leaseLost(lease);
  const parsedTimeout = parseExecutionTimeout(timeoutMs);
  if (!parsedTimeout.ok) return parsedTimeout;
  const startedAt = readRunTimestamp(state.now);
  if (!startedAt.ok) return startedAt;
  const deadline = startedAt.value + parsedTimeout.value;
  if (!Number.isSafeInteger(deadline)) {
    return err({
      kind: "internal-invariant-violated",
      message: "HITL execution deadline exceeds the safe timestamp domain",
      context: {},
    });
  }
  const fence = state.executionFences.issue(lease.runId, crypto.randomUUID());
  state.executionDeadlines.set(fence, deadline);
  return ok(fence);
};

const saveInMemoryCheckpoint = async (
  { runs, leases, now, executionFences, executionDeadlines }: InMemoryRunStoreState,
  lease: RunLease,
  fence: RunExecutionFence,
  envelope: CheckpointEnvelope,
): Promise<Result<void, HostError>> => {
  if (!leases.owns(lease)) return leaseLost(lease);
  const committedAt = readRunTimestamp(now);
  if (!committedAt.ok) return committedAt;
  if (
    fence.runId !== lease.runId ||
    executionFences.token(fence) === null ||
    (executionDeadlines.get(fence) ?? -1) <= committedAt.value
  ) {
    return leaseLost(lease);
  }
  const r = runs.get(lease.runId);
  if (!r) return err({ kind: "run-not-found", runId: lease.runId });
  runs.set(lease.runId, { ...r, checkpoint: envelope.checkpoint, approvals: envelope.approvals });
  return ok(undefined);
};

const setInMemoryStatus = async (
  { runs, active, leases, now }: InMemoryRunStoreState,
  lease: RunLease,
  status: WorkerStatusUpdate,
): Promise<Result<void, HostError>> => {
  if (!leases.owns(lease)) return leaseLost(lease);
  const r = runs.get(lease.runId);
  if (!r) return err({ kind: "run-not-found", runId: lease.runId });
  const transition = transitionRunStatus(r.status, status);
  if (!transition.ok) return lifecycleUpdateRefused(lease.runId, transition.error);
  if (isTerminalRunStatus(r.status)) {
    active.delete(lease.runId);
    return ok(undefined);
  }
  const updatedAtMs = readRunTimestamp(now);
  if (!updatedAtMs.ok) return updatedAtMs;
  const updated = withStoredMetadata(r, { ...metadataOf(r), status: transition.value, updatedAtMs: updatedAtMs.value });
  if (!updated.ok) return updated;
  runs.set(lease.runId, updated.value);
  if (isTerminalRunStatus(transition.value)) active.delete(lease.runId); // settled → leave the index
  return ok(undefined);
};

/** The run record's Redis key; the supervisor's run-owner lookup reads the same key. */
export const runRecordKey = (tenant: TenantId, runId: RunId): string => `fugue:${tenant}:hitl:run:${runId}`;
const runKey = runRecordKey;
const ckptKey = (tenant: TenantId, runId: RunId): string => `fugue:${tenant}:hitl:ckpt:${runId}`;
const executionKey = (tenant: TenantId, runId: RunId): string => `fugue:${tenant}:hitl:exec:${runId}`;
/**
 * The active-run index SET (ADR-0074): non-terminal run ids, read via
 * `sMembers` (the per-tenant ACL denies `scan`, ADR-0067) for the
 * `maxQueuedRuns` gate.
 */
const activeKey = (tenant: TenantId): string => `fugue:${tenant}:hitl:active`;

interface RedisRunStoreConfig {
  /** TTL applied to run keys on every write, in seconds. */
  readonly ttlSec: number;
  readonly now?: () => number;
  readonly newExecutionToken?: () => string;
}

interface EncodedRunCreation {
  /** The publication point. */
  readonly meta: string;
  /** Complete creation record prepared before metadata publication. */
  readonly preparation: string;
  /** The recoverable form of the preparation, preserved when publication is uncertain. */
  readonly intent: string;
}

/** Serialize the three records a create writes; the first failure wins, in write order. */
const encodeRunCreation = (record: QueuedRunRecord): Result<EncodedRunCreation, HostError> => {
  const { checkpoint, ...meta } = record;
  const encodedMeta = serializeRunMeta(meta);
  if (!encodedMeta.ok) return encodedMeta;
  const encodedPreparation = serializeRunCreationIntent("run-creation-preparation", meta, checkpoint);
  if (!encodedPreparation.ok) return encodedPreparation;
  const encodedIntent = serializeRunCreationIntent("run-creation-intent", meta, checkpoint);
  if (!encodedIntent.ok) return encodedIntent;
  return ok({ meta: encodedMeta.value, preparation: encodedPreparation.value, intent: encodedIntent.value });
};

/**
 * The checkpoint key's value, decoded: a slice's checkpoint envelope, a
 * prepared create (written before metadata publication, not recoverable on
 * its own), or a creation intent (recoverable: it carries the metadata).
 */
type DecodedCheckpoint =
  | { readonly kind: "checkpoint-envelope"; readonly envelope: CheckpointEnvelope }
  | { readonly kind: "prepared-create"; readonly envelope: CheckpointEnvelope }
  | {
      readonly kind: "recoverable-intent";
      readonly envelope: CheckpointEnvelope;
      readonly metadata: RunMetadata;
    };

const corruptStored = (runId: RunId, what: string): Result<never, HostError> =>
  err({ kind: "internal-invariant-violated", message: `corrupt ${what} for '${runId}'`, context: {} });

const isCreationIntent = (decoded: unknown): boolean =>
  isJsonObject(decoded) && (decoded.kind === "run-creation-preparation" || decoded.kind === "run-creation-intent");

const decodeStoredCheckpoint = (
  runId: RunId,
  raw: string,
  logger?: LogPort,
): Result<DecodedCheckpoint, HostError> => {
  let decoded: unknown;
  try {
    decoded = fromJson(raw);
  } catch (error) {
    logWithoutThrowing(logger, "error", "hitl: corrupt stored checkpoint (malformed or non-canonical serialization)", {
      runId,
      error: safeErrorMessage(error),
    });
    return corruptStored(runId, "checkpoint");
  }
  if (!isCreationIntent(decoded)) {
    const envelope = CheckpointEnvelopeSchema.safeParse(decoded);
    if (envelope.success) return ok({ kind: "checkpoint-envelope", envelope: envelope.data });
    logWithoutThrowing(logger, "error", "hitl: corrupt stored checkpoint envelope", { runId, error: envelope.error.message });
    return corruptStored(runId, "checkpoint");
  }
  const intent = parseRunCreationIntent(decoded);
  if (!intent.ok) {
    logWithoutThrowing(logger, "error", "hitl: corrupt stored run creation intent", {
      runId,
      error: intent.error,
    });
    return corruptStored(runId, "HITL run creation intent");
  }
  const envelope = envelopeOfCreation(intent.value.checkpoint);
  return intent.value.kind === "run-creation-intent"
    ? ok({ kind: "recoverable-intent", envelope, metadata: intent.value.metadata })
    : ok({ kind: "prepared-create", envelope });
};

interface RedisRunStoreDeps {
  readonly redis: HitlRedisPort;
  readonly tenant: TenantId;
  readonly leases: RunLeaseVerifier;
  readonly logger: LogPort | undefined;
  readonly expiry: { readonly expiresInSec: number };
  readonly now: () => number;
  readonly newExecutionToken: () => string;
  readonly executionFences: RunExecutionFenceAuthority;
}

export const createRedisRunStore = (
  redis: HitlRedisPort,
  tenant: TenantId,
  config: RedisRunStoreConfig,
  leases: RunLeaseVerifier,
  logger?: LogPort,
): RunStorePort => {
  const deps: RedisRunStoreDeps = {
    redis,
    tenant,
    leases,
    logger,
    expiry: { expiresInSec: config.ttlSec },
    now: config.now ?? Date.now,
    newExecutionToken: config.newExecutionToken ?? (() => crypto.randomUUID()),
    executionFences: createRunExecutionFenceAuthority(),
  };
  return {
    create: (record) => createRedisRun(deps, record),
    get: (runId) => getRedisRun(deps, runId),
    getMetadata: (runId) => readMeta(deps, runId),
    cancel: (runId) => cancelRedisRun(deps, runId),
    beginExecution: (lease, timeoutMs) => beginRedisExecution(deps, lease, timeoutMs),
    saveCheckpoint: (lease, fence, envelope) => saveRedisCheckpoint(deps, lease, fence, envelope),
    setStatus: (lease, status) => setRedisStatus(deps, lease, status),

    async countActiveRuns() {
      const active = await inspectActiveIndex(deps);
      return active.ok ? ok(active.value.conservativeCount) : active;
    },

    async listActiveRunIds() {
      const active = await inspectActiveIndex(deps);
      return active.ok ? ok(active.value.runIds) : active;
    },

    getRunVersioned: (runId) => getRedisRunVersioned(deps, runId),
    markReauthorized: (version, reestablished) =>
      markReauthorized(
        {
          keyOf: (runId) => runKey(tenant, runId),
          ttlSec: deps.expiry.expiresInSec,
          now: deps.now,
          logger,
          commit: createReauthorizationCommit(redis, tenant),
        },
        version,
        reestablished,
      ),
  };
};

type MetaWriteOutcome = "written" | "stale";

/** Compared-and-written against the exact metadata bytes read, so a concurrent terminal write is never overwritten. */
const writeMeta = async (
  { redis, tenant, leases, expiry }: RedisRunStoreDeps,
  lease: RunLease,
  meta: RunMetadata,
  expectedRaw: string | null,
): Promise<Result<MetaWriteOutcome, HostError>> => {
  const ownerToken = leases.ownerToken(lease);
  if (ownerToken === null) return leaseLost(lease);
  const encoded = serializeRunMeta(meta);
  if (!encoded.ok) return encoded;
  const leaseGuard = { key: runLeaseKey(tenant, lease.runId), expectedValue: ownerToken };
  const write = { key: runKey(tenant, lease.runId), value: encoded.value, opts: expiry };
  const res = expectedRaw === null
    ? await redis.setIfValue(leaseGuard.key, leaseGuard.expectedValue, write.key, write.value, expiry)
    : await redis.setAllIfValues([leaseGuard, { key: write.key, expectedValue: expectedRaw }], [write]);
  if (!res.ok) return err(res.error);
  if (res.value) return ok("written");
  const owned = await redis.get(leaseGuard.key);
  if (!owned.ok) return err(owned.error);
  return owned.value === ownerToken ? ok("stale") : leaseLost(lease);
};

const removePreparedCreate = async (
  { redis, tenant, logger }: RedisRunStoreDeps,
  runId: RunId,
  checkpoint: string,
): Promise<void> => {
  const [index, preparedCheckpoint] = await Promise.all([
    redis.sRem(activeKey(tenant), runId),
    redis.compareAndDelete(ckptKey(tenant, runId), checkpoint),
  ]);
  if (!index.ok) {
    logWithoutThrowing(logger, "warn", "hitl: failed to remove active index after unpublished create", {
      runId,
      error: index.error.kind,
    });
  }
  if (!preparedCheckpoint.ok) {
    logWithoutThrowing(logger, "warn", "hitl: failed to remove checkpoint after unpublished create", {
      runId,
      error: preparedCheckpoint.error.kind,
    });
  }
};

const compensateAmbiguousPublication = async (
  deps: RedisRunStoreDeps,
  runId: RunId,
  checkpoint: string,
  encodedMeta: string,
): Promise<boolean> => {
  const { redis, tenant, logger } = deps;
  const publishedMeta = await redis.compareAndDelete(
    runKey(tenant, runId),
    encodedMeta,
  );
  if (!publishedMeta.ok) {
    logWithoutThrowing(logger, "warn", "hitl: failed to remove ambiguously published metadata after create failure", {
      runId,
      error: publishedMeta.error.kind,
    });
    return false;
  }

  let exactMetadataAbsent = publishedMeta.value;
  if (!exactMetadataAbsent) {
    const observed = await redis.get(runKey(tenant, runId));
    if (!observed.ok) {
      logWithoutThrowing(logger, "warn", "hitl: failed to verify metadata absence after create compensation", {
        runId,
        error: observed.error.kind,
      });
      return false;
    }
    exactMetadataAbsent = observed.value !== encodedMeta;
  }

  if (exactMetadataAbsent) await removePreparedCreate(deps, runId, checkpoint);
  return exactMetadataAbsent;
};

/**
 * The metadata `SET NX` errored: its acknowledgement may have been lost after
 * Redis committed it. Compensate when the exact metadata is provably absent,
 * otherwise preserve a recoverable creation intent and report uncertainty.
 */
const resolveFailedPublication = async (
  deps: RedisRunStoreDeps,
  runId: RunId,
  encoded: EncodedRunCreation,
  publishError: HostError,
): Promise<Result<RunCreationOutcome, HostError>> => {
  const { redis, tenant, logger, expiry } = deps;
  const exactMetadataAbsent = await compensateAmbiguousPublication(deps, runId, encoded.preparation, encoded.meta);
  if (exactMetadataAbsent) return err(publishError);
  const preserved = await redis.setIfValue(
    ckptKey(tenant, runId),
    encoded.preparation,
    ckptKey(tenant, runId),
    encoded.intent,
    expiry,
  );
  if (!preserved.ok) {
    logWithoutThrowing(logger, "warn", "hitl: failed to preserve recoverable creation intent", {
      runId,
      error: preserved.error.kind,
    });
  }
  if (preserved.ok && preserved.value) {
    logWithoutThrowing(logger, "error", "hitl: run metadata publication acknowledgement is uncertain — treating recoverable intent as accepted", {
      runId,
      error: publishError.kind,
    });
    return ok({ kind: "publication-uncertain" });
  }
  const observed = await redis.get(runKey(tenant, runId));
  if (observed.ok && observed.value === encoded.meta) {
    return ok({ kind: "publication-uncertain" });
  }
  await removePreparedCreate(deps, runId, encoded.preparation);
  return err(publishError);
};

interface StoredMetaRead {
  readonly raw: string | null;
  readonly metadata: RunMetadata | null;
}

const readMetaWithRaw = async (
  { redis, tenant, logger }: RedisRunStoreDeps,
  runId: RunId,
): Promise<Result<StoredMetaRead, HostError>> => {
  const res = await redis.get(runKey(tenant, runId));
  if (!res.ok) return err(res.error);
  if (res.value === null) {
    const checkpoint = await redis.get(ckptKey(tenant, runId));
    if (!checkpoint.ok) return err(checkpoint.error);
    if (checkpoint.value === null) return ok({ raw: null, metadata: null });
    const decoded = decodeStoredCheckpoint(runId, checkpoint.value, logger);
    if (!decoded.ok) return decoded;
    return ok({
      raw: null,
      metadata: decoded.value.kind === "recoverable-intent" ? decoded.value.metadata : null,
    });
  }
  const metadata = readStoredMeta(runId, res.value, logger);
  return metadata.ok ? ok({ raw: res.value, metadata: metadata.value }) : metadata;
};

const readMeta = async (
  deps: RedisRunStoreDeps,
  runId: RunId,
): Promise<Result<RunMetadata | null, HostError>> => {
  const stored = await readMetaWithRaw(deps, runId);
  return stored.ok ? ok(stored.value.metadata) : stored;
};

const CANCEL_OR_STATUS_ATTEMPTS = 8;

const cancelRedisRun = async (
  deps: RedisRunStoreDeps,
  runId: RunId,
): Promise<Result<RunCancelOutcome, HostError>> => {
  const { redis, tenant, expiry } = deps;
  for (let attempt = 0; attempt < CANCEL_OR_STATUS_ATTEMPTS; attempt++) {
    const read = await readMetaWithRaw(deps, runId);
    if (!read.ok) return read;
    const metadata = read.value.metadata;
    if (metadata === null) return err({ kind: "run-not-found", runId });
    if (metadata.status.kind === "cancelled") {
      const idx = await redis.sRem(activeKey(tenant), runId);
      if (!idx.ok) return err(idx.error);
      return ok({ kind: "already-cancelled", record: metadata });
    }
    if (isTerminalRunStatus(metadata.status)) {
      const idx = await redis.sRem(activeKey(tenant), runId);
      if (!idx.ok) return err(idx.error);
      return ok({ kind: "already-ended", record: metadata });
    }
    const updatedAtMs = readRunTimestamp(deps.now);
    if (!updatedAtMs.ok) return updatedAtMs;
    const cancelled: RunMetadata = { ...metadata, status: { kind: "cancelled" }, updatedAtMs: updatedAtMs.value };
    const encoded = serializeRunMeta(cancelled);
    if (!encoded.ok) return encoded;
    const key = runKey(tenant, runId);
    const written = read.value.raw === null
      ? await redis.setNx(key, encoded.value, expiry)
      : await redis.setIfValue(key, read.value.raw, key, encoded.value, expiry);
    if (!written.ok) return err(written.error);
    if (!written.value) continue;
    const idx = await redis.sRem(activeKey(tenant), runId);
    if (!idx.ok) return err(idx.error);
    return ok({ kind: "cancelled", record: cancelled });
  }
  return err(internalInvariantViolated(`run '${runId}' cancellation contended with concurrent writes`, { runId }));
};

const STORED_META_FAULT_LOG: { readonly [K in StoredMetaFault["kind"]]: string } = {
  unreadable: "hitl: corrupt run metadata in store (malformed or non-canonical serialization)",
  "invalid-shape": "hitl: corrupt run metadata in store (invalid shape)",
};

/** Anything parseStoredMeta refuses is corrupt, logged once. */
const readStoredMeta = (runId: RunId, stored: string, logger: LogPort | undefined): Result<RunMetadata, HostError> => {
  const parsed = parseStoredMeta(stored);
  if (parsed.ok) return parsed;
  logWithoutThrowing(logger, "error", STORED_META_FAULT_LOG[parsed.error.kind], { runId, error: parsed.error.error });
  return corruptStored(runId, "run metadata");
};

const pruneActiveMember = async (
  { redis, tenant, logger }: RedisRunStoreDeps,
  rawId: string,
  warning: string,
): Promise<boolean> => {
  const pruned = await redis.sRem(activeKey(tenant), rawId);
  if (pruned.ok) return true;
  logWithoutThrowing(logger, "warn", warning, {
    runId: rawId,
    error: pruned.error.kind,
  });
  return false;
};

/**
 * What one active-index member contributes: a run that is listed and counted,
 * a slot that is counted but not runnable, or nothing (pruned, or never a run id).
 */
type ActiveMember =
  | { readonly kind: "runnable"; readonly runId: RunId }
  | { readonly kind: "held" }
  | { readonly kind: "gone" };

const HELD: ActiveMember = { kind: "held" };
const GONE: ActiveMember = { kind: "gone" };

const inspectActiveIndex = async (deps: RedisRunStoreDeps): Promise<Result<{
  readonly runIds: readonly RunId[];
  readonly conservativeCount: number;
}, HostError>> => {
  const members = await deps.redis.sMembers(activeKey(deps.tenant));
  if (!members.ok) return err(members.error);

  const inspected = await Promise.all(members.value.map((rawId) => inspectActiveMember(deps, rawId)));
  const runIds: RunId[] = [];
  let conservativeCount = 0;
  for (const member of inspected) {
    if (!member.ok) return member;
    if (member.value.kind === "runnable") runIds.push(member.value.runId);
    if (member.value.kind !== "gone") conservativeCount++;
  }
  return ok({ runIds, conservativeCount });
};

const inspectActiveMember = async (
  deps: RedisRunStoreDeps,
  rawId: string,
): Promise<Result<ActiveMember, HostError>> => {
  const parsedId = tryRunId(rawId);
  if (!parsedId.ok) {
    // unread-failure: an unparseable member is pruned, its reason is not a run to report
    await pruneActiveMember(deps, rawId, "hitl: active-run index prune failed (invalid run id)");
    return ok(GONE);
  }

  const raw = await deps.redis.get(runKey(deps.tenant, parsedId.value));
  if (!raw.ok) return err(raw.error);
  if (raw.value === null) return inspectUnpublishedMember(deps, rawId, parsedId.value);

  const verdict = parsePersistedStatus(raw.value);
  if (verdict.kind === "terminal") {
    return ok(await prunedOrHeld(
      deps,
      rawId,
      "hitl: active-run index prune failed (terminal entry; count may over-report until next sweep)",
    ));
  }
  if (verdict.kind === "corrupt") {
    logWithoutThrowing(deps.logger, "warn", "hitl: active-run index scan: unparseable run meta treated as live (count may over-report)", {
      runId: rawId,
      error: verdict.parseError,
    });
  }
  return ok({ kind: "runnable", runId: parsedId.value });
};

/** A member whose metadata is absent: a recoverable intent, a raw remnant, or a leaked entry. */
const inspectUnpublishedMember = async (
  deps: RedisRunStoreDeps,
  rawId: string,
  runId: RunId,
): Promise<Result<ActiveMember, HostError>> => {
  // A creation intent is an accepted recovery source for an ambiguously
  // acknowledged publication. Every other remnant is non-runnable and counted
  // conservatively; one corrupt remnant never fails the whole scan.
  const checkpoint = await deps.redis.get(ckptKey(deps.tenant, runId));
  if (!checkpoint.ok) return err(checkpoint.error);
  if (checkpoint.value !== null) {
    const decoded = decodeStoredCheckpoint(runId, checkpoint.value, deps.logger);
    // unread-failure: decode already logged the corruption; the corrupt remnant holds its slot
    if (!decoded.ok) return ok(HELD);
    if (decoded.value.kind === "recoverable-intent") return ok({ kind: "runnable", runId });
    logWithoutThrowing(deps.logger, "warn", "hitl: active-run index scan: checkpoint-only remnant holds a slot (count may over-report)", {
      runId: rawId,
      remnant: decoded.value.kind,
    });
    return ok(HELD);
  }
  // A run that ends leaves the index itself, so this one was never settled: nobody else will say so.
  logWithoutThrowing(deps.logger, "warn", "hitl: an unfinished run's record is gone — it expired or was evicted, and nobody was told", { runId });
  return ok(await prunedOrHeld(
    deps,
    rawId,
    "hitl: active-run index prune failed (leaked entry; count may over-report until next sweep)",
  ));
};

/** Prune a member that holds no run; one whose prune failed still holds its slot. */
const prunedOrHeld = async (
  deps: RedisRunStoreDeps,
  rawId: string,
  warning: string,
): Promise<ActiveMember> => (await pruneActiveMember(deps, rawId, warning)) ? GONE : HELD;

const createRedisRun = async (
  deps: RedisRunStoreDeps,
  record: QueuedRunRecord,
): Promise<Result<RunCreationOutcome, HostError>> => {
  const { redis, tenant, expiry } = deps;
  const encoded = encodeRunCreation(record);
  if (!encoded.ok) return encoded;
  const { preparation, meta } = encoded.value;
  // Reject an already-published record before touching its checkpoint; SET NX
  // on the checkpoint remains the concurrent authority.
  const existing = await redis.get(runKey(tenant, record.runId));
  if (!existing.ok) return err(existing.error);
  if (existing.value !== null) {
    return runAlreadyExists(record.runId);
  }
  // Prepare a complete creation intent before metadata publication, so an
  // ambiguous acknowledgement stays recoverable.
  const ckpt = await redis.setNx(ckptKey(tenant, record.runId), preparation, expiry);
  if (!ckpt.ok) return err(ckpt.error);
  if (!ckpt.value) {
    return err({ kind: "internal-invariant-violated", message: `run '${record.runId}' already exists or has an unpublished checkpoint`, context: {} });
  }
  const idx = await redis.sAdd(activeKey(tenant), record.runId);
  if (!idx.ok) {
    await removePreparedCreate(deps, record.runId, preparation);
    return err(idx.error);
  }
  // Metadata is the publication point and remains create-once with TTL.
  const published = await redis.setNx(runKey(tenant, record.runId), meta, expiry);
  if (!published.ok) return resolveFailedPublication(deps, record.runId, encoded.value, published.error);
  if (!published.value) {
    await removePreparedCreate(deps, record.runId, preparation);
    return runAlreadyExists(record.runId);
  }
  return ok({ kind: "created" });
};

const getRedisRun = async (
  deps: RedisRunStoreDeps,
  runId: RunId,
): Promise<Result<RunRecord | null, HostError>> => {
  const metaRes = await readMeta(deps, runId);
  if (!metaRes.ok) return err(metaRes.error);
  if (metaRes.value === null) return ok(null);
  const ckptRes = await deps.redis.get(ckptKey(deps.tenant, runId));
  if (!ckptRes.ok) return err(ckptRes.error);
  if (ckptRes.value === null) {
    // A torn or expired record: surface it rather than resume from nothing.
    return err({ kind: "internal-invariant-violated", message: `run '${runId}' has metadata but no checkpoint`, context: {} });
  }
  const decoded = decodeStoredCheckpoint(runId, ckptRes.value, deps.logger);
  if (!decoded.ok) return decoded;
  const { checkpoint, approvals } = decoded.value.envelope;
  return ok({ ...metaRes.value, checkpoint, approvals });
};

const beginRedisExecution = async (
  { redis, tenant, leases, newExecutionToken, executionFences }: RedisRunStoreDeps,
  lease: RunLease,
  timeoutMs: number,
): Promise<Result<RunExecutionFence, HostError>> => {
  const parsedTimeout = parseExecutionTimeout(timeoutMs);
  if (!parsedTimeout.ok) return parsedTimeout;
  const ownerToken = leases.ownerToken(lease);
  if (ownerToken === null) return leaseLost(lease);
  const token = readExecutionToken(newExecutionToken);
  if (!token.ok) return token;
  const armed = await redis.setIfValue(
    runLeaseKey(tenant, lease.runId),
    ownerToken,
    executionKey(tenant, lease.runId),
    token.value,
    { expiresInMs: parsedTimeout.value },
  );
  if (!armed.ok) return err(armed.error);
  return armed.value
    ? ok(executionFences.issue(lease.runId, token.value))
    : leaseLost(lease);
};

const saveRedisCheckpoint = async (
  { redis, tenant, leases, expiry, executionFences }: RedisRunStoreDeps,
  lease: RunLease,
  fence: RunExecutionFence,
  envelope: CheckpointEnvelope,
): Promise<Result<void, HostError>> => {
  if (lease.signal.aborted || fence.runId !== lease.runId) return leaseLost(lease);
  const ownerToken = leases.ownerToken(lease);
  const executionToken = executionFences.token(fence);
  if (ownerToken === null || executionToken === null) return leaseLost(lease);
  const encoded = serializeCheckpointEnvelope(envelope);
  if (!encoded.ok) return encoded;
  // The checkpoint and the approvals it records leave together, in one write
  // guarded on both fences (FR-028): a lost lease writes neither.
  const res = await redis.setAllIfValues(
    [
      { key: runLeaseKey(tenant, lease.runId), expectedValue: ownerToken },
      { key: executionKey(tenant, lease.runId), expectedValue: executionToken },
    ],
    [{ key: ckptKey(tenant, lease.runId), value: encoded.value, opts: expiry }],
  );
  if (!res.ok) return err(res.error);
  return res.value ? ok(undefined) : leaseLost(lease);
};

const setRedisStatus = async (
  deps: RedisRunStoreDeps,
  lease: RunLease,
  status: WorkerStatusUpdate,
): Promise<Result<void, HostError>> => {
  for (let attempt = 0; attempt < CANCEL_OR_STATUS_ATTEMPTS; attempt++) {
    if (lease.signal.aborted) return leaseLost(lease);
    const metaRes = await readMetaWithRaw(deps, lease.runId);
    if (!metaRes.ok) return metaRes;
    const metadata = metaRes.value.metadata;
    if (metadata === null) return err({ kind: "run-not-found", runId: lease.runId });
    const transition = transitionRunStatus(metadata.status, status);
    if (!transition.ok) return lifecycleUpdateRefused(lease.runId, transition.error);
    if (isTerminalRunStatus(metadata.status)) {
      const idx = await deps.redis.sRem(activeKey(deps.tenant), lease.runId);
      return idx.ok ? ok(undefined) : err(idx.error);
    }
    const updatedAtMs = readRunTimestamp(deps.now);
    if (!updatedAtMs.ok) return updatedAtMs;
    const written = await writeMeta(
      deps,
      lease,
      { ...metadata, status: transition.value, updatedAtMs: updatedAtMs.value },
      metaRes.value.raw,
    );
    if (!written.ok) return written;
    if (written.value === "stale") continue;
    if (isTerminalRunStatus(transition.value)) {
      // Leave the active-run index (ADR-0074); SREM is idempotent.
      const idx = await deps.redis.sRem(activeKey(deps.tenant), lease.runId);
      if (!idx.ok) return err(idx.error);
    }
    return ok(undefined);
  }
  return err(internalInvariantViolated(`run '${lease.runId}' status update contended with concurrent writes`, { runId: lease.runId }));
};

// ── Re-authorization: the fenced commit of record and custody (AD-13, INV-7) ──

const getRedisRunVersioned = async (
  { redis, tenant, logger }: RedisRunStoreDeps,
  runId: RunId,
): Promise<Result<VersionedRun | undefined, HostError>> => {
  const key = runKey(tenant, runId);
  const raw = await redis.get(key);
  if (!raw.ok) return raw;
  if (raw.value === null) return ok(undefined);
  const record = readStoredMeta(runId, raw.value, logger);
  return record.ok ? ok({ record: record.value, version: recordVersionOf(runId, key, raw.value) }) : record;
};

/** What a run store brings to the one markReauthorized: its record key and TTL, its clock and its atomic commit. */
type ReauthorizationStore = {
  readonly keyOf: (runId: RunId) => string;
  readonly ttlSec: number;
  readonly now: () => number;
  readonly logger: LogPort | undefined;
  readonly commit: CommitReauthorization;
};

/**
 * markReauthorized over either store (IN-23): parse the version's own bytes,
 * read the clock once (IN-12), plan the re-authorized record, then hand it to
 * the store's one commit, which writes record and custody together, guarded on
 * those bytes.
 */
const markReauthorized = async (
  store: ReauthorizationStore,
  version: RecordVersion,
  reestablished: Reestablished,
): Promise<Result<ReauthorizationMark, HostError>> => {
  const { runId } = version;
  if (version.key !== store.keyOf(runId)) {
    return err(internalInvariantViolated("a re-authorization version names another key than the run's", { runId }));
  }
  const current = readStoredMeta(runId, version.raw, store.logger);
  if (!current.ok) return current;
  const at = readRunTimestamp(store.now);
  if (!at.ok) return at;
  const planned = planMarkReauthorized(version, current.value, reestablished, at.value, store.ttlSec);
  if (!planned.ok) return planned;
  if (planned.value.kind === "answered") return ok(planned.value.answer);
  const committed = await store.commit(planned.value.record, reestablished, epochMsOf(at.value));
  if (!committed.ok) return commitFaultAnswer(runId, committed.error);
  return ok(committed.value === "committed" ? "marked" : "not-current");
};

type PlannedMark =
  | { readonly kind: "commit"; readonly record: ReauthorizedRecord }
  | { readonly kind: "answered"; readonly answer: Exclude<ReauthorizationMark, "marked"> };

/**
 * The re-authorized record to commit in place of `version` (pure), its
 * encoding proved to read back. Not awaiting re-authorization is not-current,
 * a closed window is window-closed, any other refusal is a defect. Both stores
 * commit what this plans.
 */
const planMarkReauthorized = (
  version: RecordVersion,
  current: RunMetadata,
  reestablished: Reestablished,
  updatedAtMs: RunTimestampMs,
  ttlSec: number,
): Result<PlannedMark, HostError> => {
  const { runId } = version;
  if (current.status.kind !== "awaiting-reauthorization") return ok({ kind: "answered", answer: "not-current" });
  const delegated = delegatedBoundOf(current);
  if (!delegated.ok) return err(internalInvariantViolated("a run awaiting re-authorization holds no delegated authority", { runId }));
  const recordTtl = parseRecordTtlSeconds(ttlSec);
  if (!recordTtl.ok) return err(internalInvariantViolated("the run store's record TTL is not a whole positive second count", { runId }));
  const transition = transitionRunStatus(current.status, { kind: "reauthorized", nodeId: current.status.nodeId });
  if (!transition.ok) return lifecycleUpdateRefused(runId, transition.error);
  const metadata: RunMetadata = { ...current, authority: reestablished.bound.authority, status: transition.value, updatedAtMs };
  const encoded = serializeRunMeta(metadata);
  if (!encoded.ok) return encoded;
  // planReauthorizedRecord encodes the record under reestablished.bound.authority:
  // the one authority `encoded` was proved readable under.
  const planned = planReauthorizedRecord(
    { version, authority: delegated.value.authority, ttlSec: recordTtl.value, encodeWith: () => encoded.value },
    reestablished,
    epochMsOf(updatedAtMs),
  );
  if (planned.ok) return ok({ kind: "commit", record: planned.value });
  const answer = commitFaultAnswer(runId, planned.error);
  return answer.ok ? ok({ kind: "answered", answer: answer.value }) : answer;
};

/** A commit that wrote nothing: a closed window is window-closed, a failed store its error, anything else a defect. */
const commitFaultAnswer = (runId: RunId, fault: ReauthorizedRecordRefusal | ReauthorizationCommitFault): Result<"window-closed", HostError> =>
  match(fault)
    .with({ kind: "window-closed" }, (): Result<"window-closed", HostError> => ok("window-closed"))
    .with({ kind: "store-failed" }, ({ error }) => err(error))
    .with({ kind: "invariant-violated" }, ({ check }) => err(internalInvariantViolated(`the re-authorization commit refused: ${check}`, { runId })))
    .with({ kind: "deadline-changed" }, ({ kind }) =>
      err(internalInvariantViolated(`the re-authorization commit refused: ${kind}`, { runId })),
    )
    .exhaustive();

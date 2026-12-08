/**
 * RunStore adapters (ADR-0060) — in-memory (tests/dev) and Redis (production).
 *
 * The run store is the DURABLE source of truth for a HITL run: its metadata
 * (dag, input, authority, status, timestamps) and the serialized `{state,
 * context}` checkpoint. The queue backend is only a wake-up trigger, so a run
 * survives queue retention and resumes from here.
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
 * SECURITY INVARIANT (load-bearing for AD-4 / FR-013 / SC-001):
 *   The Redis store is constructed bound to ONE `TenantId`, so a single store
 *   instance can only ever read/write its own tenant's run & checkpoint keys.
 *   Under the per-tenant Redis ACL (`~fugue:<tenant>:*`) a store holding tenant
 *   A's id physically cannot name tenant B's run/checkpoint/index/lease keys —
 *   making a flat, cross-tenant HITL key unrepresentable.
 */

import { serializeLossless } from "./lossless-json.js";
import { isJsonObject } from "../json-object.js";
import { DecidedAtMsSchema, NodeIdSchema, approvalChannelShapes, brandedId } from "./persisted-approval.js";
import { z } from "zod";
import {
  asNonEmptyString,
  claimsChallengeSchema,
  CUSTODY_REAUTHORIZATION_REASONS,
  ok,
  err,
  PersistedFrameworkErrorSchema,
  safeErrorMessage,
  tryRunId,
  tryDagId,
  fromJson,
} from "@fuguejs/framework";
import type { HumanAction, NonEmptyString, Result, RunId } from "@fuguejs/framework";
import type { HostError } from "../../domain/host-error.js";
import { internalInvariantViolated } from "../../domain/host-error.js";
import { markTeam } from "../../domain/auth.js";
import { createReauthorizationCommit } from "../../adapters/delegated-custody-store-redis.js";
import type {
  ReauthorizationCommitFault,
  ReauthorizedRecord,
  RecordVersion,
  Reestablished,
} from "../../domain/delegated-custody-contract.js";
import { custodyTtlSecOf, parseDelegationWindow, parseRecordTtlSeconds, planReauthorizedRecord } from "../../domain/delegated-custody.js";
import { encodeCustody } from "../../domain/port/delegated-custody-store.js";
import type { ReauthorizedRecordRefusal } from "../../domain/delegated-custody.js";
import { match } from "ts-pattern";
import type { TenantId } from "../../domain/tenant.js";
import type { HitlRedisPort, LogPort } from "../../ports.js";
import { createRunExecutionFenceAuthority, createRunLeaseAuthority } from "../ports.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import type {
  ReauthorizationMark,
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
import { delegatedBoundOf, parseRunAccess, parseRunAuthority, serializeRunAuthority } from "../../domain/run-authority.js";
import type { RunAuthorityWire } from "../../domain/run-authority.js";
import type { RecordedRun, RunAuthority } from "../../domain/run-authority-contract.js";
import { isDeepStrictEqual } from "node:util";
import { describeRunStatusRefusal, isTerminalRunStatus, transitionRunStatus } from "../run-status.js";
import type { RunStatus, RunStatusRefusal, WorkerStatusUpdate } from "../run-status.js";

// ── Persisted-shape validators (parse-don't-validate across the Redis boundary) ─
//
// The metadata half of a run is read back off the wire and then drives status
// projections and exhaustive `match`es on resume. Like the `tryRunId`/`tryNodeId`
// smart constructors guarding the HTTP/bot read paths, it must be PARSED, not
// `as`-cast: a value that parses as JSON but is structurally wrong (unknown
// status/authority `kind`, missing field) is rejected rather than flowing in to
// drive an exhaustive match off corrupt data. A `failed` status parses the
// complete current `FrameworkError` shape: missing required fields are rejected,
// while loose objects preserve additive fields across rolling upgrades.
//
// Branded ids are refined through the SAME smart constructors the HTTP/bot
// ingress paths use (`tryRunId`/`tryNodeId`/`tryDagId`), not a bare
// `z.string()`: a hand-edited Redis value carrying a `nodeId` with a space (or
// any char outside `ID_PATTERN`) is rejected here rather than flowing in as a
// branded `NodeId` its own regex would reject — closing the last gap between
// "parses" and "is a valid branded id".

/**
 * Which part of a stored authority refused (IN-30): a field or an invariant,
 * never a value. `parseRunAuthority` answers one `authority-corrupt` for every
 * rejection; this names where, so a delegation window breaking INV-8 (custody
 * expiry past the run deadline) reads apart from a malformed principal.
 */
const corruptAuthorityPartOf = (raw: unknown): string => {
  if (!isJsonObject(raw)) return "authority: not an object";
  if (!parseRunAccess(raw.access).ok) return "authority.access: malformed admitted access";
  if (raw.kind === "user-delegated" && !parseDelegationWindow(raw.delegation).ok) {
    return "authority.delegation: malformed window, or custody expiry past the run deadline";
  }
  return "authority: kind, agent client, initiator, or an access kind the authority kind cannot hold";
};

/**
 * A run's stored authority, through its one parser (`parseRunAuthority`, IN-40):
 * every record no admission could build is refused, its issue naming the part
 * that failed and never a value (IN-30).
 */
const StoredAuthoritySchema: z.ZodType<RunAuthority> = z.unknown().transform((raw, context) => {
  const authority = parseRunAuthority(raw);
  if (authority.ok) return authority.value;
  context.addIssue({ code: "custom", message: `authority-corrupt at ${corruptAuthorityPartOf(raw)}` });
  return z.NEVER;
});

const NonEmptyStringSchema: z.ZodType<NonEmptyString> = z.string().transform((value, context) => {
  const parsed = asNonEmptyString(value);
  if (parsed !== undefined) return parsed;
  context.addIssue({ code: "custom", message: "prompt must be non-empty" });
  return z.NEVER;
});

const parkedAt = { kind: z.literal("awaiting-reauthorization"), nodeId: NodeIdSchema, capability: z.string() } as const;

/**
 * A parked status, by reason: a refusal may carry its claims challenge, parsed
 * again on every read (`claimsChallengeSchema`, ADR-0111), so a stored value
 * the parser refuses makes the record corrupt, never a challenge presented; a
 * custody reason (the framework's one list of them, checked complete against
 * the cause) never carries one, so one stored with a `claims` key is corrupt.
 */
const AwaitingReauthorizationSchema = z.discriminatedUnion("reason", [
  z.object({ ...parkedAt, reason: z.literal("refused"), claims: claimsChallengeSchema.optional() }),
  z.object({ ...parkedAt, reason: z.enum(CUSTODY_REAUTHORIZATION_REASONS), claims: z.never().optional() }),
]);

/** LC-2's statuses as persisted (`run-status.ts`); an unknown kind or reason is corrupt. */
const RunStatusSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("queued") }),
  z.object({ kind: z.literal("running") }),
  z.object({
    kind: z.literal("suspended"),
    nodeId: NodeIdSchema,
    prompt: NonEmptyStringSchema,
  }),
  AwaitingReauthorizationSchema,
  z.object({ kind: z.literal("reauthorized"), nodeId: NodeIdSchema }),
  z.object({ kind: z.literal("completed"), output: z.unknown() }),
  z.object({ kind: z.literal("failed"), error: PersistedFrameworkErrorSchema }),
]) satisfies z.ZodType<RunStatus>;

const RunTimestampMsSchema: z.ZodType<RunTimestampMs> = z.unknown().transform((value, context) => {
  const parsed = tryRunTimestampMs(value);
  if (parsed.ok) return parsed.value;
  context.addIssue({ code: "custom", message: parsed.error });
  return z.NEVER;
});

const RunMetaSchema = z.object({
  runId: brandedId(tryRunId),
  dagId: brandedId(tryDagId),
  ownerTeam: z.string().transform(markTeam),
  input: z.unknown(),
  authority: StoredAuthoritySchema,
  status: RunStatusSchema,
  createdAtMs: RunTimestampMsSchema,
  updatedAtMs: RunTimestampMsSchema,
});

/**
 * THE one minter of CT-1's RecordedRun brand (#73); what the brand proves is
 * RecordedRun's doc (run-authority-contract.ts). Every RecordedRun a run store
 * holds is this parse's value: each store's read, the recoverable creation
 * intent's metadata, and the readback that proves a write's encoding (so the
 * in-memory store's records too).
 */
const parseRecordedMeta = (raw: unknown): Result<RunMetadata, string> => {
  const parsed = RunMetaSchema.safeParse(raw);
  return parsed.success ? ok(parsed.data as RecordedRun & typeof parsed.data) : err(parsed.error.message);
};

/** A creation intent's frame: its metadata is left to parseRecordedMeta. */
const RunCreationIntentFrameSchema = z.object({
  kind: z.enum(["run-creation-preparation", "run-creation-intent"]),
  metadata: z.unknown(),
  checkpoint: z.string(),
});

type RunCreationIntent = Omit<z.output<typeof RunCreationIntentFrameSchema>, "metadata"> & { readonly metadata: RunMetadata };

/** A stored creation intent, parsed: its frame, then its metadata through parseRecordedMeta. */
const parseRunCreationIntent = (raw: unknown): Result<RunCreationIntent, string> => {
  const frame = RunCreationIntentFrameSchema.safeParse(raw);
  if (!frame.success) return err(frame.error.message);
  const metadata = parseRecordedMeta(frame.data.metadata);
  return metadata.ok ? ok({ ...frame.data, metadata: metadata.value }) : metadata;
};

// ── Approvals as persisted (AD-9, FR-028) ────────────────────────────────────
//
// The run's approvals in the checkpoint envelope, through the approver,
// channel and decision-time parsers every persisted approval value goes
// through (`persisted-approval.ts`, shared with the decision store).

/** Every `HumanAction` kind, keyed by itself: the mapped type makes the list exhaustive. */
const HUMAN_ACTION_KINDS: { readonly [K in HumanAction["kind"]]: K } = {
  approve: "approve",
  "approve-with-edit": "approve-with-edit",
  reject: "reject",
  reroute: "reroute",
};

const approvalRecordFields = { nodeId: NodeIdSchema, action: z.enum(HUMAN_ACTION_KINDS), decidedAtMs: DecidedAtMsSchema } as const;

const ApprovalRecordSchema: z.ZodType<ApprovalRecord> = z.discriminatedUnion("channel", [
  z.strictObject({ ...approvalChannelShapes.http, ...approvalRecordFields }),
  z.strictObject({ ...approvalChannelShapes.teams, ...approvalRecordFields }),
]);

/** What the checkpoint key holds once a slice has written it: the framework checkpoint and the run's approvals. */
const CheckpointEnvelopeSchema: z.ZodType<CheckpointEnvelope> = z.strictObject({
  checkpoint: z.string(),
  approvals: z.array(ApprovalRecordSchema).readonly(),
});

/** A run's checkpoint before any slice wrote one: its creation intent's checkpoint, with no decision consumed yet. */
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

/** LC-2 refused a status write: an invariant breach of the caller, nothing written. */
const lifecycleUpdateRefused = (runId: RunId, refusal: RunStatusRefusal): Result<never, HostError> =>
  err({
    kind: "internal-invariant-violated",
    message: `invalid run '${runId}' lifecycle update: ${describeRunStatusRefusal(refusal)}`,
    context: {},
  });

/** A create for a run id that is already published: nothing written. */
const runAlreadyExists = (runId: RunId): Result<never, HostError> =>
  err({ kind: "internal-invariant-violated", message: `run '${runId}' already exists`, context: {} });

/** A record's metadata: the record without its checkpoint and approvals. */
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

// ── Active-run index (ADR-0074) ──────────────────────────────────────────────
//
// A terminal run (LC-2's `isTerminalRunStatus`) has left the active set; a
// non-terminal run still occupies a slot.

/**
 * Whether a PERSISTED run-meta JSON string carries a terminal status. Defensive
 * and TOTAL: a parse failure yields `{ kind: "corrupt" }` with the parse error
 * so the caller can log a trail while STILL treating the corrupt member as
 * live (it stays counted, exactly as before) — fixing the terminal-index leak
 * must NOT introduce a new "one corrupt record blocks the whole gate" failure
 * mode, and the corruption must not vanish without a trace (house style:
 * `readMeta` and the prune failures below both log). Used only by the
 * active-index self-heal to spot a terminal run whose settle-time `sRem`
 * never landed.
 */
type PersistedStatusVerdict =
  | { readonly kind: "terminal" }
  | { readonly kind: "live" }
  | { readonly kind: "corrupt"; readonly parseError: string };

const parsePersistedStatus = (raw: string): PersistedStatusVerdict => {
  try {
    const parsed = parseRecordedMeta(fromJson(raw));
    if (!parsed.ok) {
      return { kind: "corrupt", parseError: parsed.error };
    }
    return isTerminalRunStatus(parsed.value.status)
      ? { kind: "terminal" }
      : { kind: "live" };
  } catch (e) {
    return {
      kind: "corrupt",
      parseError: safeErrorMessage(e),
    };
  }
};

/**
 * THE one issuer of a `RecordVersion` (CT-3: built only by the run store's
 * getRunVersioned): the run, its record key and the exact bytes a store read
 * under it. Each store's getRunVersioned calls it with the bytes it read, so
 * no version names bytes no read returned.
 */
const recordVersionOf = (runId: RunId, key: string, raw: string): RecordVersion =>
  ({ runId, key, raw }) as RecordVersion;

// ── In-Memory Adapter (tests/dev) ───────────────────────────────────────────

/** In-memory counterpart of Redis lease-token ownership. Acquiring a successor
 * replaces the prior token, so a still-live stale lease is fenced identically
 * to production. Queue fakes and the run-store fake share this authority. */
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
      return authority.issuer.issue(runId, ownerToken, signal);
    },
    owns(lease) {
      const ownerToken = authority.verifier.ownerToken(lease);
      return ownerToken !== null && owners.get(lease.runId) === ownerToken;
    },
  };
};

/**
 * A re-established custody the in-memory store committed with its record: the
 * at-rest bytes the Redis commit writes under the run's custody key, and the
 * whole-second TTL it sets.
 */
export type InMemoryCommittedCustody = { readonly value: string; readonly expiresInSec: number };

/**
 * The record TTL the in-memory store plans a re-authorization against (its
 * records never expire): the host's default `HITL_RUN_TTL_SEC`, so a custody
 * the Redis store would refuse as outliving its record is refused here too.
 */
const IN_MEMORY_RECORD_TTL_SEC = 604_800;

/**
 * In-memory run store. No Redis required. Exposes `_runs` for assertions.
 * Semantics match the Redis adapter (create is single-shot; checkpoint/status
 * are independent updates; an `active` index mirrors the non-terminal runs;
 * markReauthorized commits the planned record and its custody in one step,
 * guarded on the bytes read). Exposes `_custody`, by run id, for what a
 * re-authorization committed: the in-memory counterpart of the custody key.
 */
export const createInMemoryRunStore = (
  leases: Pick<InMemoryRunLeaseAuthority, "owns">,
  now: () => number = Date.now,
): RunStorePort & {
  readonly _runs: ReadonlyMap<string, RunRecord>;
  readonly _active: ReadonlySet<string>;
  readonly _custody: ReadonlyMap<string, InMemoryCommittedCustody>;
} => {
  const state: InMemoryRunStoreState = {
    runs: new Map<string, RunRecord>(),
    // Mirrors the Redis active-run index SET (ADR-0074): run ids of non-terminal runs.
    active: new Set<string>(),
    custody: new Map<string, InMemoryCommittedCustody>(),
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
      if (runs.has(record.runId)) {
        return runAlreadyExists(record.runId);
      }
      // The Redis store's encoding (its refusals first), then its read of the metadata bytes.
      const encoded = encodeRunCreation(record);
      if (!encoded.ok) return encoded;
      const metadata = parseStoredMeta(record.runId, encoded.value.meta, undefined);
      if (!metadata.ok) return metadata;
      runs.set(record.runId, { ...metadata.value, checkpoint: record.checkpoint, approvals: [] }); // a fresh run has consumed no decision
      active.add(record.runId); // a fresh run is non-terminal — join the index
      return ok({ kind: "created" });
    },
    async get(runId) {
      return ok(runs.get(runId) ?? null);
    },
    async getMetadata(runId) {
      const record = runs.get(runId);
      return ok(record === undefined ? null : metadataOf(record));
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
    markReauthorized: async (version, reestablished) => markInMemoryReauthorized(state, version, reestablished),
  };
};

const inMemoryKey = (runId: RunId): string => `memory:hitl:run:${runId}`;

/** The bytes the in-memory store reads a record's metadata as: the Redis store's encoding. */
const inMemoryBytesOf = (record: RunRecord): Result<string, HostError> => serializeRunMeta(metadataOf(record));

/**
 * `record` with its metadata replaced by `fields` as the Redis store would
 * write and then read them: encoded (refused when it would not read back),
 * then parsed by parseStoredMeta. Every in-memory metadata write after
 * create goes through it, so the record held is always a parse's value.
 */
const withStoredMetadata = (record: RunRecord, fields: RunMetadataFields): Result<RunRecord, HostError> => {
  const encoded = serializeRunMeta(fields);
  if (!encoded.ok) return encoded;
  const metadata = parseStoredMeta(record.runId, encoded.value, undefined);
  return metadata.ok ? ok({ ...record, ...metadata.value }) : metadata;
};

/** The run's metadata with the serialized bytes it was read as (absent: undefined). */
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
 * markReauthorized in memory: the Redis store's plan (planMarkReauthorized,
 * at one clock read), then its commit in one synchronous step, so nothing
 * interleaves between guard and writes: the record must still read as the
 * version's bytes (else not-current, nothing written), then the planned
 * metadata, encoded and parsed back (withStoredMetadata), replaces the
 * record's (its checkpoint and approvals kept) and the re-established custody
 * is committed with the TTL the Redis commit sets.
 */
const markInMemoryReauthorized = async (
  { runs, custody, now }: InMemoryRunStoreState,
  version: RecordVersion,
  reestablished: Reestablished,
): Promise<Result<ReauthorizationMark, HostError>> => {
  const { runId } = version;
  if (version.key !== inMemoryKey(runId)) {
    return err(internalInvariantViolated("a re-authorization version names another key than the run's", { runId }));
  }
  const current = parseStoredMeta(runId, version.raw, undefined);
  if (!current.ok) return current;
  const at = readRunTimestamp(now);
  if (!at.ok) return at;
  const planned = planMarkReauthorized(version, current.value, reestablished, at.value, IN_MEMORY_RECORD_TTL_SEC);
  if (!planned.ok) return planned;
  if (planned.value.kind === "answered") return ok(planned.value.answer);
  const stored = runs.get(runId);
  if (stored === undefined) return ok("not-current");
  // Every record held was written through the encoding, so it encodes again;
  // were one not to, that is a defect, an Err, never folded into a lost race.
  const storedBytes = inMemoryBytesOf(stored);
  if (!storedBytes.ok) return storedBytes;
  if (storedBytes.value !== version.raw) return ok("not-current");
  const marked = withStoredMetadata(stored, planned.value.metadata);
  if (!marked.ok) return marked;
  const { held } = reestablished;
  runs.set(runId, marked.value);
  custody.set(runId, { value: encodeCustody(held), expiresInSec: custodyTtlSecOf(held.sealed.binding.expiresAtMs, epochMsOf(at.value)) });
  return ok("marked");
};

/** Everything one in-memory run store holds and reads. */
interface InMemoryRunStoreState {
  readonly runs: Map<string, RunRecord>;
  readonly active: Set<string>;
  readonly custody: Map<string, InMemoryCommittedCustody>;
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
  const updatedAtMs = readRunTimestamp(now);
  if (!updatedAtMs.ok) return updatedAtMs;
  const updated = withStoredMetadata(r, { ...metadataOf(r), status: transition.value, updatedAtMs: updatedAtMs.value });
  if (!updated.ok) return updated;
  runs.set(lease.runId, updated.value);
  if (isTerminalRunStatus(transition.value)) active.delete(lease.runId); // settled → leave the index
  return ok(undefined);
};

// ── Redis Adapter (production) ───────────────────────────────────────────────

// The prefixes are derived from the bound `TenantId`, so every key a store
// instance emits is forced under `fugue:<tenant>:hitl:`. There is no code path
// that builds a run/checkpoint key without a tenant.
const runKey = (tenant: TenantId, runId: RunId): string => `fugue:${tenant}:hitl:run:${runId}`;
const ckptKey = (tenant: TenantId, runId: RunId): string => `fugue:${tenant}:hitl:ckpt:${runId}`;
const leaseKey = (tenant: TenantId, runId: RunId): string => `fugue:${tenant}:hitl:lock:${runId}`;
const executionKey = (tenant: TenantId, runId: RunId): string => `fugue:${tenant}:hitl:exec:${runId}`;
/**
 * The per-tenant active-run index SET (ADR-0074). Holds the run ids of all
 * non-terminal runs. Read via `sMembers` (NOT `scan`, which the per-tenant ACL
 * denies — ADR-0067) to count outstanding runs for the `maxQueuedRuns` gate. ONE
 * key under `~fugue:<tenant>:*`, so the ACL scopes it like every other run key.
 */
const activeKey = (tenant: TenantId): string => `fugue:${tenant}:hitl:active`;

interface RedisRunStoreConfig {
  /** TTL applied to run keys on every write, in seconds. Bounds storage growth. */
  readonly ttlSec: number;
  /** Wall-clock source (injected for tests). Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Fresh unguessable execution-generation token. */
  readonly newExecutionToken?: () => string;
}

/** Run metadata as the store writes it: the authority in its stored form (`serializeRunAuthority`, IN-40). */
type StoredRunMeta = Omit<RunMetadataFields, "authority"> & { readonly authority: RunAuthorityWire };

const storedMetaOf = (meta: RunMetadataFields): StoredRunMeta => ({ ...meta, authority: serializeRunAuthority(meta.authority) });

type EncodeSubject = { readonly operation: string; readonly root: string; readonly subject: string };

/**
 * Encode `stored` losslessly, then prove the store's own reader parses it back
 * to exactly `written`: a record the store would refuse or alter on read (an
 * authority `parseRunAuthority` rejects, say) is never written.
 */
const encodeReadable = <S, W>(
  stored: S,
  written: W,
  reader: (raw: unknown) => Result<W, string>,
  subject: EncodeSubject,
): Result<string, HostError> => {
  const encoded = serializeLossless(stored, subject);
  if (!encoded.ok) return encoded;
  const read = reader(fromJson(encoded.value));
  return read.ok && isDeepStrictEqual(read.value, written)
    ? encoded
    : err({ kind: "internal-invariant-violated", message: `${subject.subject} does not read back as written`, context: {} });
};

const serializeRunMeta = (meta: RunMetadataFields): Result<string, HostError> =>
  encodeReadable(storedMetaOf(meta), meta, parseRecordedMeta, {
    operation: "serializeRunMeta",
    root: "metadata",
    subject: "run metadata",
  });

const serializeRunCreationIntent = (
  kind: RunCreationIntent["kind"],
  metadata: RunMetadataFields,
  checkpoint: string,
): Result<string, HostError> => {
  const intent: Omit<RunCreationIntent, "metadata"> & { readonly metadata: RunMetadataFields } = { kind, metadata, checkpoint };
  return encodeReadable({ kind, metadata: storedMetaOf(metadata), checkpoint }, intent, parseRunCreationIntent, {
    operation: "serializeRunCreationIntent",
    root: "intent",
    subject: "run creation intent",
  });
};

interface EncodedRunCreation {
  /** The metadata record (the publication point). */
  readonly meta: string;
  /** Complete creation record prepared BEFORE metadata publication. */
  readonly preparation: string;
  /** The recoverable-intent form of the preparation, preserved when publication is uncertain. */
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

/**
 * The checkpoint key's value, parsed: the adapter-owned creation intent a run
 * starts with (no decision consumed yet), or the checkpoint envelope every
 * slice writes, its approvals parsed whole. Anything else is corrupt.
 */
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

/** What every Redis run-store operation runs against: one tenant's keys, one lease verifier. */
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
    markReauthorized: (version, reestablished) => markRedisReauthorized(deps, version, reestablished),
  };
};

const writeMeta = async (
  { redis, tenant, leases, expiry }: RedisRunStoreDeps,
  lease: RunLease,
  meta: RunMetadata,
): Promise<Result<void, HostError>> => {
  const ownerToken = leases.ownerToken(lease);
  if (ownerToken === null) return leaseLost(lease);
  const encoded = serializeRunMeta(meta);
  if (!encoded.ok) return encoded;
  const res = await redis.setIfValue(
    leaseKey(tenant, lease.runId),
    ownerToken,
    runKey(tenant, lease.runId),
    encoded.value,
    expiry,
  );
  if (!res.ok) return err(res.error);
  return res.value ? ok(undefined) : leaseLost(lease);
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

const readMeta = async (
  { redis, tenant, logger }: RedisRunStoreDeps,
  runId: RunId,
): Promise<Result<RunMetadata | null, HostError>> => {
  const res = await redis.get(runKey(tenant, runId));
  if (!res.ok) return err(res.error);
  if (res.value === null) {
    const checkpoint = await redis.get(ckptKey(tenant, runId));
    if (!checkpoint.ok) return err(checkpoint.error);
    if (checkpoint.value === null) return ok(null);
    const decoded = decodeStoredCheckpoint(runId, checkpoint.value, logger);
    if (!decoded.ok) return decoded;
    return ok(decoded.value.kind === "recoverable-intent" ? decoded.value.metadata : null);
  }
  return parseStoredMeta(runId, res.value, logger);
};

/** The run metadata key's bytes, parsed whole: anything malformed or of another shape is corrupt, logged once. */
const parseStoredMeta = (runId: RunId, stored: string, logger: LogPort | undefined): Result<RunMetadata, HostError> => {
  let raw: unknown;
  try {
    raw = fromJson(stored);
  } catch (e) {
    logWithoutThrowing(logger, "error", "hitl: corrupt run metadata in store (malformed or non-canonical serialization)", {
      runId,
      error: safeErrorMessage(e),
    });
    return corruptStored(runId, "run metadata");
  }
  const parsed = parseRecordedMeta(raw);
  if (parsed.ok) return parsed;
  logWithoutThrowing(logger, "error", "hitl: corrupt run metadata in store (invalid shape)", { runId, error: parsed.error });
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

  const runIds: RunId[] = [];
  let conservativeCount = 0;
  for (const rawId of members.value) {
    const member = await inspectActiveMember(deps, rawId);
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
  // A valid creation intent is a complete, accepted recovery source for an
  // ambiguously acknowledged metadata publication. Every other checkpoint-only
  // remnant (a prepared create, a checkpoint envelope, or bytes that decode as
  // neither, which the decode logs as corrupt) is non-runnable and counted
  // conservatively: one corrupt remnant never fails the whole index scan. A
  // well-formed remnant is warned of here, naming its kind, so a slot it holds
  // against `maxQueuedRuns` reads apart from a leaked entry.
  const checkpoint = await deps.redis.get(ckptKey(deps.tenant, runId));
  if (!checkpoint.ok) return err(checkpoint.error);
  if (checkpoint.value !== null) {
    const decoded = decodeStoredCheckpoint(runId, checkpoint.value, deps.logger);
    if (!decoded.ok) return ok(HELD);
    if (decoded.value.kind === "recoverable-intent") return ok({ kind: "runnable", runId });
    logWithoutThrowing(deps.logger, "warn", "hitl: active-run index scan: checkpoint-only remnant holds a slot (count may over-report)", {
      runId: rawId,
      remnant: decoded.value.kind,
    });
    return ok(HELD);
  }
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
  // Reject an already-published/torn legacy record before touching its
  // checkpoint. SET NX on the checkpoint remains the concurrent authority.
  const existing = await redis.get(runKey(tenant, record.runId));
  if (!existing.ok) return err(existing.error);
  if (existing.value !== null) {
    return runAlreadyExists(record.runId);
  }
  // Prepare a COMPLETE creation intent before metadata publication. If the
  // metadata acknowledgement is ambiguous, this confirmed record lets both
  // direct execution and active-index reconciliation recover the run.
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
    // Metadata without a checkpoint is a torn/expired record — surface it
    // rather than resuming from a missing state.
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
    leaseKey(tenant, lease.runId),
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
      { key: leaseKey(tenant, lease.runId), expectedValue: ownerToken },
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
  if (lease.signal.aborted) return leaseLost(lease);
  const metaRes = await readMeta(deps, lease.runId);
  if (!metaRes.ok) return err(metaRes.error);
  if (metaRes.value === null) return err({ kind: "run-not-found", runId: lease.runId });
  const transition = transitionRunStatus(metaRes.value.status, status);
  if (!transition.ok) return lifecycleUpdateRefused(lease.runId, transition.error);
  const updatedAtMs = readRunTimestamp(deps.now);
  if (!updatedAtMs.ok) return updatedAtMs;
  const written = await writeMeta(deps, lease, { ...metaRes.value, status: transition.value, updatedAtMs: updatedAtMs.value });
  if (!written.ok) return written;
  if (isTerminalRunStatus(transition.value)) {
    // Settled → leave the active-run index (ADR-0074). Idempotent (SREM of an
    // absent member is a no-op), so a re-settle never drifts the count.
    const idx = await deps.redis.sRem(activeKey(deps.tenant), lease.runId);
    if (!idx.ok) return err(idx.error);
  }
  return ok(undefined);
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
  const record = parseStoredMeta(runId, raw.value, logger);
  return record.ok ? ok({ record: record.value, version: recordVersionOf(runId, key, raw.value) }) : record;
};

/**
 * markReauthorized over Redis (IN-23): parse the version's own bytes, read the
 * clock once (IN-12), plan the re-authorized record, then hand it to the one
 * commit that writes record and custody together, guarded on those bytes.
 */
const markRedisReauthorized = async (
  deps: RedisRunStoreDeps,
  version: RecordVersion,
  reestablished: Reestablished,
): Promise<Result<ReauthorizationMark, HostError>> => {
  if (version.key !== runKey(deps.tenant, version.runId)) {
    return err(internalInvariantViolated("a re-authorization version names another key than the run's", { runId: version.runId }));
  }
  const current = parseStoredMeta(version.runId, version.raw, deps.logger);
  if (!current.ok) return current;
  const at = readRunTimestamp(deps.now);
  if (!at.ok) return at;
  const planned = planMarkReauthorized(version, current.value, reestablished, at.value, deps.expiry.expiresInSec);
  if (!planned.ok) return planned;
  if (planned.value.kind === "answered") return ok(planned.value.answer);
  const committed = await createReauthorizationCommit(deps.redis, deps.tenant)(planned.value.record, reestablished, epochMsOf(at.value));
  if (!committed.ok) return commitFaultAnswer(version.runId, committed.error);
  return ok(committed.value === "committed" ? "marked" : "not-current");
};

/**
 * A planned mark: what to commit (the encoded record, and the metadata it
 * encodes), or the answer reached with nothing to write.
 */
type PlannedMark =
  | { readonly kind: "commit"; readonly record: ReauthorizedRecord; readonly metadata: RunMetadata }
  | { readonly kind: "answered"; readonly answer: Exclude<ReauthorizationMark, "marked"> };

/**
 * The re-authorized record to commit in place of `version` (pure): the record
 * as read, now `reauthorized` at the node it parked at, stamped `updatedAtMs`,
 * under the re-established authority, its encoding proved to read back. A
 * version read not awaiting re-authorization is not-current; a closed window
 * is window-closed; planReauthorizedRecord's other refusals (a changed run
 * deadline, INV-8, a held of another run, a custody that would
 * outlive the record) are defects. Both stores commit what this plans.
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
  if (planned.ok) return ok({ kind: "commit", record: planned.value, metadata });
  const answer = commitFaultAnswer(runId, planned.error);
  return answer.ok ? ok({ kind: "answered", answer: answer.value }) : answer;
};

/**
 * A commit that wrote nothing, as the run store answers it: a closed window is
 * window-closed (the run stays awaiting); a failed store is its error; every
 * other case is a defect, failed closed.
 */
const commitFaultAnswer = (runId: RunId, fault: ReauthorizedRecordRefusal | ReauthorizationCommitFault): Result<"window-closed", HostError> =>
  match(fault)
    .with({ kind: "window-closed" }, (): Result<"window-closed", HostError> => ok("window-closed"))
    .with({ kind: "store-failed" }, ({ error }) => err(error))
    .with({ kind: "invariant-violated" }, ({ check }) => err(internalInvariantViolated(`the re-authorization commit refused: ${check}`, { runId })))
    .with({ kind: "deadline-changed" }, ({ kind }) =>
      err(internalInvariantViolated(`the re-authorization commit refused: ${kind}`, { runId })),
    )
    .exhaustive();

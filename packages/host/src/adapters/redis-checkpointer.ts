/**
 * The host's tenant-namespaced `Checkpointer`, the read side of the checkpoint
 * boundary (F1 PR-B): a map node requires it to resume a partial fan.
 *
 * Not the framework's `RedisCheckpointer`: its `chkpt:<runId>` keys have no
 * tenant segment (AD-4 / SC-001 require `fugue:<tenant>:…`), a per-tenant
 * worker's ACL (`~fugue:<tenant>:*`) denies them, and it needs EVAL, which
 * `RedisPort` does not expose.
 *
 * The storage is the host's; every decision (gate order, record and timestamp
 * grammar, composite address, clock guard) is imported from the framework's
 * checkpoint core, because side-by-side backends have already drifted once
 * (round-23 atl-1).
 *
 * @satisfies FR-013 — Checkpoint keys prefixed tenant + DAG + run
 * @satisfies FR-041 — Per-DAG checkpoint TTL applied to both keys
 * @satisfies FR-F1-006/007 — a partial fan's completed indices are readable, so
 *   a resumed run re-executes only the indices with no durable entry
 */

import type {
  Checkpointer,
  CheckpointerLoadOpts,
  CorruptCheckpointAddress,
  DagId,
  FrameworkError,
  NodeState,
  Result,
  RunId,
  RunMeta,
  RunState,
  SaveNodeOpts,
} from "@fuguejs/framework";
import {
  FRAMEWORK_VERSION,
  encodeStoredNodeKey,
  err,
  evaluateCheckpointLoadGates,
  frameworkError,
  fromJson,
  ok,
  parseNodeStateRecord,
  parseRunMetaRecord,
  safeErrorMessage,
  snapshotExpectedDagFingerprint,
  standardCheckpointClockRead,
  toJson,
} from "@fuguejs/framework";
import type { LogPort, RedisPort } from "../ports.js";
import type { HostError } from "../domain/host-error.js";
import { formatHostError } from "../domain/host-error.js";
import type { TenantId } from "../domain/cache-keys.js";
import { buildCheckpointMetaKey, buildCheckpointNodesKey } from "../domain/cache-keys.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import { proveRestorable } from "./node-checkpoint-encoding.js";

/**
 * The `RedisPort` subset with the optional hash primitives proven present, so
 * an incapable port yields no `checkpointer` capability and the gate refuses
 * the run before any node executes, instead of a TypeError mid-fan.
 */
export type CheckpointerRedisPort = Pick<RedisPort, "get" | "set"> & {
  readonly hGetAll: NonNullable<RedisPort["hGetAll"]>;
  readonly hSet: NonNullable<RedisPort["hSet"]>;
};

/** Narrow a `RedisPort` to one that can back a checkpointer, or `null`. */
export const asCheckpointerRedisPort = (redis: RedisPort): CheckpointerRedisPort | null =>
  redis.hGetAll === undefined || redis.hSet === undefined
    ? null
    : { get: redis.get, set: redis.set, hGetAll: redis.hGetAll, hSet: redis.hSet };

/** The grammar `parseRunMetaRecord` gates. */
interface StoredMeta {
  readonly dagId: string;
  readonly startedAt: string;
  readonly nodeCount: number;
  readonly createdAt: string;
  readonly subject?: string;
  readonly dagFingerprint?: string;
  readonly frameworkVersion?: string;
}

/** The grammar `parseNodeStateRecord` gates. */
interface StoredNodeState {
  readonly nodeId: string;
  readonly output: unknown;
  readonly completedAt: string;
}

/**
 * Decode one stored node entry; total over hostile bytes. An entry written as
 * plain JSON by an earlier version reads as it did then.
 */
const decodeNodeEntry = (raw: string): Result<NodeState, string> => {
  try {
    return parseNodeStateRecord(fromJson(raw));
  } catch (error) {
    return err(safeErrorMessage(error));
  }
};

export interface NamespacedCheckpointerOpts {
  /**
   * Epoch-ms clock, untrusted: read through `standardCheckpointClockRead`, so a
   * throwing or NaN clock is a typed error, after the version gates.
   */
  readonly now?: () => number;
}

/** One run's keys, their expiry and the collaborators its operations share. */
interface CheckpointedRun {
  readonly redis: CheckpointerRedisPort;
  readonly dagId: DagId;
  readonly runId: RunId;
  readonly metaKey: string;
  readonly nodesKey: string;
  readonly ttlSec: number;
  readonly logger: LogPort;
  readonly now: () => number;
}

/**
 * The port takes `runId` per call but the namespace is fixed: a mismatch
 * would serve one run's entries to another. Caller error, so `cache-error`.
 */
const wrongRun = (
  operation: "load" | "saveNode" | "setMeta",
  runId: RunId,
  asked: RunId,
): Result<never, FrameworkError> =>
  err(frameworkError.cacheError(
    `checkpoint:${operation}`,
    `checkpointer is scoped to run ${runId} and was asked for ${asked}`,
    "permanent",
  ));

/**
 * Every driver call goes through here: a declared `Result` return is no
 * runtime guarantee, and `Checkpointer` has no rejecting arm.
 */
const callDriver = async <T>(
  operation: string,
  call: () => Promise<Result<T, HostError>>,
): Promise<Result<T, FrameworkError>> => {
  let outcome: Result<T, HostError>;
  try {
    outcome = await call();
  } catch (e) {
    return err(frameworkError.cacheError(operation, safeErrorMessage(e)));
  }
  return outcome.ok
    ? ok(outcome.value)
    : err(frameworkError.cacheError(operation, formatHostError(outcome.error)));
};

type ParsedMeta = Extract<ReturnType<typeof parseRunMetaRecord>, { readonly ok: true }>["value"];

const decodeMeta = (runId: RunId, raw: string): Result<ParsedMeta, FrameworkError> => {
  const corrupt = (reason: string) =>
    err(frameworkError.checkpointCorrupt(runId, `meta deserialize failed: ${reason}`));
  try {
    const record: unknown = JSON.parse(raw);
    const parsed = parseRunMetaRecord(record);
    return parsed.ok ? parsed : corrupt(parsed.error);
  } catch (e) {
    return corrupt(safeErrorMessage(e));
  }
};

/** One corrupt row must not poison the rest: drop it and name it. */
const decodeNodes = (
  { dagId, runId, logger }: CheckpointedRun,
  stored: Readonly<Record<string, string>>,
): Pick<RunState, "nodes" | "corruptNodeAddresses"> => {
  const nodes: (readonly [string, NodeState])[] = [];
  const corruptNodeAddresses: CorruptCheckpointAddress[] = [];
  for (const [storedKey, raw] of Object.entries(stored)) {
    const decoded = decodeNodeEntry(raw);
    if (!decoded.ok) {
      logWithoutThrowing(
        logger,
        "warn",
        `Dropping corrupt checkpoint entry runId=${runId} nodeKey=${storedKey}: ${decoded.error}`,
        { dagId, runId, nodeKey: storedKey },
      );
      corruptNodeAddresses.push({ kind: "node-key", nodeKey: storedKey });
      continue;
    }
    nodes.push([storedKey, decoded.value]);
  }
  // `__proto__` is a legal nodeId: `fromEntries` defines it as an own entry,
  // where bracket assignment would hit the prototype setter.
  return { nodes: Object.fromEntries(nodes), corruptNodeAddresses };
};

const loadRun = async (
  run: CheckpointedRun,
  loadOpts: CheckpointerLoadOpts | undefined,
): Promise<Result<RunState | null, FrameworkError>> => {
  const { redis, runId, metaKey, nodesKey, now } = run;
  const rawMeta = await callDriver("load:get-meta", () => redis.get(metaKey));
  if (!rawMeta.ok) return rawMeta;
  // No metadata: a fresh run; the map node then seeds a record.
  if (rawMeta.value === null) return ok(null);

  const decoded = decodeMeta(runId, rawMeta.value);
  if (!decoded.ok) return decoded;
  const { meta, createdAt } = decoded.value;

  const expectedFingerprint = snapshotExpectedDagFingerprint(loadOpts);
  if (!expectedFingerprint.ok) return expectedFingerprint;

  // ADR-0017 / FR-026 / FR-027; the clock thunk keeps version gates before any clock read.
  const gates = evaluateCheckpointLoadGates(
    {
      runId,
      frameworkVersion: meta.frameworkVersion,
      dagFingerprint: meta.dagFingerprint,
      expectedDagFingerprint: expectedFingerprint.value,
      createdAt,
    },
    () => standardCheckpointClockRead("load", runId, now),
  );
  if (!gates.ok) return gates;

  const rawNodes = await callDriver("load:hgetall-nodes", () => redis.hGetAll(nodesKey));
  if (!rawNodes.ok) return rawNodes;
  return ok({ meta, ...decodeNodes(run, rawNodes.value) });
};

/**
 * A partial fan reuses what is stored here, so the bytes are those
 * `proveRestorable` proves exact, and an output they would change is refused
 * (ADR-0126). An invalid `completedAt` throws in toISOString().
 */
const encodeNodeState = ({ dagId, runId, logger }: CheckpointedRun, state: NodeState): Result<string, FrameworkError> => {
  const restorable = proveRestorable(state.output);
  if (!restorable.ok) {
    // The reason names the output's own keys, which can be data: server-side only.
    logWithoutThrowing(logger, "warn", "Checkpoint write refused — a resume would read the node output back changed", {
      dagId, runId, nodeId: state.nodeId, error: restorable.error,
    });
    return err(frameworkError.cacheError("saveNode", "node output cannot be stored exactly", "permanent"));
  }
  try {
    return ok(toJson({
      nodeId: state.nodeId,
      output: state.output,
      completedAt: state.completedAt.toISOString(),
    } satisfies StoredNodeState));
  } catch (e) {
    return err(frameworkError.cacheError("saveNode", safeErrorMessage(e)));
  }
};

/** An unserializable value issues no driver call. */
const saveNodeState = async (
  run: CheckpointedRun,
  state: NodeState,
  saveOpts: SaveNodeOpts | undefined,
): Promise<Result<void, FrameworkError>> => {
  const { redis, runId, nodesKey, ttlSec } = run;
  const payload = encodeNodeState(run, state);
  if (!payload.ok) return payload;

  // A malformed composite address fails without a write instead of
  // folding to the canonical key and overwriting a sibling index.
  const nodeKey = encodeStoredNodeKey(runId, state.nodeId, saveOpts);
  if (!nodeKey.ok) return nodeKey;

  return callDriver("saveNode", () =>
    redis.hSet(nodesKey, nodeKey.value, payload.value, { expiresInSec: ttlSec }));
};

const encodeMeta = (meta: RunMeta, createdAtMs: number): Result<string, FrameworkError> => {
  try {
    return ok(JSON.stringify({
      dagId: meta.dagId,
      startedAt: meta.startedAt.toISOString(),
      nodeCount: meta.nodeCount,
      createdAt: new Date(createdAtMs).toISOString(),
      ...(meta.subject !== undefined ? { subject: meta.subject } : {}),
      ...(meta.dagFingerprint !== undefined ? { dagFingerprint: meta.dagFingerprint } : {}),
      // ADR-0017: stamp the writer's version so load rejects a cross-release resume.
      frameworkVersion: meta.frameworkVersion ?? FRAMEWORK_VERSION,
    } satisfies StoredMeta));
  } catch (e) {
    return err(frameworkError.cacheError("checkpoint:setMeta", safeErrorMessage(e)));
  }
};

const saveRunMeta = async (
  { redis, runId, metaKey, ttlSec, now }: CheckpointedRun,
  meta: RunMeta,
): Promise<Result<void, FrameworkError>> => {
  const createdAt = standardCheckpointClockRead("setMeta", runId, now);
  if (!createdAt.ok) return createdAt;
  const payload = encodeMeta(meta, createdAt.value);
  if (!payload.ok) return payload;

  const written = await callDriver("checkpoint:setMeta", () =>
    redis.set(metaKey, payload.value, { expiresInSec: ttlSec }));
  return written.ok ? ok(undefined) : written;
};

/**
 * A `Checkpointer` scoped to one tenant + DAG + run. Both keys expire after
 * `ttlSec`, the DAG's checkpoint TTL (FR-041).
 */
export const createNamespacedCheckpointer = (
  redis: CheckpointerRedisPort,
  tenant: TenantId,
  dagId: DagId,
  runId: RunId,
  ttlSec: number,
  logger: LogPort,
  opts: NamespacedCheckpointerOpts = {},
): Checkpointer => {
  const run: CheckpointedRun = {
    redis,
    dagId,
    runId,
    metaKey: buildCheckpointMetaKey(tenant, dagId, runId),
    nodesKey: buildCheckpointNodesKey(tenant, dagId, runId),
    ttlSec,
    logger,
    now: opts.now ?? Date.now,
  };
  return {
    load: async (asked, loadOpts) =>
      asked === runId ? loadRun(run, loadOpts) : wrongRun("load", runId, asked),
    saveNode: async (asked, state, saveOpts) =>
      asked === runId ? saveNodeState(run, state, saveOpts) : wrongRun("saveNode", runId, asked),
    setMeta: async (asked, meta) =>
      asked === runId ? saveRunMeta(run, meta) : wrongRun("setMeta", runId, asked),
  };
};

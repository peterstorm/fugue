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
 * grammar, composite address, clock guard, corrupt-entry policy) is imported
 * from the framework's checkpoint core, because side-by-side backends have
 * already drifted once (round-23 atl-1).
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
  TTL_SECONDS,
  encodeStoredNodeKey,
  err,
  evaluateCheckpointLoadGates,
  frameworkError,
  ok,
  parseNodeStateRecord,
  parseRunMetaRecord,
  reportCorruptCheckpointEntry,
  safeErrorMessage,
  snapshotExpectedDagFingerprint,
  standardCheckpointClockRead,
} from "@fuguejs/framework";
import type { LogPort, RedisPort } from "../ports.js";
import type { HostError } from "../domain/host-error.js";
import { formatHostError } from "../domain/host-error.js";
import type { TenantId } from "../domain/cache-keys.js";
import { buildCheckpointMetaKey, buildCheckpointNodesKey } from "../domain/cache-keys.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";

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

/** Decode one stored node entry; total over hostile bytes. */
const decodeNodeEntry = (raw: string): Result<NodeState, string> => {
  try {
    const stored: unknown = JSON.parse(raw);
    return parseNodeStateRecord(stored);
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

/**
 * A `Checkpointer` scoped to one tenant + DAG + run. Without a per-DAG TTL
 * (FR-041) both keys take FR-027's `TTL_SECONDS`, never no expiry.
 */
export const createNamespacedCheckpointer = (
  redis: CheckpointerRedisPort,
  tenant: TenantId,
  dagId: DagId,
  runId: RunId,
  checkpointTtlSec: number | undefined,
  logger: LogPort,
  opts: NamespacedCheckpointerOpts = {},
): Checkpointer => {
  const now = opts.now ?? Date.now;
  const ttlSec = checkpointTtlSec ?? TTL_SECONDS;
  const metaKey = buildCheckpointMetaKey(tenant, dagId, runId);
  const nodesKey = buildCheckpointNodesKey(tenant, dagId, runId);

  // The port takes `runId` per call but the namespace is fixed: a mismatch
  // would serve one run's entries to another. Caller error, so `cache-error`.
  const wrongRun = (
    operation: "load" | "saveNode" | "setMeta",
    asked: RunId,
  ): Result<never, FrameworkError> =>
    err(frameworkError.cacheError(
      `checkpoint:${operation}`,
      `checkpointer is scoped to run ${runId} and was asked for ${asked}`,
      "permanent",
    ));

  const readClock = (operation: "setMeta" | "load"): Result<number, FrameworkError> =>
    standardCheckpointClockRead(operation, runId, now);

  /**
   * Every driver call goes through here: a declared `Result` return is no
   * runtime guarantee, and `Checkpointer` has no rejecting arm.
   */
  const driver = async <T>(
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

  return {
    load: async (
      askedRunId: RunId,
      loadOpts?: CheckpointerLoadOpts,
    ): Promise<Result<RunState | null, FrameworkError>> => {
      if (askedRunId !== runId) return wrongRun("load", askedRunId);

      const rawMeta = await driver("load:get-meta", () => redis.get(metaKey));
      if (!rawMeta.ok) return rawMeta;
      // No metadata: a fresh run; the map node then seeds a record.
      if (rawMeta.value === null) return ok(null);

      let meta: RunMeta;
      let createdAt: Date;
      try {
        const rawRecord: unknown = JSON.parse(rawMeta.value);
        const parsed = parseRunMetaRecord(rawRecord);
        if (!parsed.ok) throw new Error(parsed.error);
        ({ meta, createdAt } = parsed.value);
      } catch (e) {
        return err(
          frameworkError.checkpointCorrupt(runId, `meta deserialize failed: ${safeErrorMessage(e)}`),
        );
      }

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
        () => readClock("load"),
      );
      if (!gates.ok) return gates;

      const rawNodes = await driver("load:hgetall-nodes", () => redis.hGetAll(nodesKey));
      if (!rawNodes.ok) return rawNodes;

      // One corrupt row must not poison the rest: drop it and name it.
      const nodes: Record<string, NodeState> = {};
      const corruptNodeAddresses: CorruptCheckpointAddress[] = [];
      for (const [storedKey, raw] of Object.entries(rawNodes.value)) {
        const decoded = decodeNodeEntry(raw);
        if (!decoded.ok) {
          // The framework's drop-and-surface policy. `logWithoutThrowing` makes
          // the logger-failure arm unreachable here; kept for parity.
          const reported = reportCorruptCheckpointEntry({
            warning:
              `Dropping corrupt checkpoint entry runId=${runId} nodeKey=${storedKey}: ` +
              decoded.error,
            warn: (warning) =>
              logWithoutThrowing(logger, "warn", warning, { dagId, runId, nodeKey: storedKey }),
            loggerFailure: (message) => frameworkError.cacheError("checkpoint:load", message),
          });
          if (!reported.ok) return reported;
          corruptNodeAddresses.push({ kind: "node-key", nodeKey: storedKey });
          continue;
        }
        // `__proto__` is a legal nodeId; bracket assignment would hit the
        // prototype setter instead of defining an own entry.
        Object.defineProperty(nodes, storedKey, {
          value: decoded.value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }

      return ok({ meta, nodes, corruptNodeAddresses });
    },

    saveNode: async (
      askedRunId: RunId,
      state: NodeState,
      saveOpts?: SaveNodeOpts,
    ): Promise<Result<void, FrameworkError>> => {
      if (askedRunId !== runId) return wrongRun("saveNode", askedRunId);

      // `output` may be cyclic or a BigInt, and an invalid `completedAt` throws
      // in toISOString(); an unserializable value issues no driver call.
      let payload: string;
      try {
        payload = JSON.stringify({
          nodeId: state.nodeId,
          output: state.output,
          completedAt: state.completedAt.toISOString(),
        } satisfies StoredNodeState);
        if (payload === undefined) {
          throw new Error("JSON.stringify returned undefined for the node entry");
        }
      } catch (e) {
        return err(frameworkError.cacheError("saveNode", safeErrorMessage(e)));
      }

      // A malformed composite address fails without a write instead of
      // folding to the canonical key and overwriting a sibling index.
      const nodeKey = encodeStoredNodeKey(runId, state.nodeId, saveOpts);
      if (!nodeKey.ok) return nodeKey;

      return driver("saveNode", () =>
        redis.hSet(nodesKey, nodeKey.value, payload, { expiresInSec: ttlSec }));
    },

    setMeta: async (askedRunId: RunId, meta: RunMeta): Promise<Result<void, FrameworkError>> => {
      if (askedRunId !== runId) return wrongRun("setMeta", askedRunId);

      const createdAt = readClock("setMeta");
      if (!createdAt.ok) return createdAt;

      let payload: string;
      try {
        payload = JSON.stringify({
          dagId: meta.dagId,
          startedAt: meta.startedAt.toISOString(),
          nodeCount: meta.nodeCount,
          createdAt: new Date(createdAt.value).toISOString(),
          ...(meta.subject !== undefined ? { subject: meta.subject } : {}),
          ...(meta.dagFingerprint !== undefined ? { dagFingerprint: meta.dagFingerprint } : {}),
          // ADR-0017: stamp the writer's version so load rejects a cross-release resume.
          frameworkVersion: meta.frameworkVersion ?? FRAMEWORK_VERSION,
        } satisfies StoredMeta);
      } catch (e) {
        return err(frameworkError.cacheError("checkpoint:setMeta", safeErrorMessage(e)));
      }

      const written = await driver("checkpoint:setMeta", () =>
        redis.set(metaKey, payload, { expiresInSec: ttlSec }));
      return written.ok ? ok(undefined) : written;
    },
  };
};

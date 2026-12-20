import type { Result } from "../types/result.js";
import type { FrameworkError } from "../types/errors.js";
import type { RunId, NodeId } from "../types/ids.js";
import { ok, err } from "../types/result.js";
import type {
  Checkpointer,
  CheckpointerLoadOpts,
  CorruptCheckpointAddress,
  RunMeta,
  NodeState,
  RunState,
  SaveNodeOpts,
} from "./checkpointer.js";
import {
  TTL_SECONDS,
  evaluateCheckpointLoadGates,
  standardCheckpointClockRead,
  encodeStoredNodeKey,
  parseNodeStateRecord,
  parseRunMetaRecord,
  reportCorruptCheckpointEntry,
  snapshotExpectedDagFingerprint,
} from "./checkpointer.js";
import { FRAMEWORK_VERSION } from "./fingerprint.js";
import { frameworkError } from "../types/error-factories.js";
import { safeDiagnosticRender, safeErrorMessage } from "../types/safe-error.js";
import { fwLogger } from "../logger.js";

interface StoredMeta {
  readonly dagId: string;
  readonly startedAt: string;
  readonly nodeCount: number;
  readonly createdAt: string;
  readonly subject?: string;
  readonly dagFingerprint?: string;
  readonly frameworkVersion?: string;
}

interface StoredNodeState {
  readonly nodeId: string;
  readonly output: unknown;
  readonly completedAt: string;
}

const nodesKey = (runId: RunId) => `chkpt:${runId}`;
const metaKey = (runId: RunId) => `chkpt:${runId}:meta`;

const serializeMeta = (meta: RunMeta, createdAtMs: number): string =>
  JSON.stringify({
    dagId: meta.dagId,
    startedAt: meta.startedAt.toISOString(),
    nodeCount: meta.nodeCount,
    createdAt: new Date(createdAtMs).toISOString(),
    ...(meta.subject !== undefined ? { subject: meta.subject } : {}),
    ...(meta.dagFingerprint !== undefined ? { dagFingerprint: meta.dagFingerprint } : {}),
    // ADR-0017: stamp the writing framework's version; an explicit value wins.
    frameworkVersion: meta.frameworkVersion ?? FRAMEWORK_VERSION,
  } satisfies StoredMeta);

const deserializeMeta = (raw: string): { meta: RunMeta; createdAt: Date } => {
  const stored: unknown = JSON.parse(raw);
  // The grammar shared with the file codec: identical bytes fail identically.
  const parsed = parseRunMetaRecord(stored);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
};

const serializeNode = (
  state: NodeState,
): { readonly nodeId: NodeId; readonly payload: string } => {
  const { nodeId, output, completedAt } = state;
  return {
    nodeId,
    payload: JSON.stringify({
      nodeId,
      output,
      completedAt: completedAt.toISOString(),
    } satisfies StoredNodeState),
  };
};

const deserializeNode = (raw: string): NodeState => {
  const stored: unknown = JSON.parse(raw);
  // A failure drops this row into `corruptNodeAddresses`. This backend stores
  // `output` itself, so the parsed record is the node state.
  const parsedNode = parseNodeStateRecord(stored);
  if (!parsedNode.ok) {
    throw new Error(parsedNode.error);
  }
  return parsedNode.value;
};

/**
 * Atomic save: HSET node + EXPIRE both keys in a single Lua script. Without
 * this, a worker crash between the HSET and either EXPIRE call would leave
 * one key without a TTL, leaking checkpoint data forever.
 */
const SAVE_NODE_SCRIPT = `\
redis.call("HSET", KEYS[1], ARGV[1], ARGV[2])
redis.call("EXPIRE", KEYS[1], ARGV[3])
redis.call("EXPIRE", KEYS[2], ARGV[3])
return 1
`;

/**
 * The driver port this adapter needs, owned here rather than by `ioredis`.
 * Signatures carry the exact arity of each call, so the compiler checks a fake's
 * argument order. `ioredis.Redis` satisfies it structurally, with no cast.
 */
export type RedisCheckpointerDriver = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ex: "EX", ttlSeconds: number): Promise<unknown>;
  hgetall(key: string): Promise<Record<string, string>>;
  script(subcommand: "LOAD", script: string): Promise<unknown>;
  evalsha: SaveNodeScriptInvocation;
  eval: SaveNodeScriptInvocation;
};

/**
 * EVALSHA and EVAL share one shape: the NOSCRIPT fallback must replay exactly
 * what the primary path sent, or a fan-out index lands under another key.
 */
type SaveNodeScriptInvocation = (
  scriptOrSha: string,
  numKeys: number,
  nodesKey: string,
  metaKey: string,
  nodeKey: string,
  payload: string,
  ttlSeconds: string,
) => Promise<unknown>;

export class RedisCheckpointer implements Checkpointer {
  /** EVALSHA hash, populated on first saveNode (lazy SCRIPT LOAD). */
  private saveNodeSha: string | null = null;
  private readonly now: () => number;

  constructor(
    private readonly redis: RedisCheckpointerDriver,
    opts?: { readonly now?: () => number },
  ) {
    this.now = opts?.now ?? Date.now;
  }

  private readClock(
    operation: "setMeta" | "load",
    runId: RunId,
  ): Result<number, FrameworkError> {
    return standardCheckpointClockRead(operation, runId, () => this.now());
  }

  async load(
    runId: RunId,
    opts?: CheckpointerLoadOpts,
  ): Promise<Result<RunState | null, FrameworkError>> {
    let rawMeta: string | null;
    try {
      rawMeta = await this.redis.get(metaKey(runId));
    } catch (e) {
      return err(frameworkError.cacheError("load:get-meta", safeErrorMessage(e)));
    }
    if (!rawMeta) return ok(null);

    let meta: RunMeta;
    let createdAt: Date;
    try {
      ({ meta, createdAt } = deserializeMeta(rawMeta));
    } catch (e) {
      return err({
        kind: "checkpoint-corrupt" as const,
        runId,
        message: `meta deserialize failed: ${safeErrorMessage(e)}`,
      });
    }

    const expectedFingerprint = snapshotExpectedDagFingerprint(opts);
    if (!expectedFingerprint.ok) return expectedFingerprint;
    const expectedDagFingerprint = expectedFingerprint.value;

    const gates = evaluateCheckpointLoadGates(
      {
        runId,
        frameworkVersion: meta.frameworkVersion,
        dagFingerprint: meta.dagFingerprint,
        expectedDagFingerprint,
        createdAt,
      },
      () => this.readClock("load", runId),
    );
    if (!gates.ok) return gates;

    let rawNodes: Record<string, string>;
    try {
      rawNodes = await this.redis.hgetall(nodesKey(runId));
    } catch (e) {
      return err(frameworkError.cacheError("load:hgetall-nodes", safeErrorMessage(e)));
    }

    // Per-entry: one corrupt row must not poison the rest, and dropped
    // addresses let callers tell "never ran" from "unreadable".
    const nodes: Record<string, NodeState> = {};
    const corruptNodeAddresses: CorruptCheckpointAddress[] = [];
    // A hash field is a canonical `nodeId` or a composite address (ADR-0085).
    for (const [storedKey, raw] of Object.entries(rawNodes)) {
      try {
        // `defineProperty`, not assignment: `__proto__` is a valid nodeId and
        // assignment would hit the prototype setter.
        Object.defineProperty(nodes, storedKey, {
          value: deserializeNode(raw),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } catch (error) {
        const report = reportCorruptCheckpointEntry({
          warning: `[RedisCheckpointer] Dropping corrupt checkpoint entry runId=${runId} nodeKey=${storedKey}: ${safeErrorMessage(error)}`,
          warn: (warning) => fwLogger().warn(warning),
          loggerFailure: (message) => frameworkError.cacheError("checkpoint:load", message),
        });
        if (!report.ok) return report;
        corruptNodeAddresses.push({ kind: "node-key", nodeKey: storedKey });
      }
    }

    return ok({ meta, nodes, corruptNodeAddresses });
  }

  async saveNode(
    runId: RunId,
    state: NodeState,
    opts?: SaveNodeOpts,
  ): Promise<Result<void, FrameworkError>> {
    // A cyclic/BigInt output or invalid `completedAt` throws; it must settle
    // typed (ADR-0080) and issue no driver call.
    let nodeId: NodeId;
    let payload: string;
    try {
      ({ nodeId, payload } = serializeNode(state));
    } catch (e) {
      return err(frameworkError.cacheError("saveNode", safeErrorMessage(e)));
    }
    // The hash field is the stored address (ADR-0075). Encoded outside the
    // driver try: a malformed address issues no write and is not reclassified
    // as `cache-error`.
    const nodeKey = encodeStoredNodeKey(runId, nodeId, opts);
    if (!nodeKey.ok) return nodeKey;
    // One argument list for EVALSHA and its NOSCRIPT fallback.
    const scriptArgs = [
      nodesKey(runId),
      metaKey(runId),
      nodeKey.value,
      payload,
      String(TTL_SECONDS),
    ] as const;
    try {
      if (!this.saveNodeSha) {
        // Checked at runtime, not cast: a driver under `returnBuffers` would
        // otherwise thread a Buffer into `evalsha` as a SHA.
        const sha = await this.redis.script("LOAD", SAVE_NODE_SCRIPT);
        if (typeof sha !== "string") {
          return err(
            frameworkError.cacheError(
              "saveNode",
              `SCRIPT LOAD returned ${safeDiagnosticRender(sha)}, expected the script SHA as a string`,
            ),
          );
        }
        this.saveNodeSha = sha;
      }
      try {
        await this.redis.evalsha(this.saveNodeSha, 2, ...scriptArgs);
      } catch (e) {
        // NOSCRIPT (script flushed from server cache) — fall back to inline EVAL
        // and re-prime the SHA.
        if (e instanceof Error && e.message.includes("NOSCRIPT")) {
          this.saveNodeSha = null;
          await this.redis.eval(SAVE_NODE_SCRIPT, 2, ...scriptArgs);
        } else {
          throw e;
        }
      }
      return ok(undefined);
    } catch (e) {
      return err(frameworkError.cacheError("saveNode", safeErrorMessage(e)));
    }
  }

  async setMeta(runId: RunId, meta: RunMeta): Promise<Result<void, FrameworkError>> {
    const createdAtClock = this.readClock("setMeta", runId);
    if (!createdAtClock.ok) return createdAtClock;
    try {
      await this.redis.set(metaKey(runId), serializeMeta(meta, createdAtClock.value), "EX", TTL_SECONDS);
      return ok(undefined);
    } catch (e) {
      return err(frameworkError.cacheError("setMeta", safeErrorMessage(e)));
    }
  }
}

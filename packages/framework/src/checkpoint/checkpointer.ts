import type { Result } from "../types/result.js";
import type { FrameworkError } from "../types/errors.js";
import type { RunId, NodeId, DagId } from "../types/ids.js";
import { err, ok } from "../types/result.js";
import { FRAMEWORK_VERSION } from "./fingerprint.js";
import type { CompositeNodeKeyOpts } from "../shared/composite-node-key.js";
import { compositeNodeKey } from "../shared/composite-node-key.js";
import {
  ID_PATTERN,
  __brandNodeId,
  tryDagId,
} from "../types/ids.js";
import { isRepresentableTimestampMs } from "../types/clock.js";
import {
  CHECKPOINT_INVALID_NODE_ID,
  CHECKPOINT_INVALID_RUN_ID,
  buildCheckpointWriteFailed,
  frameworkError,
} from "../types/error-factories.js";
import { safeDiagnosticRender, safeErrorMessage } from "../types/safe-error.js";

/**
 * The checkpointer port's 24-hour TTL contract (FR-027), evaluated lazily at
 * read time by every backend. The file freshness backend uses its own port's
 * `FRESHNESS_TTL_SECONDS`; value parity is pinned in
 * `file-freshness-index.test.ts` (ADR-0079).
 */
export const TTL_SECONDS = 86_400;

/**
 * The checkpoint load-gate decision shared by every adapter (ADR-0017 /
 * FR-025/26/27): framework version → DAG fingerprint → TTL expiry. The clock
 * arrives as a thunk so a throwing clock never masks a version mismatch.
 */
export const evaluateCheckpointLoadGates = (input: {
  readonly runId: RunId;
  /** Absent means a stale format, which mismatches. */
  readonly frameworkVersion: string | undefined;
  readonly dagFingerprint: string | undefined;
  readonly expectedDagFingerprint: string | undefined;
  readonly createdAt: Date;
}, readNowMs: () => Result<number, FrameworkError>): Result<"ok", FrameworkError> => {
  // ADR-0017: reject checkpoints produced by a different framework version.
  if (input.frameworkVersion !== FRAMEWORK_VERSION) {
    return err({
      kind: "checkpoint-version-mismatch",
      runId: input.runId,
      expected: FRAMEWORK_VERSION,
      actual: input.frameworkVersion,
    });
  }

  // FR-026: opt-in structural gate. An absent stored fingerprint mismatches
  // too: a re-shaped DAG would replay outputs its nodes no longer validate.
  if (
    input.expectedDagFingerprint !== undefined &&
    input.dagFingerprint !== input.expectedDagFingerprint
  ) {
    return err({
      kind: "checkpoint-version-mismatch",
      runId: input.runId,
      expected: input.expectedDagFingerprint,
      actual: input.dagFingerprint,
    });
  }

  // FR-027: lazy expiry against the injected clock, read only after the
  // version gates.
  const nowClock = readNowMs();
  if (!nowClock.ok) return nowClock;
  if (nowClock.value - input.createdAt.getTime() > TTL_SECONDS * 1000) {
    return err({
      kind: "checkpoint-expired",
      runId: input.runId,
      expiredAt: input.createdAt.toISOString(),
    });
  }
  return ok("ok");
};

/**
 * Parse the exact timestamp grammar emitted on write: valid only when parsing
 * and re-emitting gives byte-identical text (`Date` accepts many
 * non-canonical spellings). Shared by the file and Redis read gates.
 */
export const parseCanonicalIsoDate = (
  value: string,
  field: "startedAt" | "createdAt" | "completedAt",
): Result<Date, string> => {
  try {
    const parsed = new Date(value);
    const canonical = Date.prototype.toISOString.call(parsed);
    return canonical === value
      ? ok(parsed)
      : err(`${field} must be a canonical ISO timestamp, got ${safeDiagnosticRender(value)}`);
  } catch {
    return err(`${field} must be a canonical ISO timestamp, got ${safeDiagnosticRender(value)}`);
  }
};

/**
 * Strict parse of the checkpoint meta record fields shared by every backend.
 * Each adapter keeps its own storage envelope and maps the `Err`. Unknown
 * additive fields are ignored so newer writers stay readable.
 */
export const parseRunMetaRecord = (
  raw: unknown,
): Result<{ readonly meta: RunMeta; readonly createdAt: Date }, string> => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return err(`meta must be a JSON object, got ${safeDiagnosticRender(raw)}`);
  }
  const {
    dagId,
    startedAt,
    nodeCount,
    createdAt,
    subject,
    dagFingerprint,
    frameworkVersion,
  } = raw as Record<string, unknown>;
  if (typeof dagId !== "string") {
    return err(`dagId must be a string, got ${safeDiagnosticRender(dagId)}`);
  }
  const parsedDagId = tryDagId(dagId);
  if (!parsedDagId.ok) return err(parsedDagId.error);
  if (typeof startedAt !== "string") {
    return err(`startedAt must be a string, got ${safeDiagnosticRender(startedAt)}`);
  }
  if (typeof createdAt !== "string") {
    return err(`createdAt must be a string, got ${safeDiagnosticRender(createdAt)}`);
  }
  if (
    typeof nodeCount !== "number" ||
    !Number.isSafeInteger(nodeCount) ||
    nodeCount < 0
  ) {
    return err(
      `nodeCount must be a non-negative safe integer, got ${safeDiagnosticRender(nodeCount)}`,
    );
  }
  if (subject !== undefined && typeof subject !== "string") {
    return err(`subject must be a string when present, got ${safeDiagnosticRender(subject)}`);
  }
  if (dagFingerprint !== undefined && typeof dagFingerprint !== "string") {
    return err(`dagFingerprint must be a string when present, got ${safeDiagnosticRender(dagFingerprint)}`);
  }
  if (frameworkVersion !== undefined && typeof frameworkVersion !== "string") {
    return err(`frameworkVersion must be a string when present, got ${safeDiagnosticRender(frameworkVersion)}`);
  }
  const parsedStartedAt = parseCanonicalIsoDate(startedAt, "startedAt");
  if (!parsedStartedAt.ok) return err(parsedStartedAt.error);
  const parsedCreatedAt = parseCanonicalIsoDate(createdAt, "createdAt");
  if (!parsedCreatedAt.ok) return err(parsedCreatedAt.error);
  return ok({
    meta: {
      dagId: parsedDagId.value,
      startedAt: parsedStartedAt.value,
      nodeCount,
      ...(subject !== undefined ? { subject } : {}),
      ...(dagFingerprint !== undefined ? { dagFingerprint } : {}),
      ...(frameworkVersion !== undefined ? { frameworkVersion } : {}),
    },
    createdAt: parsedCreatedAt.value,
  });
};

/**
 * Strict parse of the checkpoint node record fields shared by every backend:
 * `nodeId` in `ID_PATTERN` (the file backend's path-safety domain) and a
 * canonical ISO `completedAt`. `output` is passed through in its stored form.
 */
export const parseNodeStateRecord = (
  raw: unknown,
): Result<NodeStateRecord, string> => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return err(`node entry must be a JSON object, got ${safeDiagnosticRender(raw)}`);
  }
  const { nodeId, completedAt, output } = raw as Record<string, unknown>;
  if (typeof nodeId !== "string" || !ID_PATTERN.test(nodeId)) {
    return err(`nodeId ${safeDiagnosticRender(nodeId)} does not match ${ID_PATTERN.source}`);
  }
  if (typeof completedAt !== "string") {
    return err(`completedAt must be a string, got ${safeDiagnosticRender(completedAt)}`);
  }
  const parsedCompletedAt = parseCanonicalIsoDate(completedAt, "completedAt");
  if (!parsedCompletedAt.ok) return err(parsedCompletedAt.error);
  // ID_PATTERN was verified above, so the validating brand cannot throw.
  return ok({ nodeId: __brandNodeId(nodeId), output, completedAt: parsedCompletedAt.value });
};

export interface GuardedCheckpointClockReadInput {
  readonly operation: "setMeta" | "load";
  readonly runId: RunId;
  readonly now: () => number;
  readonly render: (value: unknown) => string;
  /** Must classify the verdict "permanent"; each adapter names the operation its own way. */
  readonly cacheError: (operation: "setMeta" | "load", message: string) => FrameworkError;
  readonly throwMessage: (error: unknown) => string;
}

/**
 * Guarded checkpoint-clock read: a throwing clock becomes a typed error, and a
 * non-representable timestamp fails closed (a NaN TTL comparison is always
 * false and would silently void FR-027 expiry). Both are deterministic, so
 * both settle "permanent".
 */
export const guardedCheckpointClockRead = (
  input: GuardedCheckpointClockReadInput,
): Result<number, FrameworkError> => {
  const { operation, runId, now, render, cacheError, throwMessage } = input;
  try {
    const ms = now();
    if (!isRepresentableTimestampMs(ms)) {
      return err(
        cacheError(
          operation,
          `${operation} clock returned a non-representable timestamp for run ${render(runId)}: ${render(ms)}`,
        ),
      );
    }
    return ok(ms);
  } catch (error) {
    return err(cacheError(operation, throwMessage(error)));
  }
};

/**
 * `guardedCheckpointClockRead` with the `checkpoint:<op>` naming, used by the
 * in-memory and Redis adapters. The file adapter binds its own: its message
 * names the run directory.
 */
export const standardCheckpointClockRead = (
  operation: "setMeta" | "load",
  runId: RunId,
  now: () => number,
): Result<number, FrameworkError> =>
  guardedCheckpointClockRead({
    operation,
    runId,
    now,
    render: safeDiagnosticRender,
    cacheError: (op, message) =>
      frameworkError.cacheError(`checkpoint:${op}`, message, "permanent"),
    throwMessage: safeErrorMessage,
  });

export interface CorruptCheckpointReportInput {
  readonly warning: string;
  readonly warn: (warning: string) => void;
  readonly loggerFailure: (message: string) => FrameworkError;
}

/**
 * A dropped corrupt entry is successful only when its warning was emitted; a
 * throwing logger becomes the adapter's typed load error.
 */
export const reportCorruptCheckpointEntry = (
  input: CorruptCheckpointReportInput,
): Result<void, FrameworkError> => {
  try {
    input.warn(input.warning);
    return ok(undefined);
  } catch (error) {
    return err(input.loggerFailure(
      `failed to report dropped corrupt checkpoint entry: ${safeErrorMessage(error)}`,
    ));
  }
};

export interface RunMeta {
  /** Colon-free `DagId` domain; adapters re-parse it from persisted bytes (ADR-0080). */
  readonly dagId: DagId;
  readonly startedAt: Date;
  readonly nodeCount: number;
  /**
   * Caller-supplied principal (e.g. customer_id, tenant_id, user_id).
   * Apps that expose resume should set this and verify it on resume to prevent
   * cross-principal IDOR via stolen/guessed runIds.
   */
  readonly subject?: string;
  /**
   * Stable hash of the DAG's structural shape (node IDs, kinds, edges).
   * Computed via `dagFingerprint(dag)`. Resume must reject when this differs
   * from the current DAG's fingerprint — replaying cached outputs into a
   * re-shaped DAG would skip validation against evolved node schemas.
   */
  readonly dagFingerprint?: string;
  /**
   * Framework version that produced the checkpoint. Resume must reject on
   * mismatch — semantics of validation, retry, or output coercion may have
   * changed between framework releases.
   */
  readonly frameworkVersion?: string;
}

export interface NodeState {
  readonly nodeId: NodeId;
  readonly output: unknown;
  readonly completedAt: Date;
}

/**
 * A node record `parseNodeStateRecord` has proven, whose `output` is still the
 * stored form: Redis stores the output itself, the file codec stores it
 * serializer-tagged and must decode it. The name marks the role; the type
 * does not.
 */
export type NodeStateRecord = NodeState;

export type CorruptCheckpointAddress =
  | { readonly kind: "node-key"; readonly nodeKey: string }
  | { readonly kind: "digest-filename"; readonly fileName: string };

export const corruptCheckpointAddressValue = (address: CorruptCheckpointAddress): string =>
  address.kind === "node-key" ? address.nodeKey : address.fileName;

export interface RunState {
  readonly meta: RunMeta;
  /**
   * Entries keyed by the stored nodeKey: the bare `nodeId`, or the composite
   * key `${namespace}@${nodeId}@${index}@${attempt}` (ADR-0075, ADR-0085).
   * A consumer enumerating `nodes` must decode each key with
   * `parseCompositeNodeKey`; assuming key === `nodeId` silently skips every
   * fan-out instance.
   */
  readonly nodes: Readonly<Record<string, NodeState>>;
  /**
   * Addresses of undecodable entries dropped from `nodes`. An unreadable file
   * envelope is `digest-filename`, so an opaque digest is never mistaken for a
   * re-executable node. Empty on a clean load.
   */
  readonly corruptNodeAddresses: readonly CorruptCheckpointAddress[];
}

/**
 * Composite checkpoint addressing for `Checkpointer.saveNode` (ADR-0075,
 * ADR-0085). With `index` and `attempt` both absent the entry is stored under
 * the bare `nodeId` (a lone `namespace` is rejected as ambiguous); otherwise
 * under `${namespace ?? "dag"}@${nodeId}@${index ?? 0}@${attempt ?? 0}`, so
 * fan-out instances and subgraph namespaces never overwrite each other.
 */
export type SaveNodeOpts = CompositeNodeKeyOpts;

/**
 * Encode a node's stored address, or fail typed. `compositeNodeKey` throws;
 * every backend must report that as `checkpoint-write-failed` (caller error,
 * not a driver fault) and issue no write rather than fall back to the
 * canonical key, which would let a fan index clobber the node's own
 * checkpoint (ADR-0085). `file/checkpointer.ts` reaches the same kind through
 * its own `writeFailed` call because its message wording differs.
 */
export const encodeStoredNodeKey = (
  runId: RunId,
  nodeId: NodeId,
  opts: SaveNodeOpts | undefined,
): Result<string, FrameworkError> => {
  try {
    return ok(compositeNodeKey(nodeId, opts));
  } catch (error) {
    return err(
      buildCheckpointWriteFailed(
        runId,
        nodeId,
        `composite node address is invalid: ${safeErrorMessage(error)}`,
      ),
    );
  }
};

/** Per-call options for `Checkpointer.load`. */
export interface CheckpointerLoadOpts {
  /**
   * When provided, `load` fails `checkpoint-version-mismatch` if the stored
   * fingerprint differs or is absent. Compute via `dagFingerprint(currentDag)`.
   */
  readonly expectedDagFingerprint?: string;
}

/** Read the hostile load options exactly once. */
export const snapshotExpectedDagFingerprint = (
  opts: CheckpointerLoadOpts | undefined,
): Result<string | undefined, FrameworkError> => {
  try {
    return ok(opts?.expectedDagFingerprint);
  } catch (error) {
    return err(
      frameworkError.cacheError(
        "checkpoint:load",
        `load could not inspect options: ${safeErrorMessage(error)}`,
      ),
    );
  }
};

export interface Checkpointer {
  /**
   * The branded ids declare the domain but relax no runtime gate: each adapter
   * re-validates at its boundary (NFR-010/ADR-0080), and none may return an
   * invalid branded id from persisted bytes.
   */
  load(
    runId: RunId,
    opts?: CheckpointerLoadOpts,
  ): Promise<Result<RunState | null, FrameworkError>>;
  /**
   * Persist a node's terminal state; `opts` selects the stored address (see
   * `SaveNodeOpts`). Implementers route it through `encodeStoredNodeKey`.
   */
  saveNode(runId: RunId, state: NodeState, opts?: SaveNodeOpts): Promise<Result<void, FrameworkError>>;
  /**
   * The failure kind for unstorable metadata differs per backend, pinned in
   * each backend's tests: file `checkpoint-write-failed` (ADR-0080), in-memory
   * `cache-error` `checkpoint:setMeta`, Redis `cache-error` `setMeta`.
   */
  setMeta(runId: RunId, meta: RunMeta): Promise<Result<void, FrameworkError>>;
}

/**
 * In-memory storage record, exported so tests can seed a store through the
 * constructor's `testStore`. `createdAt` is writer-stamped for FR-027 TTL.
 */
export interface InMemoryStoredMeta {
  readonly meta: RunMeta;
  readonly createdAt: Date;
}

export class InMemoryCheckpointer implements Checkpointer {
  private readonly metas: Map<string, InMemoryStoredMeta>;
  private readonly nodes = new Map<string, Record<string, NodeState>>();
  private readonly now: () => number;

  constructor(opts?: { readonly now?: () => number; readonly testStore?: Map<string, InMemoryStoredMeta> }) {
    this.now = opts?.now ?? Date.now;
    this.metas = opts?.testStore ?? new Map();
  }

  /**
   * Detach state crossing the port so caller mutation can never rewrite stored
   * checkpoints; a value that cannot be cloned is refused, never aliased.
   */
  private detachStored<T>(value: T, what: string): T {
    try {
      return structuredClone(value);
    } catch (error) {
      throw new Error(
        `${what} must be a cloneable snapshot value (stored checkpoint state is never aliased by reference): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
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
    const stored = this.metas.get(runId);
    if (!stored) return ok(null);
    const { meta, createdAt } = stored;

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

    try {
      return ok({
        meta: this.detachStored(meta, "checkpoint meta"),
        nodes: this.detachStored(this.nodes.get(runId) ?? {}, `checkpoint nodes for ${runId}`),
        corruptNodeAddresses: [],
      });
    } catch (error) {
      // Undetachable stored state is corruption (ADR-0080). Construction must
      // be total: a brand-bypassed invalid `runId` takes the grammar-valid
      // placeholder, with the rejected bytes rendered into the message.
      return typeof runId === "string" && ID_PATTERN.test(runId)
        ? err(
            frameworkError.checkpointCorrupt(
              runId,
              `stored checkpoint state could not be detached: ${safeErrorMessage(error)}`,
            ),
          )
        : err(
            frameworkError.checkpointCorrupt(
              CHECKPOINT_INVALID_RUN_ID,
              `stored checkpoint state could not be detached for run ${safeDiagnosticRender(runId)}: ${safeErrorMessage(error)}`,
            ),
          );
    }
  }

  async saveNode(
    runId: RunId,
    state: NodeState,
    opts?: SaveNodeOpts,
  ): Promise<Result<void, FrameworkError>> {
    const existing = this.nodes.get(runId) ?? {};
    let rawNodeId: unknown = CHECKPOINT_INVALID_NODE_ID;
    let detached: NodeState;
    try {
      const nodeId = state.nodeId;
      rawNodeId = nodeId;
      const snapshot: NodeState = {
        nodeId,
        output: state.output,
        completedAt: state.completedAt,
      };
      detached = this.detachStored(snapshot, `node state for ${safeDiagnosticRender(nodeId)}`);
    } catch (error) {
      return err(
        buildCheckpointWriteFailed(
          runId,
          rawNodeId,
          `node state is not a readable cloneable snapshot: ${safeErrorMessage(error)}`,
        ),
      );
    }
    // Separate from the snapshot gate so the diagnostic names the real fault.
    const nodeKey = encodeStoredNodeKey(runId, detached.nodeId, opts);
    if (!nodeKey.ok) return nodeKey;
    // A computed key in a literal uses CreateDataProperty, so a node named
    // `__proto__` defines an own entry instead of re-parenting the map.
    this.nodes.set(runId, { ...existing, [nodeKey.value]: detached });
    return ok(undefined);
  }

  async setMeta(runId: RunId, meta: RunMeta): Promise<Result<void, FrameworkError>> {
    let detached: RunMeta;
    try {
      detached = this.detachStored(meta, "checkpoint meta");
    } catch (error) {
      return err(frameworkError.cacheError("checkpoint:setMeta", safeErrorMessage(error)));
    }
    const createdAtClock = this.readClock("setMeta", runId);
    if (!createdAtClock.ok) return createdAtClock;
    const createdAt = new Date(createdAtClock.value);

    // Brands can be forged from JavaScript: reject the same invalid metadata
    // file and Redis reject.
    let parsed: ReturnType<typeof parseRunMetaRecord>;
    try {
      parsed = parseRunMetaRecord({
        dagId: detached.dagId,
        startedAt: detached.startedAt.toISOString(),
        nodeCount: detached.nodeCount,
        createdAt: createdAt.toISOString(),
        ...(detached.subject !== undefined ? { subject: detached.subject } : {}),
        ...(detached.dagFingerprint !== undefined
          ? { dagFingerprint: detached.dagFingerprint }
          : {}),
        frameworkVersion: detached.frameworkVersion ?? FRAMEWORK_VERSION,
      });
    } catch (error) {
      return err(
        frameworkError.cacheError(
          "checkpoint:setMeta",
          safeErrorMessage(error),
          "permanent",
        ),
      );
    }
    if (!parsed.ok) {
      return err(frameworkError.cacheError("checkpoint:setMeta", parsed.error, "permanent"));
    }

    this.metas.set(runId, parsed.value);
    return ok(undefined);
  }
}

// runDagStateful — orchestrates the DAG executor with the state-machine runner.
// Stateful DAG lifecycle, input/output validation, retry with backoff.
//
// This file is intentionally orchestration-only. It composes helpers from
// sibling modules; add new behaviour to the matching helper, not here.
//
// Internal decomposition:
//   prepareDagRun     — pre-flight: retry merge, telemetry, capability check
//   resolveJob        — job handle: caller-supplied or fresh in-memory
//   handleTerminalState — match terminal state: judges, suspended (HITL) and
//                         parked (via the entry's PauseResolution), error,
//                         invariant violation
//   handleKernelError — catch block: abort vs terminal-failed

import { match } from "ts-pattern";
import { trace, type Span } from "@opentelemetry/api";
import type { JobLike, KernelRunOpts } from "../state-machine/types.js";
import type { DagPhase, DagEvent, DagMachineContext, DagMachineContextPersisted, HumanReviewOutcome } from "./types.js";
import { EXECUTOR_NODE_ID } from "./types.js";
import type { DagDef } from "../types/dag.js";
import { withRetryLimits } from "../shared/validate-dag.js";
import { runtimeNodeInventory } from "../shared/runtime-node-inventory.js";
import type { Capability, NodeContext, ValidatedNodeContext } from "../types/node.js";
import type {
  CapabilityBroker,
  Invocation,
  InvocationOrigin,
  MintingAuthority,
} from "../types/capability-broker.js";
import type { FrameworkError } from "../types/errors.js";
import { asFrameworkError } from "../types/errors.js";
import { safeErrorMessage } from "../types/safe-error.js";
import type { NodeId } from "../types/ids.js";
import { type Result, ok, err } from "../types/result.js";
import { createInMemoryJob } from "../queue/in-memory-job.js";
import {
  isBeforeExecuteAbortError,
  runStateMachine,
} from "../state-machine/runner.js";
import { compileDagToMachine } from "./machine.js";
import { buildDagExecutor } from "./executor.js";
import { finalizeRunWithJudges, runFinalizeInBackground } from "./eval-judges.js";
import { createDagRunMeta, foldOutcomes, type DagRunMeta, type NodeSpanOutcome } from "./node-span.js";
import { validateCapabilities } from "../shared/capabilities.js";
import { wrapDagJobLike } from "./persistence.js";
import { beginRunTelemetry, closeRootSpan, startRunSpan } from "./run-telemetry.js";
import { type FreshnessIndex, InMemoryFreshnessIndex } from "./freshness-check.js";
import type { ExecutionScope, ExecuteMappedChild, FanRuntime } from "./execution-scope.js";
import { sha256DedupKey } from "./dedup-key.js";
import { fwLogger } from "../logger.js";
import { bestEffort, bestEffortLog } from "./best-effort.js";
import type { CompiledDagMachine } from "./machine.js";
import type { NonEmptyString } from "../types/non-empty-string.js";
import { DEFAULT_FAN_CONCURRENCY_CAP, type FanConcurrencyCap } from "../types/fan-scheduling.js";
import { hasExactOwnKeys, ownDescriptors } from "../types/own-data.js";
import { parkVerdict, type ParkOn } from "./park-verdict.js";

// ---------------------------------------------------------------------------
// DagRunOpts — caller-supplied options for runDagStateful
// ---------------------------------------------------------------------------

/**
 * The caller's park predicate (AD-13, ADR 0096), declared beside its one total
 * consultation, `parkVerdict`. The executor consults it on a wave's
 * non-retriable failures only, and parks the run only when it holds for EVERY
 * failed node of the wave; the parked terminal re-applies it to narrow the
 * persisted error to `P`.
 */
export type { ParkOn } from "./park-verdict.js";

/**
 * A run parked at `nodeId` on a failure the caller's `parkOn` classified. The
 * error is the guard's narrowed `P`, so the caller reads it without re-testing.
 */
export type ParkedOutcome<P extends FrameworkError> = {
  readonly kind: "parked";
  readonly nodeId: NodeId;
  readonly error: P;
};

/** A run suspended at the human gate `nodeId`, awaiting a decision (ADR-0060). */
export type SuspendedOutcome = {
  readonly kind: "suspended";
  readonly nodeId: NodeId;
  readonly prompt: NonEmptyString;
  readonly output: unknown;
};

/**
 * A durable pause: suspended at a human gate (ADR-0060) or parked on a
 * caller-classified failure (AD-13). Only an entry that can pause surfaces
 * one; any other entry fails the run closed instead (`failOnPause`).
 */
export type PausedOutcome<P extends FrameworkError = FrameworkError> =
  | SuspendedOutcome
  | ParkedOutcome<P>;

/**
 * What an entry that cannot pause receives: a run that pauses has already been
 * failed closed by `failOnPause`, so only `completed` is representable.
 */
export type CompletedOutcome<O> = { readonly kind: "completed"; readonly output: O };

/**
 * Outcome of a stateful run (ADR-0060). A run that reaches `succeeded` is
 * `completed` with its output; a run parked at a human gate (`suspended`) is
 * surfaced as `suspended` so a durable worker can ack-and-park rather than
 * treating the pause as success or failure; a run parked on a caller-classified
 * failure (AD-13) is `parked`, with the guard-narrowed error. A `failed` run is
 * the `err` channel of the enclosing `Result`, not a variant here.
 */
export type StatefulOutcome<O, P extends FrameworkError = FrameworkError> =
  | CompletedOutcome<O>
  | PausedOutcome<P>;

/** Result of background judge finalization, surfaced via `onBackground`. */
export interface BackgroundResult {
  /** True when all judges returned `passed: true`. */
  readonly judgesPassed: boolean;
  /** True when any judge crashed (threw unexpectedly). */
  readonly judgesCrashed: boolean;
  /** Full run meta including eval-judge results and guardrail state. */
  readonly meta: DagRunMeta;
}

export interface DagRunOpts<P extends FrameworkError = FrameworkError>
  extends Omit<KernelRunOpts<DagPhase, DagEvent, DagMachineContext>, "errorEventOf" | "computeDedupKey" | "logger" | "onCommitted"> {
  /**
   * The park seam (AD-13, ADR 0096). When a wave's failures are all
   * non-retriable and this guard holds for every one of them, the run parks at
   * the first in wave order (`parked`, a durable halt) instead of failing; a
   * resume re-runs only the parked node(s) and unfinished siblings. One
   * non-parkable failure fails the wave as before, with the first non-parkable
   * error. Omitted ⇒ nothing parks (the zero-regression path).
   */
  readonly parkOn?: ParkOn<P>;
  /** Provide a durable job backend (BullMQ, etc.). Falls back to in-memory when omitted.
   * Typed against `DagMachineContextPersisted` — the serialization-safe subset.
   * The runtime re-injects live DAG-derived fields (closures, schemas) on read.
   */
  readonly jobLike?: JobLike<DagPhase, unknown, DagMachineContextPersisted>;
  /**
   * Human-review hook. Called when the DAG enters `awaiting-human`.
   * The resolved action is delivered to the machine as `human-responded`.
   */
  readonly onHumanReview?: (req: {
    nodeId: NodeId;
    output: unknown;
    prompt: NonEmptyString;
  }) => Promise<HumanReviewOutcome>;
  /**
   * ADR-0060: effectively-once decision consumption. Called with the gate's
   * `nodeId` AFTER the post-gate transition (the one driven by the consumed
   * `human-responded` decision) is durably checkpointed. The host wires this to
   * clear the decision from its store, so a worker crash BEFORE the checkpoint
   * re-reads the decision on resume instead of losing the approval. Implemented
   * via the kernel's `onCommitted` hook, filtered to `human-responded` events.
   */
  readonly onDecisionConsumed?: (nodeId: NodeId) => void | Promise<void>;
  /**
   * Per-node retry limits passed at call time — merged with (and takes precedence over)
   * DagDef.retryLimits. Allows callers to override retry budgets without mutating the DAG.
   */
  readonly retryLimits?: Readonly<Record<string, number>>;
  /**
   * When supplied, eval-judges run in the background after the run resolves
   * `ok`. The hook receives a promise that resolves with a typed result
   * indicating whether judges passed, crashed, or failed quality gates.
   * When omitted, judges still run before resolution.
   */
  readonly onBackground?: (p: Promise<BackgroundResult>) => void;
  /**
   * Checkpoint replay for crash-resume scenarios. When provided, nodes whose
   * ids appear in this Map are skipped on first encounter: their cached
   * output is validated against the node's current `outputSchema` and a
   * `node-skipped` observer event is emitted. On validation failure the
   * runtime emits `node-error` and aborts the run with `Err({kind: "validation"})`,
   * matching `resumeRun(...)` semantics.
   */
  readonly resumeCheckpoint?: Map<string, unknown>;
  /**
   * RNG seam for retry-backoff jitter. Defaults to `Math.random`; tests pass
   * a seeded deterministic source.
   */
  readonly random?: () => number;
  /**
   * FreshnessIndex port for witness tracking. Root preparation selects one
   * resource for the whole Run, including mapped children. Child freshness
   * extractors are unsupported until witnesses can represent mapped addresses.
   */
  readonly freshnessIndex?: FreshnessIndex;
  /**
   * Per-invocation minting authority (broker + origin as one value). When
   * wired, each node's declared `requires` are resolved through
   * `broker.mintFor` at dispatch and the minted narrowed handles are merged
   * over the validated context for that node only. Run-start validation treats
   * `broker.provides()` capabilities as satisfied (they are minted per node,
   * not present on the base context) — pairing the broker with `origin` in one
   * type guarantees the dispatch-time mint that exemption relies on can
   * actually happen. Omitted ⇒ no per-node minting; the shared context is used
   * unchanged.
   */
  readonly minting?: MintingAuthority;
  /**
   * Host-wide operator ceiling on any map fan's child concurrency (FR-030,
   * AD-8). Effective fan concurrency is `min(authored childConcurrency, cap)`;
   * a clamp warns once per fan start and is observed on the `fan-start` event
   * (FR-033). Operator configuration, never a per-run or per-tenant API
   * (FR-034): the host's config parse brands `FAN_CHILD_CONCURRENCY_MAX`
   * (its only mint site) and threads it through `runResumableDagJob`; no
   * other caller sets it. The value arrives already branded — that parse
   * rejects a non-positive-integer setting at startup, so one never reaches a
   * run (FR-032).
   * Omitted ⇒ `DEFAULT_FAN_CONCURRENCY_CAP` (8). `runDagStatefulOutcome`
   * folds it into the root `FanRuntime` (AD-7), which `runNodeShared` hands to
   * every root-level map fan.
   */
  readonly fanConcurrencyCap?: FanConcurrencyCap;
}

// ---------------------------------------------------------------------------
// prepareDagRun — pre-flight: merge retry limits, emit run-start, validate capabilities
// ---------------------------------------------------------------------------

const snapshotOrigin = (
  origin: unknown,
  nodeId: NodeId,
): Result<InvocationOrigin, FrameworkError> => {
  const invalid = originInvalid(nodeId);

  // Descriptor walk and key-set check are `types/own-data.ts`; only the
  // diagnostic wording ("minting authority origin invalid …") stays local.
  const read = ownDescriptors(origin);
  if (!read.ok) {
    return invalid(
      read.error.kind === "uninspectable"
        ? `could not be inspected safely: ${safeErrorMessage(read.error.cause)}`
        : "must be an object",
    );
  }
  const fields = originFields(read.value, invalid);

  const kind = fields.dataValue("kind");
  if (!kind.ok) return kind;
  if (kind.value === "agent") return snapshotAgentOrigin(fields);
  if (kind.value === "user") return snapshotUserOrigin(fields);
  return invalid('kind must be exactly "agent" or "user"');
};

type OriginInvalid = (message: string) => Result<never, FrameworkError>;

/** THE validation error of the run-authority snapshot step, optionally prefixed. */
const snapshotInvalid = (nodeId: NodeId, prefix = ""): OriginInvalid => (message) => err({
  kind: "validation",
  nodeId,
  message: `${prefix}${message}`,
});

const originInvalid = (nodeId: NodeId): OriginInvalid =>
  snapshotInvalid(nodeId, "minting authority origin invalid while snapshotting run authority: ");

/** One origin's own data properties, read without invoking an accessor. */
interface OriginFields {
  readonly invalid: OriginInvalid;
  readonly hasExactly: (expected: readonly string[]) => boolean;
  readonly dataValue: (key: string) => Result<unknown, FrameworkError>;
}

const originFields = (
  descriptors: Record<PropertyKey, PropertyDescriptor>,
  invalid: OriginInvalid,
): OriginFields => ({
  invalid,
  hasExactly: (expected) => hasExactOwnKeys(descriptors, expected),
  dataValue: (key) => {
    const descriptor = descriptors[key];
    return descriptor !== undefined && "value" in descriptor
      ? ok(descriptor.value)
      : invalid(`${key} must be an own data property`);
  },
});

const snapshotAgentOrigin = ({ invalid, hasExactly, dataValue }: OriginFields): Result<InvocationOrigin, FrameworkError> => {
  if (!hasExactly(["kind", "agentClientId"])) {
    return invalid("agent variant must contain exactly kind and agentClientId");
  }
  const agentClientId = dataValue("agentClientId");
  if (!agentClientId.ok) return agentClientId;
  return typeof agentClientId.value === "string"
    ? ok(Object.freeze({ kind: "agent", agentClientId: agentClientId.value }))
    : invalid("agentClientId must be a string");
};

const snapshotUserOrigin = ({ invalid, hasExactly, dataValue }: OriginFields): Result<InvocationOrigin, FrameworkError> => {
  if (!hasExactly(["kind", "sub", "agentClientId"])) {
    return invalid("user variant must contain exactly kind, sub, and agentClientId");
  }
  const sub = dataValue("sub");
  if (!sub.ok) return sub;
  const agentClientId = dataValue("agentClientId");
  if (!agentClientId.ok) return agentClientId;
  return typeof sub.value === "string" && typeof agentClientId.value === "string"
    ? ok(Object.freeze({
        kind: "user",
        sub: sub.value,
        agentClientId: agentClientId.value,
      }))
    : invalid("sub and agentClientId must be strings");
};

/**
 * Observe broker authority once per distinct capability required by this DAG.
 * The returned facade is the sole broker view used by both run-start validation
 * and dispatch, so a stateful `provides` predicate cannot waive validation and
 * later permit static fallback. The source broker keeps receiver identity for
 * `mintFor`; only its capability claims and invocation origin are snapshotted.
 */
const snapshotMintingAuthority = (
  dag: Pick<DagDef, "nodes">,
  opts: Pick<DagRunOpts, "minting"> | undefined,
): Result<MintingAuthority | undefined, FrameworkError> => {
  const snapshotNodeId = dag.nodes[0]?.id ?? EXECUTOR_NODE_ID;
  const read = readAuthorityBoundary(opts, snapshotNodeId);
  if (!read.ok) return read;
  if (read.value === undefined) return ok(undefined);

  const { source, mintFor, origin, meterLlm } = read.value;
  const provided = observeProvided(dag, read.value);
  if (!provided.ok) return provided;

  const broker: CapabilityBroker = Object.freeze({
    mintFor: (inv: Invocation, requires: readonly Capability[]) =>
      mintFor.call(source, inv, requires),
    provides: (capability: Capability) => provided.value.has(capability),
  });
  return ok(Object.freeze({ broker, origin, meterLlm }));
};

/** The authority graph as read once: the source broker and its snapshotted parts. */
interface AuthorityBoundary {
  readonly source: CapabilityBroker;
  readonly mintFor: CapabilityBroker["mintFor"];
  readonly provides: CapabilityBroker["provides"];
  readonly origin: InvocationOrigin;
  readonly meterLlm: MintingAuthority["meterLlm"];
}

const readAuthorityBoundary = (
  opts: Pick<DagRunOpts, "minting"> | undefined,
  snapshotNodeId: NodeId,
): Result<AuthorityBoundary | undefined, FrameworkError> => {
  const invalid = snapshotInvalid(snapshotNodeId);
  try {
    // Read the complete authority graph exactly once inside one parse fence.
    // Accessors on opts, authority, broker, origin, or any origin field all
    // become the same typed validation failure instead of escaping after
    // run-start and leaving telemetry unbalanced.
    const authority = opts?.minting;
    if (authority === undefined) return ok(undefined);
    const source = authority.broker;
    const mintFor = source.mintFor;
    const provides = source.provides;
    const origin = snapshotOrigin(authority.origin, snapshotNodeId);
    if (!origin.ok) return err(origin.error);
    const meterLlm = authority.meterLlm;
    if (typeof mintFor !== "function") {
      return invalid("broker.mintFor must be a function while snapshotting run authority");
    }
    if (typeof meterLlm !== "function") {
      return invalid("minting authority meterLlm must be a function");
    }
    return ok({ source, mintFor, provides, origin: origin.value, meterLlm });
  } catch (error) {
    return invalid(
      "minting authority accessor threw while snapshotting run authority: " +
        safeErrorMessage(error),
    );
  }
};

/** The capabilities the broker provides, asked once per distinct capability the DAG requires. */
const observeProvided = (
  dag: Pick<DagDef, "nodes">,
  { source, provides }: AuthorityBoundary,
): Result<ReadonlySet<Capability>, FrameworkError> => {
  const provided = new Set<Capability>();
  const observed = new Set<Capability>();
  for (const node of dag.nodes) {
    const required = requiredOf(node);
    if (!required.ok) return required;
    for (const capability of required.value) {
      if (observed.has(capability)) continue;
      observed.add(capability);
      try {
        if (provides?.call(source, capability) === true) provided.add(capability);
      } catch (error) {
        return err({
          kind: "validation",
          nodeId: node.id,
          message:
            `broker.provides("${capability}") threw while snapshotting run authority: ` +
            safeErrorMessage(error),
        });
      }
    }
  }
  return ok(provided);
};

// `node.requires` is a frozen array for any DAG built by `defineDag*`, but
// `runDag` accepts a `DagDef` value — a hand-assembled one can carry a
// hostile iterable. Fence the spread too, not just `provides()`: an unfenced
// throw here escapes runDag's Result contract as an uncaught exception.
const requiredOf = (node: DagDef["nodes"][number]): Result<readonly Capability[], FrameworkError> => {
  try {
    return ok([...node.requires]);
  } catch (error) {
    return err({
      kind: "validation",
      nodeId: node.id,
      message:
        "node.requires threw while snapshotting run authority: " +
        safeErrorMessage(error),
    });
  }
};

type RunResources = Readonly<{
  now: () => number;
  random: () => number;
  freshnessIndex: FreshnessIndex;
}>;

type PreparedExecution<P extends FrameworkError> =
  | (Extract<ExecutionScope, { kind: "root" }> & { readonly rootOptions: DagRunOpts<P> })
  | Extract<ExecutionScope, { kind: "mapped-child" }>;

interface PreparedRun {
  readonly effectiveDag: DagDef;
  readonly validatedCtx: ValidatedNodeContext;
  readonly emitRunEnd: (status: "ok" | "error") => void;
  readonly minting?: MintingAuthority;
}

const prepareDagRun = (
  dag: DagDef,
  nodeCtx: NodeContext,
  opts?: Pick<DagRunOpts, "retryLimits" | "now" | "minting">,
): Result<PreparedRun & { readonly mappedChildren: ReadonlyMap<NodeId, DagDef> }, FrameworkError> => {
  // Run-start comes FIRST — before the retry merge, not just before compile —
  // so every pre-flight failure produces a balanced run-start/run-end pair.
  // `beginRunTelemetry` reads `dag`, never `effectiveDag`, so nothing here
  // depends on the merge having succeeded. An invalid `opts.retryLimits`
  // (unknown node key, negative or fractional count) used to return before this
  // line, which meant a misconfigured retry override emitted NO observer events
  // at all: no run-start, no run-end, no error — invisible to monitoring, and
  // the one pre-flight failure that broke the invariant its two siblings below
  // already honour.
  const { emitRunEnd } = beginRunTelemetry(nodeCtx, dag, { now: opts?.now });
  const preflight = preflightDagRun(dag, nodeCtx, opts);
  if (!preflight.ok) {
    emitRunEnd("error");
    return preflight;
  }
  const { effectiveDag, mappedChildren, validatedCtx, minting } = preflight.value;
  return ok({
    effectiveDag,
    mappedChildren,
    validatedCtx,
    emitRunEnd,
    ...(minting !== undefined ? { minting } : {}),
  });
};

/** Every pre-flight check after run-start: retry merge, authority snapshot, capability validation. */
const preflightDagRun = (
  dag: DagDef,
  nodeCtx: NodeContext,
  opts?: Pick<DagRunOpts, "retryLimits" | "minting">,
): Result<Omit<PreparedRun, "emitRunEnd"> & { readonly mappedChildren: ReadonlyMap<NodeId, DagDef> }, FrameworkError> => {
  const derivedDag = opts?.retryLimits !== undefined
    ? withRetryLimits(dag, opts.retryLimits)
    : ok(dag);
  if (!derivedDag.ok) return derivedDag;
  const effectiveDag = derivedDag.value;

  // Snapshot the broker's answers once per distinct required capability, then
  // use that same immutable facade for validation and every dispatch. Authority
  // cannot drift between the proof that waived static validation and delivery.
  // Bounded, run-owned inventory. Child requirements are validated early, but
  // never hoisted into the map's own mint request.
  const inventory = runtimeNodeInventory(effectiveDag);
  const mintingSnapshot = snapshotMintingAuthority(inventory, opts);
  if (!mintingSnapshot.ok) return err(mintingSnapshot.error);

  // Capability validation. On success, hands back a phantom-branded token.
  // A minting broker's snapshotted `provides()` capabilities are resolved at
  // dispatch, so the run-start check treats them as satisfied rather than
  // demanding them on the boot-scoped base context.
  const minting = mintingSnapshot.value;
  const capCheck = validateCapabilities(inventory, nodeCtx, minting?.broker);
  if (!capCheck.ok) return err(capCheck.error);

  return ok({
    effectiveDag,
    mappedChildren: inventory.mappedChildren,
    validatedCtx: capCheck.value,
    ...(minting !== undefined ? { minting } : {}),
  });
};

// ---------------------------------------------------------------------------
// resolveJob — resolve the durable job handle (caller-supplied or in-memory)
// ---------------------------------------------------------------------------

const resolveJob = (
  compiled: CompiledDagMachine,
  effectiveDag: DagDef,
  nodeCtx: NodeContext,
  opts?: Pick<DagRunOpts, "jobLike">,
): Result<JobLike<DagPhase, unknown, DagMachineContext>, FrameworkError> => {
  if (opts?.jobLike) {
    const wrapped = wrapDagJobLike(opts.jobLike, effectiveDag, nodeCtx.runId);
    const fingerprintCheck = wrapped.verifyDagFingerprint();
    if (!fingerprintCheck.ok) return err(fingerprintCheck.error);
    return ok(wrapped.job);
  }
  return ok(
    createInMemoryJob<DagPhase, DagMachineContext>({
      state: compiled.initialState,
      context: compiled.initialContext,
    }),
  );
};

// ---------------------------------------------------------------------------
// handleTerminalState — match on terminal phase: success→judges, failure→error
// ---------------------------------------------------------------------------

interface TerminalDeps<P extends FrameworkError> {
  readonly rootSpan: Span;
  readonly dag: DagDef;
  readonly input: unknown;
  readonly nodeCtx: NodeContext;
  readonly meta: DagRunMeta;
  readonly emitRunEnd: (status: "ok" | "error") => void;
  readonly opts?: DagRunOpts<P>;
}

/**
 * The one way this module fails a run: close the root span as an error, emit the
 * matching run-end, and return the typed error. Every failure exit routes here
 * so a new one cannot forget the span close or the run-end and leave telemetry
 * unbalanced (a run-start with no run-end).
 *
 * Both cleanup steps are fenced INDEPENDENTLY, for the same reason
 * `runFinalizeInBackground` fences its own: they are diagnostics, and this is
 * the function every failure exit depends on. `emitRunEnd` reads the
 * caller-supplied clock unguarded, so an unfenced call here would let a hostile
 * clock throw out of the very path whose job is to fail closed — turning a typed
 * `Err` back into an escaping exception. A failure to close the span must also
 * not prevent the run-end, and neither may replace the returned error.
 */
const failClosed = (
  rootSpan: Span,
  emitRunEnd: (status: "ok" | "error") => void,
  error: FrameworkError,
): Result<never, FrameworkError> => {
  bestEffort("runDagStateful", "fail-closed root span close", () =>
    closeRootSpan(rootSpan, { kind: "error", error }));
  bestEffort("runDagStateful", "fail-closed run-end emission", () =>
    emitRunEnd("error"));
  return err(error);
};

/** The run's telemetry an outcome is closed against: its root span and matching run-end. */
interface RunTelemetryClose {
  readonly rootSpan: Span;
  readonly emitRunEnd: (status: "ok" | "error") => void;
}

/**
 * How an entry resolves a run that paused: suspended at a human gate
 * (ADR-0060), or parked on a caller-classified failure (AD-13) once the
 * caller's guard has been re-applied. The entry picks the resolution; the
 * kernel applies it at the `suspended` and `parked` terminals, so the policy
 * for what a pause means to a caller lives here and nowhere else.
 */
type PauseResolution<P extends FrameworkError, T> = (
  paused: PausedOutcome<P>,
  run: RunTelemetryClose,
) => Result<T, FrameworkError>;

/**
 * A resumable entry: the pause is surfaced. The root span closes cleanly (the
 * run is paused, not finished) and run-end is NOT emitted: the run has not
 * ended, and the matching run-end fires on the resume that reaches a terminal.
 * The job keeps the `suspended`/`parked` checkpoint the resume starts from.
 */
const pauseOnPause = <P extends FrameworkError>(
  paused: PausedOutcome<P>,
  run: RunTelemetryClose,
): Result<PausedOutcome<P>, FrameworkError> => {
  closeRootSpan(run.rootSpan, { kind: "ok" });
  return ok(paused);
};

/**
 * The error an entry that cannot pause fails a run suspended at a human gate
 * with. A suspend carries no failure of its own (a park does: its error), so
 * the entry names why it cannot pause.
 */
export type SuspendedError = (suspended: SuspendedOutcome) => FrameworkError;

/**
 * An entry that cannot pause (the synchronous `runDag` / `runDagStateful`, a
 * mapped child, a resumable worker with no durable job): the pause is the
 * run's error — the parked failure, or `suspendedError` for a suspend — and
 * the run is closed exactly as a failed run is, root span as an error and
 * run-end with error status, so observers see a balanced run-start/run-end.
 * A durable `jobLike`, if one was supplied, still holds the
 * `suspended`/`parked` checkpoint; a later run over that same job resumes
 * from it.
 */
const failOnPause =
  (suspendedError: SuspendedError): PauseResolution<FrameworkError, never> =>
  (paused, run) =>
    failClosed(
      run.rootSpan,
      run.emitRunEnd,
      match(paused)
        .returnType<FrameworkError>()
        .with({ kind: "suspended" }, suspendedError)
        .with({ kind: "parked" }, (parked) => parked.error)
        .exhaustive(),
    );

const handleTerminalState = <O, P extends FrameworkError, T>(
  state: DagPhase,
  context: DagMachineContext,
  deps: TerminalDeps<P>,
  resolvePaused: PauseResolution<P, T>,
): Promise<Result<CompletedOutcome<O> | T, FrameworkError>> =>
  match(state)
    .returnType<Promise<Result<CompletedOutcome<O> | T, FrameworkError>>>()
    .with({ kind: "succeeded" }, async (s) => {
      const finalize = (): Promise<DagRunMeta> =>
        finalizeRunWithJudges(
          deps.rootSpan, deps.dag, deps.input, s.output,
          context.outputs, deps.nodeCtx, deps.meta, deps.emitRunEnd,
        );

      if (deps.opts?.onBackground) {
        const background = runFinalizeInBackground(finalize, deps.rootSpan, deps.emitRunEnd);
        // Observe the guarded promise before handing it to caller code. The
        // finalizer is designed to resolve every outcome, but this rejection
        // observer keeps a future regression from becoming unhandled when the
        // hook itself throws and discards its argument.
        void background.catch((error) => {
          bestEffortLog(
            "error",
            `[runDagStateful] background finalize escaped its guard: ${safeErrorMessage(error)}`,
          );
        });
        try {
          deps.opts.onBackground(background);
        } catch (error) {
          bestEffortLog(
            "error",
            `[runDagStateful] onBackground hook threw after DAG completion: ${safeErrorMessage(error)}`,
          );
        }
      } else {
        // Fenced for the same reason the `onBackground` branch above is: a
        // throwing eval judge — or a hostile clock inside finalize's own
        // `emitRunEnd("ok")` — must not escape as a rejection. Failing closed
        // here keeps run telemetry balanced on this path: a run-start that
        // reaches finalize always gets a run-end, instead of leaving the root
        // span open. (The one deliberate exception is a pause a resumable entry
        // surfaces, `suspended` or `parked`, which skips `emitRunEnd` precisely
        // because the run has not ended — it resumes under the same run id.)
        try {
          await finalize();
        } catch (cause) {
          return failClosed(deps.rootSpan, deps.emitRunEnd, {
            kind: "node-crash",
            nodeId: EXECUTOR_NODE_ID,
            retriability: "non-retriable",
            message: `run finalize failed after DAG completion: ${safeErrorMessage(cause)}`,
          });
        }
      }
      return ok({ kind: "completed", output: s.output as O });
    })
    .with({ kind: "failed" }, async (s) => {
      return failClosed(deps.rootSpan, deps.emitRunEnd, s.error);
    })
    // ADR-0060: the run suspended at a human gate. The entry's `resolvePaused`
    // decides what the suspend means: a pause a durable worker acks while it
    // waits for an out-of-band decision (`pauseOnPause`), or the run's error
    // for an entry that cannot pause (`failOnPause`).
    .with({ kind: "suspended" }, async (s) =>
      resolvePaused({ kind: "suspended", nodeId: s.nodeId, prompt: s.prompt, output: s.output }, deps))
    // AD-13: the run parked on a caller-classified failure. The caller's guard
    // is re-applied here through `parkVerdict` — the same total consultation
    // the wave made — and this is the one narrowing of the persisted error to
    // its `P`. A guard that no longer holds (an inconsistent predicate) cannot
    // produce a parked outcome: it is an invariant violation attributed to the
    // parked node. A guard that throws fails the run with the same
    // non-retriable `node-crash` the wave would have made of it, never an
    // escaping throw. Otherwise the entry's `resolvePaused` decides what the
    // park means, as it does for a suspend.
    .with({ kind: "parked" }, async (s) =>
      match(parkVerdict(deps.opts?.parkOn, s.nodeId, s.error))
        .returnType<Result<CompletedOutcome<O> | T, FrameworkError>>()
        .with({ kind: "parkable" }, ({ error }) =>
          resolvePaused({ kind: "parked", nodeId: s.nodeId, error }, deps))
        .with({ kind: "not-parkable" }, () =>
          unexpectedNonTerminal(deps.rootSpan, deps.emitRunEnd, s.kind, s.nodeId))
        .with({ kind: "guard-threw" }, ({ crash }) => failClosed(deps.rootSpan, deps.emitRunEnd, crash))
        .exhaustive())
    // Phases that carry no node identity: the violation is the executor's.
    .with(
      { kind: "pending" },
      { kind: "running" },
      async (s) => unexpectedNonTerminal(
        deps.rootSpan,
        deps.emitRunEnd,
        s.kind,
        EXECUTOR_NODE_ID,
      ),
    )
    // Phases that name the node they are parked on: attribute the violation
    // there, so the diagnostic points at the node instead of the executor.
    .with(
      { kind: "retrying" },
      { kind: "awaiting-human" },
      { kind: "retrying-hook" },
      async (s) => unexpectedNonTerminal(deps.rootSpan, deps.emitRunEnd, s.kind, s.nodeId),
    )
    .exhaustive();

// ---------------------------------------------------------------------------
// handleKernelError — catch block: abort vs terminal-failed
// ---------------------------------------------------------------------------

/** Parse the kernel's attached terminal state without trusting any property access. */
const frameworkErrorFromKernelCause = (error: unknown): FrameworkError | undefined => {
  if (!((typeof error === "object" && error !== null) || typeof error === "function")) {
    return undefined;
  }

  try {
    const cause = Reflect.get(error, "cause");
    if (!((typeof cause === "object" && cause !== null) || typeof cause === "function")) {
      return undefined;
    }
    const state = Reflect.get(cause, "state");
    if (!((typeof state === "object" && state !== null) || typeof state === "function")) {
      return undefined;
    }
    if (Reflect.get(state, "kind") !== "failed") return undefined;
    // Recover the CANONICAL error, not the attached source: this value crossed
    // an unknown-exception boundary and may carry a pre-prompt-caching `usage`
    // record, which `isFrameworkError` deliberately declines to narrow. Dropping
    // it here would discard the kind/retriability the run's failure depends on.
    return asFrameworkError(Reflect.get(state, "error"));
  } catch {
    return undefined;
  }
};

const handleKernelError = (
  e: unknown,
  rootSpan: Span,
  emitRunEnd: (status: "ok" | "error") => void,
): Result<never, FrameworkError> => {
  if (isBeforeExecuteAbortError(e)) {
    const error: FrameworkError = { kind: "aborted", reason: "beforeExecute hook returned false" };
    return failClosed(rootSpan, emitRunEnd, error);
  }

  // Terminal-failed: the kernel attaches { state, context } to Error.cause.
  // The attachment crosses a throwing boundary, so parse it rather than cast it.
  const error: FrameworkError = frameworkErrorFromKernelCause(e) ?? {
    kind: "node-crash",
    nodeId: EXECUTOR_NODE_ID,
    retriability: "retriable",
    message: safeErrorMessage(e),
  };
  return failClosed(rootSpan, emitRunEnd, error);
};

// ---------------------------------------------------------------------------
// runDagStateful — the orchestrator pipeline
// ---------------------------------------------------------------------------

/**
 * Run a DAG through the state-machine kernel, using a durable `JobLike` for
 * checkpointing. Falls back to an in-memory `JobLike` when `opts.jobLike` is
 * not supplied.
 *
 * Returns `ok(StatefulOutcome<O, P>)` — `{ kind: "completed"; output }` when the
 * DAG reaches `succeeded`, `{ kind: "suspended"; nodeId; prompt; output }`
 * when it halts at a human gate (ADR-0060), or `{ kind: "parked"; nodeId; error }`
 * when it halts on a failure `opts.parkOn` classified (AD-13) — and
 * `err(error)` when the machine ends in a `failed` terminal state. A suspend
 * and a park are pauses here (`pauseOnPause`), under a caller-supplied durable
 * job or the in-memory fallback alike. Entries that cannot pause use
 * `runDagStatefulUnpaused` instead.
 *
 * Pipeline:
 *   1. prepareDagRun — merge retries, emit run-start, validate capabilities
 *   2. startRunSpan  — OTel root span
 *   3. compile       — topo sort, build initial context
 *   4. resolveJob    — caller-supplied or in-memory JobLike
 *   5. execute       — build executor, run state machine kernel
 *   6. terminal      — handle completed/suspended/parked/failed/unexpected
 */
export const runDagStatefulOutcome = <I, O, P extends FrameworkError = FrameworkError>(
  dag: DagDef,
  input: I,
  nodeCtx: NodeContext,
  opts?: DagRunOpts<P>,
): Promise<Result<StatefulOutcome<O, P>, FrameworkError>> =>
  runDagStatefulResolving<I, O, P, PausedOutcome<P>>(dag, input, nodeCtx, opts, pauseOnPause);

/**
 * The kernel entry for callers that cannot pause: the synchronous `runDag` and
 * `runDagStateful`, and a resumable worker with no durable job to resume from.
 * A run that suspends or parks is failed closed by `failOnPause` — the parked
 * error, or the caller's `suspendedError`, is the `err`, and the run's
 * telemetry is closed as a failed run's — so only `completed` is in the
 * outcome type.
 */
export const runDagStatefulUnpaused = <I, O, P extends FrameworkError = FrameworkError>(
  dag: DagDef,
  input: I,
  nodeCtx: NodeContext,
  suspendedError: SuspendedError,
  opts?: DagRunOpts<P>,
): Promise<Result<CompletedOutcome<O>, FrameworkError>> =>
  runDagStatefulResolving<I, O, P, never>(dag, input, nodeCtx, opts, failOnPause(suspendedError));

/** A mapped child never pauses: its gates are refused, so a suspend is a validation failure at the map node. */
const mappedChildSuspended = (mapNodeId: NodeId): SuspendedError => () => ({
  kind: "validation",
  nodeId: mapNodeId,
  message: "mapped child cannot suspend; gather before human review",
});

/** The pipeline shared by both entries; `resolvePaused` is the only difference. */
const runDagStatefulResolving = async <I, O, P extends FrameworkError, T>(
  dag: DagDef,
  input: I,
  nodeCtx: NodeContext,
  opts: DagRunOpts<P> | undefined,
  resolvePaused: PauseResolution<P, T>,
): Promise<Result<CompletedOutcome<O> | T, FrameworkError>> => {
  const prepared = prepareDagRun(dag, nodeCtx, opts);
  if (!prepared.ok) return prepared;
  const { validatedCtx, minting, mappedChildren } = prepared.value;
  // Share sources/resources, not root ownership. A child never sees the root
  // job, resume outputs, gate/trace hooks, retry overrides or background hook.
  const resources = Object.freeze({
    now: opts?.now ?? Date.now,
    random: opts?.random ?? Math.random,
    freshnessIndex: opts?.freshnessIndex ?? new InMemoryFreshnessIndex(),
  });
  const executeMappedChild: ExecuteMappedChild = async (childInput, scope) => {
    const child = mappedChildren.get(scope.mapNodeId);
    if (child === undefined) return err({ kind: "validation", nodeId: scope.mapNodeId,
      message: "mapped child was not included in root preparation" });
    // Project structural identity while retaining every original run resource,
    // including augmented capabilities and host-owned cache/prompt/meter closures.
    // This is the BASE context, never the parent's scoped minted overlay.
    const childCtx = Object.freeze({ ...validatedCtx, dagId: child.id,
      eventTimestamp: () => new Date(resources.now()) });
    // A child gets no root options, so no park predicate: it never parks
    // itself. It cannot pause either way, so it resolves a pause as a
    // synchronous run does. A child failing for a cause the ROOT's `parkOn`
    // holds (a re-authorization requirement, say) therefore reaches the map
    // node as an ordinary error; the root guard classifies it at the wave and
    // parks the root THERE, at the map node (ADR-0096 amendment, #77). On
    // resume the acknowledged children of the same execution epoch replay, so
    // only unacknowledged indices re-run.
    const outcome = await runPreparedDag<unknown, unknown, FrameworkError, never>({
      effectiveDag: child, validatedCtx: childCtx, minting,
      // Only the root owns the shared run-ID observer buffer, including errors.
      emitRunEnd: () => {},
    }, childInput, { kind: "mapped-child", scope }, resources, failOnPause(mappedChildSuspended(scope.mapNodeId)));
    return outcome.ok ? ok(outcome.value.output) : outcome;
  };
  // Root-owned fan resources (AD-7): built ONCE, from the root-validated base
  // context — the run-wide read-only budget and the run logger — and the
  // operator cap. Children never receive it: nested fans are refused (D2).
  // `tagSpan` binds the fan's telemetry sink to the active OTel span here,
  // in the shell, so the fan interpreter itself stays OTel-free (SC-006).
  const fan: FanRuntime = Object.freeze({
    budget: validatedCtx.budget,
    cap: opts?.fanConcurrencyCap ?? DEFAULT_FAN_CONCURRENCY_CAP,
    logger: validatedCtx.logger,
    tagSpan: (attributes: Readonly<Record<string, number | boolean>>) => {
      trace.getActiveSpan()?.setAttributes(attributes);
    },
  });
  return runPreparedDag<I, O, P, T>(prepared.value, input,
    { kind: "root", executeMappedChild, fan, rootOptions: opts ?? {} }, resources, resolvePaused);
};

/** The sole kernel body for root and mapped-child executions. */
const runPreparedDag = async <I, O, P extends FrameworkError, T>(
  prepared: PreparedRun,
  input: I,
  executionScope: PreparedExecution<P>,
  resources: RunResources,
  resolvePaused: PauseResolution<P, T>,
): Promise<Result<CompletedOutcome<O> | T, FrameworkError>> =>
  // 2. OTel root span wraps compilation + execution
  startRunSpan(prepared.effectiveDag, prepared.validatedCtx, (rootSpan) =>
    executePreparedDag<I, O, P, T>(prepared, input, executionScope, resources, rootSpan, resolvePaused));

/** Steps 3–6 of the pipeline, inside the run's root span. */
const executePreparedDag = async <I, O, P extends FrameworkError, T>(
  prepared: PreparedRun,
  input: I,
  executionScope: PreparedExecution<P>,
  resources: RunResources,
  rootSpan: Span,
  resolvePaused: PauseResolution<P, T>,
): Promise<Result<CompletedOutcome<O> | T, FrameworkError>> => {
  const { effectiveDag: dag, validatedCtx: nodeCtx, emitRunEnd, minting } = prepared;
  const opts = executionScope.kind === "root" ? executionScope.rootOptions : undefined;
  // 3. Compile
  const compiled = compileDagToMachine(dag, input);
  if (!compiled.ok) {
    return failClosed(rootSpan, emitRunEnd, compiled.error);
  }

  // 4. Resolve job
  const jobResult = resolveJob(compiled.value, dag, nodeCtx, opts);
  if (!jobResult.ok) {
    return failClosed(rootSpan, emitRunEnd, jobResult.error);
  }
  const job = jobResult.value;

  // 5. Build executor + run kernel
  let meta: DagRunMeta = createDagRunMeta();
  const recordOutcomes = (outcomes: readonly NodeSpanOutcome[]): void => {
    meta = foldOutcomes(meta, outcomes);
  };

  const executor = buildDagExecutor(dag, nodeCtx, executionScope, {
    onHumanReview: opts?.onHumanReview,
    recordOutcomes,
    resumeCheckpoint: opts?.resumeCheckpoint,
    random: resources.random,
    now: resources.now,
    freshnessIndex: resources.freshnessIndex,
    minting,
    parkOn: opts?.parkOn,
  });
  const runOpts = kernelRunOpts(opts, resources);

  try {
    const { state, context } = await runStateMachine(job, compiled.value.machine, executor, runOpts);

    // 6. Handle terminal state.
    // `return await`, not a bare `return`: a bare return hands the pending
    // promise to the caller and the `catch` below — the one that routes every
    // kernel failure through `handleKernelError` — never observes a rejection
    // that settles after this frame returns.
    return await handleTerminalState<O, P, T>(state, context, {
      rootSpan, dag, input, nodeCtx, meta, emitRunEnd, opts,
    }, resolvePaused);
  } catch (e) {
    return handleKernelError(e, rootSpan, emitRunEnd);
  }
};

const errorEventOf = (classified: { retriable: boolean; message: string }): DagEvent => ({
  type: "executor-error",
  retriable: classified.retriable,
  error: classified.message,
});

/** The kernel's options: the root's hooks (a mapped child has none) over the run's resources. */
const kernelRunOpts = <P extends FrameworkError>(
  opts: DagRunOpts<P> | undefined,
  resources: RunResources,
): KernelRunOpts<DagPhase, DagEvent, DagMachineContext> => {
  const onDecisionConsumed = opts?.onDecisionConsumed;
  return {
    beforeExecute: opts?.beforeExecute,
    classifyError: opts?.classifyError,
    onTrace: opts?.onTrace,
    errorEventOf,
    now: resources.now,
    computeDedupKey: sha256DedupKey,
    logger: fwLogger(),
    // ADR-0060: translate the generic post-commit hook into the DAG-semantic
    // "a decision was consumed" signal. `human-responded` is the only event
    // produced by consuming a decision; its `nodeId` is the resolved gate.
    ...(onDecisionConsumed !== undefined
      ? {
          onCommitted: async ({ event }: { event: DagEvent }): Promise<void> => {
            if (event.type === "human-responded") {
              await onDecisionConsumed(event.nodeId);
            }
          },
        }
      : {}),
  };
};

// ---------------------------------------------------------------------------
// runDagStateful — back-compat flat Result<O> entry point (ADR-0021)
// ---------------------------------------------------------------------------

/**
 * Back-compat kernel entry returning the flat `Result<O>` (ADR-0021). Unwraps a
 * `completed` outcome to its output. A flat `Result` cannot pause, so it runs
 * through `runDagStatefulUnpaused`: a suspend (ADR-0060) is an invariant `err`
 * (callers that want durable suspend must use `runDagStatefulOutcome` /
 * `runResumableDagJob`), a park (AD-13) is the parked error, and either way the
 * run's telemetry is closed as failed. Existing non-HITL (and
 * block-until-decided) callers are unaffected: they never produce `suspended`.
 */
export const runDagStateful = async <I, O>(
  dag: DagDef,
  input: I,
  nodeCtx: NodeContext,
  opts?: DagRunOpts,
): Promise<Result<O, FrameworkError>> => {
  const outcome = await runDagStatefulUnpaused<I, O>(dag, input, nodeCtx, (s) => ({
    kind: "node-crash",
    retriability: "non-retriable",
    nodeId: EXECUTOR_NODE_ID,
    message: `runDagStateful: DAG '${dag.id}' suspended at human gate '${s.nodeId}' — use runDagStatefulOutcome / runResumableDagJob for suspendable runs`,
  }), opts);
  return outcome.ok ? ok(outcome.value.output) : outcome;
};

// ---------------------------------------------------------------------------
// unexpectedNonTerminal — invariant violation: runStateMachine returned without a terminal state
// ---------------------------------------------------------------------------

const unexpectedNonTerminal = (
  rootSpan: Span,
  emitRunEnd: (status: "ok" | "error") => void,
  kind: string,
  nodeId: NodeId,
): Result<never, FrameworkError> => {
  const message = `runDagStateful: unexpected non-terminal state ${kind}`;
  const error: FrameworkError = {
    kind: "node-crash",
    nodeId,
    retriability: "retriable",
    message,
  };
  return failClosed(rootSpan, emitRunEnd, error);
};


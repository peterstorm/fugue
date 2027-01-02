// runDagStateful — orchestrates the DAG executor with the state-machine runner.
// Orchestration-only: add new behaviour to the matching sibling helper, not here.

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
import { wrapDagJobLike, type ResumeCheck, type WrappedDagJobLike } from "./persistence.js";
import { emit } from "./emit.js";
import { beginRunTelemetry, closeRootSpan, startRunSpan } from "./run-telemetry.js";
import { type FreshnessIndex, InMemoryFreshnessIndex } from "./freshness-check.js";
import type { ExecutionScope, ExecuteMappedChild, FanRuntime } from "./execution-scope.js";
import { mappedChildNamespace } from "../shared/idempotency-key.js";
import { fwLogger } from "../logger.js";
import { bestEffort, bestEffortLog } from "./best-effort.js";
import type { CompiledDagMachine } from "./machine.js";
import type { NonEmptyString } from "../types/non-empty-string.js";
import { DEFAULT_FAN_CONCURRENCY_CAP, type FanConcurrencyCap } from "../types/fan-scheduling.js";
import { hasExactOwnKeys, isObjectLike, ownDescriptors } from "../types/own-data.js";
import { parkVerdict, type ParkOn } from "./park-verdict.js";

export type { ParkOn } from "./park-verdict.js";

/** A run parked at `nodeId` on a failure the caller's `parkOn` classified, narrowed to `P`. */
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
 * caller-classified failure (AD-13). Only an entry that can pause surfaces one;
 * any other entry fails the run closed instead (`failOnPause`).
 */
export type PausedOutcome<P extends FrameworkError = FrameworkError> =
  | SuspendedOutcome
  | ParkedOutcome<P>;

export type CompletedOutcome<O> = { readonly kind: "completed"; readonly output: O };

/** Outcome of a stateful run (ADR-0060). A `failed` run is the `err` channel of the enclosing `Result`. */
export type StatefulOutcome<O, P extends FrameworkError = FrameworkError> =
  | CompletedOutcome<O>
  | PausedOutcome<P>;

/** Result of background judge finalization, surfaced via `onBackground`. */
export interface BackgroundResult {
  readonly judgesPassed: boolean;
  /** True when any judge threw unexpectedly. */
  readonly judgesCrashed: boolean;
  readonly meta: DagRunMeta;
}

export interface DagRunOpts<P extends FrameworkError = FrameworkError>
  extends Omit<KernelRunOpts<DagPhase, DagEvent, DagMachineContext>, "errorEventOf" | "computeDedupKey" | "logger" | "onCommitted"> {
  /**
   * The park seam (AD-13, ADR 0096). When a wave's failures are all
   * non-retriable and this guard holds for every one of them, the run parks at
   * the first in wave order instead of failing; a resume re-runs only the parked
   * node(s) and unfinished siblings. Omitted ⇒ nothing parks.
   */
  readonly parkOn?: ParkOn<P> | undefined;
  /**
   * Durable job backend; in-memory when omitted. Typed against the
   * serialization-safe context — live DAG-derived fields are re-injected on read.
   */
  readonly jobLike?: JobLike<DagPhase, unknown, DagMachineContextPersisted> | undefined;
  /** Called when the DAG enters `awaiting-human`; the outcome is delivered as `human-responded`. */
  readonly onHumanReview?: ((req: {
    nodeId: NodeId;
    output: unknown;
    prompt: NonEmptyString;
    /** The gate's `show`, when its DAG declared one (ADR-0148). */
    show?: (output: unknown) => string;
  }) => Promise<HumanReviewOutcome>) | undefined;
  /**
   * ADR-0060 effectively-once decision consumption: called with the gate's
   * `nodeId` only after the post-gate transition is durably checkpointed, so a
   * crash before the checkpoint re-reads the decision on resume.
   */
  readonly onDecisionConsumed?: ((nodeId: NodeId) => void | Promise<void>) | undefined;
  /** Per-node retry limits, taking precedence over `DagDef.retryLimits`. */
  readonly retryLimits?: Readonly<Record<string, number>> | undefined;
  /** When supplied, eval-judges run in the background after the run resolves `ok`; otherwise before. */
  readonly onBackground?: ((p: Promise<BackgroundResult>) => void) | undefined;
  /**
   * Crash-resume replay: listed nodes are skipped on first encounter after their
   * cached output re-validates against the current `outputSchema`; a failed
   * re-validation aborts the run with a `validation` error.
   */
  readonly resumeCheckpoint?: Map<string, unknown> | undefined;
  /** RNG for retry-backoff jitter; defaults to `Math.random`. */
  readonly random?: (() => number) | undefined;
  /**
   * One index for the whole run, including mapped children. Child freshness
   * extractors are unsupported until witnesses can represent mapped addresses.
   */
  readonly freshnessIndex?: FreshnessIndex | undefined;
  /**
   * Per-invocation minting authority. Each node's `requires` are minted through
   * the broker at dispatch, and run-start validation treats `broker.provides()`
   * capabilities as satisfied; pairing broker with origin guarantees that mint can happen.
   */
  readonly minting?: MintingAuthority | undefined;
  /**
   * Host-wide operator ceiling on map-fan child concurrency (FR-030, AD-8):
   * effective concurrency is `min(authored, cap)`. Operator configuration only
   * (FR-034), branded by the host's config parse (FR-032). Omitted ⇒
   * `DEFAULT_FAN_CONCURRENCY_CAP`.
   */
  readonly fanConcurrencyCap?: FanConcurrencyCap | undefined;
}

const snapshotOrigin = (
  origin: unknown,
  nodeId: NodeId,
): Result<InvocationOrigin, FrameworkError> => {
  const invalid = originInvalid(nodeId);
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

/** The validation error of the run-authority snapshot step, optionally prefixed. */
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
    // Read the authority graph exactly once inside one fence: a throwing accessor
    // becomes a typed validation failure instead of escaping after run-start.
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

// A hand-assembled `DagDef` can carry a hostile `requires` iterable; an unfenced
// spread would escape runDag's Result contract as an uncaught exception.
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
  readonly minting?: MintingAuthority | undefined;
}

const prepareDagRun = (
  dag: DagDef,
  nodeCtx: NodeContext,
  opts?: Pick<DagRunOpts, "retryLimits" | "now" | "minting">,
): Result<PreparedRun & { readonly mappedChildren: ReadonlyMap<NodeId, DagDef> }, FrameworkError> => {
  // Run-start comes first, before the retry merge, so every pre-flight failure
  // (including an invalid `opts.retryLimits`) produces a balanced run-start/run-end pair.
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

  // One immutable broker snapshot serves validation and every dispatch, so
  // authority cannot drift between the proof that waived static validation and
  // delivery. Child requirements are validated early, never hoisted into the
  // map's own mint request.
  const inventory = runtimeNodeInventory(effectiveDag);
  const mintingSnapshot = snapshotMintingAuthority(inventory, opts);
  if (!mintingSnapshot.ok) return err(mintingSnapshot.error);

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

const resolveJob = (
  compiled: CompiledDagMachine,
  effectiveDag: DagDef,
  nodeCtx: NodeContext,
  opts?: Pick<DagRunOpts, "jobLike">,
): Result<WrappedDagJobLike, FrameworkError> => {
  if (opts?.jobLike) return wrapDagJobLike(opts.jobLike, effectiveDag, nodeCtx.runId, nodeCtx.prompts);
  return ok({
    job: createInMemoryJob<DagPhase, DagMachineContext>({
      state: compiled.initialState,
      context: compiled.initialContext,
    }),
    checked: { against: "nothing" },
  });
};

/** Tell operators and the observer what a resumed run continues across, and what was not compared. */
const reportResumeCheck = (checked: ResumeCheck, dag: DagDef, nodeCtx: NodeContext, now: () => number): void => {
  const warn = (message: string): void =>
    bestEffortLog("warn", `[runDagStateful] run '${nodeCtx.runId}' of DAG '${dag.id}' ${message}`);
  match(checked)
    .with({ against: "nothing" }, () => {})
    .with({ against: "topology" }, () =>
      warn("resumes from a checkpoint without a comparable behaviour manifest: only its topology was checked"))
    .with({ against: "manifest" }, ({ changes, unresolvedPrompts }) => {
      if (changes.length > 0) {
        warn(`continues under a changed DAG: ${changes.map(({ nodeId, field }) => `${nodeId}.${field}`).join(", ")}`);
      }
      if (unresolvedPrompts.length > 0) {
        warn(`could not resolve the prompt of ${unresolvedPrompts.join(", ")}, so a prompt change there is not recorded yet`);
      }
      for (const change of changes) {
        bestEffort("runDagStateful", "behaviour-changed emission", () =>
          emit(nodeCtx, {
            type: "behaviour-changed", runId: nodeCtx.runId, dagId: dag.id, ...change, timestamp: new Date(now()),
          }));
      }
    })
    .exhaustive();
};

interface TerminalDeps<P extends FrameworkError> {
  readonly rootSpan: Span;
  readonly dag: DagDef;
  readonly input: unknown;
  readonly nodeCtx: NodeContext;
  readonly meta: DagRunMeta;
  readonly emitRunEnd: (status: "ok" | "error") => void;
  readonly opts?: DagRunOpts<P> | undefined;
}

/**
 * The one way this module fails a run: close the root span as an error, emit the
 * matching run-end, and return the typed error, so no exit leaves telemetry
 * unbalanced. Both cleanup steps are fenced independently: `emitRunEnd` reads
 * the caller's clock unguarded, and neither a hostile clock nor a failed span
 * close may prevent the other step or replace the returned error.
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
 * How an entry resolves a run that paused (suspended at a human gate, or parked
 * once the caller's guard is re-applied). The entry picks it; the kernel applies
 * it at the `suspended` and `parked` terminals.
 */
type PauseResolution<P extends FrameworkError, T> = (
  paused: PausedOutcome<P>,
  run: RunTelemetryClose,
) => Result<T, FrameworkError>;

/**
 * A resumable entry surfaces the pause. The root span closes cleanly and run-end
 * is not emitted: it fires on the resume that reaches a terminal.
 */
const pauseOnPause = <P extends FrameworkError>(
  paused: PausedOutcome<P>,
  run: RunTelemetryClose,
): Result<PausedOutcome<P>, FrameworkError> => {
  closeRootSpan(run.rootSpan, { kind: "ok" });
  return ok(paused);
};

/**
 * The error an entry that cannot pause fails a suspended run with. A suspend
 * carries no failure of its own (a park does), so the entry names why.
 */
export type SuspendedError = (suspended: SuspendedOutcome) => FrameworkError;

/**
 * An entry that cannot pause: the pause is the run's error (the parked failure,
 * or `suspendedError`) and the run closes exactly as a failed run. A supplied
 * durable `jobLike` still holds the checkpoint a later run can resume from.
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
        // Observe the promise before handing it to caller code, so a rejection
        // stays handled even when the hook throws and discards its argument.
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
        // A throwing judge, or a hostile clock inside finalize's `emitRunEnd`,
        // must not escape as a rejection: fail closed so the run-end still fires.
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
    .with({ kind: "failed" }, async (s) => failClosed(deps.rootSpan, deps.emitRunEnd, s.error))
    .with({ kind: "suspended" }, async (s) =>
      resolvePaused({ kind: "suspended", nodeId: s.nodeId, prompt: s.prompt, output: s.output }, deps))
    // AD-13: re-apply the caller's guard through `parkVerdict` — the one narrowing
    // of the persisted error to `P`. A guard that no longer holds is an invariant
    // violation at the parked node; a throwing guard is the wave's `node-crash`.
    .with({ kind: "parked" }, async (s) =>
      match(parkVerdict(deps.opts?.parkOn, s.nodeId, s.error))
        .returnType<Result<CompletedOutcome<O> | T, FrameworkError>>()
        .with({ kind: "parkable" }, ({ error }) =>
          resolvePaused({ kind: "parked", nodeId: s.nodeId, error }, deps))
        .with({ kind: "not-parkable" }, () =>
          unexpectedNonTerminal(deps.rootSpan, deps.emitRunEnd, s.kind, s.nodeId))
        .with({ kind: "guard-threw" }, ({ crash }) => failClosed(deps.rootSpan, deps.emitRunEnd, crash))
        .exhaustive())
    // Non-terminal phases: attribute the violation to the node a phase names, else the executor.
    .with(
      { kind: "pending" },
      { kind: "running" },
      async (s) => unexpectedNonTerminal(deps.rootSpan, deps.emitRunEnd, s.kind, EXECUTOR_NODE_ID),
    )
    .with(
      { kind: "retrying" },
      { kind: "awaiting-human" },
      { kind: "retrying-hook" },
      async (s) => unexpectedNonTerminal(deps.rootSpan, deps.emitRunEnd, s.kind, s.nodeId),
    )
    .exhaustive();

/** Parse the kernel's attached terminal state without trusting any property access. */
const frameworkErrorFromKernelCause = (error: unknown): FrameworkError | undefined => {
  if (!isObjectLike(error)) return undefined;
  try {
    const cause = Reflect.get(error, "cause");
    if (!isObjectLike(cause)) return undefined;
    const state = Reflect.get(cause, "state");
    if (!isObjectLike(state)) return undefined;
    if (Reflect.get(state, "kind") !== "failed") return undefined;
    // Recover the canonical error: this value crossed an unknown-exception
    // boundary and may carry a legacy `usage` record `isFrameworkError` declines.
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
    return failClosed(rootSpan, emitRunEnd, { kind: "aborted", reason: "beforeExecute hook returned false" });
  }
  // Terminal-failed: the kernel attaches { state, context } to Error.cause.
  const error: FrameworkError = frameworkErrorFromKernelCause(e) ?? {
    kind: "node-crash",
    nodeId: EXECUTOR_NODE_ID,
    retriability: "retriable",
    message: safeErrorMessage(e),
  };
  return failClosed(rootSpan, emitRunEnd, error);
};

/**
 * The options of a run that may pause. The job is required: a pause lives only
 * in its checkpoint, so without one there is nothing to resume (ADR-0060).
 */
export type PausableRunOpts<P extends FrameworkError = FrameworkError> = DagRunOpts<P> & {
  readonly jobLike: NonNullable<DagRunOpts<P>["jobLike"]>;
};

/**
 * Run a DAG through the state-machine kernel, checkpointing to `opts.jobLike`.
 * A suspend (ADR-0060) or park (AD-13) is surfaced as a pause; a `failed`
 * terminal is the `err`. Without a job to keep the pause, use `runDagStatefulUnpaused`.
 */
export const runDagStatefulOutcome = <I, O, P extends FrameworkError = FrameworkError>(
  dag: DagDef,
  input: I,
  nodeCtx: NodeContext,
  opts: PausableRunOpts<P>,
): Promise<Result<StatefulOutcome<O, P>, FrameworkError>> =>
  runDagStatefulResolving<I, O, P, PausedOutcome<P>>(dag, input, nodeCtx, opts, pauseOnPause);

/**
 * The kernel entry for callers that cannot pause (`runDag`, `runDagStateful`, a
 * resumable worker with no durable job): a pause is failed closed by `failOnPause`.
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
  // Children share resources, not root ownership: no root job, resume outputs,
  // gate/trace hooks, retry overrides or background hook.
  const resources = Object.freeze({
    now: opts?.now ?? Date.now,
    random: opts?.random ?? Math.random,
    freshnessIndex: opts?.freshnessIndex ?? new InMemoryFreshnessIndex(),
  });
  const executeMappedChild: ExecuteMappedChild = async (childInput, scope) => {
    const child = mappedChildren.get(scope.mapNodeId);
    if (child === undefined) return err({ kind: "validation", nodeId: scope.mapNodeId,
      message: "mapped child was not included in root preparation" });
    // The base context (never the parent's minted overlay), with the child's identity.
    const childCtx = Object.freeze({ ...validatedCtx, dagId: child.id,
      idempotencyNamespace: mappedChildNamespace({ ...validatedCtx, dagId: dag.id }, scope),
      eventTimestamp: () => new Date(resources.now()) });
    // A child has no park predicate and cannot pause. A failure the root's
    // `parkOn` holds reaches the map node as an ordinary error and parks the
    // root there (ADR-0096 amendment); on resume only unacknowledged indices re-run.
    const outcome = await runPreparedDag<unknown, unknown, FrameworkError, never>({
      effectiveDag: child, validatedCtx: childCtx, minting,
      // Only the root owns the shared run-ID observer buffer, including errors.
      emitRunEnd: () => {},
    }, childInput, { kind: "mapped-child", scope }, resources, failOnPause(mappedChildSuspended(scope.mapNodeId)));
    return outcome.ok ? ok(outcome.value.output) : outcome;
  };
  // Root-owned fan resources (AD-7), built once; children never receive them
  // (nested fans are refused). `tagSpan` binds OTel here so the fan interpreter
  // stays OTel-free (SC-006).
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

/** The sole kernel body for root and mapped-child executions, inside the run's root span. */
const runPreparedDag = async <I, O, P extends FrameworkError, T>(
  prepared: PreparedRun,
  input: I,
  executionScope: PreparedExecution<P>,
  resources: RunResources,
  resolvePaused: PauseResolution<P, T>,
): Promise<Result<CompletedOutcome<O> | T, FrameworkError>> =>
  startRunSpan(prepared.effectiveDag, prepared.validatedCtx, (rootSpan) =>
    executePreparedDag<I, O, P, T>(prepared, input, executionScope, resources, rootSpan, resolvePaused));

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
  const compiled = compileDagToMachine(dag, input);
  if (!compiled.ok) return failClosed(rootSpan, emitRunEnd, compiled.error);
  const jobResult = resolveJob(compiled.value, dag, nodeCtx, opts);
  if (!jobResult.ok) return failClosed(rootSpan, emitRunEnd, jobResult.error);
  const { job, checked } = jobResult.value;
  reportResumeCheck(checked, dag, nodeCtx, resources.now);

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
    // `return await` so the catch below observes a rejection that settles later.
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
    logger: fwLogger(),
    // ADR-0060: `human-responded` is the only event produced by consuming a decision.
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

/**
 * Kernel entry returning the flat `Result<O>` (ADR-0021). It cannot pause: a
 * suspend is an `err` (use `runDagStatefulOutcome` / `runResumableDagJob` for
 * suspendable runs) and a park is the parked error.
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

/** Invariant violation: the kernel returned without a terminal state. */
const unexpectedNonTerminal = (
  rootSpan: Span,
  emitRunEnd: (status: "ok" | "error") => void,
  kind: string,
  nodeId: NodeId,
): Result<never, FrameworkError> =>
  failClosed(rootSpan, emitRunEnd, {
    kind: "node-crash",
    nodeId,
    retriability: "retriable",
    message: `runDagStateful: unexpected non-terminal state ${kind}`,
  });


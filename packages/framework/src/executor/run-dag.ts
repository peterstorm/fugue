// runDag — the single public runtime entry point for DAG execution.
//
// All DAG runs flow through this function (ADR-0021). Responsibilities:
//   1. Pre-flight validation: HITL contract, durability advisory.
//   2. Translate options into the kernel's internal DagRunOpts.
//   3. Delegate to the state-machine kernel (dag-runtime/run-dag-stateful.ts):
//      `runDagStatefulUnpaused` for an entry that cannot pause (a suspend or a
//      park fails the run), `runDagStatefulOutcome` for a resumable run over a
//      durable job.
//
// `runDagAsWorkerJob` (on the `/advanced` subpath) wraps this function,
// rethrowing on Err so the queue layer sees the failure.

import { match } from "ts-pattern";
import type { DagDef } from "../types/dag.js";
import { isConditionalEdge, isDefaultEdge } from "../types/dag.js";
import type { NodeContext } from "../types/node.js";
import type { MintingAuthority } from "../types/capability-broker.js";
import type { FanConcurrencyCap } from "../types/fan-scheduling.js";
import type { FrameworkError } from "../types/errors.js";
import type { JobLike, KernelRunOpts } from "../state-machine/types.js";
import type { DagPhase, DagEvent, DagMachineContext, DagMachineContextPersisted, HumanReviewOutcome } from "../dag-runtime/types.js";
import { EXECUTOR_NODE_ID } from "../dag-runtime/types.js";
import type { NodeId } from "../types/ids.js";
import { type Result, ok, err } from "../types/result.js";
import { FrameworkAugmentedError } from "../types/errors.js";
import {
  runDagStatefulOutcome,
  runDagStatefulUnpaused,
  type BackgroundResult,
  type DagRunOpts,
  type ParkedOutcome,
  type ParkOn,
  type StatefulOutcome,
  type SuspendedError,
} from "../dag-runtime/run-dag-stateful.js";
import type { FreshnessIndex } from "../dag-runtime/freshness-check.js";
import type { NonEmptyString } from "../types/non-empty-string.js";

export type { BackgroundResult, StatefulOutcome } from "../dag-runtime/run-dag-stateful.js";

export interface RunOptions<P extends FrameworkError = FrameworkError> {
  /**
   * The park seam (AD-13, ADR 0096), forwarded verbatim into the kernel's
   * `DagRunOpts.parkOn` (full contract in dag-runtime/run-dag-stateful.ts):
   * when every failed node of a wave fails non-retriably with an error this
   * guard accepts, the run parks at the first instead of failing.
   * `runResumableDagJob` returns `{ kind: "parked", nodeId, error }`; the
   * synchronous `runDag` cannot pause and returns `err(error)`. Omitted ⇒
   * nothing parks.
   */
  readonly parkOn?: ParkOn<P>;
  /**
   * Crash-resume checkpoint. Nodes in `checkpoint` are skipped (with their
   * output validated against the current `outputSchema`) on first encounter;
   * remaining nodes run normally. `runId` is informational and is expected
   * to match `ctx.runId` for the resumed run. The checkpoint holds no DAG
   * input: pass the run's original input, which every node that runs again
   * and reads `$input` receives.
   *
   * @see ADR-0017 — checkpoint fingerprinting and version-mismatch detection
   */
  readonly resume?: {
    readonly runId: string;
    readonly checkpoint: Map<string, unknown>;
  };
  /** Called with a promise that resolves when background work (eval-judge) completes. */
  readonly onBackground?: (p: Promise<BackgroundResult>) => void;
  /**
   * Durable job handle for checkpoint/resume. When omitted, an in-memory
   * `JobLike` is used (runtime semantics preserved; durability across worker
   * crashes is not).
   */
  readonly jobLike?: JobLike<DagPhase, unknown, DagMachineContextPersisted>;
  /**
   * Human-review hook — required when any node in the DAG declares
   * `humanReview`; rejected otherwise.
   *
   * @see ADR-0025 — HumanInterventionEvent telemetry design
   */
  readonly onHumanReview?: (req: { nodeId: import("../types/ids.js").NodeId; output: unknown; prompt: NonEmptyString }) => Promise<HumanReviewOutcome>;
  /**
   * ADR-0060: effectively-once decision consumption. Invoked with the resolved
   * gate's `nodeId` AFTER the post-gate state is durably checkpointed, so a host
   * can clear a consumed decision only once it is safe to — a crash before the
   * checkpoint re-reads the decision on resume rather than losing it.
   */
  readonly onDecisionConsumed?: (nodeId: import("../types/ids.js").NodeId) => void | Promise<void>;
  /**
   * Per-call retry limit overrides, merged with (and taking precedence over)
   * `DagDef.retryLimits`.
   */
  readonly retryLimits?: Readonly<Record<string, number>>;
  /**
   * Suppress the "DAG declares retries/conditional edges but no `jobLike`"
   * warning. Default `false`. Set to `true` when in-memory
   * semantics are the deliberate intent (tests, transient batch jobs).
   */
  readonly suppressRoutingWarnings?: boolean;
  /**
   * Wall-clock source for observer-event `timestamp` fields and the kernel's
   * `durationMs` measurement. Threaded through into every observer event
   * (`run-start`, `node-start`, `node-end`, `run-end`, ...). Defaults to
   * `Date.now`; tests pass a deterministic clock so event ordering is
   * reproducible across replays.
   */
  readonly now?: () => number;
  /**
   * RNG seam for retry-backoff jitter. Defaults to `Math.random`; tests pass
   * a seeded deterministic source.
   */
  readonly random?: () => number;
  /**
   * Shared freshness index for cross-DAG detection within a process. When
   * omitted, one private instance is selected for the root Run. Mapped children
   * inherit that resource, but child freshness extractors are rejected until
   * indexed witness identity can be represented.
   *
   * @see ADR-0024 — freshness witness contract design
   */
  readonly freshnessIndex?: FreshnessIndex;
  /**
   * Per-invocation minting authority (ADR-0053): the broker AND the origin it
   * authorizes against, as one value — `broker`-without-`origin` is not
   * representable. When supplied, each node's declared `requires` are resolved
   * through `broker.mintFor` AT DISPATCH (against an `Invocation` built from
   * `origin` + the real `nodeId`), and the minted narrowly-scoped handles are
   * merged over the node context for that node only — broker-resolvable
   * `"<provider>:<operation>"` scopes get their narrowed handle, plain
   * capabilities keep their static client. A mint refusal fails the node
   * fail-closed. Omitted ⇒ the node context is used as-is (zero-regression).
   *
   * The broker must remain host-agnostic at this seam: the framework never
   * inspects scope names; it forwards `node.requires` verbatim and merges
   * whatever the broker returns.
   */
  readonly minting?: MintingAuthority;
  /**
   * Host-wide operator ceiling on any map fan's child concurrency (FR-030,
   * AD-8), forwarded verbatim into the kernel's `DagRunOpts.fanConcurrencyCap`
   * (full contract in dag-runtime/run-dag-stateful.ts). Effective fan
   * concurrency is `min(authored childConcurrency, cap)`; a clamp warns once
   * per fan start and is observed on the `fan-start` event (FR-033).
   *
   * This is the OPERATOR channel, not a per-run override API (FR-034, OOS-009):
   * the host's config parse brands `FAN_CHILD_CONCURRENCY_MAX` with the
   * framework smart constructor — its only mint site — and no other caller
   * sets it. The value arrives already branded (INV-3: never an `as` cast
   * outside `types/fan-scheduling.ts`); a non-positive-integer setting never
   * reaches a run because that parse rejects it at startup, naming the setting
   * (FR-032). Omitted ⇒ `DEFAULT_FAN_CONCURRENCY_CAP` (8).
   */
  readonly fanConcurrencyCap?: FanConcurrencyCap;

  // ─── Advanced kernel hooks (rarely needed outside tests) ───────────────

  /**
   * Called before each executor invocation. Return `false` to abort the run.
   * Primarily used by tests to simulate mid-run aborts.
   */
  readonly beforeExecute?: KernelRunOpts<DagPhase, DagEvent, DagMachineContext>["beforeExecute"];
  /**
   * Error classifier for executor exceptions. Maps raw errors to
   * `{ retriable, message }` for the kernel's error-event construction.
   */
  readonly classifyError?: KernelRunOpts<DagPhase, DagEvent, DagMachineContext>["classifyError"];
  /**
   * Trace callback — invoked after each state transition with the previous
   * state, event, next state, outcome, and duration.
   */
  readonly onTrace?: KernelRunOpts<DagPhase, DagEvent, DagMachineContext>["onTrace"];
}

/**
 * Shared pre-flight: the HITL contract and the durability advisory, then the
 * caller's options translated into the kernel's `DagRunOpts`. Both the
 * synchronous `runDag` and the resumable `runResumableDagJob` start here so the
 * pre-flight lives in one place; they differ in which kernel entry they call —
 * whether a suspend (ADR-0060) or a park (AD-13) is a pause
 * (`runDagStatefulOutcome`) or the run's error (`runDagStatefulUnpaused`).
 */
const kernelOptionsOf = <P extends FrameworkError>(
  dag: DagDef,
  ctx: NodeContext,
  opts?: RunOptions<P>,
): Result<DagRunOpts<P>, FrameworkError> => {
  const hitlNodes = dag.nodes.filter((n) => n.humanReview !== undefined);
  const dagDeclaresHITL = hitlNodes.length > 0;

  // HITL contract — DAG declares human review but caller didn't supply the hook.
  if (dagDeclaresHITL && !opts?.onHumanReview) {
    return err({
      kind: "node-crash",
      retriability: "retriable",
      nodeId: EXECUTOR_NODE_ID,
      message: `[runDag] DAG declares humanReview node(s) [${hitlNodes.map((n) => n.id).join(", ")}] but no \`onHumanReview\` hook supplied`,
    });
  }

  // Durability advisory — durability across crashes requires a durable jobLike.
  const dagDeclaresRetries =
    dag.defaultRetryLimit !== undefined ||
    (dag.retryLimits !== undefined && Object.keys(dag.retryLimits).length > 0);
  const dagDeclaresConditionalEdges = dag.edges.some(
    (e) => isConditionalEdge(e) || isDefaultEdge(e),
  );
  if (
    !opts?.jobLike &&
    !opts?.suppressRoutingWarnings &&
    (dagDeclaresRetries || dagDeclaresConditionalEdges)
  ) {
    ctx.logger?.warn?.(
      "[runDag] DAG declares retries/conditional edges but no `jobLike` provided — runtime semantics intact, but durability across worker crashes is not guaranteed.",
    );
  }

  return ok({
    parkOn: opts?.parkOn,
    jobLike: opts?.jobLike,
    onHumanReview: opts?.onHumanReview,
    onDecisionConsumed: opts?.onDecisionConsumed,
    retryLimits: opts?.retryLimits,
    onBackground: opts?.onBackground,
    resumeCheckpoint: opts?.resume?.checkpoint,
    now: opts?.now,
    random: opts?.random,
    freshnessIndex: opts?.freshnessIndex,
    minting: opts?.minting,
    fanConcurrencyCap: opts?.fanConcurrencyCap,
    beforeExecute: opts?.beforeExecute,
    classifyError: opts?.classifyError,
    onTrace: opts?.onTrace,
  });
};

/**
 * The error an entry that cannot pause fails a run suspended at a human gate
 * with (ADR-0060): the caller supplied a `pending`-returning hook to a run with
 * nowhere to keep the pause — a misuse, surfaced as an invariant error rather
 * than a silently swallowed pause. `entry` names the caller and `reason` why
 * it cannot pause; the remedy is the same for both entries.
 */
const cannotSuspend = (dag: DagDef, entry: string, reason: string): SuspendedError => (s) => ({
  kind: "node-crash",
  retriability: "non-retriable",
  nodeId: EXECUTOR_NODE_ID,
  message: `[${entry}] DAG '${dag.id}' suspended at human gate '${s.nodeId}' — ${reason}; use runResumableDagJob with a durable jobLike for HITL runs.`,
});

/**
 * Run a DAG to completion. A synchronous run cannot pause, so the kernel fails
 * a pause closed: a run that suspends at a human gate (ADR-0060) is an
 * invariant `err`, and a run that parks on a failure `opts.parkOn` classified
 * (AD-13) has the parked error as its `err`, exactly as it would without
 * `parkOn`. Either way the run's telemetry is closed as a failed run's. A
 * durable `opts.jobLike` keeps the `suspended`/`parked` checkpoint, so a later
 * run over the same job resumes it.
 */
export const runDag = async <I, O, P extends FrameworkError = FrameworkError>(
  dag: DagDef,
  input: I,
  ctx: NodeContext,
  opts?: RunOptions<P>,
): Promise<Result<O, FrameworkError>> => {
  const kernelOpts = kernelOptionsOf(dag, ctx, opts);
  if (!kernelOpts.ok) return kernelOpts;
  const outcome = await runDagStatefulUnpaused<I, O, P>(
    dag, input, ctx,
    cannotSuspend(dag, "runDag", "a synchronous runDag cannot pause"),
    kernelOpts.value,
  );
  return outcome.ok ? ok(outcome.value.output) : outcome;
};

/**
 * Outcome of a resumable worker run (ADR-0060): the DAG either `completed` with
 * its output, `suspended` at a human gate, or `parked` on a failure the
 * caller's `parkOn` classified (AD-13), carrying the guard-narrowed error.
 * Unlike `runDagAsWorkerJob`, neither pause is an error — the worker should ack
 * the job and let an out-of-band remedy (an approval, a re-authorization)
 * re-enqueue it to resume from the durably-persisted state.
 */
export type WorkerJobOutcome<O, P extends FrameworkError = FrameworkError> =
  | { readonly kind: "completed"; readonly output: O }
  | { readonly kind: "suspended"; readonly nodeId: NodeId; readonly prompt: NonEmptyString }
  | ParkedOutcome<P>;

/**
 * The resumable worker's kernel call: a suspend or a park is a pause only over
 * a durable `jobLike` a decision or remedy can resume from; without one the
 * run cannot pause.
 */
const resumableOutcomeOf = async <I, O, P extends FrameworkError>(
  dag: DagDef,
  input: I,
  ctx: NodeContext,
  opts?: RunOptions<P>,
): Promise<Result<StatefulOutcome<O, P>, FrameworkError>> => {
  const kernelOpts = kernelOptionsOf(dag, ctx, opts);
  if (!kernelOpts.ok) return kernelOpts;
  if (kernelOpts.value.jobLike === undefined) {
    return runDagStatefulUnpaused<I, O, P>(
      dag, input, ctx,
      cannotSuspend(dag, "runResumableDagJob", "a runResumableDagJob without a durable jobLike cannot pause"),
      kernelOpts.value,
    );
  }
  return runDagStatefulOutcome<I, O, P>(dag, input, ctx, kernelOpts.value);
};

/**
 * Worker entry for DURABLE, suspendable DAG runs (ADR-0060). Like
 * `runDagAsWorkerJob` it re-throws on a genuine `Err` so the queue (BullMQ) sees
 * the failure and applies its retry / DLQ policy — but it returns a `suspended`
 * or `parked` outcome WITHOUT throwing, so a paused run cleanly completes the job
 * (ack) and stays paused in its durable `jobLike` until an approval or a
 * re-authorization re-enqueues it.
 *
 * A pause is returned only over a durable `opts.jobLike`: it is the promise
 * that a decision or a remedy has a checkpoint to resume from. Without one the
 * pause would be acked and then lost on process exit, so the run fails closed
 * instead, exactly as the synchronous `runDag` does: a suspend rethrows the
 * cannot-pause invariant error, a park rethrows the parked error, like any
 * other failure (the queue retries or dead-letters it), and the run's
 * telemetry is closed as a failed run's.
 */
export const runResumableDagJob = async <I, O, P extends FrameworkError = FrameworkError>(
  dag: DagDef,
  input: I,
  ctx: NodeContext,
  opts?: RunOptions<P>,
): Promise<WorkerJobOutcome<O, P>> => {
  const result = await resumableOutcomeOf<I, O, P>(dag, input, ctx, opts);
  if (!result.ok) {
    const detail =
      result.error.kind === "node-crash"
        ? result.error.message
        : JSON.stringify(result.error);
    throw new FrameworkAugmentedError(
      `runResumableDagJob: DAG '${dag.id}' failed: ${detail}`,
      result.error,
    );
  }
  return match(result.value)
    .returnType<WorkerJobOutcome<O, P>>()
    .with({ kind: "completed" }, (c) => c)
    .with({ kind: "suspended" }, (s) => ({ kind: "suspended", nodeId: s.nodeId, prompt: s.prompt }))
    .with({ kind: "parked" }, (p) => p)
    .exhaustive();
};

/**
 * Resume a previously-failed run from a checkpoint: `runDag` with the `resume`
 * option. `input` is the run's original DAG input. The checkpoint holds node
 * outputs only, so every node that runs again reads `$input` from here; the
 * root of a run that failed at its root reads nothing else (issue #57).
 */
export const resumeRun = async <I, O>(
  runId: string,
  dag: DagDef,
  input: I,
  ctx: NodeContext,
  checkpoint: Map<string, unknown>,
): Promise<Result<O, FrameworkError>> => runDag<I, O>(dag, input, ctx, { resume: { runId, checkpoint } });

/**
 * Wrapper around `runDag` for use inside a queue worker's `process` callback.
 * Re-throws on `err` so the queue (BullMQ) sees the failure and applies its
 * retry / DLQ policy.
 *
 * `runDag` returns `Result<O, FrameworkError>`. A worker that simply awaits it
 * without rethrowing on `!ok` would **silently ack failed jobs**, bypassing
 * queue-level `attempts` and dead-letter handlers.
 */
export const runDagAsWorkerJob = async <I, O>(
  dag: DagDef,
  input: I,
  ctx: NodeContext,
  opts?: RunOptions,
): Promise<O> => {
  const result = await runDag<I, O>(dag, input, ctx, opts);
  if (!result.ok) {
    const detail =
      result.error.kind === "node-crash"
        ? result.error.message
        : JSON.stringify(result.error);
    throw new FrameworkAugmentedError(
      `runDagAsWorkerJob: DAG '${dag.id}' failed: ${detail}`,
      result.error,
    );
  }
  return result.value;
};

// runDag — the single public runtime entry point for DAG execution (ADR-0021):
// pre-flight validation, option translation, then the state-machine kernel
// (dag-runtime/run-dag-stateful.ts).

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
   * The park seam (AD-13, ADR 0096; contract in dag-runtime/run-dag-stateful.ts):
   * when every failed node of a wave fails non-retriably with an error this
   * guard accepts, the run parks instead of failing. `runResumableDagJob`
   * returns `{ kind: "parked", nodeId, error }`; `runDag` returns `err(error)`.
   */
  readonly parkOn?: ParkOn<P>;
  /**
   * Crash-resume checkpoint (ADR-0017). Checkpointed nodes are skipped, their
   * output validated against the current `outputSchema`. `runId` names the run
   * that wrote the checkpoint and must be `ctx.runId`: records, and a map's
   * finished items, are looked up under the run id, so under another one those
   * items run again. It is the caller's statement; the map carries no proof of
   * it. The checkpoint holds no DAG input: pass the original input.
   */
  readonly resume?: {
    readonly runId: string;
    readonly checkpoint: Map<string, unknown>;
  };
  /** Called with a promise that resolves when background work (eval-judge) completes. */
  readonly onBackground?: (p: Promise<BackgroundResult>) => void;
  /** Durable job handle for checkpoint/resume; omitted, an in-memory one (not crash-durable). */
  readonly jobLike?: JobLike<DagPhase, unknown, DagMachineContextPersisted>;
  /** Human-review hook, required when any node declares `humanReview` (ADR-0025). */
  readonly onHumanReview?: (req: {
    nodeId: NodeId;
    output: unknown;
    prompt: NonEmptyString;
    /** The gate's `show`, when its DAG declared one (ADR-0148). */
    show?: (output: unknown) => string;
  }) => Promise<HumanReviewOutcome>;
  /**
   * ADR-0060: invoked with the resolved gate's `nodeId` after the post-gate
   * state is durably checkpointed, so a host clears a consumed decision only
   * once a crash can no longer lose it.
   */
  readonly onDecisionConsumed?: (nodeId: NodeId) => void | Promise<void>;
  /** Per-call retry limit overrides, taking precedence over `DagDef.retryLimits`. */
  readonly retryLimits?: Readonly<Record<string, number>>;
  /** Suppress the "retries/conditional edges but no `jobLike`" warning. */
  readonly suppressRoutingWarnings?: boolean;
  /** Clock for observer-event timestamps and kernel durations; defaults to `Date.now`. */
  readonly now?: () => number;
  /** RNG for retry-backoff jitter; defaults to `Math.random`. */
  readonly random?: () => number;
  /**
   * Shared freshness index for cross-DAG detection (ADR-0024); omitted, a
   * private one per root run. Mapped children inherit it, but child freshness
   * extractors are rejected.
   */
  readonly freshnessIndex?: FreshnessIndex;
  /**
   * Per-invocation minting authority (ADR-0053): broker plus origin. Each node's
   * `requires` are minted at dispatch and the narrowed handles merged over that
   * node's context only; a refusal fails the node closed. The framework never
   * inspects scope names.
   */
  readonly minting?: MintingAuthority | undefined;
  /**
   * Host-wide operator ceiling on map fan child concurrency (FR-030, AD-8):
   * effective concurrency is `min(authored, cap)` (FR-033). The operator
   * channel, not a per-run override (FR-034); minted only by the host config
   * parse. Omitted ⇒ `DEFAULT_FAN_CONCURRENCY_CAP` (8).
   */
  readonly fanConcurrencyCap?: FanConcurrencyCap;

  // ─── Advanced kernel hooks (rarely needed outside tests) ───────────────

  /** Called before each executor invocation; `false` aborts the run. */
  readonly beforeExecute?: KernelRunOpts<DagPhase, DagEvent, DagMachineContext>["beforeExecute"];
  /** Maps executor exceptions to `{ retriable, message }`. */
  readonly classifyError?: KernelRunOpts<DagPhase, DagEvent, DagMachineContext>["classifyError"];
  /** Invoked after each state transition. */
  readonly onTrace?: KernelRunOpts<DagPhase, DagEvent, DagMachineContext>["onTrace"];
}

/** The durability advisory (ADR-0019): retries or conditional routing without a durable job. */
const warnWhenNotDurable = <P extends FrameworkError>(dag: DagDef, ctx: NodeContext, opts?: RunOptions<P>): void => {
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
};

/**
 * Shared pre-flight for `runDag` and `runResumableDagJob`: the HITL contract,
 * the resumed run's id, the durability advisory, and the options translated into `DagRunOpts`.
 */
const kernelOptionsOf = <P extends FrameworkError>(
  dag: DagDef,
  ctx: NodeContext,
  opts?: RunOptions<P>,
): Result<DagRunOpts<P>, FrameworkError> => {
  const hitlNodes = dag.nodes.filter((n) => n.humanReview !== undefined);
  const dagDeclaresHITL = hitlNodes.length > 0;

  if (dagDeclaresHITL && !opts?.onHumanReview) {
    return err({
      kind: "node-crash",
      retriability: "retriable",
      nodeId: EXECUTOR_NODE_ID,
      message: `[runDag] DAG declares humanReview node(s) [${hitlNodes.map((n) => n.id).join(", ")}] but no \`onHumanReview\` hook supplied`,
    });
  }

  if (opts?.resume !== undefined && opts.resume.runId !== ctx.runId) {
    return err({
      kind: "node-crash",
      retriability: "non-retriable",
      nodeId: EXECUTOR_NODE_ID,
      message: `[runDag] resume.runId '${opts.resume.runId}' is not this run's id '${ctx.runId}' — resume a run under its own run id, where its records and finished map items are kept`,
    });
  }

  warnWhenNotDurable(dag, ctx, opts);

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
 * The invariant error for a run suspended at a human gate (ADR-0060) by an
 * entry with nowhere to keep the pause.
 */
const cannotSuspend = (dag: DagDef, entry: string, reason: string): SuspendedError => (s) => ({
  kind: "node-crash",
  retriability: "non-retriable",
  nodeId: EXECUTOR_NODE_ID,
  message: `[${entry}] DAG '${dag.id}' suspended at human gate '${s.nodeId}' — ${reason}; use runResumableDagJob with a durable jobLike for HITL runs.`,
});

/**
 * Run a DAG to completion. A synchronous run cannot pause: a suspend (ADR-0060)
 * is an invariant `err` and a park (AD-13) returns the parked error, both with
 * failed-run telemetry. A durable `opts.jobLike` keeps the checkpoint, so a
 * later run over the same job resumes it.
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
 * Outcome of a resumable worker run (ADR-0060): `completed`, `suspended` at a
 * human gate, or `parked` (AD-13). Neither pause is an error: the worker acks
 * and an out-of-band remedy re-enqueues the job to resume.
 */
export type WorkerJobOutcome<O, P extends FrameworkError = FrameworkError> =
  | { readonly kind: "completed"; readonly output: O }
  | { readonly kind: "suspended"; readonly nodeId: NodeId; readonly prompt: NonEmptyString }
  | ParkedOutcome<P>;

/** A suspend or park is a pause only over a durable `jobLike`. */
const resumableOutcomeOf = async <I, O, P extends FrameworkError>(
  dag: DagDef,
  input: I,
  ctx: NodeContext,
  opts?: RunOptions<P>,
): Promise<Result<StatefulOutcome<O, P>, FrameworkError>> => {
  const kernelOpts = kernelOptionsOf(dag, ctx, opts);
  if (!kernelOpts.ok) return kernelOpts;
  const { jobLike } = kernelOpts.value;
  if (jobLike === undefined) {
    return runDagStatefulUnpaused<I, O, P>(
      dag, input, ctx,
      cannotSuspend(dag, "runResumableDagJob", "a runResumableDagJob without a durable jobLike cannot pause"),
      kernelOpts.value,
    );
  }
  return runDagStatefulOutcome<I, O, P>(dag, input, ctx, { ...kernelOpts.value, jobLike });
};

/**
 * Worker entry for durable, suspendable DAG runs (ADR-0060). Rethrows on `Err`
 * so the queue applies its retry/DLQ policy, but returns `suspended`/`parked`
 * without throwing so the job acks and stays paused in its `jobLike`. Without
 * a durable `opts.jobLike` an acked pause would be lost, so the run fails
 * closed like `runDag`.
 */
export const runResumableDagJob = async <I, O, P extends FrameworkError = FrameworkError>(
  dag: DagDef,
  input: I,
  ctx: NodeContext,
  opts?: RunOptions<P>,
): Promise<WorkerJobOutcome<O, P>> => {
  const result = await resumableOutcomeOf<I, O, P>(dag, input, ctx, opts);
  if (!result.ok) throwWorkerFailure("runResumableDagJob", dag, result.error);
  return match(result.value)
    .returnType<WorkerJobOutcome<O, P>>()
    .with({ kind: "completed" }, (c) => c)
    .with({ kind: "suspended" }, (s) => ({ kind: "suspended", nodeId: s.nodeId, prompt: s.prompt }))
    .with({ kind: "parked" }, (p) => p)
    .exhaustive();
};

/**
 * `runDag` for a queue worker's `process` callback: rethrows on `err`, since a
 * worker that just awaited the `Result` would silently ack failed jobs.
 */
export const runDagAsWorkerJob = async <I, O>(
  dag: DagDef,
  input: I,
  ctx: NodeContext,
  opts?: RunOptions,
): Promise<O> => {
  const result = await runDag<I, O>(dag, input, ctx, opts);
  if (!result.ok) throwWorkerFailure("runDagAsWorkerJob", dag, result.error);
  return result.value;
};

/** Rethrow a worker run's `Err` so the queue sees the failure. */
function throwWorkerFailure(entry: string, dag: DagDef, error: FrameworkError): never {
  const detail = error.kind === "node-crash" ? error.message : JSON.stringify(error);
  throw new FrameworkAugmentedError(`${entry}: DAG '${dag.id}' failed: ${detail}`, error);
}

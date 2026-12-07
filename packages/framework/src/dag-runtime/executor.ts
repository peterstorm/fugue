// buildDagExecutor — DAG executor closure
// Orchestrates wave execution, retry backoff with jitter, and human-review hook dispatch.
// Returns an Executor<DagPhase, DagEvent, DagMachineContext> that advances the DAG
// by one step per call. That step is a wave for `running`/`retrying`/`parked`; the
// human-gate phases (`awaiting-human`, `suspended`, `retrying-hook`) dispatch no
// wave at all, and `pending` only emits the `start` event.
//
// Requirement → ADR cross-reference:
//   FR-005  → ADR-0003 (event sourcing, checkpoint after every transition)
//   FR-006  → ADR-0005 (retry layering, classify executor errors)
//   FR-007  → ADR-0005 (throw on terminal-failed for queue retry)
//   FR-011  → ADR-0005 (no in-memory state carries across run calls; the
//             persisted transition ordinal does, ADR-0014)
//   FR-012  → ADR-0006 (joblike minimal write side, beforeExecute hook)
//   FR-021  → ADR-0021 (single-path runtime, pure transitions)
//   FR-026–033 → ADR-0013, ADR-0015, ADR-0029 (HITL, conditional edges, routing)
//   FR-027  → ADR-0005 (retry backoff with jitter)
//   FR-084 → ADR-0013 (onHumanReview hook crash retry)

import { match, P } from "ts-pattern";
import type { Executor } from "../state-machine/types.js";
import type { DagPhase, DagEvent, DagMachineContext } from "./types.js";
import type { DagDef } from "../types/dag.js";
import type { NodeContext, ValidatedNodeContext } from "../types/node.js";
import type { ExecutionScope } from "./execution-scope.js";
import type { MintingAuthority } from "../types/capability-broker.js";
import type { FrameworkError } from "../types/errors.js";
import type { NodeId, DagId } from "../types/ids.js";
import { nodeErrorEmitter } from "./post-wave-context.js";
import { applyJitter, DEFAULT_JITTER_RATIO } from "../shared/jitter.js";
import { emitHumanIntervention } from "./human-emission.js";
import { executeWave, type WaveConfig } from "./wave-execution.js";
import type { ParkOn } from "./park-verdict.js";
import { enrichHumanRespondedEvent, type UnenrichedDagEvent } from "./reroute.js";
import { type FreshnessIndex, InMemoryFreshnessIndex } from "./freshness-check.js";
import { type NodeSpanOutcome } from "./node-span.js";
import { safeErrorMessage, safeErrorStack } from "../types/safe-error.js";
import type { NonEmptyString } from "../types/non-empty-string.js";

// ---------------------------------------------------------------------------
// Backoff + jitter
// ---------------------------------------------------------------------------

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

// ---------------------------------------------------------------------------
// approve-with-edit validation
//
// Returns `null` on success, an error message on failure. Validation runs in
// the imperative shell because the pure transition layer can't depend on a
// live Zod schema (on resume, deserialized schemas are inert).
// ---------------------------------------------------------------------------

const validateApproveEdit = (
  action: import("./types.js").HumanAction,
  nodeId: NodeId,
  nodeMap: Map<NodeId, DagDef["nodes"][number]>,
): string | null => {
  if (action.kind !== "approve-with-edit") return null;
  const nodeDef = nodeMap.get(nodeId);
  if (!nodeDef) {
    return `approve-with-edit: node '${nodeId}' not found in DAG`;
  }
  const parsed = nodeDef.outputSchema.safeParse(action.newOutput);
  if (!parsed.success) {
    return `approve-with-edit output failed schema for node '${nodeId}': ${parsed.error.message}`;
  }
  return null;
};

/**
 * The human-review hook the executor calls when a node's wave suspends. Declared
 * once rather than inlined at both the private helper and the public
 * `buildDagExecutor` signature, so the two can never drift.
 */
export type OnHumanReviewHook = (req: {
  nodeId: NodeId;
  output: unknown;
  prompt: NonEmptyString;
}) => Promise<import("./types.js").HumanReviewOutcome>;

/**
 * One invocation of the shared human-review body. Bundled rather than passed
 * positionally — nine positional arguments of which four are `NodeId`/`DagId`/
 * `unknown`/function are trivially transposable at the call site, the same
 * reason `post-wave-context.ts` replaced its own 10- and 7-argument calls.
 */
interface HumanReviewHookCall {
  readonly phaseKind: "awaiting-human" | "retrying-hook" | "suspended";
  readonly nodeId: NodeId;
  readonly output: unknown;
  readonly prompt: NonEmptyString;
  readonly hooks: { onHumanReview?: OnHumanReviewHook } | undefined;
  readonly nodeMap: Map<NodeId, DagDef["nodes"][number]>;
  readonly nodeCtx: NodeContext;
  readonly dagId: DagId;
  readonly nowFn: () => number;
}

/**
 * Shared body of the `awaiting-human`, `suspended`, and `retrying-hook`
 * executor branches. All three paths check for a wired hook, invoke it, catch
 * exceptions into `node-failed`, validate edited output, and RETURN the
 * resulting response/suspend event. Emission is the caller's job: only
 * `handleHumanGate` calls `emitHumanIntervention`, so the observer sees one
 * event per gate no matter which of the three branches produced it. Retry sleep
 * likewise remains at the call site.
 */
const callHumanReviewHook = async (
  call: HumanReviewHookCall,
): Promise<UnenrichedDagEvent> => {
  const { phaseKind, nodeId, output, prompt, hooks, nodeMap } = call;
  const emitFailure = hookFailureEmitter(call);
  if (!hooks?.onHumanReview) return missingHookEvent(phaseKind, nodeId);

  let outcome: import("./types.js").HumanReviewOutcome;
  try {
    outcome = await hooks.onHumanReview({ nodeId, output, prompt });
  } catch (e) {
    return hookCrashEvent(nodeId, e, emitFailure);
  }

  // ADR-0060: hook declined to decide → park the run. `human-suspend` drives
  // `awaiting-human/suspended/retrying-hook → suspended` in the transition
  // layer. No telemetry is emitted (no decision was made).
  if (outcome.kind === "pending") {
    return { type: "human-suspend", nodeId } satisfies DagEvent;
  }
  return decidedEvent(outcome, nodeId, nodeMap, emitFailure);
};

/** Emits the gate's `node-error` and returns the matching `node-failed` event. */
type HookFailureEmitter = (
  frameworkError: FrameworkError,
  message: string,
  stack?: string,
) => UnenrichedDagEvent;

const hookFailureEmitter = (call: HumanReviewHookCall): HookFailureEmitter => {
  const { nodeId, nodeMap, nodeCtx, dagId, nowFn } = call;
  // Reuses the shared node-error emission in `post-wave-context.ts` so every
  // gate emits one event shape.
  const emitNodeError = nodeErrorEmitter({ nodeCtx, nodeMap, dagId, nowFn });
  return (frameworkError, message, stack) => {
    emitNodeError(nodeId, message, frameworkError, stack);
    return { type: "node-failed", nodeId, error: frameworkError };
  };
};

/** No `onHumanReview` hook is wired: a retriable crash, with no emission. */
const missingHookEvent = (
  phaseKind: HumanReviewHookCall["phaseKind"],
  nodeId: NodeId,
): UnenrichedDagEvent => ({
  type: "node-failed",
  nodeId,
  error: {
    kind: "node-crash",
    retriability: "retriable",
    nodeId,
    message: `${phaseKind}: no onHumanReview hook supplied`,
  },
} satisfies DagEvent);

/** The wired hook threw: a retriable crash carrying the thrown stack. */
const hookCrashEvent = (
  nodeId: NodeId,
  thrown: unknown,
  emitFailure: HookFailureEmitter,
): UnenrichedDagEvent => {
  const message = safeErrorMessage(thrown);
  const stack = safeErrorStack(thrown);
  const crash: FrameworkError = {
    kind: "node-crash",
    nodeId,
    retriability: "retriable",
    message,
    ...(stack !== undefined ? { stack } : {}),
  };
  return emitFailure(crash, message, stack);
};

/** The hook decided: validate an edited output, then report the response. */
const decidedEvent = (
  action: import("./types.js").HumanAction,
  nodeId: NodeId,
  nodeMap: Map<NodeId, DagDef["nodes"][number]>,
  emitFailure: HookFailureEmitter,
): UnenrichedDagEvent => {
  // approve-with-edit goes through the live Zod schema here in the shell —
  // the pure transition can't validate (deserialized schemas are inert).
  const validationFailure = validateApproveEdit(action, nodeId, nodeMap);
  if (validationFailure !== null) {
    const valErr: FrameworkError = {
      kind: "validation",
      nodeId,
      message: validationFailure,
    };
    return emitFailure(valErr, validationFailure);
  }

  return { type: "human-responded", nodeId, action } satisfies UnenrichedDagEvent;
};


// ---------------------------------------------------------------------------
// buildDagExecutor — FR-027 applied when state.kind === "retrying"
// ---------------------------------------------------------------------------

/**
 * Builds an Executor closure for a DAG. The executor matches on `state.kind`:
 * 1. `pending`: returns a `start` event (drives the first transition).
 * 2. `running`: runs the full wave via Promise.all, returns `wave-done` or
 *    `node-failed` for the first failure.
 * 3. `retrying`: sleeps for `nextDelayMs * jitter` then re-enters the wave —
 *    but NOT every node in it runs again. `handleNodeFailed` merged the failed
 *    attempt's `partialOutputs` into `ctx.outputs`, so `executeWave` finds the
 *    already-succeeded siblings in `priorOutputs` and skips them via
 *    `node-skipped`/`already-completed`, returning the carried output instead of
 *    re-running the side effect. Only the failed node and any `coFailedNodeIds`
 *    re-execute, which is why THOSE nodes' `run` functions must be idempotent
 *    under retry.
 *    Returns `wave-done` (if all nodes in the wave now pass) or `node-failed`.
 *    `parked` (a resumed park, AD-13) runs as `retrying` does, without the
 *    delay. Each of `running`, `retrying` and `parked` returns `node-parked`
 *    instead of `node-failed`
 *    when every failed node of the wave satisfies `parkOn`.
 * 4. `awaiting-human` / `suspended` / `retrying-hook` (ADR-0060): dispatches the
 *    `onHumanReview` hook (the latter two are handled identically to
 *    `awaiting-human`; `retrying-hook` additionally honours `nextDelayMs`).
 *    Returns `human-responded` (a decision is present), `human-suspend` (the
 *    hook returned `pending` → park the run), or `node-failed` — which covers
 *    three causes, not two: no `onHumanReview` hook is wired at all, the wired
 *    hook threw, or an edited output failed schema validation.
 *
 * Terminal phases (`succeeded`, `failed`) are unreachable here — the runner's
 * `isTerminal` guard stops the loop first — so those branches throw.
 *
 * The executor never performs state transitions — it only produces DagEvents.
 * Node observer events are emitted by the wave/node helpers and the human-gate
 * path. Run-start/run-end belong to `run-dag-stateful.ts`, which wraps this
 * executor so run telemetry remains balanced across compile and setup failures.
 */
export const buildDagExecutor = (
  dag: DagDef,
  nodeCtx: ValidatedNodeContext,
  executionScope: ExecutionScope,
  hooks?: {
    onHumanReview?: OnHumanReviewHook;
    /** Called once per wave with the per-node outcomes; the caller folds them into run-level meta. */
    recordOutcomes?: (outcomes: readonly NodeSpanOutcome[]) => void;
    /**
     * Crash-resume checkpoint. When provided, nodes whose ids
     * appear in this Map are skipped via `runNodeShared`'s checkpoint path
     * (validated against `outputSchema`, observer sees `node-skipped` with
     * `reason: "checkpoint"`).
     */
    resumeCheckpoint?: Map<string, unknown>;
    /**
     * RNG seam for retry-backoff jitter. Defaults to
     * `Math.random`; tests pass a seeded deterministic source.
     */
    random?: () => number;
    /**
     * Wall-clock source for observer-event `timestamp` fields. Threaded into
     * `executeWave`, `callHumanReviewHook`, and `runNodeShared`. Defaults to
     * `Date.now`; tests pass a deterministic clock so event ordering is
     * checkable via property tests.
     */
    now?: () => number;
    /**
     * FreshnessIndex port for witness tracking. When omitted, a private
     * in-memory adapter is created per executor. Pass a shared or durable
     * adapter to coordinate freshness detection beyond one executor.
     */
    freshnessIndex?: FreshnessIndex;
    /**
     * Per-invocation minting authority (broker + origin as one value). When
     * wired, every node's declared `requires` are resolved through
     * `broker.mintFor` at dispatch and the minted handles are merged over
     * `nodeCtx` for that node. Omitted ⇒ the shared validated context is used
     * unchanged (the zero-regression path).
     */
    minting?: MintingAuthority;
    /**
     * The run's park predicate (AD-13), consulted on a wave's non-retriable
     * failures only (`waveFailureEvent`). Omitted ⇒ nothing parks.
     */
    parkOn?: ParkOn<FrameworkError>;
  },
): Executor<DagPhase, DagEvent, DagMachineContext> => {
  const env: ExecutorEnv = {
    hooks,
    recordOutcomes: hooks?.recordOutcomes,
    random: hooks?.random ?? Math.random,
    waveConfig: {
      dag,
      nodeMap: new Map<NodeId, DagDef["nodes"][number]>(dag.nodes.map((n) => [n.id, n])),
      nodeCtx,
      nowFn: hooks?.now ?? Date.now,
      executionScope,
      resumeCheckpoint: hooks?.resumeCheckpoint,
      freshnessIndex: hooks?.freshnessIndex ?? new InMemoryFreshnessIndex(),
      minting: hooks?.minting,
      parkOn: hooks?.parkOn,
    },
  };
  return async (phase: DagPhase, machineCtx: DagMachineContext): Promise<DagEvent> =>
    dispatchPhase(env, phase, machineCtx);
};

/**
 * What one executor closes over, resolved once from `buildDagExecutor`'s
 * arguments. The DAG, node map, node context and clock live only on
 * `waveConfig`: the human-gate and backoff paths read them from there, so each
 * has one source.
 */
interface ExecutorEnv {
  readonly hooks: { onHumanReview?: OnHumanReviewHook } | undefined;
  readonly recordOutcomes: ((outcomes: readonly NodeSpanOutcome[]) => void) | undefined;
  readonly random: () => number;
  readonly waveConfig: WaveConfig;
}

// ---------------------------------------------------------------------------
// sleepWithAbortCheck — shared sleep + signal abort pattern
// ---------------------------------------------------------------------------

const sleepWithAbortCheck = async (
  env: ExecutorEnv,
  delayMs: number,
  nodeId: NodeId,
): Promise<DagEvent | null> => {
  const { nodeMap, nodeCtx } = env.waveConfig;
  const nodeDef = nodeMap.get(nodeId);
  const jitterRatio = nodeDef?.retry?.jitterRatio ?? DEFAULT_JITTER_RATIO;
  const delayWithJitter = applyJitter(delayMs, jitterRatio, env.random);
  await sleep(delayWithJitter, nodeCtx.signal);
  if (nodeCtx.signal?.aborted) {
    return { type: "abort", reason: "signal" } satisfies DagEvent;
  }
  return null;
};

/** The gate a human-gate phase carries, named by the phase that holds it. */
interface HumanGate {
  readonly phaseKind: "awaiting-human" | "retrying-hook" | "suspended";
  readonly nodeId: NodeId;
  readonly output: unknown;
  readonly prompt: NonEmptyString;
}

const gateOf = (
  phaseKind: HumanGate["phaseKind"],
  phase: Readonly<{ nodeId: NodeId; output: unknown; prompt: NonEmptyString }>,
): HumanGate => ({ phaseKind, nodeId: phase.nodeId, output: phase.output, prompt: phase.prompt });

// ---------------------------------------------------------------------------
// handleHumanGate — unified human-review handler for awaiting-human,
// suspended, and retrying-hook.
// Owns: optional sleep → hook call → enrich → emit telemetry → return event.
// ---------------------------------------------------------------------------

const handleHumanGate = async (
  env: ExecutorEnv,
  gate: HumanGate,
  machineCtx: DagMachineContext,
  delayMs?: number,
): Promise<DagEvent> => {
  const { hooks } = env;
  const { dag, nodeMap, nodeCtx, nowFn } = env.waveConfig;
  const { nodeId, output } = gate;
  // Optional sleep (retrying-hook only)
  if (delayMs !== undefined) {
    const abortEvent = await sleepWithAbortCheck(env, delayMs, nodeId);
    if (abortEvent) return abortEvent;
  }

  const awaitStartMs = nowFn();
  const rawEvent = await callHumanReviewHook({
    ...gate, hooks, nodeMap, nodeCtx, dagId: dag.id, nowFn,
  });
  const enrichResult = enrichHumanRespondedEvent(rawEvent, machineCtx);
  if (enrichResult.kind === "err") {
    return { type: "node-failed", nodeId: enrichResult.nodeId, error: enrichResult.error } satisfies DagEvent;
  }
  const event = enrichResult.event;
  if (event.type === "human-responded") {
    const emitResult = emitHumanIntervention(
      { nodeId, output },
      event.action,
      nodeMap,
      nodeCtx,
      dag.id,
      nowFn,
      awaitStartMs,
      [...machineCtx.priorWitnesses.values()],
    );
    if (!emitResult.ok) {
      return { type: "node-failed", nodeId, error: emitResult.error } satisfies DagEvent;
    }
  }
  return event;
};

// ---------------------------------------------------------------------------
// Executor closure
// ---------------------------------------------------------------------------

const dispatchPhase = (
  env: ExecutorEnv,
  phase: DagPhase,
  machineCtx: DagMachineContext,
): DagEvent | Promise<DagEvent> =>
    match(phase)
      // -----------------------------------------------------------------------
      // pending: just need to fire the first transition
      // -----------------------------------------------------------------------
      .with({ kind: "pending" }, () => ({ type: "start" } as DagEvent))

      // -----------------------------------------------------------------------
      // retrying / running / parked: execute the wave and record its outcomes.
      // The three share one handler; only `retrying` first sleeps its jittered
      // delay (FR-027). A resumed `parked` wave (AD-13) re-enters as a retry
      // does, with no delay: completed siblings are carried in `ctx.outputs`,
      // so only the parked node(s) and unfinished siblings run.
      // -----------------------------------------------------------------------
      .with({ kind: P.union("retrying", "running", "parked") }, async (p) => {
        if (p.kind === "retrying") {
          const abortEvent = await sleepWithAbortCheck(env, p.nextDelayMs, p.nodeId);
          if (abortEvent) return abortEvent;
        }

        const { event, outcomes } = await executeWave(p.wave, machineCtx, env.waveConfig);
        env.recordOutcomes?.(outcomes);
        return event;
      })

      // -----------------------------------------------------------------------
      // awaiting-human: dispatch the review hook
      // -----------------------------------------------------------------------
      .with({ kind: "awaiting-human" }, (p) =>
        handleHumanGate(env, gateOf("awaiting-human", p), machineCtx))

      // -----------------------------------------------------------------------
      // suspended (ADR-0060): a resumed parked gate. Re-dispatch the hook — it
      // either finds a decision now (→ human-responded → proceed) or returns
      // `pending` again (→ human-suspend → re-park). Identical handling to
      // awaiting-human; the kernel's `isHalted` break is what parked it.
      // -----------------------------------------------------------------------
      .with({ kind: "suspended" }, (p) =>
        handleHumanGate(env, gateOf("suspended", p), machineCtx))

      // -----------------------------------------------------------------------
      // retrying-hook: sleep with jitter then re-call the onHumanReview hook.
      // The node is NOT re-run — only the hook is retried (FR-084).
      // -----------------------------------------------------------------------
      .with({ kind: "retrying-hook" }, (p) =>
        handleHumanGate(env, gateOf("retrying-hook", p), machineCtx, p.nextDelayMs))

      // -----------------------------------------------------------------------
      // Terminal states — unreachable per runner's isTerminal guard.
      // Throw to surface the invariant violation.
      // -----------------------------------------------------------------------
      .with({ kind: "succeeded" }, { kind: "failed" }, (p) => {
        throw new Error(`buildDagExecutor: unreachable — terminal ${p.kind}`);
      })
      .exhaustive();


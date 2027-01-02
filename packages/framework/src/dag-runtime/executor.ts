// buildDagExecutor — the DAG executor closure. Advances the DAG by one step per
// call: a wave for `running`/`retrying`/`parked`, a hook dispatch for the
// human-gate phases, and the `start` event for `pending`. It never transitions
// state; it only produces DagEvents.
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
import type { DagPhase, DagEvent, DagMachineContext, HumanAction, HumanReviewOutcome } from "./types.js";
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
import { changedReadOnlyField } from "./human-edit.js";
import { type FreshnessIndex, InMemoryFreshnessIndex } from "./freshness-check.js";
import { type NodeSpanOutcome } from "./node-span.js";
import { safeErrorMessage, safeErrorStack } from "../types/safe-error.js";
import type { NonEmptyString } from "../types/non-empty-string.js";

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

type OnHumanReviewHook = (req: {
  nodeId: NodeId;
  output: unknown;
  prompt: NonEmptyString;
  /** The gate's `show`, when its DAG declared one (ADR-0148). */
  show?: (output: unknown) => string;
}) => Promise<HumanReviewOutcome>;

interface HumanReviewHookCall {
  readonly phaseKind: "awaiting-human" | "retrying-hook" | "suspended";
  readonly nodeId: NodeId;
  readonly output: unknown;
  readonly prompt: NonEmptyString;
  readonly hooks: { onHumanReview?: OnHumanReviewHook | undefined } | undefined;
  readonly nodeMap: Map<NodeId, DagDef["nodes"][number]>;
  readonly nodeCtx: NodeContext;
  readonly dagId: DagId;
  readonly nowFn: () => number;
}

/**
 * Invoke the wired hook and return the resulting response/suspend/failure
 * event. Emission of the intervention is the caller's job (`handleHumanGate`),
 * so the observer sees one event per gate.
 */
const callHumanReviewHook = async (
  call: HumanReviewHookCall,
): Promise<UnenrichedDagEvent> => {
  const { phaseKind, nodeId, output, prompt, hooks, nodeMap } = call;
  const emitFailure = hookFailureEmitter(call);
  if (!hooks?.onHumanReview) return missingHookEvent(phaseKind, nodeId);

  let outcome: HumanReviewOutcome;
  const show = nodeMap.get(nodeId)?.humanReview?.show;
  try {
    outcome = await hooks.onHumanReview({ nodeId, output, prompt, ...(show === undefined ? {} : { show }) });
  } catch (e) {
    return hookCrashEvent(nodeId, e, emitFailure);
  }

  // ADR-0060: the hook declined to decide → park the run; no telemetry.
  if (outcome.kind === "pending") {
    return { type: "human-suspend", nodeId } satisfies DagEvent;
  }
  return decidedEvent(outcome, nodeId, output, nodeMap, emitFailure);
};

/** Emits the gate's `node-error` and returns the matching `node-failed` event. */
type HookFailureEmitter = (
  frameworkError: FrameworkError,
  message: string,
  stack?: string,
) => UnenrichedDagEvent;

const hookFailureEmitter = (call: HumanReviewHookCall): HookFailureEmitter => {
  const { nodeId, nodeMap, nodeCtx, dagId, nowFn } = call;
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

/** The edit failure message, or `null`. */
const approveEditFailure = (
  action: HumanAction,
  nodeId: NodeId,
  originalOutput: unknown,
  nodeMap: Map<NodeId, DagDef["nodes"][number]>,
): string | null => {
  if (action.kind !== "approve-with-edit") return null;
  const nodeDef = nodeMap.get(nodeId);
  if (!nodeDef) return `approve-with-edit: node '${nodeId}' not found in DAG`;
  const parsed = nodeDef.outputSchema.safeParse(action.newOutput);
  if (!parsed.success) return `approve-with-edit output failed schema for node '${nodeId}': ${parsed.error.message}`;
  const changed = changedReadOnlyField(nodeDef.humanReview?.readOnlyFields, originalOutput, action.newOutput);
  return changed === undefined ? null : `approve-with-edit cannot change read-only field '${changed}' for node '${nodeId}'`;
};

/**
 * The hook decided. An edited output is validated here in the shell against the
 * live Zod schema: the pure transition cannot (deserialized schemas are inert).
 */
const decidedEvent = (
  action: HumanAction,
  nodeId: NodeId,
  originalOutput: unknown,
  nodeMap: Map<NodeId, DagDef["nodes"][number]>,
  emitFailure: HookFailureEmitter,
): UnenrichedDagEvent => {
  const failure = approveEditFailure(action, nodeId, originalOutput, nodeMap);
  if (failure !== null) return emitFailure({ kind: "validation", nodeId, message: failure }, failure);
  return { type: "human-responded", nodeId, action } satisfies UnenrichedDagEvent;
};

/**
 * Builds the executor closure. On `retrying`, only the failed node and any
 * `coFailedNodeIds` re-run — succeeded siblings were merged into `ctx.outputs`
 * and are skipped as `already-completed` — so those nodes' `run` must be
 * idempotent under retry. `parked` (AD-13) re-enters as `retrying` does, without
 * the delay. Terminal phases are unreachable (the runner's `isTerminal` guard
 * stops first) and throw. Run-start/run-end belong to `run-dag-stateful.ts`.
 */
export const buildDagExecutor = (
  dag: DagDef,
  nodeCtx: ValidatedNodeContext,
  executionScope: ExecutionScope,
  hooks?: {
    onHumanReview?: OnHumanReviewHook | undefined;
    /** Called once per wave with the per-node outcomes; the caller folds them into run-level meta. */
    recordOutcomes?: (outcomes: readonly NodeSpanOutcome[]) => void;
    /** Crash-resume checkpoint: listed nodes are skipped after their output re-validates. */
    resumeCheckpoint?: Map<string, unknown> | undefined;
    /** RNG for retry-backoff jitter; defaults to `Math.random`. */
    random?: () => number;
    /** Clock for observer-event timestamps; defaults to `Date.now`. */
    now?: () => number;
    /** Defaults to a private in-memory index per executor. */
    freshnessIndex?: FreshnessIndex;
    /** When wired, each node's `requires` are minted at dispatch and merged over `nodeCtx`. */
    minting?: MintingAuthority | undefined;
    /** The run's park predicate (AD-13), consulted on a wave's non-retriable failures only. */
    parkOn?: ParkOn<FrameworkError> | undefined;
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

/** What one executor closes over. The DAG, node map, context and clock live only on `waveConfig`. */
interface ExecutorEnv {
  readonly hooks: { onHumanReview?: OnHumanReviewHook | undefined } | undefined;
  readonly recordOutcomes: ((outcomes: readonly NodeSpanOutcome[]) => void) | undefined;
  readonly random: () => number;
  readonly waveConfig: WaveConfig;
}

/** Sleeps the jittered delay; returns an `abort` event when the signal fired, else `null`. */
const sleepWithAbortCheck = async (
  env: ExecutorEnv,
  delayMs: number,
  nodeId: NodeId,
): Promise<DagEvent | null> => {
  const { nodeMap, nodeCtx } = env.waveConfig;
  const jitterRatio = nodeMap.get(nodeId)?.retry?.jitterRatio ?? DEFAULT_JITTER_RATIO;
  await sleep(applyJitter(delayMs, jitterRatio, env.random), nodeCtx.signal);
  return nodeCtx.signal?.aborted ? { type: "abort", reason: "signal" } satisfies DagEvent : null;
};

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

/** Optional sleep (retrying-hook only) → hook call → enrich → emit telemetry → event. */
const handleHumanGate = async (
  env: ExecutorEnv,
  gate: HumanGate,
  machineCtx: DagMachineContext,
  delayMs?: number,
): Promise<DagEvent> => {
  const { hooks } = env;
  const { dag, nodeMap, nodeCtx, nowFn } = env.waveConfig;
  const { nodeId, output } = gate;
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
  if (event.type !== "human-responded") return event;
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
  return emitResult.ok ? event : { type: "node-failed", nodeId, error: emitResult.error } satisfies DagEvent;
};

const dispatchPhase = (
  env: ExecutorEnv,
  phase: DagPhase,
  machineCtx: DagMachineContext,
): DagEvent | Promise<DagEvent> =>
  match(phase)
    .with({ kind: "pending" }, () => ({ type: "start" } as DagEvent))
    // Only `retrying` first sleeps its jittered delay (FR-027).
    .with({ kind: P.union("retrying", "running", "parked") }, async (p) => {
      if (p.kind === "retrying") {
        const abortEvent = await sleepWithAbortCheck(env, p.nextDelayMs, p.nodeId);
        if (abortEvent) return abortEvent;
      }
      const { event, outcomes } = await executeWave(p.wave, machineCtx, env.waveConfig);
      env.recordOutcomes?.(outcomes);
      return event;
    })
    .with({ kind: "awaiting-human" }, (p) =>
      handleHumanGate(env, gateOf("awaiting-human", p), machineCtx))
    // ADR-0060: a resumed parked gate re-dispatches the hook — a decision proceeds, `pending` re-parks.
    .with({ kind: "suspended" }, (p) =>
      handleHumanGate(env, gateOf("suspended", p), machineCtx))
    // Only the hook is retried, never the node (FR-084).
    .with({ kind: "retrying-hook" }, (p) =>
      handleHumanGate(env, gateOf("retrying-hook", p), machineCtx, p.nextDelayMs))
    .with({ kind: "succeeded" }, { kind: "failed" }, (p) => {
      throw new Error(`buildDagExecutor: unreachable — terminal ${p.kind}`);
    })
    .exhaustive();

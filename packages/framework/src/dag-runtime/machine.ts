// compileDagToMachine — compiles a DagDef into a Machine consumable by runStateMachine.

import type { Machine } from "../state-machine/types.js";
import type { DagDef } from "../types/dag.js";
import type { FrameworkError } from "../types/errors.js";
import type { NodeId } from "../types/ids.js";
import { DAG_INPUT } from "../types/ids.js";
import { type Result, ok } from "../types/result.js";
import type { DagPhase, DagEvent, DagMachineContext } from "./types.js";
import { dagTransition } from "./transition.js";
import { topoSort } from "../shared/topo.js";
import { DEFAULT_JITTER_RATIO } from "../shared/jitter.js";
import { computeIncomingByNode, computeOutgoingByNode, computeUnconditionalAdj, seedInitialActiveSet } from "./topology.js";
import { match, P } from "ts-pattern";
import { freshnessExecutionEpoch } from "../types/witness.js";

/** 0–100 progress: the wave phases, the review phase, terminal. */
const stateProgress = (phase: DagPhase): number =>
  match(phase)
    .with({ kind: "pending" }, () => 0)
    .with({ kind: P.union("running", "retrying", "parked") }, () => 10)
    .with({ kind: P.union("retrying-hook", "awaiting-human", "suspended") }, () => 50)
    .with({ kind: P.union("succeeded", "failed") }, () => 100)
    .exhaustive();

const isTerminal = (phase: DagPhase): boolean =>
  phase.kind === "succeeded" || phase.kind === "failed";

const isFailed = (phase: DagPhase): boolean => phase.kind === "failed";

// Durable halts, non-terminal and non-failed: the kernel checkpoints and frees
// the worker until an out-of-band decision (`suspended`, ADR-0060) or remedy
// (`parked`, AD-13) arrives.
const isHalted = (phase: DagPhase): boolean => phase.kind === "suspended" || phase.kind === "parked";

// Trace outcome "retry" marks the transition into a retrying variant; the later
// transition back to `running` reports as `success`.
const isRetryTransition = (_prev: DagPhase, next: DagPhase): boolean =>
  next.kind === "retrying" || next.kind === "retrying-hook";

export interface CompiledDagMachine {
  readonly machine: Machine<DagPhase, DagEvent, DagMachineContext>;
  readonly initialContext: DagMachineContext;
  readonly initialState: DagPhase;
}

/**
 * Compile a DagDef into a Machine, sorting waves eagerly. Structural validation
 * is `defineDag`'s brand; only cycle detection can fail here.
 */
export const compileDagToMachine = (
  dag: DagDef,
  initialInput: unknown,
): Result<CompiledDagMachine, FrameworkError> => {
  const sortResult = topoSort(dag);
  if (!sortResult.ok) return sortResult;

  return ok({
    machine: dagMachine,
    initialContext: initialContextOf(dag, sortResult.value, initialInput),
    initialState: { kind: "pending" },
  });
};

// dagTransition returns the closure-free persisted context; spread it over the
// live fields to reconstruct the full DagMachineContext.
const transition: Machine<DagPhase, DagEvent, DagMachineContext>["transition"] = (state, event, ctx) => {
  const result = dagTransition(state, event, ctx);
  return {
    state: result.state,
    context: { ...ctx, ...result.context, edges: ctx.edges },
  };
};

// Discriminant fields only, so large `output` payloads are never serialized per transition.
const stateKey = (phase: DagPhase): string =>
  match(phase)
    .with({ kind: "pending" }, () => "pending")
    .with({ kind: "running" }, (p) => `running:${p.wave}`)
    .with({ kind: "retrying" }, (p) => `retrying:${p.wave}:${p.nodeId}:${p.attempt}`)
    .with({ kind: "retrying-hook" }, (p) => `retrying-hook:${p.nodeId}:${p.attempt}`)
    .with({ kind: "awaiting-human" }, (p) => `awaiting-human:${p.nodeId}:${p.wave}`)
    .with({ kind: "suspended" }, (p) => `suspended:${p.nodeId}:${p.wave}`)
    .with({ kind: "parked" }, (p) => `parked:${p.wave}:${p.nodeId}`)
    .with({ kind: "succeeded" }, () => "succeeded")
    .with({ kind: "failed" }, (p) => `failed:${p.error.kind}`)
    .exhaustive();

/** The DAG machine: the same pure functions for every compiled DAG. */
const dagMachine: Machine<DagPhase, DagEvent, DagMachineContext> = {
  transition,
  isTerminal,
  isFailed,
  isHalted,
  stateProgress,
  isRetryTransition,
  stateKey,
};

/** Each retrying node's backoff schedule and jitter, defaults filled in. */
const retryConfigsOf = (dag: DagDef): DagMachineContext["retryConfigs"] =>
  new Map(
    dag.nodes.flatMap((n) =>
      n.retry
        ? [[n.id, {
            backoffMs: n.retry.backoffMs ?? [1000, 2000, 4000],
            jitterRatio: n.retry.jitterRatio ?? DEFAULT_JITTER_RATIO,
          }] as const]
        : [],
    ),
  );

/** The context a run of the DAG starts from, over its sorted waves. */
const initialContextOf = (
  dag: DagDef,
  waves: readonly (readonly NodeId[])[],
  initialInput: unknown,
): DagMachineContext => ({
  dag,
  waves,
  // The DAG input under the reserved `$input` key (C0): a `$input` edge resolves
  // it by ordinary outputs lookup. `initialInput` is retained for persistence/replay.
  outputs: new Map<NodeId, unknown>([[DAG_INPUT, initialInput]]),
  retries: new Map(),
  initialInput,
  activeNodeIds: seedInitialActiveSet(dag),
  incomingByNode: computeIncomingByNode(dag),
  outgoingByNode: computeOutgoingByNode(dag),
  unconditionalAdj: computeUnconditionalAdj(dag),
  nodeById: new Map(dag.nodes.map((n) => [n.id, n])),
  retryConfigs: retryConfigsOf(dag),
  outputNodeId: dag.outputNodeId,
  defaultRetryLimit: dag.defaultRetryLimit,
  retryLimits: dag.retryLimits,
  humanReviewNodeIds: new Set(dag.nodes.filter(n => n.humanReview !== undefined).map(n => n.id)),
  humanReviewPrompts: new Map(
    dag.nodes.flatMap((n) =>
      n.humanReview !== undefined ? [[n.id, n.humanReview.prompt] as const] : [],
    ),
  ),
  edges: dag.edges,
  confidenceByNode: new Map(),
  priorWitnesses: new Map(),
  freshnessCompletedNodeIds: new Set(),
  freshnessExecutionEpoch: freshnessExecutionEpoch(0),
});

// compileDagToMachine — compiles a DagDef into a state-machine Machine.
// Produces a Machine<DagPhase, DagEvent, DagMachineContext> consumable by runStateMachine.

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
import { match } from "ts-pattern";
import { freshnessExecutionEpoch } from "../types/witness.js";

// ---------------------------------------------------------------------------
// stateProgress — maps DagPhase to a 0–100 progress value
// ---------------------------------------------------------------------------

const stateProgress = (phase: DagPhase): number =>
  match(phase)
    .with({ kind: "pending" }, () => 0)
    .with({ kind: "running" }, () => 10)
    .with({ kind: "retrying" }, () => 10)
    // parked halts mid-wave; a resume re-runs that wave (AD-13).
    .with({ kind: "parked" }, () => 10)
    // retrying-hook / awaiting-human / suspended are all the review phase.
    // suspended is the durably-parked human gate (ADR-0060).
    .with({ kind: "retrying-hook" }, () => 50)
    .with({ kind: "awaiting-human" }, () => 50)
    .with({ kind: "suspended" }, () => 50)
    .with({ kind: "succeeded" }, () => 100)
    .with({ kind: "failed" }, () => 100)
    .exhaustive();

// ---------------------------------------------------------------------------
// isTerminal / isFailed
// ---------------------------------------------------------------------------

const isTerminal = (phase: DagPhase): boolean =>
  phase.kind === "succeeded" || phase.kind === "failed";

// retrying-hook is not failed (it's a transient retry state)
const isFailed = (phase: DagPhase): boolean => phase.kind === "failed";

// ADR-0060: `suspended` is a durable HALT — non-terminal, non-failed. The kernel
// checkpoints it then breaks the run loop so the worker is freed while the run
// is parked at a human gate awaiting an out-of-band decision. AD-13: `parked`
// halts the same way, awaiting the caller's out-of-band remedy for the failure
// its park predicate classified.
const isHalted = (phase: DagPhase): boolean => phase.kind === "suspended" || phase.kind === "parked";

// Retry detection for trace-outcome reporting. The DAG machine signals a retry
// by transitioning *into* a retrying variant (`running → retrying` or
// `awaiting-human → retrying-hook`); the trace consumer sees `outcome: "retry"`
// on that transition. The subsequent transition back to `running` is just the
// wave re-execution and reports as `success`.
const isRetryTransition = (_prev: DagPhase, next: DagPhase): boolean =>
  next.kind === "retrying" || next.kind === "retrying-hook";

// ---------------------------------------------------------------------------
// compileDagToMachine
// ---------------------------------------------------------------------------

export interface CompiledDagMachine {
  readonly machine: Machine<DagPhase, DagEvent, DagMachineContext>;
  readonly initialContext: DagMachineContext;
  readonly initialState: DagPhase;
}

/**
 * Compile a DagDef into a Machine — eagerly sorts waves so the executor doesn't re-sort.
 * Soundness: structural validation is delegated to `defineDag`'s brand; only topological
 * failure (cycle detection) can fail here.
 */
export const compileDagToMachine = (
  dag: DagDef,
  initialInput: unknown,
): Result<CompiledDagMachine, FrameworkError> => {
  const sortResult = topoSort(dag);
  if (!sortResult.ok) return sortResult;

  const waves: readonly (readonly NodeId[])[] = sortResult.value;
  return ok({
    machine: dagMachine,
    initialContext: initialContextOf(dag, waves, initialInput),
    initialState: { kind: "pending" },
  });
};

// dagTransition operates on DagMachineContextPersisted (no closures).
// DagMachineContext structurally satisfies it. The returned context is
// DagMachineContextPersisted; spread with the live fields to reconstruct
// the full DagMachineContext.
const transition: Machine<DagPhase, DagEvent, DagMachineContext>["transition"] = (state, event, ctx) => {
  const result = dagTransition(state, event, ctx);
  return {
    state: result.state,
    context: { ...ctx, ...result.context, edges: ctx.edges },
  };
};

// DagPhase key derivation — uses discriminant fields only to avoid
// serializing large `output: unknown` payloads on every transition.
// ts-pattern `.exhaustive()` guarantees a compile error if a new
// DagPhase variant is added without handling it here.
const stateKey = (phase: DagPhase): string =>
  match(phase)
    .with({ kind: "pending" }, () => "pending")
    .with({ kind: "running" }, (p) => `running:${p.wave}`)
    .with({ kind: "retrying" }, (p) => `retrying:${p.wave}:${p.nodeId}:${p.attempt}`)
    .with({ kind: "retrying-hook" }, (p) => `retrying-hook:${p.nodeId}:${p.attempt}`)
    .with({ kind: "awaiting-human" }, (p) => `awaiting-human:${p.nodeId}:${p.wave}`)
    .with({ kind: "suspended" }, (p) => `suspended:${p.nodeId}:${p.wave}`)
    // The episode keeps a resume's re-park distinct from the previous one: the
    // runner derives each event's dedup key from the PRIOR state key, and a
    // fresh run call restarts its attempt counter, so without it two re-parks
    // would share one key and the second `node-parked` would be deduplicated.
    .with({ kind: "parked" }, (p) => `parked:${p.wave}:${p.nodeId}:${p.episode}`)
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
  // Seed the validated DAG input under the reserved `$input` key (C0). A
  // `{ from: DAG_INPUT, to: n }` edge then resolves the request via the
  // ordinary outputs-map lookup in `buildNodeInput` — no node receives the
  // input implicitly. `initialInput` is retained for persistence/replay.
  outputs: new Map<NodeId, unknown>([[DAG_INPUT, initialInput]]),
  retries: new Map(),
  initialInput,
  activeNodeIds: seedInitialActiveSet(dag),
  incomingByNode: computeIncomingByNode(dag),
  outgoingByNode: computeOutgoingByNode(dag),
  unconditionalAdj: computeUnconditionalAdj(dag),
  nodeById: new Map(dag.nodes.map((n) => [n.id, n])),
  retryConfigs: retryConfigsOf(dag),
  // Plain-data fields for the pure transition layer (no closures)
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

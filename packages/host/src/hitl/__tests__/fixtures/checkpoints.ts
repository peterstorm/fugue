/** Valid kernel checkpoints of a run with one `review` gate, one per phase. */

import { freshnessExecutionEpoch, GENESIS_TRANSITIONS, isNonRetriable, nonEmptyString } from "@fuguejs/framework";
import type {
  DagMachineContextPersisted,
  DagPhase,
  FrameworkError,
  KernelCheckpoint,
  NodeId,
  NonRetriableError,
  TransitionOrdinal,
} from "@fuguejs/framework";

export type Checkpoint = KernelCheckpoint<DagPhase, DagMachineContextPersisted>;
/** The `review` gate every fixture phase that stands at one stands at. */
export const GATE = {
  nodeId: "review" as NodeId,
  output: null,
  prompt: nonEmptyString("Approve?"),
  pendingReviews: [],
  wave: 1,
} as const;
export const VALID_CONTEXT: DagMachineContextPersisted = {
  waves: [[GATE.nodeId]],
  edges: [],
  unconditionalAdj: new Map(),
  outputNodeId: GATE.nodeId,
  retries: new Map(),
  retryConfigs: new Map(),
  defaultRetryLimit: undefined,
  retryLimits: undefined,
  humanReviewNodeIds: new Set([GATE.nodeId]),
  humanReviewPrompts: new Map([[GATE.nodeId, GATE.prompt]]),
  activeNodeIds: new Set([GATE.nodeId]),
  confidenceByNode: new Map(),
  outputs: new Map(),
  initialInput: null,
  priorWitnesses: new Map(),
  freshnessCompletedNodeIds: new Set(),
  freshnessExecutionEpoch: freshnessExecutionEpoch(0),
};
const refused: FrameworkError = {
  kind: "authority-unavailable",
  scope: "dynamics:accounts.read",
  agentClientId: "agent-park",
  cause: { kind: "reauthorization-required", reason: "refused" },
};
if (!isNonRetriable(refused)) throw new Error("a re-authorization is never retriable");
const REFUSED: NonRetriableError = refused;
/** One valid phase of every kind. */
export const VALID_PHASES: { readonly [K in DagPhase["kind"]]: Extract<DagPhase, { readonly kind: K }> } = {
  pending: { kind: "pending" },
  running: { kind: "running", wave: 0 },
  "awaiting-human": { kind: "awaiting-human", ...GATE },
  suspended: { kind: "suspended", ...GATE },
  retrying: { kind: "retrying", wave: 0, nodeId: GATE.nodeId, attempt: 1, nextDelayMs: 10 },
  "retrying-hook": { kind: "retrying-hook", ...GATE, attempt: 1, nextDelayMs: 10 },
  parked: {
    kind: "parked",
    wave: 0,
    nodeId: GATE.nodeId,
    error: REFUSED,
  },
  succeeded: { kind: "succeeded", output: null },
  failed: { kind: "failed", error: { kind: "aborted", reason: "test" } },
};
/** A valid checkpoint in the given phase. */
export const checkpointAt = (kind: DagPhase["kind"], transitions: TransitionOrdinal = GENESIS_TRANSITIONS): Checkpoint => ({
  state: { ...VALID_PHASES[kind] } as DagPhase,
  context: VALID_CONTEXT,
  transitions,
});

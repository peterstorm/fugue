// defineDag — the only sanctioned path from authored input to a branded
// runtime DagDef. Called at module load, it validates structural soundness and
// throws DagDefinitionError, so an unsound DAG fails at boot, not on the first
// request. The record shape gives literal-typed edges at edit time; the array
// shape (`defineDagFromArray`) is for tests and dynamic constructions.

import type {
  DagDef,
  DagDefInput,
  EdgeDefRawInput,
} from "../types/dag.js";
import type { NodesRecord, DagNodeDef } from "../types/dag.js";
import type { Capability } from "../types/node.js";
import type { EvalJudgeNodeDef } from "../nodes/eval-judge.js";
import type { FrameworkError } from "../types/errors.js";
import { formatFrameworkError } from "../types/errors.js";
import type { NodeId } from "../types/ids.js";
import { err } from "../types/result.js";
import { validateDagShape } from "./validate-dag.js";

export class DagDefinitionError extends Error {
  readonly dagId: string;
  readonly detail: FrameworkError;

  constructor(dagId: string, detail: FrameworkError) {
    super(`[defineDag] DAG '${dagId}' is unsound: ${formatFrameworkError(detail)}`);
    this.name = "DagDefinitionError";
    this.dagId = dagId;
    this.detail = detail;
  }
}

/** Both entry points throw the same authoring error: a malformed DAG has no valid runtime. */
const orThrow = (id: string, result: ReturnType<typeof validateDagShape>): DagDef => {
  if (!result.ok) throw new DagDefinitionError(id, result.error);
  return result.value;
};

/**
 * Validate a DAG and return a branded `DagDef`; throws `DagDefinitionError`.
 * `<const Nodes>` constrains edge endpoints and `outputNodeId` to known ids.
 */
export const defineDag = <const Nodes extends NodesRecord>(
  input: DagDefInput<Nodes>,
): DagDef => orThrow(input.id, validateDagShape(input as DagDefInput));

/**
 * First node id carrying two different definitions. Re-listing the same node
 * is legitimate (`defineRouter` shares targets across cases).
 */
const firstCollidingNodeId = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches the array-shape variance leak
  nodes: readonly DagNodeDef<any, any, any, readonly Capability[]>[],
): NodeId | undefined => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- see above
  const seen = new Map<NodeId, DagNodeDef<any, any, any, readonly Capability[]>>();
  for (const node of nodes) {
    const existing = seen.get(node.id);
    if (existing !== undefined && existing !== node) return node.id;
    seen.set(node.id, node);
  }
  return undefined;
};

/** Array-shaped `defineDag` for tests and dynamic constructions; edges stay `string`-typed. */
export const defineDagFromArray = (input: {
  readonly id: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- variance leak intentional
  readonly nodes: readonly DagNodeDef<any, any, any, readonly Capability[]>[];
  readonly edges: readonly EdgeDefRawInput[];
  readonly outputNodeId?: string | undefined;
  readonly evalJudges?: readonly EvalJudgeNodeDef[] | undefined;
  readonly retryLimits?: Readonly<Record<string, number>> | undefined;
  readonly defaultRetryLimit?: number | undefined;
  /** Authoring metadata for routers whose cases cover every classifier enum value. */
  readonly exhaustiveRouters?: Readonly<Record<string, readonly string[]>> | undefined;
  /** Stamped by shape helpers (defineLinearDag, …); absent for raw array use. */
  readonly provenance?: DagDef["provenance"];
}): DagDef => {
  // `Object.fromEntries` would silently keep only the last colliding definition.
  const collidingId = firstCollidingNodeId(input.nodes);
  if (collidingId !== undefined) {
    return orThrow(input.id, err({
      kind: "validation",
      nodeId: collidingId,
      message:
        `DAG '${input.id}' declares two different nodes under id '${collidingId}'; ` +
        "node ids must identify one definition",
    }));
  }

  const nodesRecord: NodesRecord = Object.fromEntries(
    input.nodes.map((n) => [n.id, n]),
  );
  const result = validateDagShape({
    id: input.id,
    nodes: nodesRecord,
    edges: input.edges,
    outputNodeId: input.outputNodeId,
    evalJudges: input.evalJudges,
    retryLimits: input.retryLimits,
    defaultRetryLimit: input.defaultRetryLimit,
    ...(input.exhaustiveRouters !== undefined ? { exhaustiveRouters: input.exhaustiveRouters } : {}),
  }, input.provenance);
  return orThrow(input.id, result);
};

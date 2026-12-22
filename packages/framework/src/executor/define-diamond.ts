// defineDiamond — the canonical fan-out + fan-in shape:
//
//             ┌─→ branch[0] ─┐
//   source ──┤   ...          ├─→ join
//             └─→ branch[N-1] ┘
//
// `defineFanOut` with a required join, which is always the output.

import type { DagDef } from "../types/dag.js";
import type { EvalJudgeNodeDef } from "../nodes/eval-judge.js";
import { defineFanOut, type NonEmptyNodeList } from "./define-fan-out.js";

export interface DiamondDagConfig {
  readonly id: string;
  readonly source: DagDef["nodes"][number];
  readonly branches: NonEmptyNodeList;
  readonly join: DagDef["nodes"][number];
  readonly evalJudges?: readonly EvalJudgeNodeDef[];
  readonly defaultRetryLimit?: number;
  readonly retryLimits?: Readonly<Record<string, number>>;
}

/**
 * Define a diamond DAG: one source, N parallel branches, all converging on a
 * required join node.
 *
 * ```ts
 * const dag = defineDiamond({
 *   id: "enrich",
 *   source: triggerNode,
 *   branches: [enrichA, enrichB],
 *   join: mergeNode,
 * });
 * ```
 *
 * The join node receives a fan-in input keyed by each branch's id; design
 * `join.inputSchema` to accept `{ [branchId]: branchOutput }`. With a single
 * branch it receives that branch's bare output instead.
 */
export const defineDiamond = (config: DiamondDagConfig): DagDef =>
  defineFanOut(
    {
      id: config.id,
      source: config.source,
      branches: config.branches,
      join: config.join,
      evalJudges: config.evalJudges,
      defaultRetryLimit: config.defaultRetryLimit,
      retryLimits: config.retryLimits,
    },
    "diamond",
  );

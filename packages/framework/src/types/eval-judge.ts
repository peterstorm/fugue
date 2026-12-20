// Eval-judge types used by `DagDef.evalJudges`.

import type { NodeId } from "./ids.js";
import type { NodeContext } from "./node.js";

/** A rubric from the prompt registry by id, or inline text. */
export type EvalJudgeRubric =
  | { readonly source: "template"; readonly templateId: string }
  | { readonly source: "inline"; readonly text: string };

// `skipped-llm-failure` (the LLM call failed) and `crash` (the orchestrator
// threw) are both fail-closed: `judgePassed` returns false.
interface EvalJudgeResultBase {
  readonly criteriaScores: Readonly<Record<string, number>>;
  readonly failedCriteria: readonly string[];
  readonly reason: string;
}

export type EvalJudgeResult =
  | (EvalJudgeResultBase & { readonly outcome: "passed"; readonly score: number })
  | (EvalJudgeResultBase & { readonly outcome: "failed"; readonly score: number })
  | (EvalJudgeResultBase & { readonly outcome: "skipped-llm-failure"; readonly score: null })
  | (EvalJudgeResultBase & {
      readonly outcome: "crash";
      readonly score: null;
      readonly crashMessage: string;
    });

/** True only when the evaluator completed and passed. */
export const judgePassed = (r: EvalJudgeResult): boolean =>
  r.outcome === "passed";

/** True when the judge orchestrator caught an exception. */
export const judgeCrashed = (r: EvalJudgeResult): boolean => r.outcome === "crash";

/** Configuration for creating an eval-judge node. */
export interface EvalJudgeNodeConfig {
  readonly id: string;
  readonly criteria: readonly string[];
  /** Score threshold in the inclusive range [0, 1]. Parsed by `createEvalJudgeNode`; default 0.8. */
  readonly threshold?: number;
  /** Omit for a default rubric generated from `criteria`. */
  readonly rubric?: EvalJudgeRubric;
  /** Model to use for the judge call. If not set, uses whatever ctx.judgeLlm is configured with. */
  readonly model?: string;
}

/** Definition of an eval-judge node (stored on DagDef.evalJudges). */
export interface EvalJudgeNodeDef {
  readonly id: NodeId;
  readonly kind: "eval-judge";
  readonly config: EvalJudgeNodeConfig;
  /** Judge the DAG's input and output; never throws. */

  readonly run: (dagInput: unknown, dagOutput: unknown, ctx: NodeContext) => Promise<EvalJudgeResult>;
}

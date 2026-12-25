/**
 * Prompt assembly for eval-judge nodes, in three layers: the framework-owned
 * system frame, the user-owned rubric, and the runtime input/output instance.
 */

export const JUDGE_SYSTEM_FRAME = `You are a quality evaluation judge. You will receive an input that was given to a system, and the output it produced. Evaluate the output against the provided rubric criteria.

You MUST respond with valid JSON matching this exact schema:
{
  "score": <float 0.0 to 1.0, average of all criteria scores>,
  "criteria_scores": [{ "name": "<criterion_name>", "score": <float 0.0 to 1.0> }, ...],
  "failed_criteria": ["<criterion_name>", ...],
  "reason": "<1-2 sentence explanation of the overall evaluation>"
}

Scoring rules:
- Score each criterion independently from 0.0 (completely fails) to 1.0 (perfectly meets criterion)
- The overall "score" is the average of all criteria scores
- A criterion is "failed" if its score is below the threshold (provided in the rubric)
- Be strict and objective. Do not give high scores for vague or partial compliance.`;

import type { EvalJudgeRubric } from "../types/eval-judge.js";

/** The rubric used when the judge config supplies none. */
export const generateDefaultRubric = (criteria: readonly string[], threshold: number): string => {
  const lines = criteria.map(
    (c) => `- ${c}: Scores 1.0 if fully met, 0.0 if entirely absent. Fails below ${threshold}.`,
  );
  return `Evaluate against these criteria (threshold: ${threshold}):\n${lines.join("\n")}`;
};

/**
 * Resolve the rubric: a template (falling back to the default when `ctx.prompts`
 * is absent or the id unknown), inline text, or the default from `criteria`.
 */
export const resolveRubric = (
  opts: {
    readonly criteria: readonly string[];
    readonly threshold: number;
    readonly rubric?: EvalJudgeRubric | undefined;
  },
  promptsGet: ((name: string) => string | null) | null,
): string => {
  const r = opts.rubric;
  if (r?.source === "template" && promptsGet) {
    const template = promptsGet(r.templateId);
    if (template) return template;
  }
  if (r?.source === "inline") return r.text;
  return generateDefaultRubric(opts.criteria, opts.threshold);
};

export const assembleJudgeUserMessage = (rubric: string, input: unknown, output: unknown): string => {
  const inputStr = typeof input === "string" ? input : JSON.stringify(input, null, 2);
  const outputStr = typeof output === "string" ? output : JSON.stringify(output, null, 2);

  return `## Rubric

${rubric}

## Input (provided to the system)

${inputStr}

## Output (produced by the system)

${outputStr}`;
};

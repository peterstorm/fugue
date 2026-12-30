/**
 * The per-run LLM budget as an operator declares it (optional axes, decimal dollars, a legacy
 * `llmBudgetTokens` scalar), and its translation into the framework's `Ceilings` (non-empty,
 * one limit per axis, integer micro-USD).
 *
 * The declaration shape lives in this one module because four layers of the registration chain
 * carry it; hand-copied declarations are how a new axis reaches only some of them.
 */

import { z } from "zod";
import type { Ceiling, Ceilings } from "@fuguejs/framework";
import { ceilings, usdToMicros } from "@fuguejs/framework";

/**
 * Per-run LLM budget on any combination of axes (FR-B-001); a run is refused when any declared
 * axis is reached. Only `usd` tracks money under prompt caching (a cache read bills at the
 * model's cached rate, a write at 1.25-2.0x); `calls` cheaply catches a tool loop stuck retrying.
 */
export interface LlmBudgetConfig {
  readonly tokens?: number | undefined;
  /** Whole US dollars as a decimal (e.g. `2.50`); stored internally as integer micro-USD. */
  readonly usd?: number | undefined;
  readonly calls?: number | undefined;
}

/**
 * An empty block is rejected rather than read as "no budget": `llmBudget: {}` expresses intent
 * to limit something. Omitting the key is how "no budget" is spelled.
 */
export const LlmBudgetConfigSchema = z
  .object({
    tokens: z.number().int().positive().optional(),
    usd: z.number().positive().optional(),
    calls: z.number().int().positive().optional(),
  })
  .refine((b) => b.tokens !== undefined || b.usd !== undefined || b.calls !== undefined, {
    message: "llmBudget must declare at least one of tokens, usd, calls",
  });

/**
 * The two config surfaces a run's ceilings can be declared on. Every registration layer
 * extends this interface and both Zod schemas merge `LlmBudgetDeclarationSchema`, so a new
 * axis is a compile error at any layer not updated.
 */
export interface LlmBudgetDeclaration {
  /** Legacy scalar (FR-101), sugar for `llmBudget: { tokens: N }`; same enforcement path. */
  readonly llmBudgetTokens?: number | undefined;
  readonly llmBudget?: LlmBudgetConfig | undefined;
}

/**
 * The ceilings the meter enforces, or `undefined` when nothing is declared (FR-106). Both
 * token declarations together take the tighter: `ceilings` collapses duplicate axes to their
 * minimum, the same rule that stops a caller ceiling relaxing a DAG's (FR-B-009).
 */
export const ceilingsOf = (declared: LlmBudgetDeclaration): Ceilings | undefined => {
  const axes: Ceiling[] = [];
  if (declared.llmBudgetTokens !== undefined) {
    axes.push({ kind: "tokens", limit: declared.llmBudgetTokens });
  }
  const budget = declared.llmBudget;
  if (budget?.tokens !== undefined) axes.push({ kind: "tokens", limit: budget.tokens });
  if (budget?.calls !== undefined) axes.push({ kind: "calls", limit: budget.calls });
  if (budget?.usd !== undefined) axes.push({ kind: "usd", limit: usdToMicros(budget.usd) });
  return ceilings(axes);
};

/**
 * Carry a budget declaration from one config layer to the next. Absence stays absence, never
 * an explicit `undefined` key; shared by the chain's three merge points.
 */
export const carryLlmBudget = (source: LlmBudgetDeclaration): LlmBudgetDeclaration => ({
  ...(source.llmBudgetTokens !== undefined ? { llmBudgetTokens: source.llmBudgetTokens } : {}),
  ...(source.llmBudget !== undefined ? { llmBudget: source.llmBudget } : {}),
});

/** Merged into `FugueYamlSchema` and `DagRegistrationSchema` so the wire shape cannot drift. */
export const LlmBudgetDeclarationSchema = z.object({
  llmBudgetTokens: z.number().int().positive().optional(),
  llmBudget: LlmBudgetConfigSchema.optional(),
});

import type { ResolvedLlmBehaviour } from "../types/llm-behaviour.js";

/** A resolved behaviour for pipeline tests; override only what the test is about. */
export const testLlmBehaviour = (overrides: Partial<ResolvedLlmBehaviour> = {}): ResolvedLlmBehaviour => ({
  model: "gpt-4o",
  prompt: "f0f0",
  thinking: "off",
  outputContract: "c0c0",
  tools: "none",
  toolChoice: "default",
  maxIterations: "default",
  ...overrides,
});

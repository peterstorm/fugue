import type { z } from "zod";
import { schemaContractHash } from "../llm/schema-identity.js";
import { stableHash } from "../shared/hash.js";
import type { FieldCoverage, LlmBehaviour } from "../types/llm-behaviour.js";
import type { SendWithToolsRequest, ToolDef } from "../types/llm.js";

interface LlmBehaviourInput<Prompt extends string | null> {
  readonly model: string;
  readonly outputSchema: z.ZodType;
  /** Hash of the prompt sources, or `null` when they could not be resolved. */
  readonly prompt: Prompt;
  readonly thinking: { readonly budgetTokens: number } | undefined;
  readonly toolLoop?: {
    readonly tools: readonly ToolDef<unknown, unknown>[];
    readonly toolChoice: SendWithToolsRequest<unknown>["toolChoice"];
    readonly maxIterations: number | undefined;
  };
}

/** Every field of a tool is tracked or excluded with a reason; a new one fails to compile here. */
export const TOOL_FIELD_COVERAGE = {
  name: { tracked: "tools" },
  description: { tracked: "tools" },
  inputSchema: { tracked: "tools" },
  outputSchema: { tracked: "tools" },
  run: { excluded: "code has no stable identity" },
} as const satisfies Record<keyof ToolDef<unknown, unknown>, FieldCoverage<keyof LlmBehaviour>>;

/** Tool order does not change what the model may call, so it does not count. */
const toolsHash = (tools: readonly ToolDef<unknown, unknown>[]): string =>
  stableHash(Object.fromEntries(tools.map(({ name, description, inputSchema, outputSchema }) =>
    [name, { description, input: schemaContractHash(inputSchema), output: schemaContractHash(outputSchema) }])));

/** The one derivation of a call's behaviour, shared by a node's run and its manifest entry. */
export const llmBehaviour = <Prompt extends string | null>(
  { model, outputSchema, prompt, thinking, toolLoop }: LlmBehaviourInput<Prompt>,
): LlmBehaviour & { readonly prompt: Prompt } => ({
  model,
  prompt,
  thinking: thinking === undefined ? "off" : `budget:${thinking.budgetTokens}`,
  outputContract: schemaContractHash(outputSchema),
  tools: toolLoop === undefined ? "none" : toolsHash(toolLoop.tools),
  toolChoice: toolLoop?.toolChoice === undefined ? "default" : stableHash(toolLoop.toolChoice),
  maxIterations: toolLoop?.maxIterations ?? "default",
});

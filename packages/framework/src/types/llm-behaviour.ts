/**
 * Everything an LLM node sends that can change its answer, as plain data. The
 * Response Cache key, the behaviour manifest and the span's `ai.prompt_hash`
 * all read this one value.
 */
export interface LlmBehaviour {
  readonly model: string;
  /** Hash of the prompt sources; `null` when a registry prompt could not be resolved. */
  readonly prompt: string | null;
  readonly thinking: "off" | `budget:${number}`;
  /** Hash of the output JSON Schema as the provider sees it, descriptions included. */
  readonly outputContract: string;
  /** Hash of every tool's name, description and schemas; `none` outside a tool loop. */
  readonly tools: string;
  readonly toolChoice: string;
  readonly maxIterations: number | "default";
}

/** The behaviour of a call that is about to run: its prompt is known. */
export type ResolvedLlmBehaviour = LlmBehaviour & { readonly prompt: string };

/**
 * How one authored field reaches the manifest: the manifest field that carries
 * it, or the reason a change to it is not tracked.
 */
export type FieldCoverage<Field extends string> =
  | { readonly tracked: Field }
  | { readonly excluded: string };

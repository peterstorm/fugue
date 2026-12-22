/**
 * The settings of an LLM call that can change its answer, as plain data: all
 * but the per-run input and the user message built from it. The
 * Response Cache key, the behaviour manifest and the span's `ai.prompt_hash`
 * all read this one value.
 */
export interface LlmBehaviour {
  readonly model: string;
  /** Hash of the prompt sources; `null` when a registry prompt could not be resolved. */
  readonly prompt: string | null;
  /** `off`, or `budget:<tokens>`. */
  readonly thinking: string;
  /** `schemaContractHash` of the output schema: its Zod definition, descriptions included. */
  readonly outputContract: string;
  /** Hash of every tool's name, description and schemas; `none` outside a tool loop. */
  readonly tools: string;
  readonly toolChoice: string;
  /** The authored limit as text, since JSON has no `Infinity`; `default` when omitted. */
  readonly maxIterations: string;
}

/** Everything about a call but its prompt, which may need a registry. */
export type LlmSettings = Omit<LlmBehaviour, "prompt">;

/** The behaviour of a call that is about to run: its prompt is known. */
export type ResolvedLlmBehaviour = LlmBehaviour & { readonly prompt: string };

/**
 * How one authored field reaches the manifest: the manifest field that carries
 * it, or the reason a change to it is not tracked.
 */
export type FieldCoverage<Field extends string> =
  | { readonly tracked: Field }
  | { readonly excluded: string };

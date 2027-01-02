// The prompt fallback for providers or schemas that cannot be held to the
// answer by a wire output format. Shared by Anthropic and OpenAI so the
// wording does not drift between clients.

/** Append a JSON-Schema instruction to the system prompt so free-form text replies can be parsed. */
export const appendSchemaInstruction = (system: string, jsonSchema: Record<string, unknown>): string =>
  `${system}\n\nWhen you have the final answer, respond with ONLY a JSON object matching this schema (no prose, no code fences):\n${JSON.stringify(jsonSchema)}`;

# ADR 0141: Claude is held to the schema by the output format, not by a forced tool

## Status
Accepted (2026-12-30). Amends [0012](0012-tool-call-surface.md). Amended 2027-01-02 (#235): OpenAI strict mode gets the same normalizer and prompt fallback, and Anthropic's tool loop also offers the output format.

## Context

`AnthropicLlmClient.sendStructured` asked for its answer as the input of one hidden tool, and forced the model to call it. Every Claude model from Opus 5.5, Sonnet 5.5 and Fable 5.1 on refuses a forced tool with a 400, whatever else is in the request. So no node made by `createLlmNode`, no LLM judge and no `fugue compose` could move to a current model.

A forced tool also held the model to nothing: its input could miss a field or name a value outside an enum, and only Zod noticed, after the tokens were spent.

The Messages API has an output format (`output_config.format`) that every supported model takes. The model is then constrained to a JSON Schema while it writes. It accepts a part of JSON Schema and answers the rest with a 400: no records, no recursion, no `oneOf`, no numeric ranges.

## Options Considered

1. **Offer the tool without forcing it.** Every model accepts it, but the model may answer in prose.
2. **State the schema in the prompt only**, as the tool loop does for its final answer. It works for every schema and constrains nothing.
3. **Use the output format, and refuse a schema that it cannot express.** `z.record`, `z.date` and `z.unknown` work today, so nodes that run now would stop.
4. **Use the output format, and state the schema in the prompt where it cannot be used.**

## Decision

Option 4, for `sendStructured`.

- **The schema is rendered from its input side.** That is what the model writes and Zod reads. The output side of a string-to-boolean codec is a boolean, and a model held to it would fail on every attempt. The tool loop's prompt and the inputs of its tools are rendered the same way. For a schema that converts nothing, the text is unchanged.
- **A pure function translates the rendered schema** or finds that it cannot be expressed. The translation never rules out a value that the rendered schema accepts. `oneOf` becomes `anyOf`. A limit that the API does not enforce, such as a range or a pattern, becomes a note in the field's description. Zod checks every answer as before.
- **One part that cannot be expressed puts the whole schema in the prompt**: an untyped value (`z.unknown`, `z.date`), a record or an object with open keys, a tuple, a reference (a recursive or a named schema). Leaving a hole in an enforced schema is worse than not enforcing it: the API answers an open record with `{}`, and Zod accepts that.
- **When the API refuses the format, the request is sent once more with the schema in the prompt**, and `llm.output-format-refused` is logged as a warning. Only the API knows whether a schema is too complex, and the limits differ per model. A refused request is not billed. The limits are therefore not copied into Fugue.
- **The stop reason is read before the content.** `schema_enforcement_failed`, which newer models give when they could not finish within the schema, is retriable; none of the response is used, and none of its tool calls run. A full context window is a truncated answer, and not retriable, like `max_tokens`.
- **The tool loop keeps its wire format.** It never forced its final answer. `toolChoice: "any"` is still passed on, and current models refuse it; `auto` works everywhere.
- **`fugue compose` sends no temperature**, which the same models refuse.

We did not use the SDK's own translation. It moves an enum into the description, where nothing enforces it, sends a record as an object without keys, and throws on an untyped value.

## Consequences

- LLM nodes, judges and `fugue compose` can use any Claude model that is served today. The older ones keep working.
- `rawText` is the text the model wrote, not a rendering of a tool's input.
- An `AnthropicSdkLike` test double has to answer `sendStructured` with a text block. A tool call is reported as a failed answer.
- Models up to 5.5 can change the capitals of an enum value with several words. Zod refuses it and the node is retried. Values in lower case avoid it.
- A new schema is compiled by the API on first use, which adds latency to that request.
- A schema over a limit costs one refused round trip on every call until its author simplifies it. The warning names the node.
- Verified against Anthropic's documentation and with a stubbed API, not with a live model.

## Amendment — OpenAI strict mode and the tool loop take the same path (2027-01-02, #235)

**Status:** Accepted. Extends the decision to OpenAI's Responses API and to both clients' tool loops.

- **OpenAI strict mode is normalized instead of sent raw.** `openaiStrictSchema` translates the written schema: every object property is in `required`, an optional property becomes nullable (`type: [T, "null"]`), and keywords strict mode does not enforce (ranges, patterns, lengths) move into the field's `description`. A schema that cannot be expressed — a record, a tuple, an untyped value, a reference — returns `undefined` and the client writes the schema into the prompt via `appendSchemaInstruction` instead, exactly as Anthropic does. `omitOptionalNulls` removes the `null` the model wrote at an optional position before Zod validates it.
- **A 400 refusal of `text.format` is retried once with the schema in the prompt**, logging `llm.output-format-refused`; an unrelated 400 is not retried. The tool loop has the same fallback, per turn.
- **Both clients offer `output_config.format` / `text.format` in `sendWithTools`**, falling back to the prompt schema when the schema is not expressible or the API refuses it. The final answer is still parsed by `parseFinalAnswer`.
- **The `thinking` config is honored**: Anthropic sends the enabled thinking budget, raises `max_tokens` above it, preserves thinking blocks across tool turns, and refuses `temperature` with thinking as a pre-flight `validation` error; OpenAI maps it to `reasoning.effort: "high"` and validates the budget the same way.

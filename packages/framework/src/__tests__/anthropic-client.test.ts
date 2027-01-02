import { describe, it, expect } from "bun:test";
import { tokensOnly } from "../types/token-usage.js";
import type { RunId, NodeId, DagId } from "../types/ids.js";
import { z } from "zod";
import { APIUserAbortError } from "@anthropic-ai/sdk";
import type Anthropic from "@anthropic-ai/sdk";
import { AnthropicLlmClient } from "../llm/anthropic-client.js";
import { N } from "./_id-helpers.js";
import { __resetFrameworkLogger, setFrameworkLogger } from "../logger.js";

// ---------------------------------------------------------------------------
// Anthropic SDK stub
// ---------------------------------------------------------------------------

type CreateFn = (params: Anthropic.MessageCreateParams, opts?: { signal?: AbortSignal }) => Promise<Anthropic.Message>;

const makeStub = (create: CreateFn) =>
  ({ messages: { create } }) as unknown as Anthropic;

const baseUsage = (input = 100, output = 50) =>
  ({
    input_tokens: input,
    output_tokens: output,
    cache_creation_input_tokens: null,
    cache_read_input_tokens: null,
    server_tool_use: null,
    service_tier: null,
  }) as unknown as Anthropic.Message["usage"];

const makeTextResponse = (text: string, usage = baseUsage()): Anthropic.Message =>
  ({
    id: "msg_text",
    type: "message",
    role: "assistant",
    model: "claude-test",
    stop_reason: "end_turn",
    stop_sequence: null,
    content: [{ type: "text", text, citations: null } as Anthropic.TextBlock],
    usage,
    container: null,
    context_management: null,
  }) as unknown as Anthropic.Message;

/** The answer to a single-shot call. */
const makeAnswer = (answer: unknown, inputTokens = 100, outputTokens = 50): Anthropic.Message =>
  makeTextResponse(JSON.stringify(answer), baseUsage(inputTokens, outputTokens));

const makeToolUseInWithToolsResponse = (
  toolName: string,
  toolInput: Record<string, unknown>,
): Anthropic.Message =>
  ({
    id: "msg_with_tool",
    type: "message",
    role: "assistant",
    model: "claude-test",
    stop_reason: "tool_use",
    stop_sequence: null,
    content: [
      {
        type: "tool_use",
        id: "tu1",
        name: toolName,
        input: toolInput,
      } as Anthropic.ToolUseBlock,
    ],
    usage: baseUsage(20, 10),
    container: null,
    context_management: null,
  }) as unknown as Anthropic.Message;

const Schema = z.object({ greeting: z.string() });
type SchemaType = z.infer<typeof Schema>;

// ---------------------------------------------------------------------------
// sendStructured
// ---------------------------------------------------------------------------

/**
 * The base `sendStructured` request. Only `nodeId` genuinely varies across the
 * ~14 call sites in this file; spreading and overriding makes each test say
 * what it actually changes instead of restating the whole envelope.
 */
const structuredRequest = (node: string) => ({
  system: "s",
  user: "u",
  model: "claude-test",
  schema: Schema,
  nodeId: node as NodeId,
});

describe("AnthropicLlmClient.sendStructured", () => {
  it("parses the text answer against the Zod schema and returns ok with token usage", async () => {
    const client = new AnthropicLlmClient(
      makeStub(async () => makeAnswer({ greeting: "hi" }, 12, 7)),
    );

    const result = await client.sendStructured<SchemaType>({ ...structuredRequest("test-node"), system: "system", user: "user" });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.output).toEqual({ greeting: "hi" });
      expect(result.value.tokensIn).toBe(12);
      expect(result.value.tokensOut).toBe(7);
      expect(result.value.rawText).toBe(JSON.stringify({ greeting: "hi" }));
    }
  });

  it("threads req.temperature into MessageCreateParams, and omits it when absent", async () => {
    const seen: (Anthropic.MessageCreateParams & { readonly temperature?: number })[] = [];
    const client = new AnthropicLlmClient(
      makeStub(async (params) => {
        seen.push(params);
        return makeAnswer({ greeting: "hi" });
      }),
    );

    const base = structuredRequest("test-node");
    // A pinned temperature reaches the wire…
    await client.sendStructured<SchemaType>({ ...base, temperature: 0 });
    expect(seen[0]?.temperature).toBe(0);
    // …and an absent temperature stays ABSENT (provider default) — never a
    // fabricated value.
    await client.sendStructured<SchemaType>(base);
    expect("temperature" in (seen[1] ?? {})).toBe(false);
  });

  /** Send the base request to a client that answers with `response`, and return the crash. */
  const crashOf = async (response: Anthropic.Message, node = "my-node") => {
    const client = new AnthropicLlmClient(makeStub(async () => response));
    const result = await client.sendStructured<SchemaType>(structuredRequest(node));
    if (result.ok || result.error.kind !== "node-crash") throw new Error(`expected a node-crash, got ${JSON.stringify(result)}`);
    return result.error;
  };

  it("no text block → RETRIABLE node-crash naming the stop_reason + snapshotting the body", async () => {
    // The body marker pins the snapshot, not just the stop_reason.
    const crash = await crashOf({
      ...makeTextResponse(""),
      content: [{ type: "thinking", thinking: "BODY_MARKER_9f3a", signature: "s" }],
      stop_reason: "pause_turn",
    } as unknown as Anthropic.Message);
    expect(crash).toMatchObject({ nodeId: N("my-node"), retriability: "retriable", usage: tokensOnly(100, 50) });
    expect(crash.message).toContain("stop_reason: pause_turn");
    expect(crash.message).toContain("BODY_MARKER_9f3a");
  });

  it("a tool call instead of text → RETRIABLE node-crash that says so", async () => {
    const crash = await crashOf(makeToolUseInWithToolsResponse("structured_output", { greeting: "hi" }));
    expect(crash).toMatchObject({ retriability: "retriable", usage: tokensOnly(20, 10) });
    expect(crash.message).toContain("a tool call instead of a text answer (stop_reason: tool_use)");
  });

  it("text that is not JSON → llm-output-invalid quoting it", async () => {
    const client = new AnthropicLlmClient(makeStub(async () => makeTextResponse("Sure! Here you go")));
    const result = await client.sendStructured<SchemaType>(structuredRequest("not-json"));
    expect(result).toMatchObject({
      ok: false,
      error: { kind: "llm-output-invalid", nodeId: N("not-json"), usage: tokensOnly(100, 50) },
    });
    if (!result.ok && result.error.kind === "llm-output-invalid") {
      expect(result.error.message).toContain("Sure! Here you go");
    }
  });

  it.each([
    // The identical request hits the identical cap.
    ["max_tokens", "non-retriable"],
    ["model_context_window_exceeded", "non-retriable"],
    ["refusal", "non-retriable"],
    // Resending can succeed.
    ["schema_enforcement_failed", "retriable"],
  ] as const)("stop_reason %s → %s, even when the text is a valid answer", async (stopReason, retriability) => {
    const crash = await crashOf({ ...makeAnswer({ greeting: "hi" }), stop_reason: stopReason } as Anthropic.Message);
    expect(crash).toMatchObject({ retriability, usage: tokensOnly(100, 50) });
    expect(crash.message).toContain(`stop_reason: ${stopReason}`);
  });

  it("a schema whose own code throws → node-crash that keeps the usage", async () => {
    const client = new AnthropicLlmClient(makeStub(async () => makeAnswer({ greeting: "hi" })));
    const schema = Schema.transform((): SchemaType => {
      throw new Error("author bug");
    });
    const result = await client.sendStructured<SchemaType>({ ...structuredRequest("throws"), schema });
    expect(result).toMatchObject({ ok: false, error: { kind: "node-crash", nodeId: N("throws"), usage: tokensOnly(100, 50) } });
    expect(result.ok ? "" : JSON.stringify(result.error)).toContain("author bug");
    expect(!result.ok && result.error.kind === "node-crash" && result.error.stack).toContain("anthropic-client.test.ts");
  });

  it("reads the last text block, and reports thinking only when it has text", async () => {
    const answerAfter = (thinking: string) =>
      ({
        ...makeTextResponse(""),
        content: [
          { type: "thinking", thinking, signature: "s" },
          { type: "text", text: "Let me see.", citations: null },
          { type: "text", text: '{"greeting":"last"}', citations: null },
        ],
      }) as unknown as Anthropic.Message;
    for (const [thinking, reported] of [["because", "because"], ["", undefined]] as const) {
      const client = new AnthropicLlmClient(makeStub(async () => answerAfter(thinking)));
      const result = await client.sendStructured<SchemaType>(structuredRequest("blocks"));
      expect(result).toMatchObject({ ok: true, value: { output: { greeting: "last" } } });
      expect(result.ok && result.value.thinking).toBe(reported);
    }
  });

  it("out-of-range/non-finite temperature → typed validation error before any request is sent", async () => {
    let calls = 0;
    const client = new AnthropicLlmClient(
      makeStub(async () => {
        calls++;
        return makeAnswer({ greeting: "hi" });
      }),
    );
    for (const temperature of [Number.NaN, Number.POSITIVE_INFINITY, -0.1, 1.5]) {
      const result = await client.sendStructured<SchemaType>({ ...structuredRequest("temp-node"), temperature });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("validation");
        if (result.error.kind === "validation") {
          expect(result.error.nodeId).toBe(N("temp-node"));
          expect(result.error.message).toMatch(/temperature/);
        }
      }
    }
    // The boundary values of the documented [0, 1] range are legal.
    for (const temperature of [0, 1]) {
      const result = await client.sendStructured<SchemaType>({ ...structuredRequest("temp-node"), temperature });
      expect(result.ok).toBe(true);
    }
    // None of the rejected requests reached the wire.
    expect(calls).toBe(2);
  });

  it("a throwing schema construction stays inside the Result boundary as a typed validation error", async () => {
    // zodToJsonSchema over a non-schema throws — the pre-flight wrap must
    // convert that into a typed validation error, never an escaped exception,
    // and nothing may reach the wire (mirrors the sendWithTools pin below).
    let calls = 0;
    const client = new AnthropicLlmClient(
      makeStub(async () => {
        calls++;
        return makeAnswer({ greeting: "hi" });
      }),
    );
    const result = await client.sendStructured<SchemaType>({ ...structuredRequest("bad-schema"), schema: {} as unknown as z.ZodType<SchemaType> });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("validation");
      if (result.error.kind === "validation") {
        expect(result.error.nodeId).toBe(N("bad-schema"));
        expect(result.error.message).toMatch(/Schema construction failed/);
      }
    }
    expect(calls).toBe(0);
  });

  it("schema validation failure → llm-output-invalid with nodeId, carrying the turn's usage", async () => {
    const client = new AnthropicLlmClient(
      makeStub(async () => makeAnswer({ wrong: "shape" }, 12, 7)),
    );
    const result = await client.sendStructured<SchemaType>(structuredRequest("schema-node"));
    expect(result.ok).toBe(false);
    if (!result.ok && result.error.kind === "llm-output-invalid") {
      expect(result.error.nodeId).toBe(N("schema-node"));
      expect(result.error.message).toMatch(/Schema validation failed/);
      // Fb: the failed validation still burned tokens — the in-scope
      // response.usage rides the error (FR-001).
      expect(result.error.usage).toEqual({ ...tokensOnly(12, 7) });
    }
  });

  it("APIUserAbortError → aborted", async () => {
    const client = new AnthropicLlmClient(
      makeStub(async () => {
        throw new APIUserAbortError();
      }),
    );
    const result = await client.sendStructured<SchemaType>(structuredRequest("test-node"));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("aborted");
    }
  });

  it("AbortError → aborted", async () => {
    const client = new AnthropicLlmClient(
      makeStub(async () => {
        const e = new Error("aborted by user");
        e.name = "AbortError";
        throw e;
      }),
    );
    const result = await client.sendStructured<SchemaType>(structuredRequest("test-node"));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("aborted");
    }
  });

  it("generic error → node-crash with nodeId and stack", async () => {
    const client = new AnthropicLlmClient(
      makeStub(async () => {
        throw new Error("network down");
      }),
    );
    const result = await client.sendStructured<SchemaType>(structuredRequest("n"));
    expect(result.ok).toBe(false);
    if (!result.ok && result.error.kind === "node-crash") {
      expect(result.error.nodeId).toBe(N("n"));
      expect(result.error.message).toMatch(/network down/);
      expect(result.error.stack).toBeDefined();
    }
  });
});

describe("AnthropicLlmClient.sendStructured — how the schema is sent (ADR-0141)", () => {
  /** A client that records each request and answers the n-th with `replies[n]`. */
  const recording = (...replies: readonly (() => Anthropic.Message)[]) => {
    const sent: Anthropic.MessageCreateParams[] = [];
    const client = new AnthropicLlmClient(
      makeStub(async (params) => {
        const reply = replies[sent.length];
        sent.push(params);
        if (reply === undefined) throw new Error("more requests than replies");
        return reply();
      }),
    );
    return { client, sent };
  };
  const refuse = (status: number, message: string) => (): never => {
    throw Object.assign(new Error(message), { status });
  };
  const greet = () => makeAnswer({ greeting: "hi" });

  it("holds the answer to the schema, forces no tool, and leaves the prompt alone", async () => {
    const { client, sent } = recording(greet);
    await client.sendStructured<SchemaType>(structuredRequest("format"));
    expect(sent[0]?.output_config).toEqual({
      format: {
        type: "json_schema",
        schema: {
          type: "object",
          properties: { greeting: { type: "string" } },
          required: ["greeting"],
          additionalProperties: false,
        },
      },
    });
    expect(sent[0]?.system).toBe("s");
    expect(sent[0]).not.toHaveProperty("tools");
    expect(sent[0]).not.toHaveProperty("tool_choice");
  });

  it("writes a schema that the format cannot express into the prompt", async () => {
    const schema = z.object({ counts: z.record(z.string(), z.number()) });
    const { client, sent } = recording(() => makeAnswer({ counts: { a: 1 } }));
    const result = await client.sendStructured({ ...structuredRequest("record"), schema });
    expect(result).toMatchObject({ ok: true, value: { output: { counts: { a: 1 } } } });
    expect(sent[0]).not.toHaveProperty("output_config");
    expect(sent[0]?.system).toContain('"counts"');
  });

  it("writes the schema into the prompt, and says so, when the API refuses the format", async () => {
    const warnings: unknown[][] = [];
    setFrameworkLogger({ debug() {}, info() {}, error() {}, warn: (...args: unknown[]) => void warnings.push(args) });
    try {
      const { client, sent } = recording(refuse(400, "Schema is too complex for compilation."), greet);
      const result = await client.sendStructured<SchemaType>(structuredRequest("complex"));
      expect(result).toMatchObject({ ok: true, value: { output: { greeting: "hi" } } });
      expect(sent.map((params) => "output_config" in params)).toEqual([true, false]);
      expect(sent[1]?.system).toContain('"greeting"');
      expect(warnings).toEqual([[
        "llm.output-format-refused",
        { nodeId: N("complex"), model: "claude-test", message: "Schema is too complex for compilation." },
      ]]);
    } finally {
      __resetFrameworkLogger();
    }
  });

  it.each([
    "output_config: Extra inputs are not permitted",
    "This model does not support an output format",
    "Structured outputs are not available for this model",
  ])("takes %p for a refusal of the format", async (message) => {
    const { client, sent } = recording(refuse(400, message), greet);
    expect(await client.sendStructured<SchemaType>(structuredRequest("wording"))).toMatchObject({ ok: true });
    expect(sent.map((params) => "output_config" in params)).toEqual([true, false]);
  });

  it("asks for what the schema takes in, not for what it gives", async () => {
    const schema = z.object({ urgent: z.stringbool() });
    const { client, sent } = recording(() => makeAnswer({ urgent: "yes" }));
    const result = await client.sendStructured({ ...structuredRequest("converts"), schema });
    expect(result).toMatchObject({ ok: true, value: { output: { urgent: true } } });
    expect(sent[0]?.output_config).toMatchObject({ format: { schema: { properties: { urgent: { type: "string" } } } } });
  });

  it.each([
    ["another 400", 400, "messages: at least one message is required"],
    ["a server error that names the schema", 500, "schema service unavailable"],
    ["a rate limit that names the schema", 429, "too many schema compilations"],
  ])("does not send again after %s", async (_, status, message) => {
    const { client, sent } = recording(refuse(status, message));
    const result = await client.sendStructured<SchemaType>(structuredRequest("other"));
    expect(result).toMatchObject({ ok: false, error: { httpStatus: status } });
    expect(sent).toHaveLength(1);
  });

  it("reports the second refusal when the request without a format fails too", async () => {
    const { client, sent } = recording(refuse(400, "output_config.format: bad schema"), refuse(400, "schema again"));
    const result = await client.sendStructured<SchemaType>(structuredRequest("twice"));
    expect(result).toMatchObject({ ok: false, error: { kind: "node-crash", retriability: "non-retriable", message: "schema again" } });
    expect(sent).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// sendWithTools
// ---------------------------------------------------------------------------

// `sendWithTools` now takes the full `NodeContext` (ADR 0024). Use the
// framework's sanctioned constructor so tests can't accidentally pass a
// stub that no longer satisfies the contract.
import { makeNodeContext } from "../shared/index.js";
import { lookupTool, stubLlmClient } from "./_llm-mocks.js";
const RUNTIME = makeNodeContext({
  runId: "anthropic-test-run" as RunId,
  dagId: "anthropic-test-dag" as DagId,
  llm: stubLlmClient,
});

describe("AnthropicLlmClient.sendWithTools", () => {
  it("a throwing schema construction stays inside the Result boundary as a typed validation error", async () => {
    // zodToJsonSchema over a non-schema throws — the pre-flight wrap must
    // convert that into a typed validation error, never an escaped exception,
    // and nothing may reach the wire.
    let calls = 0;
    const client = new AnthropicLlmClient(
      makeStub(async () => {
        calls++;
        return makeTextResponse(`{"greeting":"x"}`);
      }),
    );
    const result = await client.sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "claude-test",
        tools: [],
        schema: {} as unknown as z.ZodType<SchemaType>,
        nodeId: "bad-schema" as NodeId,
      },
      RUNTIME,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("validation");
      if (result.error.kind === "validation") {
        expect(result.error.nodeId).toBe(N("bad-schema"));
        expect(result.error.message).toMatch(/Schema construction failed/);
      }
    }
    expect(calls).toBe(0);
  });

  it("pre-aborted signal returns aborted", async () => {
    const client = new AnthropicLlmClient(
      makeStub(async () => makeTextResponse(`{"greeting":"x"}`)),
    );
    const ctrl = new AbortController();
    ctrl.abort();
    const result = await client.sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "claude-test",
        tools: [],
        schema: Schema,
        nodeId: "test-node" as NodeId,
        signal: ctrl.signal,
      },
      RUNTIME,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("aborted");
    }
  });

  it("single text-only turn parses JSON and returns ok", async () => {
    const client = new AnthropicLlmClient(
      makeStub(async () => makeTextResponse(`\`\`\`json\n{"greeting":"hello"}\n\`\`\``)),
    );
    const result = await client.sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "claude-test",
        tools: [],
        schema: Schema,
        nodeId: "test-node" as NodeId,
      },
      RUNTIME,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.output).toEqual({ greeting: "hello" });
    }
  });

  it("iteration cap exhausted → node-crash retriable:false with nodeId", async () => {
    const client = new AnthropicLlmClient(
      makeStub(async () => makeToolUseInWithToolsResponse("looper", { id: "x" })),
    );
    const tool = lookupTool("looper", async () => ({ found: true }));

    const result = await client.sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "claude-test",
        tools: [tool],
        schema: Schema,
        maxIterations: 2,
        nodeId: "loop-node" as NodeId,
      },
      RUNTIME,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
      if (result.error.kind === "node-crash") {
        expect(result.error.nodeId).toBe(N("loop-node"));
        expect(result.error.retriability).toBe("non-retriable");
      }
    }
  });

  it("multi-turn: tool_use then end_turn final answer", async () => {
    let turn = 0;
    const client = new AnthropicLlmClient(
      makeStub(async () => {
        turn++;
        if (turn === 1) {
          return makeToolUseInWithToolsResponse("lookup", { id: "abc" });
        }
        return makeTextResponse(`{"greeting":"after-tool"}`);
      }),
    );

    let toolRan = 0;
    const tool = lookupTool("lookup", async () => {
      toolRan++;
      return { found: true };
    });

    const result = await client.sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "claude-test",
        tools: [tool],
        schema: Schema,
        nodeId: "multi" as NodeId,
      },
      RUNTIME,
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.output).toEqual({ greeting: "after-tool" });
    }
    expect(toolRan).toBe(1);
    expect(turn).toBe(2);
  });

  it("APIUserAbortError mid-loop → aborted", async () => {
    const client = new AnthropicLlmClient(
      makeStub(async () => {
        throw new APIUserAbortError();
      }),
    );
    const result = await client.sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "claude-test",
        tools: [],
        schema: Schema,
        nodeId: "test-node" as NodeId,
      },
      RUNTIME,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("aborted");
    }
  });

  // Wave 6 §6.10: SDK throw with status === 429 → transient
  it("SDK throws RateLimitError-shaped error → transient", async () => {
    const rateLimitError = Object.assign(new Error("rate_limit_error: 429"), { status: 429 });
    const client = new AnthropicLlmClient(
      makeStub(async () => { throw rateLimitError; }),
    );
    const tool = lookupTool("lookup", async () => ({ found: true }));

    const result = await client.sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "claude-test",
        tools: [tool],
        schema: Schema,
        nodeId: "rate-limited-node" as NodeId,
      },
      RUNTIME,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("transient");
      if (result.error.kind === "transient") {
        expect(result.error.nodeId).toBe(N("rate-limited-node"));
        expect(result.error.message).toMatch(/429|rate_limit/);
      }
    }
  });

  it("stop_reason max_tokens (truncation) → NON-retriable node-crash carrying the turn's usage", async () => {
    // A max_tokens stop means this turn's output was truncated at the fixed
    // cap — the tool calls / final answer are unreliable, and retrying the
    // identical request hits the identical cap (mirrors sendStructured).
    const truncated = {
      ...makeTextResponse("partial"),
      stop_reason: "max_tokens",
    } as Anthropic.Message;
    const client = new AnthropicLlmClient(makeStub(async () => truncated));
    const result = await client.sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "claude-test",
        tools: [],
        schema: Schema,
        nodeId: "trunc-tools" as NodeId,
      },
      RUNTIME,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
      if (result.error.kind === "node-crash") {
        expect(result.error.retriability).toBe("non-retriable");
        expect(result.error.message).toContain("stop_reason: max_tokens");
        // The truncated turn still burned tokens — they must be attributed.
        expect(result.error.usage).toEqual({ ...tokensOnly(100, 50) });
      }
    }
  });

  it("stop_reason refusal → NON-retriable node-crash naming the stop_reason, carrying usage", async () => {
    // A refusal has no tool_use and no text; without an explicit arm it falls
    // through to the loop's context-free "no text content to parse" retriable
    // arm. Retrying a deterministic refusal is pure waste.
    const refused = {
      ...makeTextResponse(""),
      content: [],
      stop_reason: "refusal",
    } as unknown as Anthropic.Message;
    const client = new AnthropicLlmClient(makeStub(async () => refused));
    const result = await client.sendWithTools<SchemaType>(
      { system: "s", user: "u", model: "claude-test", tools: [], schema: Schema, nodeId: "refuse-tools" as NodeId },
      RUNTIME,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
      if (result.error.kind === "node-crash") {
        expect(result.error.retriability).toBe("non-retriable");
        expect(result.error.message).toContain("stop_reason: refusal");
        expect(result.error.usage).toEqual({ ...tokensOnly(100, 50) });
      }
    }
  });

  it("stop_reason schema_enforcement_failed → retriable, and none of its tool calls run", async () => {
    let toolRan = 0;
    const tool = lookupTool("lookup", async () => {
      toolRan++;
      return { found: true };
    });
    const client = new AnthropicLlmClient(makeStub(async () => ({
      ...makeToolUseInWithToolsResponse("lookup", { id: "abc" }),
      stop_reason: "schema_enforcement_failed",
    }) as unknown as Anthropic.Message));
    const result = await client.sendWithTools<SchemaType>(
      { system: "s", user: "u", model: "claude-test", tools: [tool], schema: Schema, nodeId: "unenforced" as NodeId },
      RUNTIME,
    );
    expect(result).toMatchObject({ ok: false, error: { kind: "node-crash", retriability: "retriable", usage: tokensOnly(20, 10) } });
    expect(toolRan).toBe(0);
  });

  it("residual stop_reason with no content (e.g. pause_turn) → node-crash naming the stop_reason + body snapshot", async () => {
    // Not max_tokens/refusal (both short-circuited), no tool_use, no text.
    // Without the residual arm this reached the loop's context-free "no text
    // content to parse" error, losing the stop_reason. Retriability is
    // unchanged — retriable, like the arm it replaces.
    const paused = {
      ...makeTextResponse(""),
      content: [],
      stop_reason: "pause_turn",
    } as unknown as Anthropic.Message;
    const client = new AnthropicLlmClient(makeStub(async () => paused));
    const result = await client.sendWithTools<SchemaType>(
      { system: "s", user: "u", model: "claude-test", tools: [], schema: Schema, nodeId: "paused-tools" as NodeId },
      RUNTIME,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
      if (result.error.kind === "node-crash") {
        expect(result.error.retriability).toBe("retriable");
        expect(result.error.message).toContain("stop_reason: pause_turn");
        // The turn's usage stays attributed even on the residual arm.
        expect(result.error.usage).toEqual({ ...tokensOnly(100, 50) });
      }
    }
  });

  it("SDK throws non-rate-limit error → node-crash (regression for §6.10)", async () => {
    const client = new AnthropicLlmClient(
      makeStub(async () => { throw new Error("connection refused"); }),
    );
    const tool = lookupTool("lookup", async () => ({ found: true }));

    const result = await client.sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "claude-test",
        tools: [tool],
        schema: Schema,
        nodeId: "n" as NodeId,
      },
      RUNTIME,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
    }
  });

  it.each([
    ["any", { type: "any" }],
    ["none", { type: "none" }],
    ["auto", { type: "auto" }],
    [undefined, { type: "auto" }],
  ] as const)("toolChoice %p → wire tool_choice %p", async (toolChoice, wire) => {
    const sent: Anthropic.MessageCreateParams[] = [];
    const client = new AnthropicLlmClient(
      makeStub(async (params) => {
        sent.push(params);
        return makeTextResponse(`{"greeting":"x"}`);
      }),
    );
    await client.sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "claude-test",
        tools: [],
        schema: Schema,
        nodeId: "tool-choice" as NodeId,
        ...(toolChoice === undefined ? {} : { toolChoice }),
      },
      RUNTIME,
    );
    expect(sent[0]?.tool_choice).toEqual(wire);
  });
});

// Round 15: non-429 4xx (401/400/…) is a deterministic client error — the
// duck-typed status path in classifyLlmError must mark it NON-retriable
// (same policy as OpenAI's httpFailureToError; previously it fell through
// as a retriable generic crash, silently burning the retry budget).
describe("AnthropicLlmClient — non-429 4xx mapping (sendStructured)", () => {
  it("SDK throws status=401 → node-crash NON-retriable", async () => {
    const authError = Object.assign(new Error("authentication_error: invalid x-api-key"), {
      status: 401,
    });
    const client = new AnthropicLlmClient(
      makeStub(async () => { throw authError; }),
    );
    const result = await client.sendStructured<SchemaType>(structuredRequest("auth-node"));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
      if (result.error.kind === "node-crash") {
        expect(result.error.nodeId).toBe(N("auth-node"));
        expect(result.error.retriability).toBe("non-retriable");
        expect(result.error.message).toContain("authentication_error");
      }
    }
  });
});

// Wave 6 §6.10: sendStructured path also maps 429 → transient.
describe("AnthropicLlmClient — 429 mapping (sendStructured)", () => {
  it("SDK throws status=429 → transient", async () => {
    const rateLimitError = Object.assign(new Error("rate_limit_error: 429"), { status: 429 });
    const client = new AnthropicLlmClient(
      makeStub(async () => { throw rateLimitError; }),
    );
    const result = await client.sendStructured<SchemaType>(structuredRequest("rl-node"));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("transient");
      if (result.error.kind === "transient") {
        expect(result.error.nodeId).toBe(N("rl-node"));
      }
    }
  });
});

describe("AnthropicLlmClient — thinking and output format", () => {
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects a thinking budget of %p before any request is sent",
    async (budgetTokens) => {
      let calls = 0;
      const client = new AnthropicLlmClient(makeStub(async () => { calls++; return makeAnswer({ greeting: "hi" }); }));
      const result = await client.sendStructured<SchemaType>({
        ...structuredRequest("bad-thinking"),
        thinking: { type: "enabled", budgetTokens },
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("validation");
        if (result.error.kind === "validation") {
          expect(result.error.message).toContain("thinking budgetTokens must be a positive safe integer");
        }
      }
      expect(calls).toBe(0);
    },
  );

  it("sends enabled thinking with max_tokens above its budget", async () => {
    const seen: Anthropic.MessageCreateParams[] = [];
    const client = new AnthropicLlmClient(makeStub(async (params) => {
      seen.push(params);
      return makeAnswer({ greeting: "hi" });
    }));
    const result = await client.sendStructured<SchemaType>({
      ...structuredRequest("thinking"),
      thinking: { type: "enabled", budgetTokens: 20_000 },
    });
    expect(result.ok).toBe(true);
    expect(seen[0]?.thinking).toEqual({ type: "enabled", budget_tokens: 20_000 });
    expect(seen[0]?.max_tokens).toBe(21_024);
  });

  it("refuses temperature combined with thinking before any request", async () => {
    let calls = 0;
    const client = new AnthropicLlmClient(makeStub(async () => { calls++; return makeAnswer({ greeting: "hi" }); }));
    const result = await client.sendStructured<SchemaType>({
      ...structuredRequest("temp-thinking"),
      thinking: { type: "enabled", budgetTokens: 1024 },
      temperature: 0.2,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("validation");
      if (result.error.kind === "validation") {
        expect(result.error.message).toContain("temperature cannot be combined with thinking");
      }
    }
    expect(calls).toBe(0);
  });

  it("sendWithTools offers output_config.format and falls back to prompt instructions on refusal", async () => {
    const seen: Anthropic.MessageCreateParams[] = [];
    let calls = 0;
    const client = new AnthropicLlmClient(makeStub(async (params) => {
      seen.push(params);
      calls++;
      if (calls === 1) {
        throw Object.assign(new Error("output_config: Extra inputs are not permitted"), { status: 400 });
      }
      return makeTextResponse(JSON.stringify({ greeting: "hi" }));
    }));
    const result = await client.sendWithTools<SchemaType>(
      { system: "s", user: "u", model: "claude-test", tools: [], schema: Schema, nodeId: "format-tools" as NodeId },
      RUNTIME,
    );
    expect(result.ok).toBe(true);
    expect(seen).toHaveLength(2);
    expect(seen[0]?.output_config).toBeDefined();
    expect("output_config" in (seen[1] ?? {})).toBe(false);
    expect(String(seen[1]?.system)).toContain('"greeting"');
  });

  it("sendWithTools keeps thinking enabled across turns and preserves thinking blocks", async () => {
    const seen: Anthropic.MessageCreateParams[] = [];
    let calls = 0;
    const first = {
      ...makeToolUseInWithToolsResponse("lookup", { id: "abc" }),
      content: [
        { type: "thinking", thinking: "plan the call", signature: "sig" },
        { type: "tool_use", id: "tu1", name: "lookup", input: { id: "abc" } },
      ],
    } as unknown as Anthropic.Message;
    const client = new AnthropicLlmClient(makeStub(async (params) => {
      seen.push(params);
      calls++;
      return calls === 1 ? first : makeTextResponse(JSON.stringify({ greeting: "after" }));
    }));
    const tool = lookupTool("lookup", async () => ({ found: true }));
    const result = await client.sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "claude-test",
        tools: [tool],
        schema: Schema,
        nodeId: "thinking-tools" as NodeId,
        thinking: { type: "enabled", budgetTokens: 1024 },
      },
      RUNTIME,
    );
    expect(result.ok).toBe(true);
    expect(seen).toHaveLength(2);
    for (const params of seen) {
      expect(params.thinking).toEqual({ type: "enabled", budget_tokens: 1024 });
      expect(params.max_tokens).toBeGreaterThan(1024);
    }
    expect(JSON.stringify(seen[1]?.messages)).toContain("plan the call");
  });
});

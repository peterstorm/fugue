import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { tokensOnly } from "../types/token-usage.js";
import type { RunId, NodeId, DagId } from "../types/ids.js";
import { z } from "zod";
import { OpenAILlmClient } from "../llm/openai-client.js";
import { N } from "./_id-helpers.js";

// ---------------------------------------------------------------------------
// fetch stub
// ---------------------------------------------------------------------------

type FetchHandler = (url: string, init: RequestInit) => Promise<Response>;

const originalFetch = globalThis.fetch;
let handler: FetchHandler | null = null;
let fetchCalls: Array<{ url: string; init: RequestInit }> = [];

beforeEach(() => {
  fetchCalls = [];
  handler = null;
  globalThis.fetch = (async (url: string | URL | Request, init: RequestInit) => {
    const u = typeof url === "string" ? url : url.toString();
    fetchCalls.push({ url: u, init });
    if (!handler) throw new Error("fetch handler not configured");
    return handler(u, init);
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const Schema = z.object({ greeting: z.string() });
type SchemaType = z.infer<typeof Schema>;
/** The model writes a string, the node reads a number. */
const ConvertingSchema = z.object({ count: z.string().transform(Number).pipe(z.number()) });

const makeClient = () => {
  return new OpenAILlmClient({
    apiKey: "test-key",
    baseUrl: "https://api.example.com/v1",
  });
};

const jsonResponse = (
  body: Record<string, unknown>,
  status = 200,
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

// `sendWithTools` now takes the full `NodeContext` (ADR 0024).
import { makeNodeContext } from "../shared/index.js";
import { lookupTool, stubLlmClient } from "./_llm-mocks.js";
const RUNTIME = makeNodeContext({
  runId: "openai-test-run" as RunId,
  dagId: "openai-test-dag" as DagId,
  llm: stubLlmClient,
});

const makeMessageOutput = (text: string) => ({
  type: "message",
  content: [{ type: "output_text", text }],
});

const makeFunctionCallOutput = (
  callId: string,
  name: string,
  args: string,
) => ({
  type: "function_call",
  call_id: callId,
  name,
  arguments: args,
});

/** Aborts the caller once the request is in flight, then answers as fetch does. */
const untilAborted = (caller: AbortController): FetchHandler => (_url, init) =>
  new Promise((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")));
    queueMicrotask(() => caller.abort());
  });

// ---------------------------------------------------------------------------
// sendStructured
// ---------------------------------------------------------------------------

describe("OpenAILlmClient.sendStructured", () => {
  it("happy path: parses output_text and returns ok with token usage", async () => {
    handler = async () =>
      jsonResponse({
        output: [makeMessageOutput(JSON.stringify({ greeting: "hi" }))],
        usage: { input_tokens: 11, output_tokens: 22 },
      });

    const result = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "test-node" as NodeId,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.output).toEqual({ greeting: "hi" });
      expect(result.value.tokensIn).toBe(11);
      expect(result.value.tokensOut).toBe(22);
    }
  });

  it("rewrites body.model to modelOverride when set (Azure single-deployment routing)", async () => {
    handler = async () =>
      jsonResponse({
        output: [makeMessageOutput(JSON.stringify({ greeting: "hi" }))],
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    const client = new OpenAILlmClient({
      apiKey: "test-key",
      baseUrl: "https://api.example.com/v1",
      modelOverride: "azure-deployment-x",
    });

    await client.sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "test-node" as NodeId,
    });

    // The Azure override must win over the per-request model in the wire body —
    // silently sending the wrong model is a billing/routing regression.
    const sentBody = JSON.parse(fetchCalls[0]!.init.body as string);
    expect(sentBody.model).toBe("azure-deployment-x");
  });

  it("sends req.model verbatim when no modelOverride is configured", async () => {
    handler = async () =>
      jsonResponse({
        output: [makeMessageOutput(JSON.stringify({ greeting: "hi" }))],
        usage: { input_tokens: 1, output_tokens: 1 },
      });

    await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "test-node" as NodeId,
    });

    const sentBody = JSON.parse(fetchCalls[0]!.init.body as string);
    expect(sentBody.model).toBe("gpt-test");
  });

  // Wave 6 §6.10: 429 maps to `transient`, not `node-crash`. Lets the runner
  // distinguish "retry me" from "permanent failure" without parsing the message.
  it("HTTP 429 → transient with status + body and nodeId", async () => {
    handler = async () => jsonResponse({ error: "rate limit" }, 429);
    const result = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "n" as NodeId,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("transient");
      if (result.error.kind === "transient") {
        expect(result.error.nodeId).toBe(N("n"));
        expect(result.error.message).toMatch(/429/);
        expect(result.error.message).toMatch(/rate limit/);
      }
    }
  });

  it("non-429 non-200 → node-crash with status + body and nodeId", async () => {
    handler = async () => jsonResponse({ error: "internal" }, 500);
    const result = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "n" as NodeId,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
      if (result.error.kind === "node-crash") {
        expect(result.error.nodeId).toBe(N("n"));
        expect(result.error.message).toMatch(/500/);
        // 5xx is server-side — the retry budget MAY be spent on it.
        expect(result.error.retriability).toBe("retriable");
      }
    }
  });

  it("non-429 4xx → node-crash NON-retriable (deterministic client error, retrying burns budget)", async () => {
    for (const status of [400, 401, 422]) {
      handler = async () => jsonResponse({ error: "client error" }, status);
      const result = await makeClient().sendStructured<SchemaType>({
        system: "s",
        user: "u",
        model: "gpt-test",
        schema: Schema,
        nodeId: "n" as NodeId,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("node-crash");
        if (result.error.kind === "node-crash") {
          expect(result.error.retriability).toBe("non-retriable");
          expect(result.error.message).toMatch(new RegExp(String(status)));
        }
      }
    }
  });

  it("a throwing schema construction stays inside the Result boundary as a typed validation error", async () => {
    // buildJsonSchema over a non-schema throws — the pre-flight wrap must
    // convert that into a typed validation error, never an escaped exception,
    // and nothing may reach the wire (mirrors the sendWithTools pin below).
    handler = async () => jsonResponse({ output: [] });
    const result = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: {} as unknown as z.ZodType<SchemaType>,
      nodeId: "bad-schema" as NodeId,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("validation");
      if (result.error.kind === "validation") {
        expect(result.error.nodeId).toBe(N("bad-schema"));
        expect(result.error.message).toMatch(/Schema construction failed/);
      }
    }
    expect(fetchCalls).toHaveLength(0);
  });

  it("AbortError → aborted", async () => {
    handler = async () => {
      const e = new Error("aborted");
      e.name = "AbortError";
      throw e;
    };
    const result = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "test-node" as NodeId,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("aborted");
    }
  });

  it("a response whose body stalls after its headers is bounded by the request timeout", async () => {
    // Like real fetch, the body stream errors when the request's signal aborts.
    handler = async (_url, init) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"output":'));
          init.signal?.addEventListener("abort", () =>
            controller.error(new DOMException("The operation was aborted.", "AbortError")));
        },
      });
      return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
    };
    const client = new OpenAILlmClient({ apiKey: "test-key", baseUrl: "https://api.example.com/v1", requestTimeoutMs: 20 });
    const result = await client.sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "stalled" as NodeId,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("transient");
      expect(JSON.stringify(result.error)).toContain("timed out after 20ms");
    }
  }, 2_000);

  it("missing output_text → node-crash with nodeId, snapshotting status + body, carrying the turn's usage", async () => {
    handler = async () =>
      jsonResponse({ output: [], usage: { input_tokens: 3, output_tokens: 0 }, status: "incomplete", incomplete_details: { reason: "content_filter" } });
    const result = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "missing" as NodeId,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      // Hard assertion (not a soft guard) — a reclassified arm must FAIL
      // here, never pass vacuously by skipping the narrowed block.
      expect(result.error.kind).toBe("node-crash");
      if (result.error.kind === "node-crash") {
        expect(result.error.nodeId).toBe(N("missing"));
        // A malformed 200 must be debuggable from this error alone: the
        // response's own status and a truncated body snapshot ride along.
        expect(result.error.message).toContain("response.status: incomplete, reason: content_filter");
        expect(result.error.message).toContain('"output":[]');
        // status incomplete = truncation — deterministic, non-retriable.
        expect(result.error.retriability).toBe("non-retriable");
        // Fb: the malformed success still burned tokens — the in-scope
        // response.usage must ride the error (FR-001), not be dropped.
        expect(result.error.usage).toEqual({ ...tokensOnly(3, 0) });
      }
    }
  });

  it("response.status failed → node-crash carrying error.code/message, retriability from the code (sendStructured)", async () => {
    handler = async () =>
      jsonResponse({
        output: [],
        usage: { input_tokens: 3, output_tokens: 0 },
        status: "failed",
        error: { code: "invalid_prompt", message: "prompt was rejected" },
      });
    const result = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "failed-struct" as NodeId,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
      if (result.error.kind === "node-crash") {
        expect(result.error.retriability).toBe("non-retriable");
        expect(result.error.message).toContain("response.status: failed");
        expect(result.error.message).toContain("error.code: invalid_prompt");
        expect(result.error.message).toContain("prompt was rejected");
        // The failed body reported usage — it rides the error so the burned
        // tokens stay attributable (FR-001).
        expect(result.error.usage).toEqual({ ...tokensOnly(3, 0) });
      }
    }
  });

  it("response.status failed with error:null → NON-retriable node-crash with the body-snapshot fallback, no fabricated usage", async () => {
    // The API contract says `error` is populated on the failed arm — when it
    // is null anyway, the truncated body snapshot is the only diagnostic, and
    // an unknown code stays NON-retriable (fail closed, don't burn retries).
    handler = async () =>
      jsonResponse({ output: [], status: "failed", error: null });
    const result = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "failed-null" as NodeId,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
      if (result.error.kind === "node-crash") {
        expect(result.error.retriability).toBe("non-retriable");
        expect(result.error.message).toContain("response.status: failed");
        // No error.code — the code segment must be absent entirely…
        expect(result.error.message).not.toContain("error.code");
        // …and the (truncated) body snapshot is the fallback detail.
        expect(result.error.message).toContain('"status":"failed"');
        // The body reported no usage — none may be fabricated ({0,0} would
        // make "no attributable tokens" representable two ways).
        expect(result.error.usage).toBeUndefined();
      }
    }
  });

  it("response.status failed with rate_limit_exceeded → transient carrying the failed turn's usage (sendStructured)", async () => {
    handler = async () =>
      jsonResponse({
        output: [],
        usage: { input_tokens: 5, output_tokens: 1 },
        status: "failed",
        error: { code: "rate_limit_exceeded", message: "slow down" },
      });
    const result = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "failed-rl" as NodeId,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("transient");
      if (result.error.kind === "transient") {
        // A rate-limited turn still burned tokens — the transient arm must
        // carry them so budget settlement sees them (FR-001).
        expect(result.error.usage).toEqual({ ...tokensOnly(5, 1) });
      }
    }
  });

  it("response.status incomplete (truncation) → NON-retriable on the JSON-parse and schema-failure arms", async () => {
    // Truncated output that is no longer valid JSON.
    handler = async () =>
      jsonResponse({
        output: [makeMessageOutput('{"greeting": "cut off')],
        usage: { input_tokens: 1, output_tokens: 1 },
        status: "incomplete",
      });
    const r1 = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "trunc-json" as NodeId,
    });
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.error.kind).toBe("node-crash");
      if (r1.error.kind === "node-crash") {
        expect(r1.error.retriability).toBe("non-retriable");
        expect(r1.error.message).toContain("response.status: incomplete");
      }
    }

    // Truncated output that parses but no longer matches the schema.
    handler = async () =>
      jsonResponse({
        output: [makeMessageOutput(JSON.stringify({ wrong: "shape" }))],
        usage: { input_tokens: 1, output_tokens: 1 },
        status: "incomplete",
      });
    const r2 = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "trunc-schema" as NodeId,
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.error.kind).toBe("node-crash");
      if (r2.error.kind === "node-crash") {
        expect(r2.error.retriability).toBe("non-retriable");
        expect(r2.error.message).toContain("response.status: incomplete");
      }
    }
  });

  it("response.status incomplete surfaces incomplete_details.reason on the JSON-parse and schema-failure arms", async () => {
    // The API distinguishes two truncation causes (`max_output_tokens` vs
    // `content_filter`); the stated reason must reach the error message so a
    // filter is not misread as a token cap.
    // JSON-parse arm — content_filter reason.
    handler = async () =>
      jsonResponse({
        output: [makeMessageOutput('{"greeting": "cut off')],
        usage: { input_tokens: 1, output_tokens: 1 },
        status: "incomplete",
        incomplete_details: { reason: "content_filter" },
      });
    const r1 = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "trunc-json-reason" as NodeId,
    });
    expect(r1.ok).toBe(false);
    if (!r1.ok && r1.error.kind === "node-crash") {
      expect(r1.error.message).toContain("Not valid JSON");
      expect(r1.error.message).toContain("reason: content_filter");
    }

    // Schema-failure arm — max_output_tokens reason.
    handler = async () =>
      jsonResponse({
        output: [makeMessageOutput(JSON.stringify({ wrong: "shape" }))],
        usage: { input_tokens: 1, output_tokens: 1 },
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
      });
    const r2 = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "trunc-schema-reason" as NodeId,
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok && r2.error.kind === "node-crash") {
      expect(r2.error.message).toContain("Schema validation failed");
      expect(r2.error.message).toContain("reason: max_output_tokens");
    }
  });

  it("HTTP 200 with a non-JSON body → node-crash carrying HTTP 200 + the body snapshot", async () => {
    // A proxy interstitial / HTML error page on a 200 must not escape as a
    // raw SyntaxError from `.json()` — it takes the same hardened
    // malformed-success arm as any other HTTP failure.
    handler = async () =>
      new Response("<html>gateway maintenance</html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
    const result = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "non-json-200" as NodeId,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
      if (result.error.kind === "node-crash") {
        expect(result.error.nodeId).toBe(N("non-json-200"));
        expect(result.error.message).toContain("HTTP 200");
        expect(result.error.message).toContain("gateway maintenance");
        expect(result.error.retriability).toBe("retriable");
      }
    }
  });

  it("out-of-range/non-finite temperature → typed validation error before any request is sent", async () => {
    handler = async () =>
      jsonResponse({
        output: [makeMessageOutput(JSON.stringify({ greeting: "hi" }))],
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    for (const temperature of [Number.NaN, Number.POSITIVE_INFINITY, -0.1, 1.5]) {
      const result = await makeClient().sendStructured<SchemaType>({
        system: "s",
        user: "u",
        model: "gpt-test",
        schema: Schema,
        nodeId: "temp-node" as NodeId,
        temperature,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("validation");
        if (result.error.kind === "validation") {
          expect(result.error.nodeId).toBe(N("temp-node"));
          expect(result.error.message).toMatch(/temperature/);
        }
      }
    }
    // None of the rejected requests reached the wire…
    expect(fetchCalls).toHaveLength(0);
    // …while the boundary values of the documented [0, 1] range are legal.
    for (const temperature of [0, 1]) {
      const result = await makeClient().sendStructured<SchemaType>({
        system: "s",
        user: "u",
        model: "gpt-test",
        schema: Schema,
        nodeId: "temp-node" as NodeId,
        temperature,
      });
      expect(result.ok).toBe(true);
    }
    expect(fetchCalls).toHaveLength(2);
  });

  // Wave 7 §7.4 — typed traversal regression: unknown output item types
  // (e.g. a future Responses API variant we don't recognize yet) are
  // gracefully ignored by the structural guards; the search continues past
  // them to find the real message block. Pre-§7.4 the `any` traversal would
  // have accepted `block.content` on an unknown item, producing `undefined`
  // dereferences masked as "missing output_text" errors.
  it("unknown output item type is ignored; message block still found", async () => {
    handler = async () =>
      jsonResponse({
        output: [
          { type: "unrecognized_future_variant", payload: { foo: 42 } },
          makeMessageOutput(JSON.stringify({ greeting: "hi" })),
        ],
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    const result = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "test-node" as NodeId,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.output.greeting).toBe("hi");
    }
  });

  // Wave 7 §7.4 — typed traversal regression: a message block with a
  // wrong-typed `content` field (string instead of array) is rejected by
  // `isMessageBlock`; the search falls through and produces the same
  // "missing output_text" path as a genuinely empty response. Documents
  // the guard's structural strictness.
  it("malformed message block (content: not array) is skipped by the guard", async () => {
    handler = async () =>
      jsonResponse({
        output: [{ type: "message", content: "definitely not an array" }],
        usage: {},
      });
    const result = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "malformed" as NodeId,
    });
    expect(result.ok).toBe(false);
    if (!result.ok && result.error.kind === "node-crash") {
      expect(result.error.nodeId).toBe(N("malformed"));
      expect(result.error.message).toMatch(/no text output/);
    }
  });

  it("non-JSON output → llm-output-invalid carrying the turn's usage", async () => {
    handler = async () =>
      jsonResponse({
        output: [makeMessageOutput("not json at all")],
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    const result = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "test-node" as NodeId,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("llm-output-invalid");
      if (result.error.kind === "llm-output-invalid") {
        expect(result.error.message).toMatch(/Not valid JSON/);
        expect(result.error.usage).toEqual({ ...tokensOnly(1, 1) });
      }
    }

    // …and when the body omits usage entirely, none is fabricated ("absent
    // means no attributable tokens", types/errors.ts).
    handler = async () => jsonResponse({ output: [makeMessageOutput("still not json")] });
    const noUsage = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "test-node" as NodeId,
    });
    expect(noUsage.ok).toBe(false);
    if (!noUsage.ok) {
      expect(noUsage.error.kind).toBe("llm-output-invalid");
      if (noUsage.error.kind === "llm-output-invalid") expect(noUsage.error.usage).toBeUndefined();
    }
  });

  it("schema validation failure → llm-output-invalid with nodeId, carrying the turn's usage", async () => {
    handler = async () =>
      jsonResponse({
        output: [makeMessageOutput(JSON.stringify({ wrong: "shape" }))],
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    const result = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "schema-node" as NodeId,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("llm-output-invalid");
      if (result.error.kind === "llm-output-invalid") {
        expect(result.error.nodeId).toBe(N("schema-node"));
        expect(result.error.message).toMatch(/Schema validation failed/);
        expect(result.error).not.toHaveProperty("stack");
        expect(result.error.usage).toEqual({ ...tokensOnly(1, 1) });
      }
    }
  });

  const structured = { system: "s", user: "u", model: "gpt-test", schema: Schema, nodeId: "n" as NodeId };

  it("a finished response without text is retriable and carries its usage", async () => {
    handler = async () =>
      jsonResponse({ output: [], usage: { input_tokens: 3, output_tokens: 1 }, status: "completed" });
    expect(await makeClient().sendStructured<SchemaType>(structured)).toMatchObject({
      ok: false,
      error: { kind: "node-crash", retriability: "retriable", usage: tokensOnly(3, 1) },
    });
  });

  it("reads an answer in a code fence, and reports the reasoning summary, skipping malformed parts", async () => {
    const fenced = '```json\n{"greeting":"hi"}\n```';
    handler = async () =>
      jsonResponse({
        output: [
          { type: "reasoning", summary: [{ text: "first" }, null, { text: 7 }, { text: "last" }] },
          makeMessageOutput(fenced),
        ],
        usage: {},
      });
    expect(await makeClient().sendStructured<SchemaType>(structured)).toMatchObject({
      ok: true,
      value: { output: { greeting: "hi" }, rawText: fenced, thinking: "first\n\n\nlast" },
    });
  });

  it("cancels a request in flight when the caller aborts", async () => {
    const caller = new AbortController();
    handler = untilAborted(caller);
    expect(await makeClient().sendStructured<SchemaType>({ ...structured, signal: caller.signal })).toMatchObject({
      ok: false,
      error: { kind: "aborted" },
    });
  });

  it("an incomplete response whose text fits the schema is an answer", async () => {
    handler = async () =>
      jsonResponse({
        output: [makeMessageOutput(JSON.stringify({ greeting: "hi" }))],
        usage: { input_tokens: 1, output_tokens: 1 },
        status: "incomplete",
      });
    const result = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "fits" as NodeId,
    });
    expect(result.ok && result.value.output).toEqual({ greeting: "hi" });
  });

  it("reads the last message: a model may write notes before its answer", async () => {
    handler = async () =>
      jsonResponse({
        output: [makeMessageOutput("Looking at the request."), makeMessageOutput(JSON.stringify({ greeting: "hi" }))],
        usage: {},
      });
    const result = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "notes" as NodeId,
    });
    expect(result.ok && result.value.output).toEqual({ greeting: "hi" });
  });

  it("asks for what a converting schema takes in, and returns what it converts to", async () => {
    handler = async () =>
      jsonResponse({ output: [makeMessageOutput(JSON.stringify({ count: "12" }))], usage: {} });
    const result = await makeClient().sendStructured({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: ConvertingSchema,
      nodeId: "converts" as NodeId,
    });
    expect(result.ok && result.value.output).toEqual({ count: 12 });
    const { schema } = JSON.parse(fetchCalls[0]!.init.body as string).text.format;
    expect(schema.properties.count).toEqual({ type: "string" });
    expect(schema.required).toEqual(["count"]);
  });

  it("a schema whose own code throws → node-crash that keeps the usage", async () => {
    handler = async () =>
      jsonResponse({
        output: [makeMessageOutput(JSON.stringify({ greeting: "hi" }))],
        usage: { input_tokens: 7, output_tokens: 3 },
      });
    const throwing = Schema.transform((): SchemaType => {
      throw new Error("lookup table missing");
    });
    const result = await makeClient().sendStructured({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: throwing,
      nodeId: "throws" as NodeId,
    });
    expect(result).toMatchObject({
      ok: false,
      error: { kind: "node-crash", nodeId: "throws", usage: tokensOnly(7, 3), stack: expect.any(String) },
    });
    if (!result.ok) expect(JSON.stringify(result.error)).toContain("lookup table missing");
  });

  it("threads req.temperature into the wire body, and omits it when absent", async () => {
    handler = async () =>
      jsonResponse({
        output: [makeMessageOutput(JSON.stringify({ greeting: "hi" }))],
        usage: { input_tokens: 1, output_tokens: 1 },
      });

    const base = {
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "test-node" as NodeId,
    };
    // A pinned temperature reaches the wire (compose pins 0 for determinism)…
    await makeClient().sendStructured<SchemaType>({ ...base, temperature: 0 });
    const first = JSON.parse(fetchCalls[0]!.init.body as string);
    expect(first.temperature).toBe(0);
    // …and an absent temperature stays ABSENT (provider default) — never a
    // fabricated value.
    await makeClient().sendStructured<SchemaType>(base);
    const second = JSON.parse(fetchCalls[1]!.init.body as string);
    expect("temperature" in second).toBe(false);
  });

  it("an invalid thinking budget → typed validation error before any request is sent", async () => {
    handler = async () => {
      throw new Error("should never reach the wire");
    };
    const result = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "bad-thinking" as NodeId,
      thinking: { type: "enabled", budgetTokens: 0 },
    });
    expect(result).toMatchObject({ ok: false, error: { kind: "validation", nodeId: N("bad-thinking") } });
    if (!result.ok && result.error.kind === "validation") {
      expect(result.error.message).toMatch(/budgetTokens/);
    }
    expect(fetchCalls).toHaveLength(0);
  });

  it("thinking + temperature → typed validation error before any request is sent", async () => {
    // Reasoning models reject `temperature` alongside `reasoning` with an
    // opaque HTTP 400 — the illegal combination is caught at the seam as a
    // validation FrameworkError (never silently dropped, never a node-crash).
    handler = async () => {
      throw new Error("should never reach the wire");
    };
    const result = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "reasoning-node" as NodeId,
      thinking: { type: "enabled", budgetTokens: 1024 },
      temperature: 0,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("validation");
      if (result.error.kind === "validation") {
        expect(result.error.nodeId).toBe(N("reasoning-node"));
        expect(result.error.message).toMatch(/temperature/);
        expect(result.error.message).toMatch(/thinking/);
      }
    }
    // The request never left the process.
    expect(fetchCalls).toHaveLength(0);
  });

  it("text.format is wired as json_schema with strict=true", async () => {
    handler = async () =>
      jsonResponse({
        output: [makeMessageOutput(JSON.stringify({ greeting: "x" }))],
        usage: {},
      });
    await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "test-node" as NodeId,
    });
    const body = JSON.parse(fetchCalls[0]!.init.body as string);
    expect(body.text.format.type).toBe("json_schema");
    expect(body.text.format.strict).toBe(true);
    expect(body.text.format.name).toBe("structured_output");
  });

  it("omits reasoning when thinking is off, and closes the request schema (additionalProperties:false)", async () => {
    handler = async () =>
      jsonResponse({ output: [makeMessageOutput(JSON.stringify({ greeting: "x" }))], usage: {} });
    await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "test-node" as NodeId,
    });
    const body = JSON.parse(fetchCalls[0]!.init.body as string);
    expect(body).not.toHaveProperty("reasoning");
    expect(body.text.format.schema.additionalProperties).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// sendWithTools
// ---------------------------------------------------------------------------

describe("OpenAILlmClient.sendWithTools", () => {
  it("a throwing schema construction stays inside the Result boundary as a typed validation error", async () => {
    // buildJsonSchema over a non-schema throws — the pre-flight wrap must
    // convert that into a typed validation error, never an escaped exception,
    // and nothing may reach the wire.
    handler = async () => jsonResponse({ output: [] });
    const result = await makeClient().sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "gpt-test",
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
    expect(fetchCalls).toHaveLength(0);
  });

  it("pre-aborted signal → aborted", async () => {
    handler = async () => jsonResponse({ output: [] });
    const ctrl = new AbortController();
    ctrl.abort();
    const result = await makeClient().sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "gpt-test",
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

  it("non-429 4xx → node-crash NON-retriable (sendWithTools arm)", async () => {
    handler = async () => jsonResponse({ error: "bad request" }, 400);
    const result = await makeClient().sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "gpt-test",
        tools: [],
        schema: Schema,
        nodeId: "test-node" as NodeId,
      },
      RUNTIME,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
      if (result.error.kind === "node-crash") {
        expect(result.error.retriability).toBe("non-retriable");
        expect(result.error.message).toMatch(/400/);
      }
    }
  });

  it("response.status failed → node-crash carrying error.code/message + usage (sendWithTools)", async () => {
    handler = async () =>
      jsonResponse({
        output: [],
        usage: { input_tokens: 7, output_tokens: 2 },
        status: "failed",
        error: { code: "invalid_prompt", message: "prompt was rejected" },
      });
    const result = await makeClient().sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "gpt-test",
        tools: [],
        schema: Schema,
        nodeId: "failed-tools" as NodeId,
      },
      RUNTIME,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
      if (result.error.kind === "node-crash") {
        // invalid_prompt is deterministic — retrying repeats it.
        expect(result.error.retriability).toBe("non-retriable");
        expect(result.error.message).toContain("response.status: failed");
        expect(result.error.message).toContain("error.code: invalid_prompt");
        expect(result.error.message).toContain("prompt was rejected");
        expect(result.error.usage).toEqual({ ...tokensOnly(7, 2) });
      }
    }
  });

  it("response.status failed WITHOUT usage → node-crash with no usage (usage stays absent when the body omits it)", async () => {
    // Pins `reportedUsageField` on the `responseFailedError` path. A body that
    // reports no usage must yield `error.usage === undefined` — "absent means
    // no attributable tokens" (types/errors.ts), never a fabricated `{0,0}`.
    handler = async () =>
      jsonResponse({
        output: [],
        // NO `usage` key at all.
        status: "failed",
        error: { code: "invalid_prompt", message: "prompt was rejected" },
      });
    const result = await makeClient().sendWithTools<SchemaType>(
      { system: "s", user: "u", model: "gpt-test", tools: [], schema: Schema, nodeId: "failed-no-usage" as NodeId },
      RUNTIME,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
      if (result.error.kind === "node-crash") {
        expect(result.error.retriability).toBe("non-retriable");
        expect(result.error.message).toContain("error.code: invalid_prompt");
        expect(result.error.usage).toBeUndefined();
      }
    }
  });

  it("response.status failed with a server_error code → RETRIABLE node-crash (sendWithTools)", async () => {
    handler = async () =>
      jsonResponse({
        output: [],
        usage: { input_tokens: 1, output_tokens: 0 },
        status: "failed",
        error: { code: "server_error", message: "internal failure mid-generation" },
      });
    const result = await makeClient().sendWithTools<SchemaType>(
      { system: "s", user: "u", model: "gpt-test", tools: [], schema: Schema, nodeId: "failed-5xx" as NodeId },
      RUNTIME,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      // Hard assertion (not a soft guard) — a reclassified arm must FAIL
      // here, never pass vacuously by skipping the narrowed block.
      expect(result.error.kind).toBe("node-crash");
      if (result.error.kind === "node-crash") {
        expect(result.error.retriability).toBe("retriable");
        expect(result.error.message).toContain("error.code: server_error");
      }
    }
  });

  it("response.status failed with rate_limit_exceeded → transient carrying the failed turn's usage (sendWithTools)", async () => {
    handler = async () =>
      jsonResponse({
        output: [],
        usage: { input_tokens: 4, output_tokens: 1 },
        status: "failed",
        error: { code: "rate_limit_exceeded", message: "slow down" },
      });
    const result = await makeClient().sendWithTools<SchemaType>(
      { system: "s", user: "u", model: "gpt-test", tools: [], schema: Schema, nodeId: "failed-rl-tools" as NodeId },
      RUNTIME,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("transient");
      if (result.error.kind === "transient") {
        expect(result.error.message).toContain("error.code: rate_limit_exceeded");
        // The rate-limited turn's tokens must not escape budget accounting —
        // the transient arm carries them through the loop (FR-001).
        expect(result.error.usage).toEqual({ ...tokensOnly(4, 1) });
      }
    }
  });

  it("residual terminal status with empty output → node-crash naming the status + body snapshot (sendWithTools)", async () => {
    // e.g. status "cancelled": not failed/incomplete (both short-circuited),
    // no tool calls, no text. Without the residual-status arm this reached
    // the loop's context-free "no text content to parse" error, losing the
    // status. Retriability is unchanged — retriable, like the arm it
    // replaces; only the diagnosability improves.
    handler = async () =>
      jsonResponse({
        output: [],
        usage: { input_tokens: 3, output_tokens: 0 },
        status: "cancelled",
      });
    const result = await makeClient().sendWithTools<SchemaType>(
      { system: "s", user: "u", model: "gpt-test", tools: [], schema: Schema, nodeId: "cancelled-tools" as NodeId },
      RUNTIME,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
      if (result.error.kind === "node-crash") {
        expect(result.error.retriability).toBe("retriable");
        expect(result.error.message).toContain("response.status: cancelled");
        // The truncated body snapshot rides along for diagnosis…
        expect(result.error.message).toContain('"status":"cancelled"');
        // …and the turn's usage stays attributed (FR-001).
        expect(result.error.usage).toEqual({ ...tokensOnly(3, 0) });
      }
    }
  });

  it("residual terminal status WITHOUT usage → node-crash with no usage (usage stays absent when the body omits it)", async () => {
    // Pins `reportedUsageField` on the residual-status arm of `toTurnOutcome`:
    // no reported usage leaves `error.usage` undefined, never `{0,0}`.
    handler = async () =>
      jsonResponse({
        output: [],
        // NO `usage` key at all.
        status: "cancelled",
      });
    const result = await makeClient().sendWithTools<SchemaType>(
      { system: "s", user: "u", model: "gpt-test", tools: [], schema: Schema, nodeId: "cancelled-no-usage" as NodeId },
      RUNTIME,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
      if (result.error.kind === "node-crash") {
        expect(result.error.retriability).toBe("retriable");
        expect(result.error.message).toContain("response.status: cancelled");
        expect(result.error.usage).toBeUndefined();
      }
    }
  });

  it("response.status incomplete (truncation) → NON-retriable node-crash carrying the turn's usage", async () => {
    // A truncated turn's tool calls / final answer are unreliable, and
    // retrying the identical request hits the identical cap (mirrors the
    // Anthropic stop_reason max_tokens treatment on sendWithTools).
    handler = async () =>
      jsonResponse({
        output: [makeMessageOutput('{"greeting": "cut off')],
        usage: { input_tokens: 9, output_tokens: 4 },
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
      });
    const result = await makeClient().sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "gpt-test",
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
        expect(result.error.message).toContain("response.status: incomplete");
        // The API's stated truncation cause is surfaced, distinguishing a
        // token cap from a content filter without a body dump.
        expect(result.error.message).toContain("reason: max_output_tokens");
        // The truncated turn still burned tokens — they must be attributed.
        expect(result.error.usage).toEqual({ ...tokensOnly(9, 4) });
      }
    }
  });

  it("response.status incomplete WITHOUT usage → node-crash with no usage (unmeasured, never a fabricated zero)", async () => {
    // A truncated tool-loop turn whose body reports no usage must leave
    // `error.usage` undefined, like the failed and residual-status arms.
    handler = async () =>
      jsonResponse({
        output: [makeMessageOutput('{"greeting": "cut off')],
        status: "incomplete",
        incomplete_details: { reason: "content_filter" },
      });
    const result = await makeClient().sendWithTools<SchemaType>(
      { system: "s", user: "u", model: "gpt-test", tools: [], schema: Schema, nodeId: "trunc-no-usage" as NodeId },
      RUNTIME,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
      if (result.error.kind === "node-crash") {
        expect(result.error.retriability).toBe("non-retriable");
        expect(result.error.message).toContain("reason: content_filter");
        expect(result.error.usage).toBeUndefined();
      }
    }
  });

  it("an invalid thinking budget → typed validation error before any request is sent", async () => {
    handler = async () => {
      throw new Error("should never reach the wire");
    };
    const result = await makeClient().sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "gpt-test",
        tools: [],
        schema: Schema,
        nodeId: "bad-thinking-tools" as NodeId,
        thinking: { type: "enabled", budgetTokens: -1 },
      },
      RUNTIME,
    );
    expect(result).toMatchObject({ ok: false, error: { kind: "validation", nodeId: N("bad-thinking-tools") } });
    expect(fetchCalls).toHaveLength(0);
  });

  it("wires text.format json_schema strict and reasoning effort when thinking is enabled", async () => {
    handler = async () =>
      jsonResponse({ output: [makeMessageOutput(JSON.stringify({ greeting: "x" }))], usage: {} });
    await makeClient().sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "gpt-test",
        tools: [],
        schema: Schema,
        nodeId: "thinking-tools" as NodeId,
        thinking: { type: "enabled", budgetTokens: 1024 },
      },
      RUNTIME,
    );
    const body = JSON.parse(fetchCalls[0]!.init.body as string);
    expect(body.text.format).toMatchObject({ type: "json_schema", name: "structured_output", strict: true });
    expect(body.text.format.schema.additionalProperties).toBe(false);
    expect(body.reasoning).toEqual({ effort: "high", summary: "auto" });
  });

  it.each([
    ["any", "required"],
    ["none", "none"],
    ["auto", "auto"],
    [undefined, "auto"],
  ] as const)("toolChoice %p → wire tool_choice %p", async (toolChoice, wire) => {
    handler = async () =>
      jsonResponse({ output: [makeMessageOutput(JSON.stringify({ greeting: "x" }))], usage: {} });
    await makeClient().sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "gpt-test",
        tools: [],
        schema: Schema,
        nodeId: "tool-choice" as NodeId,
        ...(toolChoice === undefined ? {} : { toolChoice }),
      },
      RUNTIME,
    );
    const body = JSON.parse(fetchCalls[0]!.init.body as string);
    expect(body.tool_choice).toBe(wire);
  });

  it.each(["request", "run"] as const)("cancels a turn in flight when the %s is aborted", async (from) => {
    const caller = new AbortController();
    handler = untilAborted(caller);
    const result = await makeClient().sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "gpt-test",
        tools: [],
        schema: Schema,
        nodeId: "in-flight" as NodeId,
        ...(from === "request" ? { signal: caller.signal } : {}),
      },
      from === "run" ? { ...RUNTIME, signal: caller.signal } : RUNTIME,
    );
    expect(result).toMatchObject({ ok: false, error: { kind: "aborted" } });
  });

  it("puts no usage on an unreadable answer when the response reports none", async () => {
    handler = async () => jsonResponse({ output: [makeMessageOutput("not json")] });
    const result = await makeClient().sendWithTools<SchemaType>(
      { system: "s", user: "u", model: "gpt-test", tools: [], schema: Schema, nodeId: "no-usage" as NodeId },
      RUNTIME,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("llm-output-invalid");
      expect(result.error).not.toHaveProperty("usage");
    }
  });

  it("normalizes optional Zod fields for strict mode and accepts a null optional back", async () => {
    const OptionalSchema = z.object({
      greeting: z.string(),
      note: z.string().optional(),
      score: z.number().min(1),
    });
    handler = async () =>
      jsonResponse({
        output: [makeMessageOutput(JSON.stringify({ greeting: "hi", note: null, score: 2 }))],
        usage: {},
      });
    const result = await makeClient().sendStructured({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: OptionalSchema,
      nodeId: "optional" as NodeId,
    });
    expect(result.ok && result.value.output).toEqual({ greeting: "hi", score: 2 });
    const body = JSON.parse(fetchCalls[0]!.init.body as string);
    const strictSchema = body.text.format.schema;
    expect(strictSchema.required).toEqual(["greeting", "note", "score"]);
    expect(strictSchema.properties.note.type).toEqual(["string", "null"]);
    expect(strictSchema.properties.score.description).toContain("minimum");
  });

  it("writes the schema into the prompt when strict mode cannot express it", async () => {
    const RecordSchema = z.object({ counts: z.record(z.string(), z.number()) });
    handler = async () =>
      jsonResponse({ output: [makeMessageOutput(JSON.stringify({ counts: { a: 1 } }))], usage: {} });
    const result = await makeClient().sendStructured({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: RecordSchema,
      nodeId: "record" as NodeId,
    });
    expect(result.ok && result.value.output).toEqual({ counts: { a: 1 } });
    expect(fetchCalls).toHaveLength(1);
    const body = JSON.parse(fetchCalls[0]!.init.body as string);
    expect("text" in body).toBe(false);
    expect(body.input[0].content).toContain('"counts"');
  });

  it("falls back to the prompt schema after a 400 format refusal", async () => {
    let call = 0;
    handler = async () => {
      call++;
      if (call === 1) return jsonResponse({ error: { message: "Invalid schema for response_format: unsupported keyword" } }, 400);
      return jsonResponse({ output: [makeMessageOutput(JSON.stringify({ greeting: "hi" }))], usage: {} });
    };
    const result = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "refusal" as NodeId,
    });
    expect(result.ok).toBe(true);
    expect(fetchCalls).toHaveLength(2);
    const first = JSON.parse(fetchCalls[0]!.init.body as string);
    const second = JSON.parse(fetchCalls[1]!.init.body as string);
    expect(first.text.format).toBeDefined();
    expect("text" in second).toBe(false);
    expect(second.input[0].content).toContain('"greeting"');
  });

  it("does not retry a 400 that does not name the output format", async () => {
    handler = async () => jsonResponse({ error: { message: "bad api key" } }, 400);
    const result = await makeClient().sendStructured<SchemaType>({
      system: "s",
      user: "u",
      model: "gpt-test",
      schema: Schema,
      nodeId: "other-400" as NodeId,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("node-crash");
    expect(fetchCalls).toHaveLength(1);
  });

  it("sends a normalized strict schema and turns an optional null into an absent field", async () => {
    const OptionalSchema = z.object({ greeting: z.string(), note: z.string().optional() });
    handler = async () =>
      jsonResponse({ output: [makeMessageOutput(JSON.stringify({ greeting: "hi", note: null }))], usage: {} });
    const result = await makeClient().sendWithTools(
      { system: "s", user: "u", model: "gpt-test", tools: [], schema: OptionalSchema, nodeId: "tools-optional" as NodeId },
      RUNTIME,
    );
    expect(result.ok && result.value.output).toEqual({ greeting: "hi" });
    const body = JSON.parse(fetchCalls[0]!.init.body as string);
    expect(body.text.format.schema.required).toEqual(["greeting", "note"]);
    expect(body.text.format.schema.properties.note.type).toEqual(["string", "null"]);
  });

  it("falls back to prompt schema instructions after a 400 refusal in a tool loop", async () => {
    let call = 0;
    handler = async () => {
      call++;
      if (call === 1) return jsonResponse({ error: { message: "Invalid schema: unsupported keyword" } }, 400);
      return jsonResponse({ output: [makeMessageOutput(JSON.stringify({ greeting: "hi" }))], usage: {} });
    };
    const result = await makeClient().sendWithTools<SchemaType>(
      { system: "s", user: "u", model: "gpt-test", tools: [], schema: Schema, nodeId: "tools-refusal" as NodeId },
      RUNTIME,
    );
    expect(result.ok).toBe(true);
    expect(fetchCalls).toHaveLength(2);
    const second = JSON.parse(fetchCalls[1]!.init.body as string);
    expect("text" in second).toBe(false);
    expect(second.input[0].content).toContain('"greeting"');
  });

  it("asks a tool's arguments and the final answer for what their schemas take in", async () => {
    handler = async () =>
      jsonResponse({ output: [makeMessageOutput(JSON.stringify({ count: "12" }))], usage: {} });
    const result = await makeClient().sendWithTools(
      {
        system: "s",
        user: "u",
        model: "gpt-test",
        tools: [{ ...lookupTool("lookup", async () => ({ found: true })), inputSchema: ConvertingSchema }],
        schema: ConvertingSchema,
        nodeId: "tool-converts" as NodeId,
      },
      RUNTIME,
    );
    expect(result.ok && result.value.output).toEqual({ count: 12 });
    const body = JSON.parse(fetchCalls[0]!.init.body as string);
    expect(body.tools[0].parameters.properties.count).toEqual({ type: "string" });
    expect(body.text.format.schema.properties.count).toEqual({ type: "string" });
  });

  it("echoes a successful turn's output items into the next request's conversation", async () => {
    let turn = 0;
    const call = makeFunctionCallOutput("c1", "lookup", JSON.stringify({ id: "abc" }));
    handler = async () => {
      turn++;
      return turn === 1
        ? jsonResponse({ output: [call], usage: {} })
        : jsonResponse({ output: [makeMessageOutput(JSON.stringify({ greeting: "done" }))], usage: {} });
    };
    const result = await makeClient().sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "gpt-test",
        tools: [lookupTool("lookup", async () => ({ found: true }))],
        schema: Schema,
        nodeId: "echo" as NodeId,
      },
      RUNTIME,
    );
    expect(result.ok).toBe(true);
    const secondInput = JSON.parse(fetchCalls[1]!.init.body as string).input as unknown[];
    expect(secondInput).toContainEqual(call);
    // The tool's result follows the call it answers.
    expect(secondInput.at(-1)).toMatchObject({ type: "function_call_output", call_id: "c1" });
  });

  it("multi-turn tool dispatch loop produces final answer", async () => {
    let turn = 0;
    handler = async () => {
      turn++;
      if (turn === 1) {
        return jsonResponse({
          output: [makeFunctionCallOutput("c1", "lookup", JSON.stringify({ id: "abc" }))],
          usage: { input_tokens: 5, output_tokens: 5 },
        });
      }
      return jsonResponse({
        output: [makeMessageOutput(JSON.stringify({ greeting: "after-tool" }))],
        usage: { input_tokens: 7, output_tokens: 7 },
      });
    };

    let toolRan = 0;
    const tool = lookupTool("lookup", async () => {
      toolRan++;
      return { found: true };
    });

    const result = await makeClient().sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "gpt-test",
        tools: [tool],
        schema: Schema,
        nodeId: "multi" as NodeId,
      },
      RUNTIME,
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.output).toEqual({ greeting: "after-tool" });
      // Tokens accumulated across both turns.
      expect(result.value.tokensIn).toBe(12);
      expect(result.value.tokensOut).toBe(12);
    }
    expect(toolRan).toBe(1);
    expect(turn).toBe(2);
  });

  it("iteration cap exhausted → node-crash retriable:false with nodeId", async () => {
    handler = async () =>
      jsonResponse({
        output: [makeFunctionCallOutput("c", "looper", JSON.stringify({ id: "x" }))],
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    const tool = lookupTool("looper", async () => ({ found: true }));

    const result = await makeClient().sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "gpt-test",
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

  it("AbortError mid-call → aborted", async () => {
    handler = async () => {
      const e = new Error("aborted");
      e.name = "AbortError";
      throw e;
    };
    const result = await makeClient().sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "gpt-test",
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

  // Wave 6 §6.10: HTTP 429 mid-tool-loop → transient
  it("HTTP 429 inside sendWithTools → transient", async () => {
    handler = async () => jsonResponse({ error: "rate limit" }, 429);
    const result = await makeClient().sendWithTools<SchemaType>(
      {
        system: "s",
        user: "u",
        model: "gpt-test",
        tools: [],
        schema: Schema,
        nodeId: "rl" as NodeId,
      },
      RUNTIME,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("transient");
      if (result.error.kind === "transient") {
        expect(result.error.nodeId).toBe(N("rl"));
        expect(result.error.message).toMatch(/429/);
      }
    }
  });
});

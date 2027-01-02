import { describe, it, expect } from "bun:test";
import { INVALID_SPAN_CONTEXT, trace } from "@opentelemetry/api";
import { testLlmBehaviour } from "./_llm-behaviour.js";
import { stubLlmClient } from "./_llm-mocks.js";
import { tokensOnly } from "../types/token-usage.js";
import { testNodeContext } from "./_context-factories.js";
import { z } from "zod";
import { runLlmCallPipeline } from "../nodes/llm-pipeline.js";
import type { LlmPipelineConfig, LlmCallFn } from "../nodes/llm-pipeline.js";
import type { NodeContext, ContextCacheAdapter } from "../types/node.js";
import type { LlmResponse } from "../types/llm.js";
import type { FrameworkError } from "../types/errors.js";
import type { Result } from "../types/result.js";
import { ok, err } from "../types/result.js";
import { frameworkError } from "../types/error-factories.js";
import { N, R, D } from "./_id-helpers.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const schema = z.object({ answer: z.string() });
type Output = z.infer<typeof schema>;

const baseConfig: LlmPipelineConfig<Output> = {
  nodeId: N("test-llm"),
  behaviour: testLlmBehaviour(),
  outputSchema: schema,
  prompts: { system: "sys", user: "usr" },
  cacheKey: "test-key",
};

const makeLlmResponse = (output: Output): LlmResponse<Output> => ({
  output,
  rawText: JSON.stringify(output),
  ...tokensOnly(10, 20),
});

const makeCallFn = (output: Output): LlmCallFn<Output> =>
  async () => ok(makeLlmResponse(output));

const failingCallFn = (error: FrameworkError): LlmCallFn<Output> =>
  async () => err(error);

const makeCache = (overrides?: Partial<ContextCacheAdapter>): ContextCacheAdapter => ({
  get: async () => ({ hit: false }),
  set: async () => ok(undefined) as Result<void, FrameworkError>,
  ...overrides,
});

const warns: string[] = [];
const makeCtx = (cache?: ContextCacheAdapter | null): NodeContext =>
  testNodeContext({
    runId: R("r1"),
    dagId: D("d1"),
    cache: cache ?? null,
    logger: { warn: (msg: string) => warns.push(msg), error: () => {} },
  });

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("runLlmCallPipeline", () => {
  it("cache hit with valid schema returns cached value, skips LLM call", async () => {
    let called = false;
    const cache = makeCache({
      get: async () => ({ hit: true, value: { answer: "cached" } }),
    });
    const callFn: LlmCallFn<Output> = async () => { called = true; return ok(makeLlmResponse({ answer: "fresh" })); };

    const result = await runLlmCallPipeline(baseConfig, callFn, makeCtx(cache));

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual({ answer: "cached" });
    expect(called).toBe(false);
  });

  it("cache hit with schema mismatch treats as miss, calls LLM", async () => {
    let called = false;
    const cache = makeCache({
      get: async () => ({ hit: true, value: { wrong: "shape" } }),
    });
    const callFn: LlmCallFn<Output> = async () => { called = true; return ok(makeLlmResponse({ answer: "fresh" })); };

    warns.length = 0;
    const result = await runLlmCallPipeline(baseConfig, callFn, makeCtx(cache));

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual({ answer: "fresh" });
    expect(called).toBe(true);
    expect(warns.some((w) => w.includes("schema validation"))).toBe(true);
  });

  it("cache read throws logs warning and falls through to LLM call", async () => {
    const cache = makeCache({
      get: async () => { throw new Error("redis down"); },
    });
    warns.length = 0;

    const result = await runLlmCallPipeline(baseConfig, makeCallFn({ answer: "ok" }), makeCtx(cache));

    expect(result.ok).toBe(true);
    expect(warns.some((w) => w.includes("Cache read failed"))).toBe(true);
  });

  it("successful LLM call returns output", async () => {
    const result = await runLlmCallPipeline(baseConfig, makeCallFn({ answer: "hi" }), makeCtx());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual({ answer: "hi" });
  });

  it("the behaviour is appended to the cache key — a prompt edit misses the old cache", async () => {
    const seenKeys: string[] = [];
    const cache = makeCache({
      get: async () => ({ hit: false }),
      set: async (key) => {
        seenKeys.push(key);
        return ok(undefined) as Result<void, FrameworkError>;
      },
    });

    await runLlmCallPipeline(
      { ...baseConfig, behaviour: testLlmBehaviour({ prompt: "aaaa" }) }, makeCallFn({ answer: "v1" }), makeCtx(cache));
    await runLlmCallPipeline(
      { ...baseConfig, behaviour: testLlmBehaviour({ prompt: "bbbb" }) }, makeCallFn({ answer: "v2" }), makeCtx(cache));

    expect(seenKeys).toHaveLength(2);
    for (const key of seenKeys) expect(key).toMatch(/^test-key:[0-9a-f]{16}$/);
    expect(seenKeys[0]).not.toBe(seenKeys[1]); // same caller key, different prompt version
  });

  it("a caller key and model containing the separator cannot spell another pair's key", async () => {
    const keyFor = async (cacheKey: string, model: string): Promise<string | undefined> => {
      let seen: string | undefined;
      const cache = makeCache({
        set: async (key) => {
          seen = key;
          return ok(undefined) as Result<void, FrameworkError>;
        },
      });
      await runLlmCallPipeline({ ...baseConfig, cacheKey, behaviour: testLlmBehaviour({ model }) }, makeCallFn({ answer: "v" }), makeCtx(cache));
      return seen;
    };

    const left = await keyFor("a:model:x", "y");
    const right = await keyFor("a", "x:model:y");
    expect(left).toBeDefined();
    expect(right).toBeDefined();
    expect(left).not.toBe(right);
  });

  it("cache write passes NO per-call TTL — the adapter's configured default governs", async () => {
    // Regression: a hardcoded TTL here silently overrode every DAG's
    // cacheTtlMs (the host adapter treats the per-call value as an override).
    let seenTtl: number | undefined | "unset" = "unset";
    const cache = makeCache({
      set: async (_key, _value, ttlSec) => {
        seenTtl = ttlSec;
        return ok(undefined) as Result<void, FrameworkError>;
      },
    });

    const result = await runLlmCallPipeline(baseConfig, makeCallFn({ answer: "hi" }), makeCtx(cache));

    expect(result.ok).toBe(true);
    expect(seenTtl).toBeUndefined(); // set was called, with no TTL argument
  });

  it("cache write .ok=false logs but still returns ok", async () => {
    const cache = makeCache({
      set: async () => err({ kind: "cache-error", operation: "SET", message: "disk full" }) as Result<void, FrameworkError>,
    });
    warns.length = 0;

    const result = await runLlmCallPipeline(baseConfig, makeCallFn({ answer: "ok" }), makeCtx(cache));

    expect(result.ok).toBe(true);
    expect(warns.some((w) => w.includes("Cache write failed"))).toBe(true);
  });

  it("cache write throws logs but still returns ok", async () => {
    const cache = makeCache({
      set: async () => { throw new Error("connection reset"); },
    });
    warns.length = 0;

    const result = await runLlmCallPipeline(baseConfig, makeCallFn({ answer: "ok" }), makeCtx(cache));

    expect(result.ok).toBe(true);
    expect(warns.some((w) => w.includes("Cache write threw"))).toBe(true);
  });

  it("output validation fails + retry succeeds on second attempt", async () => {
    let attempt = 0;
    const callFn: LlmCallFn<Output> = async () => {
      attempt++;
      if (attempt === 1) return ok(makeLlmResponse({ answer: 123 } as any)); // invalid
      return ok(makeLlmResponse({ answer: "valid" }));
    };

    const result = await runLlmCallPipeline(baseConfig, callFn, makeCtx());

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual({ answer: "valid" });
    expect(attempt).toBe(2);
  });

  it("output validation fails both attempts → retry-exhausted", async () => {
    const callFn: LlmCallFn<Output> = async () =>
      ok(makeLlmResponse({ answer: 999 } as any)); // always invalid

    const result = await runLlmCallPipeline(baseConfig, callFn, makeCtx());

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("retry-exhausted");
      if (result.error.kind === "retry-exhausted") {
        expect(result.error.attempts).toBe(2);
        expect(result.error.rootErrorKind).toBe("llm-output-invalid");
        expect(result.error.usage).toEqual(tokensOnly(20, 40));
      }
    }
  });

  it("disableValidationRetry=true → no retry on llm-output-invalid", async () => {
    let attempt = 0;
    const callFn: LlmCallFn<Output> = async () => {
      attempt++;
      return ok(makeLlmResponse({ answer: 999 } as any)); // invalid
    };

    const config = { ...baseConfig, disableValidationRetry: true };
    const result = await runLlmCallPipeline(config, callFn, makeCtx());

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("llm-output-invalid");
    expect(attempt).toBe(1); // no retry
  });

  it("does not warn that an OpenAI call's declared cache policy is inert", async () => {
    warns.length = 0;
    const ctx = { ...makeCtx(), llm: { ...stubLlmClient, provider: "openai" as const } };
    const result = await runLlmCallPipeline(
      { ...baseConfig, cache: { kind: "static-prefix", ttl: "5m" } },
      makeCallFn({ answer: "cold" }),
      ctx,
    );
    expect(result.ok).toBe(true);
    expect(warns.some((w) => w.includes("Prompt cache policy"))).toBe(false);
  });

  it("still warns that an Anthropic call's declared cache policy is inert", async () => {
    warns.length = 0;
    const ctx = { ...makeCtx(), llm: { ...stubLlmClient, provider: "anthropic" as const } };
    const result = await runLlmCallPipeline(
      { ...baseConfig, cache: { kind: "static-prefix", ttl: "5m" } },
      makeCallFn({ answer: "cold" }),
      ctx,
    );
    expect(result.ok).toBe(true);
    expect(warns.some((w) => w.includes("Prompt cache policy"))).toBe(true);
  });

  it("records a Response Cache hit on the span with zero usage", async () => {
    const cache = makeCache({ get: async () => ({ hit: true, value: { answer: "cached" } }) });
    const attributes: Record<string, unknown> = {};
    const events: { name: string; attrs: Record<string, unknown> }[] = [];
    const span = Object.assign(trace.wrapSpanContext(INVALID_SPAN_CONTEXT), {
      setAttribute: (name: string, value: unknown) => { attributes[name] = value; return span; },
      setAttributes: (attrs: Record<string, unknown>) => { Object.assign(attributes, attrs); return span; },
      addEvent: (name: string, attrs: Record<string, unknown>) => { events.push({ name, attrs }); return span; },
    });
    const active = trace.getActiveSpan;
    trace.getActiveSpan = () => span;
    try {
      const result = await runLlmCallPipeline(baseConfig, failingCallFn({ kind: "transient", nodeId: N("test-llm"), message: "must not be called" }), makeCtx(cache));
      expect(result).toEqual(ok({ answer: "cached" }));
    } finally {
      trace.getActiveSpan = active;
    }
    expect(attributes["ai.llm.cache_hit"]).toBe(true);
    expect(attributes["gen_ai.usage.input_tokens"]).toBe(0);
    expect(attributes["gen_ai.usage.output_tokens"]).toBe(0);
    expect(events.some((event) => event.name === "ai.llm.cost")).toBe(true);
  });

  it("records the usage of both attempts when FR-021 retries an invalid answer", async () => {
    let attempt = 0;
    const callFn: LlmCallFn<Output> = async () => {
      attempt++;
      if (attempt === 1) return ok({ ...makeLlmResponse({ answer: 123 } as never), ...tokensOnly(10, 20) });
      return ok({ ...makeLlmResponse({ answer: "valid" }), ...tokensOnly(3, 4) });
    };
    const attributes: Record<string, unknown> = {};
    const span = Object.assign(trace.wrapSpanContext(INVALID_SPAN_CONTEXT), {
      setAttribute: (name: string, value: unknown) => { attributes[name] = value; return span; },
      setAttributes: (attrs: Record<string, unknown>) => { Object.assign(attributes, attrs); return span; },
      addEvent: () => span,
    });
    const active = trace.getActiveSpan;
    trace.getActiveSpan = () => span;
    try {
      const result = await runLlmCallPipeline(baseConfig, callFn, makeCtx());
      expect(result).toEqual(ok({ answer: "valid" }));
      expect(attempt).toBe(2);
    } finally {
      trace.getActiveSpan = active;
    }
    expect(attributes["gen_ai.usage.input_tokens"]).toBe(13);
    expect(attributes["gen_ai.usage.output_tokens"]).toBe(24);
  });

  it("a deterministic validation error is not retried by FR-021", async () => {
    let attempt = 0;
    const deterministic: FrameworkError = { kind: "validation", nodeId: N("test-llm"), message: "schema construction failed" };
    const callFn: LlmCallFn<Output> = async () => {
      attempt++;
      return err(deterministic);
    };
    const result = await runLlmCallPipeline(baseConfig, callFn, makeCtx());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toEqual(deterministic);
    expect(attempt).toBe(1);
  });

  it("callFn returns err → propagates error unchanged", async () => {
    const error: FrameworkError = { kind: "transient", nodeId: N("test-llm"), message: "rate limited" };
    const result = await runLlmCallPipeline(baseConfig, failingCallFn(error), makeCtx());

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toEqual(error);
  });

  it("callFn returns request-rejected → no FR-021 repair retry, error unchanged", async () => {
    // The repair retry is for malformed LLM OUTPUT (`validation`). A refusal of
    // the caller's request gets the same answer on a second call.
    let attempt = 0;
    const error = frameworkError.requestRejected(N("test-llm"), "cvr", "CVR 123 not found");
    const callFn: LlmCallFn<Output> = async () => {
      attempt++;
      return err(error);
    };

    const result = await runLlmCallPipeline(baseConfig, callFn, makeCtx());

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toEqual(error);
    expect(attempt).toBe(1);
  });

  it("no cache on context → skips cache entirely, calls LLM", async () => {
    const result = await runLlmCallPipeline(baseConfig, makeCallFn({ answer: "no-cache" }), makeCtx(null));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual({ answer: "no-cache" });
  });
});

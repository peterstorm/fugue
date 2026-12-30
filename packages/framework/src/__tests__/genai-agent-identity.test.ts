/**
 * What GenAI-convention readers need from fugue's spans to recognise a run.
 * Azure AI Foundry's Traces view lists a trace by its root span's
 * `gen_ai.operation.name = invoke_agent` and `gen_ai.agent.id`; an LLM span
 * says who served it in `gen_ai.provider.name` (and the older `gen_ai.system`).
 */

import { testLlmBehaviour } from "./_llm-behaviour.js";
import { describe, it, expect, beforeEach, afterAll } from "bun:test";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { runSpanAttributes, startRunSpan } from "../dag-runtime/run-telemetry.js";
import { setFrameworkTracer, __resetFrameworkTracer } from "../tracing/global-tracer.js";
import {
  AI_DAG_ID,
  AI_RUN_ID,
  GEN_AI_AGENT_ID,
  GEN_AI_AGENT_NAME,
  GEN_AI_OPERATION_NAME,
  GEN_AI_PROVIDER_NAME,
  GEN_AI_REQUEST_MAX_TOKENS,
  GEN_AI_REQUEST_TEMPERATURE,
  GEN_AI_RESPONSE_FINISH_REASONS,
  GEN_AI_SYSTEM,
  genAiSystemOf,
} from "../tracing/semantic-conventions.js";
import { makeNodeContext } from "../shared/index.js";
import type { DagDef } from "../types/dag.js";
import { tokensOnly } from "../types/token-usage.js";
import { captureEnrichment } from "./_span-capture.js";
import { OpenAILlmClient } from "../llm/openai-client.js";
import { AnthropicLlmClient, type AnthropicSdkLike } from "../llm/anthropic-client.js";
import { context, trace, type Span } from "@opentelemetry/api";
import { withLlmSpan } from "../llm/spans.js";
import { runLlmCallPipeline } from "../nodes/llm-pipeline.js";
import { createEvalJudgeNode } from "../nodes/eval-judge.js";
import { nodeIdOfSpanName } from "../tracing/semantic-conventions.js";
import { dagId, nodeId, runId } from "../types/ids.js";
import { ok } from "../types/result.js";
import { z } from "zod";
import type { LlmClient } from "../types/llm.js";

/** Run `fn` with a recording span active and return the attributes set on it. */
const attributesSetDuring = async (fn: () => Promise<unknown>): Promise<Record<string, unknown>> => {
  const attributes: Record<string, unknown> = {};
  const span = {
    setAttribute: (k: string, v: unknown) => { attributes[k] = v; return span; },
    setAttributes: (attrs: Record<string, unknown>) => { Object.assign(attributes, attrs); return span; },
    addEvent: () => span,
    setStatus: () => span,
    end: () => {},
    isRecording: () => true,
  } as unknown as Span;
  await context.with(trace.setSpan(context.active(), span), fn);
  return attributes;
};

/** An LLM client answering every structured call with `output`, declaring `provider`. */
const answeringClient = (output: unknown, provider?: LlmClient["provider"]): LlmClient => ({
  ...(provider === undefined ? {} : { provider }),
  sendStructured: async () => ok({ output, rawText: JSON.stringify(output), ...tokensOnly(5, 1) }) as never,
  sendWithTools: async () => ok({ output, rawText: JSON.stringify(output), ...tokensOnly(5, 1) }) as never,
});

describe("the run span is a GenAI agent invocation of the DAG", () => {
  it("carries invoke_agent and the DAG id as agent id and name, beside the framework's own attributes", () => {
    expect(runSpanAttributes(dagId("observability-triage"), runId("run-1"))).toMatchObject({
      [GEN_AI_OPERATION_NAME]: "invoke_agent",
      [GEN_AI_AGENT_ID]: "observability-triage",
      [GEN_AI_AGENT_NAME]: "observability-triage",
      [AI_DAG_ID]: "observability-triage",
      [AI_RUN_ID]: "run-1",
    });
  });

  describe("on the span a run actually opens", () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });

    beforeEach(() => {
      exporter.reset();
      setFrameworkTracer(provider.getTracer("agent-identity-test"));
    });
    afterAll(() => {
      __resetFrameworkTracer();
    });

    it("startRunSpan opens run:<dagId> with the agent identity", async () => {
      const dag = { id: "observability-triage" } as unknown as DagDef;
      const ctx = makeNodeContext({ runId: "run-7", dagId: "observability-triage" });

      await startRunSpan(dag, ctx, async (root) => { root.end(); });

      const [root] = exporter.getFinishedSpans();
      expect(root?.name).toBe("run:observability-triage");
      expect(root?.attributes[GEN_AI_OPERATION_NAME]).toBe("invoke_agent");
      expect(root?.attributes[GEN_AI_AGENT_ID]).toBe("observability-triage");
      expect(root?.attributes[AI_RUN_ID]).toBe("run-7");
    });
  });
});

describe("an LLM span names its provider", () => {
  const opts = { model: "gpt-4o-mini", system: "s", user: "u", usage: tokensOnly(10, 2), contentFilter: null };

  it("Azure OpenAI: provider name azure.ai.openai, system az.ai.openai", () => {
    const { attributes } = captureEnrichment({ ...opts, provider: "azure.ai.openai" });
    expect(attributes[GEN_AI_PROVIDER_NAME]).toBe("azure.ai.openai");
    expect(attributes[GEN_AI_SYSTEM]).toBe("az.ai.openai");
  });

  it("OpenAI and Anthropic keep their own name under both attributes", () => {
    for (const provider of ["openai", "anthropic"] as const) {
      const { attributes } = captureEnrichment({ ...opts, provider });
      expect(attributes[GEN_AI_PROVIDER_NAME]).toBe(provider);
      expect(attributes[GEN_AI_SYSTEM]).toBe(provider);
    }
  });

  it("a client that declares no provider is traced as unknown, with no provider name", () => {
    const { attributes } = captureEnrichment(opts);
    expect(attributes[GEN_AI_SYSTEM]).toBe("unknown");
    expect(GEN_AI_PROVIDER_NAME in attributes).toBe(false);
  });

  it("maps only Azure OpenAI to a different legacy system name", () => {
    expect(genAiSystemOf("azure.ai.openai")).toBe("az.ai.openai");
    expect(genAiSystemOf("openai")).toBe("openai");
  });
});

describe("the provider reaches every LLM span", () => {
  it("withLlmSpan stamps the client's provider: Azure OpenAI as azure.ai.openai / az.ai.openai", async () => {
    const attributes = await attributesSetDuring(() =>
      withLlmSpan(null, { provider: "azure.ai.openai", model: "gpt-4o-mini", operation: "chat" }, async () => undefined));
    expect(attributes[GEN_AI_PROVIDER_NAME]).toBe("azure.ai.openai");
    expect(attributes[GEN_AI_SYSTEM]).toBe("az.ai.openai");
  });

  it("an LLM node's span names the provider of ctx.llm, or unknown when the client declares none", async () => {
    const schema = z.object({ ok: z.boolean() });
    const run = (client: LlmClient) =>
      attributesSetDuring(() =>
        runLlmCallPipeline(
          { nodeId: nodeId("classify"), behaviour: testLlmBehaviour({ model: "gpt-4o-mini" }), outputSchema: schema, prompts: { system: "s", user: "u" }, cacheKey: "k" },
          () => client.sendStructured({ system: "s", user: "u", model: "gpt-4o-mini", schema, nodeId: nodeId("classify") }),
          makeNodeContext({ runId: "r", dagId: "d", llm: client }),
        ));
    const azure = await run(answeringClient({ ok: true }, "azure.ai.openai"));
    expect(azure[GEN_AI_PROVIDER_NAME]).toBe("azure.ai.openai");
    expect(azure[GEN_AI_SYSTEM]).toBe("az.ai.openai");

    const anonymous = await run(answeringClient({ ok: true }));
    expect(anonymous[GEN_AI_SYSTEM]).toBe("unknown");
    expect(GEN_AI_PROVIDER_NAME in anonymous).toBe(false);
  });

  it("an eval judge's span names the judging client's provider", async () => {
    const verdict = { score: 1, criteria_scores: [{ name: "accuracy", score: 1 }], failed_criteria: [], reason: "fine" };
    const judge = createEvalJudgeNode({ id: "judge", criteria: ["accuracy"] });
    const client = answeringClient(verdict, "anthropic");
    const attributes = await attributesSetDuring(() =>
      judge.run({ q: 1 }, { a: 1 }, makeNodeContext({ runId: "r", dagId: "d", llm: client })));
    expect(attributes[GEN_AI_PROVIDER_NAME]).toBe("anthropic");
    expect(attributes[GEN_AI_SYSTEM]).toBe("anthropic");
  });
});

describe("an Anthropic call's span", () => {
  it("says what was asked for and why the answer ended", async () => {
    const reply = {
      id: "msg_1", model: "claude-served", stop_reason: "end_turn",
      content: [{ type: "text", text: "{}" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    const sdk = { messages: { create: async () => reply } } as unknown as AnthropicSdkLike;
    const attributes = await attributesSetDuring(() =>
      new AnthropicLlmClient(sdk).sendStructured({
        system: "s", user: "u", model: "claude-asked", schema: z.object({}), nodeId: nodeId("n"), temperature: 0,
      }));
    expect(attributes).toMatchObject({
      [GEN_AI_REQUEST_MAX_TOKENS]: 16384,
      [GEN_AI_REQUEST_TEMPERATURE]: 0,
      [GEN_AI_RESPONSE_FINISH_REASONS]: ["end_turn"],
    });
  });
});

describe("a node attempt's span name", () => {
  it("names its node; the bare prefix and other names name none", () => {
    expect(nodeIdOfSpanName("node:classify")).toBe("classify");
    expect(nodeIdOfSpanName("node:")).toBeNull();
    expect(nodeIdOfSpanName("llm:chat")).toBeNull();
  });
});

describe("each client declares who serves it", () => {
  it("OpenAI client: azure.ai.openai with an Azure api version, openai without", () => {
    expect(new OpenAILlmClient({ apiKey: "k", baseUrl: "https://x.openai.azure.com/openai/deployments/d", apiVersion: "2025-03-01-preview" }).provider)
      .toBe("azure.ai.openai");
    expect(new OpenAILlmClient({ apiKey: "k", baseUrl: "https://api.openai.com/v1" }).provider).toBe("openai");
  });

  it("Anthropic client: anthropic", () => {
    const sdk: AnthropicSdkLike = { messages: { create: async () => { throw new Error("not called"); } } };
    expect(new AnthropicLlmClient(sdk).provider).toBe("anthropic");
  });
});

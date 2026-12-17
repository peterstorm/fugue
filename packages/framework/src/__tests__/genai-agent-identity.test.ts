/**
 * What GenAI-convention readers need from fugue's spans to recognise a run.
 * Azure AI Foundry's Traces view lists a trace by its root span's
 * `gen_ai.operation.name = invoke_agent` and `gen_ai.agent.id`; an LLM span
 * says who served it in `gen_ai.provider.name` (and the older `gen_ai.system`).
 */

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
  GEN_AI_SYSTEM,
  genAiSystemOf,
} from "../tracing/semantic-conventions.js";
import { makeNodeContext } from "../shared/index.js";
import type { DagDef } from "../types/dag.js";
import { tokensOnly } from "../types/token-usage.js";
import { captureEnrichment } from "./_span-capture.js";
import { OpenAILlmClient } from "../llm/openai-client.js";
import { AnthropicLlmClient, type AnthropicSdkLike } from "../llm/anthropic-client.js";

describe("the run span is a GenAI agent invocation of the DAG", () => {
  it("carries invoke_agent and the DAG id as agent id and name, beside the framework's own attributes", () => {
    expect(runSpanAttributes("observability-triage", "run-1")).toMatchObject({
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

import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import type { Attributes } from "@opentelemetry/api";
import { ExportResultCode } from "@opentelemetry/core";
import { resourceFromAttributes } from "@opentelemetry/resources";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-base";
import { gateSpanContent, withContentGate } from "./content-gate.js";
import { IDENTITY_FILTER, piiScrubber, type ContentFilter } from "./content-filter.js";
import { initTracing } from "./init.js";
import { otelTracer } from "./otel-tracer.js";
import {
  AI_EVAL_JUDGE_OUTCOME,
  AI_EVAL_JUDGE_SCORE,
  AI_NODE_ID,
  AI_RUN_ID,
  CONTENT_ATTRIBUTES,
  AI_ERROR_KIND,
  GEN_AI_TOOL_NAME,
} from "./semantic-conventions.js";
import { enrichLlmSpan } from "./span-enrich.js";
import { withTracedCapability } from "./capability-tracing.js";
import type { CapabilityHandle } from "../types/capability-handle.js";
import type { Capability } from "../types/node.js";
import { setToolIoAttributes, withToolSpan } from "../llm/spans.js";
import { __resetFrameworkLogger, setFrameworkLogger } from "../logger.js";
import { alwaysOn } from "../observer/policy.js";
import { withTracedNodeSpan } from "../dag-runtime/node-span.js";
import { closeRootSpan, startRunSpan } from "../dag-runtime/run-telemetry.js";
import { runEvalJudges } from "../dag-runtime/eval-judges.js";
import type { DagDef } from "../types/dag.js";
import type { DagId, RunId } from "../types/ids.js";
import type { EvalJudgeNodeDef } from "../nodes/eval-judge.js";
import { nodeId } from "../types/ids.js";
import { ok } from "../types/result.js";
import { testNodeContext } from "../__tests__/_context-factories.js";

const SECRET = "SECRET-marker";

type SpanData = Pick<ReadableSpan, "attributes" | "events" | "links" | "status" | "name">;
const spanContext = { traceId: "1".repeat(32), spanId: "2".repeat(16), traceFlags: 1 };
const spanOf = (data: Partial<SpanData>): ReadableSpan => ({
  name: "s",
  kind: 0,
  spanContext: () => spanContext,
  startTime: [1, 0],
  endTime: [3, 0],
  duration: [2, 0],
  ended: true,
  status: { code: 0 },
  attributes: {},
  events: [],
  links: [],
  resource: resourceFromAttributes({ "service.name": "t" }),
  instrumentationScope: { name: "scope" },
  droppedAttributesCount: 1,
  droppedEventsCount: 2,
  droppedLinksCount: 3,
  ...data,
});
const seen = ({ name, attributes, events, links, status }: ReadableSpan): SpanData => ({ name, attributes, events, links, status });

const secretText = fc.string().map((s) => `${s}${SECRET}${s}`);
const harmless = fc.oneof(fc.integer(), fc.boolean());
const contentValue = fc.oneof(secretText, fc.array(secretText, { minLength: 1 }));
// Prefixed, so a generated key is never one of the known metadata names.
const eventKey = fc.string({ maxLength: 12 }).map((s) => `app.${s}`);

const spanArb: fc.Arbitrary<ReadableSpan> = fc
  .record({
    contentAttributes: fc.dictionary(fc.constantFrom(...CONTENT_ATTRIBUTES), contentValue),
    otherAttributes: fc.dictionary(eventKey, fc.oneof(fc.string(), harmless)),
    events: fc.array(fc.dictionary(eventKey, fc.oneof(contentValue, harmless))),
    links: fc.array(fc.dictionary(eventKey, fc.oneof(contentValue, harmless))),
    message: fc.option(secretText, { nil: undefined }),
  })
  .map(({ contentAttributes, otherAttributes, events, links, message }) =>
    spanOf({
      name: "node:n",
      attributes: { ...otherAttributes, ...contentAttributes } as Attributes,
      events: events.map((attributes) => ({ name: "e", time: [0, 0] as [number, number], attributes: attributes as Attributes })),
      links: links.map((attributes) => ({ context: spanContext, attributes: attributes as Attributes })),
      status: { code: 2, ...(message === undefined ? {} : { message }) },
    }),
  );

const upperCase: ContentFilter = (s) => s.toUpperCase();
const filterArb = fc.constantFrom<ContentFilter | null>(null, IDENTITY_FILTER, piiScrubber, upperCase);

describe("gateSpanContent", () => {
  it("with no filter, no content text is left anywhere in the span", async () => {
    await fc.assert(fc.property(spanArb, (span) => {
      expect(JSON.stringify(seen(gateSpanContent(span, null)))).not.toContain(SECRET);
    }));
  });

  it("what a filter lets through is its result, never the text it was given", async () => {
    const mask: ContentFilter = (s) => s.replaceAll(SECRET, "MASKED");
    const masked = (data: SpanData): unknown => JSON.parse(JSON.stringify(data).replaceAll(SECRET, "MASKED"));
    await fc.assert(fc.property(spanArb, (span) => {
      expect(JSON.parse(JSON.stringify(seen(gateSpanContent(span, mask))))).toEqual(masked(seen(span)));
    }));
  });

  it("withholds each content attribute by name", () => {
    const names = ["gen_ai.tool.call.arguments", "gen_ai.tool.call.result", "ai.freshness.witness_value", "ai.freshness.conditioned_on_value"];
    const gated = gateSpanContent(spanOf({ attributes: Object.fromEntries(names.map((name) => [name, SECRET])) }), null);
    expect(gated.attributes).toEqual(Object.fromEntries(names.map((name) => [`${name}_redacted`, "true"])));
  });

  it("withholds a whole list when the filter fails on one of its strings", () => {
    const failsOnSecret: ContentFilter = (s) => { if (s === SECRET) throw new Error("no"); return s; };
    const span = spanOf({ events: [{ name: "e", time: [0, 0], attributes: { mixed: ["a", SECRET, "b"], fine: ["a", "b"] } }] });
    expect(gateSpanContent(span, failsOnSecret).events[0]?.attributes).toEqual({ mixed_redacted: "true", fine: ["a", "b"] });
  });

  it("an exporter that prints its spans cannot reach the withheld text", async () => {
    await fc.assert(fc.property(spanArb, (span) => {
      expect(inspect(gateSpanContent(span, null), { depth: null, showHidden: true })).not.toContain(SECRET);
    }));
  });

  it("carries every other field over", () => {
    const { spanContext: before, ...fields } = { ...spanOf({}), parentSpanContext: spanContext };
    const { spanContext: after, ...gatedFields } = gateSpanContent({ ...fields, spanContext: before }, null);
    expect(gatedFields).toEqual(fields);
    expect(after()).toEqual(before());
  });

  it("only the framework's own events have strings that pass", () => {
    const attributes = { status: SECRET, role: SECRET, criteria: SECRET, "ai.prompt_name": SECRET, "exception.type": SECRET };
    const gated = gateSpanContent(spanOf({ events: [{ name: "app.event", time: [0, 0], attributes }] }), null);
    expect(JSON.stringify(seen(gated))).not.toContain(SECRET);
  });

  it("a filter that throws withholds, exactly as no filter does", async () => {
    const broken: ContentFilter = () => { throw new Error(SECRET); };
    await fc.assert(fc.property(spanArb, (span) => {
      expect(seen(gateSpanContent(span, broken))).toEqual(seen(gateSpanContent(span, null)));
    }));
  });

  it("IDENTITY_FILTER lets the span through unchanged", async () => {
    await fc.assert(fc.property(spanArb, (span) => {
      expect(seen(gateSpanContent(span, IDENTITY_FILTER))).toEqual(seen(span));
    }));
  });

  it("gating a gated span changes nothing", async () => {
    await fc.assert(fc.property(spanArb, filterArb, (span, filter) => {
      const once = gateSpanContent(span, filter);
      expect(seen(gateSpanContent(once, filter))).toEqual(seen(once));
    }));
  });

  it("never changes the span it was given", async () => {
    await fc.assert(fc.property(spanArb, filterArb, (span, filter) => {
      const before = structuredClone(seen(span));
      gateSpanContent(span, filter);
      expect(seen(span)).toEqual(before);
    }));
  });

  it("keeps what names and classifies, and marks what it withheld", () => {
    const gated = gateSpanContent(
      spanOf({
        name: "run:d",
        attributes: { [AI_RUN_ID]: "run-1", "gen_ai.tool.call.arguments": SECRET },
        events: [
          { name: "exception", time: [0, 0], attributes: { "exception.type": "TypeError", "exception.message": SECRET, "exception.stacktrace": SECRET } },
          { name: "ai.node.output", time: [0, 0], attributes: { status: "error", data_redacted: "true", error: SECRET } },
          { name: "bare", time: [0, 0] },
        ],
        status: { code: 2, message: SECRET },
      }),
      null,
    );
    expect(gated.attributes).toEqual({ [AI_RUN_ID]: "run-1", "gen_ai.tool.call.arguments_redacted": "true" });
    expect(gated.events.map((e) => e.attributes)).toEqual([
      { "exception.type": "TypeError", "exception.message": "[redacted]", "exception.stacktrace": "[redacted]" },
      { status: "error", data_redacted: "true", error_redacted: "true" },
      undefined,
    ]);
    expect(gated.status).toEqual({ code: 2 });
  });

  it("a `_redacted` name does not smuggle text past the gate", () => {
    const span = spanOf({ name: "s", attributes: {}, events: [{ name: "e", time: [0, 0], attributes: { note_redacted: SECRET } }], status: { code: 0 } });
    expect(JSON.stringify(seen(gateSpanContent(span, null)))).not.toContain(SECRET);
  });
});

describe("withContentGate", () => {
  afterEach(() => __resetFrameworkLogger());

  it("warns once when the filter throws, without quoting the text", () => {
    const warnings: string[] = [];
    const ignore = () => {};
    setFrameworkLogger({ debug: ignore, info: ignore, error: ignore, warn: (message, ...rest) => { warnings.push([message, ...rest].join(" ")); } });
    const exported: ReadableSpan[] = [];
    const inner: SpanExporter = { export: (spans, done) => { exported.push(...spans); done({ code: ExportResultCode.SUCCESS }); }, shutdown: async () => {} };
    const gated = withContentGate(inner, (text) => { throw new Error(text); });
    const span = spanOf({ status: { code: 2, message: SECRET } });
    gated.export([span, span], ignore);
    gated.export([span], ignore);
    expect(warnings).toHaveLength(1);
    expect(warnings.join()).not.toContain(SECRET);
    expect(exported.map((s) => s.status)).toEqual([{ code: 2 }, { code: 2 }, { code: 2 }]);
  });

  it("passes the result, the shutdown and the flush through, also for an exporter without a flush", async () => {
    const calls: string[] = [];
    const inner: SpanExporter = {
      export: (_spans, done) => done({ code: ExportResultCode.FAILED }),
      shutdown: async () => { calls.push("shutdown"); },
    };
    const gated = withContentGate(inner, null);
    gated.export([], (result) => calls.push(`code ${result.code}`));
    await gated.forceFlush?.();
    await withContentGate({ ...inner, forceFlush: async () => { calls.push("flush"); } }, null).forceFlush?.();
    await gated.shutdown();
    expect(calls).toEqual([`code ${ExportResultCode.FAILED}`, "flush", "shutdown"]);
  });
});

/**
 * Drive the framework's span writers with {@link SECRET} as the data: LLM
 * enrichment, tool, `ctx.tracer`, traced capability, node, judge and run spans.
 * Returns what the exporter was handed.
 */
const exportedOfAFailingRun = async (contentFilter: ContentFilter | null): Promise<readonly SpanData[]> => {
  const exported: SpanData[] = [];
  const handle = await initTracing({
    exporter: { export: (spans, done) => { exported.push(...spans.map(seen)); done({ code: ExportResultCode.SUCCESS }); }, shutdown: async () => {} },
    policy: alwaysOn(),
    contentFilter,
  });
  const ctx = testNodeContext({ runId: "run-1" as RunId, dagId: "d" as DagId, contentFilter });
  const node = (id: string, kind: string, body: Parameters<typeof withTracedNodeSpan>[5]) =>
    withTracedNodeSpan(id, kind, { in: SECRET }, contentFilter, { kind: "none" }, body);
  const judge = {
    id: "judge",
    config: { criteria: ["tone"] },
    run: async () => ({ outcome: "failed", score: 0.2, criteriaScores: {}, failedCriteria: ["tone"], reason: SECRET }),
  } as unknown as EvalJudgeNodeDef;
  const crashingJudge = { id: "crashing", config: { criteria: [] }, run: async () => { throw new Error(SECRET); } } as unknown as EvalJudgeNodeDef;
  const traced = withTracedCapability({ name: "db", client: { query: async () => { throw new Error(SECRET); } } } as unknown as CapabilityHandle<Capability>) as unknown as { client: { query: () => Promise<unknown> } };
  try {
    await startRunSpan({ id: "d" } as unknown as DagDef, ctx, async (root) => {
      await withToolSpan(otelTracer, { toolName: "lookup", toolCallId: "c1" }, async () => {
        setToolIoAttributes({ q: SECRET }, { row: SECRET }, true);
      });
      await otelTracer.withSpan("llm", "CHAT_MODEL", async () => {
        const usage = { tokensIn: 1, tokensOut: 1, cacheWriteTokens: 0, cacheReadTokens: 0 };
        enrichLlmSpan({ model: "m", system: SECRET, user: SECRET, thinking: SECRET, usage, contentFilter });
      });
      await traced.client.query().catch(() => {});
      await otelTracer.withSpan("app", "chain", async () => { throw new Error(SECRET); }).catch(() => {});
      await node("thrown", "fetch", async () => { throw new Error(SECRET); });
      await node("failed", "fetch", async () => ({ ok: false, error: { kind: "validation", nodeId: nodeId("failed"), message: SECRET } }));
      await node("guard", "guardrail", async () => ok({ passed: false, warnings: [SECRET] }));
      await runEvalJudges([judge, crashingJudge], { in: SECRET }, { out: SECRET }, new Map(), ctx);
      closeRootSpan(root, { kind: "error", error: { kind: "validation", nodeId: nodeId("failed"), message: SECRET } });
    });
    await handle.flush();
  } finally {
    await handle.shutdown();
  }
  return exported;
};

describe("initTracing's content gate, over the framework's span writers", () => {
  it("with no filter nothing of the data is exported, and each failure is still named", async () => {
    const spans = await exportedOfAFailingRun(null);
    expect(JSON.stringify(spans)).not.toContain(SECRET);
    const attribute = (name: string, key: string) => spans.find((s) => s.name === name)?.attributes[key];
    expect(attribute("node:thrown", AI_ERROR_KIND)).toBe("node-crash");
    expect(attribute("node:failed", AI_ERROR_KIND)).toBe("validation");
    expect(attribute("node:guard", AI_ERROR_KIND)).toBe("guardrail-failed");
    expect(attribute("run:d", AI_ERROR_KIND)).toBe("validation");
    expect(attribute("eval-judge:judge", AI_EVAL_JUDGE_OUTCOME)).toBe("failed");
    expect(attribute("eval-judge:judge", AI_EVAL_JUDGE_SCORE)).toBe(0.2);
    expect(attribute("eval-judge:crashing", AI_EVAL_JUDGE_OUTCOME)).toBe("crash");
    expect(attribute("eval-judge:crashing", AI_EVAL_JUDGE_SCORE)).toBeUndefined();
    expect(attribute("node:guard", AI_NODE_ID)).toBe("guard");
    expect(attribute("execute_tool lookup", GEN_AI_TOOL_NAME)).toBe("lookup");
  });

  it("with a filter each span carries what the filter made of the data", async () => {
    const spans = await exportedOfAFailingRun((s) => s.replaceAll(SECRET, "MASKED"));
    expect(JSON.stringify(spans)).not.toContain(SECRET);
    expect(spans.filter((s) => !JSON.stringify(s).includes("MASKED")).map((s) => s.name)).toEqual([]);
  });

  it("with IDENTITY_FILTER each of those spans carries the data, so the test above has something to miss", async () => {
    const spans = await exportedOfAFailingRun(IDENTITY_FILTER);
    expect(spans).toHaveLength(10);
    expect(spans.filter((s) => !JSON.stringify(s).includes(SECRET)).map((s) => s.name)).toEqual([]);
  });

  it("a caller that leaves the filter out exports no content", async () => {
    const spans = await exportedOfAFailingRun(undefined as unknown as null);
    expect(spans).toHaveLength(10);
    expect(JSON.stringify(spans)).not.toContain(SECRET);
  });
});

/**
 * The trace tail-sampler and the `BufferedObserver` evaluate ONE persistence
 * policy for the same run, each over its own summary: the sampler from the
 * run's spans, the observer from its events. If the two summaries disagree on
 * what the policy reads, a run's spans and its domain events are kept and
 * dropped independently — the orphans the shared policy exists to prevent
 * (FR-021, SC-010).
 *
 * The run is generated once as its node attempts (one `node-start` and one
 * `node:<id>` span per attempt) plus unrelated spans whose names repeat (several
 * LLM calls inside one node), then rendered both ways.
 */

import { describe, it, expect } from "bun:test";
import * as fc from "fast-check";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-base";
import { TailSamplingProcessor } from "../observer/tail-sampling-processor.js";
import { computeRunSummary } from "../observer/buffered.js";
import { anyOf, errorOnly, hadRetry, type PersistencePolicy } from "../observer/policy.js";
import type { RunSummary } from "../observer/run-summary.js";
import type { ObserverEvent } from "../types/events.js";
import { dagId, nodeId, runId } from "../types/ids.js";
import { AI_RUN_ID, nodeSpanName } from "../tracing/semantic-conventions.js";

type GeneratedRun = Readonly<{
  attempts: readonly string[];
  otherSpanNames: readonly string[];
  status: "ok" | "error";
}>;

const nodeIdArb = fc.constantFrom("classify", "route", "fetch", "summarize");
const runArb: fc.Arbitrary<GeneratedRun> = fc.record({
  attempts: fc.array(nodeIdArb, { maxLength: 12 }),
  otherSpanNames: fc.array(fc.constantFrom("llm:chat", "capability:http", "audit.write"), { maxLength: 8 }),
  status: fc.constantFrom("ok", "error"),
});

const RUN = "run-1";
const DAG = dagId("demo");
const T0 = new Date(0);

const eventsOf = (run: GeneratedRun): readonly ObserverEvent[] =>
  run.attempts.flatMap((id): ObserverEvent[] => [
    { type: "node-start", runId: runId(RUN), dagId: DAG, nodeId: nodeId(id), sideEffects: { kind: "none" }, timestamp: T0 },
    {
      type: "node-end",
      runId: runId(RUN),
      dagId: DAG,
      nodeId: nodeId(id),
      sideEffects: { kind: "none" },
      timestamp: T0,
      duration: 1,
      output: null,
    },
  ]);

let spanSeq = 0;
const span = (name: string, parent: string | undefined, statusCode = 0, attributes: Record<string, unknown> = {}): ReadableSpan =>
  ({
    spanContext: () => ({ traceId: "trace-1", spanId: `s-${++spanSeq}`, traceFlags: 1, isRemote: false }),
    parentSpanContext: parent === undefined ? undefined : { spanId: parent },
    name,
    status: { code: statusCode },
    startTime: [1000, 0],
    endTime: [1001, 0],
    attributes,
  }) as unknown as ReadableSpan;

/** The span-side summary, as the tail-sampler computes it for the run's trace. */
const spanSummaryOf = (run: GeneratedRun): RunSummary => {
  let seen: RunSummary | undefined;
  const recording: PersistencePolicy = { shouldFlush: (s) => { seen = s; return false; } };
  const exporter: SpanExporter = { export: (_s, cb) => cb({ code: 0 }), shutdown: async () => {} };
  const processor = new TailSamplingProcessor(exporter, recording);
  for (const id of run.attempts) processor.onEnd(span(nodeSpanName(id), "root"));
  for (const name of run.otherSpanNames) processor.onEnd(span(name, "root"));
  processor.onEnd(span("run:demo", undefined, run.status === "error" ? 2 : 0, { [AI_RUN_ID]: RUN }));
  if (seen === undefined) throw new Error("the tail-sampler never evaluated the policy");
  return seen;
};

const eventSummaryOf = (run: GeneratedRun): RunSummary =>
  computeRunSummary(eventsOf(run), {
    type: "run-end",
    runId: runId(RUN),
    dagId: DAG,
    timestamp: T0,
    duration: 1,
    status: run.status,
  });

describe("span-side and event-side run summaries agree on what the policy reads", () => {
  // The generated runs attempt every node they touch. A node skipped on a
  // checkpoint has an event but no span, so nodeCount differs for it by design
  // (RunSummary.nodeCount); the shared policies read status and retries.
  it("retries and status are equal for every run, and node count for runs of attempted nodes", async () => {
    await fc.assert(
      fc.property(runArb, (run) => {
        const fromSpans = spanSummaryOf(run);
        const fromEvents = eventSummaryOf(run);
        expect(fromSpans.retryCount).toBe(fromEvents.retryCount);
        expect(fromSpans.nodeCount).toBe(fromEvents.nodeCount);
        expect(fromSpans.status).toBe(fromEvents.status);
        expect(fromSpans.runId).toBe(fromEvents.runId);
      }),
    );
  });

  it("the host's errors-and-retries policy decides alike on both sides", async () => {
    const policy = anyOf(errorOnly(), hadRetry());
    await fc.assert(
      fc.property(runArb, (run) => {
        expect(policy.shouldFlush(spanSummaryOf(run))).toBe(policy.shouldFlush(eventSummaryOf(run)));
      }),
    );
  });

  it("repeated LLM spans inside one attempt are not retries", () => {
    const run: GeneratedRun = { attempts: ["classify"], otherSpanNames: ["llm:chat", "llm:chat", "llm:chat"], status: "ok" };
    expect(spanSummaryOf(run).retryCount).toBe(0);
  });

  it("a node attempted three times is two retries on both sides", () => {
    const run: GeneratedRun = { attempts: ["classify", "classify", "classify", "route"], otherSpanNames: [], status: "ok" };
    expect(spanSummaryOf(run).retryCount).toBe(2);
    expect(eventSummaryOf(run).retryCount).toBe(2);
  });
});

import { describe, it, expect } from "bun:test";
import * as fc from "fast-check";
import {
  applicationIdOf,
  findMlflowTrace,
  foundryMissing,
  foundryRunQuery,
  parseQueryId,
  parseRunResponse,
  summarizeFoundryRows,
  type QueryId,
} from "./smoke-logic.js";

const id = (raw: string): QueryId => {
  const parsed = parseQueryId(raw);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
};

const RUN = id("3adaebf3-0488-46f4-90ac-8723c74292c7");
const DAG = id("observability-triage");

describe("parseQueryId", () => {
  it("accepts plain ids and refuses anything that could leave a KQL string literal", () => {
    expect(parseQueryId("run-1_A").ok).toBe(true);
    fc.assert(
      fc.property(fc.string({ minLength: 1 }).filter((s) => /[^A-Za-z0-9_-]/.test(s)), (raw) => {
        expect(parseQueryId(raw).ok).toBe(false);
      }),
    );
  });
});

describe("parseRunResponse", () => {
  it("reads the run id and output of a successful run", () => {
    const parsed = parseRunResponse({ ok: true, data: { queue: "billing" }, runId: RUN, durationMs: 12 });
    expect(parsed).toEqual({ ok: true, value: { runId: RUN, output: { queue: "billing" } } });
  });

  it("refuses an error envelope", () => {
    expect(parseRunResponse({ ok: false, error: "unauthorized" }).ok).toBe(false);
  });
});

describe("findMlflowTrace", () => {
  const search = (preview: string) => ({
    traces: [
      {
        trace_id: "tr-1",
        state: "OK",
        request_preview: preview,
        trace_metadata: { "mlflow.trace.tokenUsage": "{\"total_tokens\": 173}" },
      },
    ],
  });

  it("finds the trace whose root previews the run id", () => {
    expect(findMlflowTrace(search(`{"ai.dag.id": "${DAG}", "ai.run.id": "${RUN}"}`), RUN)).toEqual({
      ok: true,
      value: { kind: "found", traceId: "tr-1", state: "OK", tokenUsage: "{\"total_tokens\": 173}" },
    });
  });

  it("reports absent when no trace carries the run id, and an empty search as absent", () => {
    expect(findMlflowTrace(search(`{"ai.run.id": "other-run"}`), RUN)).toEqual({ ok: true, value: { kind: "absent" } });
    expect(findMlflowTrace({ next_page_token: null }, RUN)).toEqual({ ok: true, value: { kind: "absent" } });
  });
});

describe("applicationIdOf", () => {
  it("reads the ApplicationId field", () => {
    expect<unknown>(applicationIdOf("InstrumentationKey=k;IngestionEndpoint=https://x/;ApplicationId=a023c650-e0ae")).toEqual({
      ok: true,
      value: "a023c650-e0ae",
    });
  });

  it("refuses a connection string without one", () => {
    expect(applicationIdOf("InstrumentationKey=k;IngestionEndpoint=https://x/").ok).toBe(false);
  });
});

describe("foundryRunQuery", () => {
  it("scopes every table to the run, the DAG and the time the run started", () => {
    const query = foundryRunQuery(RUN, DAG, new Date("2026-12-17T09:38:00Z"));
    expect(query).toContain(`customDimensions["ai.run.id"]) == "${RUN}"`);
    expect(query).toContain(`customDimensions["runId"]) == "${RUN}"`);
    expect(query).toContain(`customDimensions["dagId"]) == "${DAG}"`);
    expect(query.match(/datetime\(2026-12-17T09:38:00\.000Z\)/g)).toHaveLength(4);
  });
});

describe("summarizeFoundryRows and foundryMissing", () => {
  const response = (rows: readonly (readonly [string, string, string])[]) => ({ tables: [{ rows }] });
  const COMPLETE = [
    ["span", `run:${DAG}`, "fugue-host"],
    ["span", "node:classify", "fugue-host"],
    ["span", "node:route", "fugue-host"],
    ["event", "fugue.run.summary", "fugue-host"],
    ["metric", "fugue.run.latency_ms", "fugue-host"],
  ] as const;

  it("a complete run misses nothing", () => {
    const finding = summarizeFoundryRows(response(COMPLETE));
    expect(finding.ok && foundryMissing(finding.value, DAG, "fugue-host")).toEqual([]);
  });

  it("names what has not arrived", () => {
    const finding = summarizeFoundryRows(response([["span", `run:${DAG}`, "fugue-host"]]));
    expect(finding.ok && foundryMissing(finding.value, DAG, "fugue-host")).toEqual([
      "span node:classify",
      "event fugue.run.summary",
      "metric fugue.run.latency_ms",
    ]);
  });

  it("flags telemetry under another role name, as when events are not named like the spans", () => {
    const finding = summarizeFoundryRows(
      response([...COMPLETE.filter(([kind]) => kind !== "event"), ["event", "fugue.run.summary", "unknown_service:bun"]]),
    );
    expect(finding.ok && foundryMissing(finding.value, DAG, "fugue-host")).toEqual([
      "role unknown_service:bun (expected only fugue-host)",
    ]);
  });

  it("refuses a response that is not a query result", () => {
    expect(summarizeFoundryRows({ error: { code: "PathNotFoundError" } }).ok).toBe(false);
  });
});

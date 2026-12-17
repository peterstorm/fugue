import { describe, it, expect } from "bun:test";
import * as fc from "fast-check";
import { ok, err, type Result } from "@fuguejs/framework";
import {
  applicationIdOf,
  expectationOf,
  findMlflowTrace,
  foundryMissing,
  foundryRunQuery,
  parseBackends,
  parseJson,
  parseQueryId,
  parseRunId,
  parseRunResponse,
  parseTimeoutSeconds,
  renderSmokeError,
  summarizeFoundryRows,
  until,
  type Expectation,
  type RunId,
  type SmokeError,
} from "./smoke-logic.js";

const okValueOf = <T>(result: Result<T, SmokeError>): T => {
  if (!result.ok) throw new Error(renderSmokeError(result.error));
  return result.value;
};
const errorKindOf = <T>(result: Result<T, SmokeError>): SmokeError["kind"] | "ok" => (result.ok ? "ok" : result.error.kind);

const RUN: RunId = okValueOf(parseRunId("3adaebf3-0488-46f4-90ac-8723c74292c7"));
const EXPECT: Expectation = okValueOf(
  expectationOf({
    dagId: "observability-triage",
    llmNodeId: "classify",
    role: "fugue-host",
    event: "fugue.run.summary",
    metric: "fugue.run.latency_ms",
  }),
);

describe("parseQueryId", () => {
  it("accepts every plain id of 1 to 128 characters", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z0-9_-]{1,128}$/), (raw) => {
        expect(parseQueryId(raw).ok).toBe(true);
      }),
    );
  });

  it("refuses anything that could leave a KQL string literal, and an id of 129 characters", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }).filter((s) => /[^A-Za-z0-9_-]/.test(s)), (raw) => {
        expect(errorKindOf(parseQueryId(raw))).toBe("bad-id");
      }),
    );
    expect(parseQueryId("a".repeat(128)).ok).toBe(true);
    expect(errorKindOf(parseQueryId("a".repeat(129)))).toBe("bad-id");
    expect(errorKindOf(parseQueryId(""))).toBe("bad-id");
  });
});

describe("parseBackends", () => {
  it("reads one or both backends, trimmed, in the order given", () => {
    expect(parseBackends(" mlflow , foundry ")).toEqual(ok(["mlflow", "foundry"]));
    expect(parseBackends("foundry")).toEqual(ok(["foundry"]));
  });

  it("refuses a blank, unknown or repeated entry, so verify never checks nothing", () => {
    for (const raw of ["", " ", "foundryy", "mlflow,", "mlflow,mlflow", "mlflow,otlp"]) {
      expect(errorKindOf(parseBackends(raw))).toBe("bad-backends");
    }
  });
});

describe("parseTimeoutSeconds", () => {
  it("reads a positive whole number of seconds", () => {
    expect(parseTimeoutSeconds("420")).toEqual(ok(420));
    expect(parseTimeoutSeconds(" 5 ")).toEqual(ok(5));
  });

  it("refuses anything that would make a NaN or non-positive deadline", () => {
    for (const raw of ["", "abc", "0", "-5", "1.5", "1e3", "Infinity"]) {
      expect(errorKindOf(parseTimeoutSeconds(raw))).toBe("bad-timeout");
    }
  });
});

describe("parseJson", () => {
  it("parses JSON and names who answered with something else", () => {
    expect(parseJson("x", '{"a":1}')).toEqual(ok({ a: 1 }));
    expect(parseJson("az rest", "<html>")).toEqual(err({ kind: "not-json", what: "az rest", preview: "<html>" }));
  });
});

describe("parseRunResponse", () => {
  it("reads the run id and output of a successful run", () => {
    const parsed = parseRunResponse({ ok: true, data: { queue: "billing" }, runId: RUN, durationMs: 12 });
    expect(parsed).toEqual(ok({ runId: RUN, output: { queue: "billing" } }));
  });

  it("refuses an error envelope as a bad host response", () => {
    expect(errorKindOf(parseRunResponse({ ok: false, error: "unauthorized" }))).toBe("bad-response");
  });

  it("refuses a run id that could break out of the query", () => {
    expect(errorKindOf(parseRunResponse({ ok: true, runId: 'x" | take 1 //', data: {} }))).toBe("bad-id");
  });
});

describe("findMlflowTrace", () => {
  const trace = (id: string, preview: string) => ({
    trace_id: id,
    state: "OK",
    request_preview: preview,
    trace_metadata: { "mlflow.trace.tokenUsage": "{\"total_tokens\": 173}" },
  });

  it("finds the trace whose root previews the run id, among others", () => {
    const search = {
      traces: [trace("tr-0", '{"ai.run.id": "other-run"}'), trace("tr-1", `{"ai.dag.id": "${EXPECT.dagId}", "ai.run.id": "${RUN}"}`)],
    };
    expect(findMlflowTrace(search, RUN)).toEqual(
      ok({ kind: "found", traceId: "tr-1", state: "OK", tokenUsage: "{\"total_tokens\": 173}" }),
    );
  });

  it("reports absent when no trace carries the run id, and an empty search as absent", () => {
    expect(findMlflowTrace({ traces: [trace("tr-0", '{"ai.run.id": "other-run"}')] }, RUN)).toEqual(ok({ kind: "absent" }));
    expect(findMlflowTrace({ next_page_token: null }, RUN)).toEqual(ok({ kind: "absent" }));
  });

  it("refuses a trace without its id or state", () => {
    expect(errorKindOf(findMlflowTrace({ traces: [{ state: "OK" }] }, RUN))).toBe("bad-response");
    expect(errorKindOf(findMlflowTrace({ traces: [{ trace_id: "tr-1" }] }, RUN))).toBe("bad-response");
  });
});

describe("applicationIdOf", () => {
  it("reads the ApplicationId field, whatever its case and spacing", () => {
    expect<unknown>(applicationIdOf("InstrumentationKey=k;IngestionEndpoint=https://x/;ApplicationId=a023c650-e0ae")).toEqual(
      ok("a023c650-e0ae"),
    );
    expect<unknown>(applicationIdOf("InstrumentationKey=k; applicationid = a023c650-e0ae ")).toEqual(ok("a023c650-e0ae"));
  });

  it("refuses a connection string without one", () => {
    expect(errorKindOf(applicationIdOf("InstrumentationKey=k;IngestionEndpoint=https://x/"))).toBe("no-application-id");
    expect(errorKindOf(applicationIdOf("ApplicationId= ;InstrumentationKey=k"))).toBe("no-application-id");
  });

  it("refuses an ApplicationId that could break out of the query URL", () => {
    expect(errorKindOf(applicationIdOf('ApplicationId=abc"; drop'))).toBe("bad-id");
    expect(errorKindOf(applicationIdOf("ApplicationId=abc=def"))).toBe("bad-id");
  });
});

describe("foundryRunQuery", () => {
  const query = foundryRunQuery(RUN, EXPECT, new Date("2026-12-17T09:38:00Z"));
  const [rootLet = "", ...rest] = query.split("\n");
  const arms = rest.filter((line) => line.trimStart().startsWith("("));
  const arm = (item: string) => arms.find((a) => a.includes(`item = "${item}"`)) ?? "";

  it("finds the run's root span by its run id and projects its operation id", () => {
    expect(rootLet).toStartWith("let root = dependencies");
    expect(rootLet).toContain(`customDimensions["ai.run.id"]) == "${RUN}"`);
    expect(rootLet).toContain("| project operation_Id;");
  });

  it("scopes each arm: spans joined to the root, events to the run, metrics to the DAG", () => {
    expect(arms).toHaveLength(3);
    expect(arm("span")).toContain("where operation_Id in (root)");
    expect(arm("event")).toContain(`customDimensions["runId"]) == "${RUN}"`);
    expect(arm("metric")).toContain(`customDimensions["dagId"]) == "${EXPECT.dagId}"`);
  });

  it("bounds every table by the time the run started", () => {
    expect(query.match(/datetime\(2026-12-17T09:38:00\.000Z\)/g)).toHaveLength(4);
  });
});

describe("summarizeFoundryRows and foundryMissing", () => {
  const response = (rows: readonly (readonly [string, string, string])[]) => ({ tables: [{ rows }] });
  const COMPLETE = [
    ["span", `run:${EXPECT.dagId}`, "fugue-host"],
    ["span", "node:classify", "fugue-host"],
    ["span", "node:route", "fugue-host"],
    ["event", "fugue.run.summary", "fugue-host"],
    ["metric", "fugue.run.latency_ms", "fugue-host"],
  ] as const;

  it("a complete run misses nothing", () => {
    expect(foundryMissing(okValueOf(summarizeFoundryRows(response(COMPLETE))), EXPECT)).toEqual([]);
  });

  it("names what has not arrived", () => {
    expect(foundryMissing(okValueOf(summarizeFoundryRows(response([["span", `run:${EXPECT.dagId}`, "fugue-host"]]))), EXPECT)).toEqual([
      "span node:classify",
      "event fugue.run.summary",
      "metric fugue.run.latency_ms",
    ]);
  });

  it("flags telemetry under another role name, as when events are not named like the spans", () => {
    const finding = summarizeFoundryRows(
      response([...COMPLETE.filter(([item]) => item !== "event"), ["event", "fugue.run.summary", "unknown_service:bun"]]),
    );
    expect(foundryMissing(okValueOf(finding), EXPECT)).toEqual(["role unknown_service:bun (expected only fugue-host)"]);
  });

  it("refuses a response that is not a query result, has no table, or a row with a null role", () => {
    expect(errorKindOf(summarizeFoundryRows({ error: { code: "PathNotFoundError" } }))).toBe("bad-response");
    expect(errorKindOf(summarizeFoundryRows({ tables: [] }))).toBe("bad-response");
    expect(errorKindOf(summarizeFoundryRows({ tables: [{ rows: [["span", "run:x", null]] }] }))).toBe("bad-response");
  });
});

describe("until", () => {
  const fakeClock = () => {
    let now = 0;
    const sleeps: number[] = [];
    return {
      sleeps,
      clock: {
        now: () => now,
        sleep: async (ms: number) => {
          sleeps.push(ms);
          now += ms;
        },
      },
    };
  };
  const probeOf = (answers: readonly Result<readonly string[], SmokeError>[]) => {
    let calls = 0;
    return {
      calls: () => calls,
      probe: async () => answers[Math.min(calls++, answers.length - 1)]!,
    };
  };

  it("returns as soon as nothing is missing", async () => {
    const { clock, sleeps } = fakeClock();
    const { probe, calls } = probeOf([ok(["trace"]), ok([])]);
    expect(await until("x", 60_000, 15_000, clock, probe)).toEqual(ok(undefined));
    expect(calls()).toBe(2);
    expect(sleeps).toEqual([15_000]);
  });

  it("times out once its own budget is spent, naming what is still missing", async () => {
    const { clock } = fakeClock();
    const { probe, calls } = probeOf([ok(["trace"])]);
    expect(await until("MLflow", 30_000, 15_000, clock, probe)).toEqual(err({ kind: "timeout", what: "MLflow", missing: ["trace"] }));
    expect(calls()).toBe(3);
  });

  it("stops at the first probe error: a malformed answer is not retried", async () => {
    const { clock, sleeps } = fakeClock();
    const failure: SmokeError = { kind: "bad-response", source: "mlflow", issues: ["traces: expected array"] };
    const { probe, calls } = probeOf([err(failure), ok([])]);
    expect(await until("x", 60_000, 15_000, clock, probe)).toEqual(err(failure));
    expect(calls()).toBe(1);
    expect(sleeps).toEqual([]);
  });
});

describe("renderSmokeError", () => {
  it("never echoes more than a bounded preview of a raw value", () => {
    expect(renderSmokeError({ kind: "bad-id", raw: "x".repeat(500) }).length).toBeLessThan(80);
  });
});

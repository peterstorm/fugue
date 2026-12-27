import { describe, it, expect } from "bun:test";
import * as fc from "fast-check";
import { ok, err, type Result } from "@fuguejs/framework";
import {
  applicationIdOf,
  backendsLine,
  expectationOf,
  findMlflowTrace,
  foundryMissing,
  foundryRunQuery,
  mlflowProgress,
  parseBackends,
  parseJson,
  parseQueryId,
  parseRunId,
  parseRunResponse,
  parseSince,
  parseTimeoutSeconds,
  progressOf,
  renderSmokeError,
  summarizeFoundryRows,
  until,
  verifySettingsOf,
  type Expectation,
  type Progress,
  type RunId,
  type SmokeError,
} from "./smoke-logic.js";

const okValueOf = <T>(result: Result<T, SmokeError>): T => {
  if (!result.ok) throw new Error(renderSmokeError(result.error));
  return result.value;
};
const errorKindOf = <T>(result: Result<T, SmokeError>): SmokeError["kind"] | "ok" => (result.ok ? "ok" : result.error.kind);

const RUN: RunId = okValueOf(parseRunId("3adaebf3-0488-46f4-90ac-8723c74292c7"));
const RAW_EXPECTATION = {
  dagId: "observability-triage",
  llmNodeId: "classify",
  role: "fugue-host",
  event: "fugue.run.summary",
  metric: "fugue.run.latency_ms",
};
const EXPECT: Expectation = okValueOf(expectationOf(RAW_EXPECTATION));

describe("parseQueryId", () => {
  it("accepts every plain id of 1 to 128 characters", async () => {
    await fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z0-9_-]{1,128}$/), (raw) => {
        expect(parseQueryId(raw).ok).toBe(true);
      }),
    );
  });

  it("refuses anything that could leave a KQL string literal, and an id of 129 characters", async () => {
    await fc.assert(
      fc.property(fc.string({ minLength: 1 }).filter((s) => /[^A-Za-z0-9_-]/.test(s)), (raw) => {
        expect(errorKindOf(parseQueryId(raw))).toBe("bad-id");
      }),
    );
    expect(parseQueryId("a".repeat(128)).ok).toBe(true);
    expect(errorKindOf(parseQueryId("a".repeat(129)))).toBe("bad-id");
    expect(errorKindOf(parseQueryId(""))).toBe("bad-id");
  });
});

describe("expectationOf", () => {
  it("refuses a DAG id that could leave the metric arm's string literal", () => {
    expect(errorKindOf(expectationOf({ ...RAW_EXPECTATION, dagId: 'a" or 1==1' }))).toBe("bad-id");
    expect(errorKindOf(expectationOf({ ...RAW_EXPECTATION, llmNodeId: "a b" }))).toBe("bad-id");
  });

  it("refuses a blank role, and stores a padded one trimmed", () => {
    expect(errorKindOf(expectationOf({ ...RAW_EXPECTATION, role: "  " }))).toBe("bad-role");
    expect<unknown>(okValueOf(expectationOf({ ...RAW_EXPECTATION, role: " fugue-host " })).role).toBe("fugue-host");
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

  it("names every offending entry", () => {
    expect(parseBackends(",otlp,otlp")).toEqual(
      err({
        kind: "bad-backends",
        issues: ["entry 1 is blank", 'unknown backend "otlp" (expected mlflow or foundry)', 'unknown backend "otlp" (expected mlflow or foundry)'],
      }),
    );
  });
});

describe("backendsLine (what run.sh reads)", () => {
  it("prints the normalized backends, space-separated, in the order given", () => {
    expect(backendsLine(" foundry ,mlflow")).toEqual(ok("foundry mlflow"));
    expect(backendsLine("mlflow")).toEqual(ok("mlflow"));
  });

  it("refuses what the host would refuse, so run.sh never boots with a bad selection", () => {
    expect(errorKindOf(backendsLine("mlflow,,foundry"))).toBe("bad-backends");
  });
});

describe("parseTimeoutSeconds", () => {
  it("reads a positive whole number of seconds", () => {
    expect(parseTimeoutSeconds("420")).toEqual(ok(420));
    expect(parseTimeoutSeconds(" 5 ")).toEqual(ok(5));
  });

  it("refuses anything that would make a NaN, non-positive or imprecise deadline", () => {
    for (const raw of ["", "abc", "0", "-5", "1.5", "1e3", "Infinity", "9007199254740993"]) {
      expect(errorKindOf(parseTimeoutSeconds(raw))).toBe("bad-timeout");
    }
  });
});

describe("parseSince", () => {
  it("reads an ISO date", () => {
    expect<unknown>(parseSince("2026-12-17T09:38:00Z")).toEqual(ok(new Date("2026-12-17T09:38:00Z")));
  });

  it("refuses a blank value and words, which would make datetime(NaN) in the query", () => {
    expect(errorKindOf(parseSince(""))).toBe("bad-since");
    expect(errorKindOf(parseSince("yesterday"))).toBe("bad-since");
  });
});

describe("verifySettingsOf", () => {
  const ENV = {
    MLFLOW_TRACKING_URI: "http://localhost:5000/",
    APPLICATIONINSIGHTS_CONNECTION_STRING: "InstrumentationKey=k;ApplicationId=a023c650",
  };
  const ARGS = [RUN, "2026-12-17T09:38:00Z"];

  it("defaults to both backends, MLflow's default experiment and a 420 s budget; trims the tracking URI", () => {
    expect<unknown>(verifySettingsOf(ENV, ARGS)).toEqual(
      ok({
        runId: RUN,
        since: new Date("2026-12-17T09:38:00Z"),
        budgetMs: 420_000,
        targets: [
          { kind: "mlflow", uri: "http://localhost:5000", experimentId: "0" },
          { kind: "foundry", appId: "a023c650" },
        ],
      }),
    );
  });

  it("checks only the selected backend, and needs only its settings", () => {
    const settings = verifySettingsOf({ OBSERVABILITY_TRACE_BACKENDS: "mlflow", MLFLOW_TRACKING_URI: "http://m", MLFLOW_EXPERIMENT_ID: "7" }, ARGS);
    expect<unknown>(okValueOf(settings).targets).toEqual([{ kind: "mlflow", uri: "http://m", experimentId: "7" }]);
  });

  it("refuses a selected backend without its setting, naming the variable", () => {
    expect(verifySettingsOf({ OBSERVABILITY_TRACE_BACKENDS: "foundry" }, ARGS)).toEqual(
      err({ kind: "missing-env", name: "APPLICATIONINSIGHTS_CONNECTION_STRING" }),
    );
    expect(verifySettingsOf({ OBSERVABILITY_TRACE_BACKENDS: "mlflow", MLFLOW_TRACKING_URI: " " }, ARGS)).toEqual(
      err({ kind: "missing-env", name: "MLFLOW_TRACKING_URI" }),
    );
  });

  it("makes a bad argument a usage error that keeps why", () => {
    expect(verifySettingsOf(ENV, [])).toEqual(err({ kind: "usage", cause: { kind: "bad-id", raw: "" } }));
    expect(verifySettingsOf(ENV, [RUN, "yesterday"])).toEqual(err({ kind: "usage", cause: { kind: "bad-since", raw: "yesterday" } }));
  });

  it("refuses a bad backend selection or timeout as itself", () => {
    expect(errorKindOf(verifySettingsOf({ ...ENV, OBSERVABILITY_TRACE_BACKENDS: "" }, ARGS))).toBe("bad-backends");
    expect(errorKindOf(verifySettingsOf({ ...ENV, SMOKE_VERIFY_TIMEOUT_S: "soon" }, ARGS))).toBe("bad-timeout");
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

  it("does not match a trace whose preview only contains the run id as part of a longer id", () => {
    const search = { traces: [trace("tr-0", `{"ai.run.id": "${RUN}-retry"}`), trace("tr-1", `{"ai.dag.id": "x${RUN}"}`)] };
    expect(findMlflowTrace(search, RUN)).toEqual(ok({ kind: "absent" }));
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

describe("mlflowProgress", () => {
  const found = (state: string, tokenUsage: string | null) => ({ kind: "found" as const, traceId: "tr-1", state, tokenUsage });

  it("is complete only for a finished trace with token usage", () => {
    expect(mlflowProgress(found("OK", "{\"total_tokens\": 173}"))).toEqual({ kind: "complete" });
  });

  it("keeps waiting for an absent trace, one still in progress or failed, or one without usage", () => {
    expect(mlflowProgress({ kind: "absent" })).toEqual({ kind: "missing", missing: ["the run's trace"] });
    expect(mlflowProgress(found("IN_PROGRESS", "{}"))).toEqual({ kind: "missing", missing: ["the trace in state OK (it is IN_PROGRESS)"] });
    expect(mlflowProgress(found("OK", null))).toEqual({ kind: "missing", missing: ["token usage on the trace"] });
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

// These pin the query's structure; whether it is valid KQL that Application
// Insights accepts is proved only by the live smoke run.
describe("foundryRunQuery (structure; KQL validity is proved by the live smoke)", () => {
  const query = foundryRunQuery(RUN, EXPECT.dagId, new Date("2026-12-17T09:38:00Z"));
  const lines = query.split("\n");
  const [rootLet = ""] = lines;
  const arms = lines.filter((line) => line.trimStart().startsWith("("));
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

  it("bounds every table by the time the run started, and returns one row per distinct item", () => {
    expect(query.match(/datetime\(2026-12-17T09:38:00\.000Z\)/g)).toHaveLength(4);
    expect(lines.at(-1)).toBe("| distinct item, name, cloud_RoleName");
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

describe("progressOf", () => {
  it("is complete for nothing missing, else carries the non-empty list", () => {
    expect(progressOf([])).toEqual({ kind: "complete" });
    expect(progressOf(["a", "b"])).toEqual({ kind: "missing", missing: ["a", "b"] });
  });
});

describe("until", () => {
  const PLAN = { budgetMs: 60_000, intervalMs: 15_000 };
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
  const missing = (...what: [string, ...string[]]): Result<Progress, SmokeError> => ok({ kind: "missing", missing: what });
  const COMPLETE: Result<Progress, SmokeError> = ok({ kind: "complete" });
  const probeOf = (answers: readonly Result<Progress, SmokeError>[]) => {
    let calls = 0;
    return {
      calls: () => calls,
      probe: async () => answers[Math.min(calls++, answers.length - 1)]!,
    };
  };

  it("returns as soon as the check is complete, reporting each wait", async () => {
    const { clock, sleeps } = fakeClock();
    const { probe, calls } = probeOf([missing("trace"), COMPLETE]);
    const waits: (readonly string[])[] = [];
    expect(await until("x", PLAN, clock, probe, (m) => waits.push(m))).toEqual(ok(undefined));
    expect(calls()).toBe(2);
    expect(sleeps).toEqual([15_000]);
    expect(waits).toEqual([["trace"]]);
  });

  it("times out once its own budget is spent, naming what is still missing", async () => {
    const { clock } = fakeClock();
    const { probe, calls } = probeOf([missing("trace")]);
    expect(await until("MLflow", { budgetMs: 30_000, intervalMs: 15_000 }, clock, probe)).toEqual(
      err({ kind: "timeout", what: "MLflow", missing: ["trace"] }),
    );
    expect(calls()).toBe(3);
  });

  it("stops at the first probe error: a malformed answer is not retried", async () => {
    const { clock, sleeps } = fakeClock();
    const failure: SmokeError = { kind: "bad-response", source: "mlflow", issues: ["traces: expected array"] };
    const { probe, calls } = probeOf([err(failure), COMPLETE]);
    expect(await until("x", PLAN, clock, probe)).toEqual(err(failure));
    expect(calls()).toBe(1);
    expect(sleeps).toEqual([]);
  });
});

describe("renderSmokeError", () => {
  it("never echoes more than a bounded preview of a raw value", () => {
    expect(renderSmokeError({ kind: "bad-id", raw: "x".repeat(500) }).length).toBeLessThan(80);
  });

  it("names the key detail of each kind", () => {
    const cases: readonly (readonly [SmokeError, string])[] = [
      [{ kind: "usage", cause: null }, "usage: bun smoke.ts"],
      [{ kind: "usage", cause: { kind: "bad-since", raw: "x" } }, "<since-iso> is not a date"],
      [{ kind: "missing-env", name: "MLFLOW_TRACKING_URI" }, "MLFLOW_TRACKING_URI is required"],
      [{ kind: "bad-role", raw: " " }, "not a role name"],
      [{ kind: "bad-backends", issues: ["entry 1 is blank"] }, "OBSERVABILITY_TRACE_BACKENDS: entry 1 is blank"],
      [{ kind: "bad-timeout", raw: "soon" }, "SMOKE_VERIFY_TIMEOUT_S"],
      [{ kind: "no-application-id" }, "ApplicationId"],
      [{ kind: "http", what: "MLflow trace search", status: 503, preview: "down" }, "HTTP 503"],
      [{ kind: "not-json", what: "az rest", preview: "<html>" }, "not JSON"],
      [{ kind: "az-exit", code: 2, stderr: "login" }, "exited 2"],
      [{ kind: "bad-response", source: "appinsights", issues: ["tables"] }, "unexpected Application Insights response"],
      [{ kind: "timeout", what: "Foundry", missing: ["span node:classify"] }, "still missing after the timeout — span node:classify"],
    ];
    for (const [error, expected] of cases) expect(renderSmokeError(error)).toContain(expected);
  });
});

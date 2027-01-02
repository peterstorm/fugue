/**
 * Integration tests for `createCliLlmClient` (adapters/cli-llm-client.ts):
 * end-to-end backend execution, fail-closed `sendWithTools`, pre-flight
 * validation, fallback chains (including exhaustion, unknown usage, staging
 * failure, mid-chain abort, and non-fallback boundaries), FR-021 retry via
 * `createLlmNode`, spend metering via `createMeteredLlm` (`{ kind: "unpriced" }`),
 * and multi-attempt OTel span attribution.
 */

import { describe, expect, it } from "bun:test";
import { z } from "zod";
import {
  IDENTITY_FILTER,
  NO_SPEND,
  alwaysOn,
  ceilings,
  createLlmNode,
  dagId,
  initTracing,
  makeNodeContext,
  nodeId,
  nonEmptyString,
  otelTracer,
  runId,
  usageOfError,
  usdToMicros,
  type Ceiling,
  type Ceilings,
  type LlmRequest,
  type SpanExporter,
} from "@fuguejs/framework";
import type { CliLlmConfig } from "../../domain/cli-llm-config.js";
import { parseHostConfig } from "../../domain/config.js";
import { hostLlmPricingModel } from "../../entrypoint-wiring.js";
import { createCliLlmClient } from "../cli-llm-client.js";
import { createMeteredLlm } from "../metered-llm.js";
import { createRunSpendAuthority } from "../run-spend-authority.js";
import { createInMemorySpendLedger } from "../spend-ledger-memory.js";
import { collectLogs } from "./fixtures/log-capture.js";
import {
  agyAnswerStdout,
  claudeStructuredStdout,
  codedError,
  createFakeRunnerDeps,
  makeDeferred,
  makeFakeSpawnedProcess,
  piAssistantStdout,
  toNdjson,
} from "./cli-llm-test-helpers.js";

const AnswerSchema = z.object({ answer: z.string() });
type Answer = z.infer<typeof AnswerSchema>;

const NODE = nodeId("cli-node");
const CLAUDE_INIT = { type: "system", subtype: "init", tools: [], mcp_servers: [] };

const baseConfig = (overrides: Partial<CliLlmConfig> = {}): CliLlmConfig => ({
  defaultBackend: "claude",
  fallback: [],
  timeoutMs: 5_000,
  ...overrides,
});

const baseRequest = (overrides: Partial<LlmRequest<Answer>> = {}): LlmRequest<Answer> => ({
  system: "Return JSON matching the schema.",
  user: "What is the status?",
  model: "sonnet",
  schema: AnswerSchema,
  nodeId: NODE,
  ...overrides,
});

const makeLimits = (items: readonly Ceiling[]): Ceilings => {
  const built = ceilings(items);
  if (built === undefined) throw new Error("expected non-empty ceilings");
  return built;
};

const claudeErrorStdout = (message: string, usage?: Readonly<Record<string, number>>): string =>
  toNdjson(CLAUDE_INIT, {
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    result: message,
    ...(usage === undefined ? {} : { usage }),
  });

describe("createCliLlmClient — end-to-end sendStructured for all 3 backends", () => {
  it("runs claude structured_output, thinking, and usage summation end-to-end", async () => {
    const { deps, spawns } = createFakeRunnerDeps(() =>
      makeFakeSpawnedProcess({
        stdout: claudeStructuredStdout(
          { answer: "healthy" },
          {
            thinking: "checked metrics",
            usage: { input_tokens: 40, cache_creation_input_tokens: 10, cache_read_input_tokens: 20, output_tokens: 8 },
          },
        ),
      }).proc,
    );
    const client = createCliLlmClient({ config: baseConfig(), env: { PATH: "/usr/bin" }, deps });
    expect(client.provider).toBe("cli");

    const res = await client.sendStructured(baseRequest({ model: "claude:sonnet" }));
    expect(res).toEqual({
      ok: true,
      value: {
        output: { answer: "healthy" },
        tokensIn: 70,
        tokensOut: 8,
        cacheWriteTokens: 10,
        cacheReadTokens: 20,
        thinking: "checked metrics",
        rawText: '{"answer":"healthy"}',
      },
    });
    expect(spawns[0]?.argv[0]).toBe("claude");
  });

  it("runs agy multi-step agent_response with error reset and stages isolation files", async () => {
    const { deps, fsState, spawns } = createFakeRunnerDeps(() =>
      makeFakeSpawnedProcess({
        stdout: agyAnswerStdout(
          [
            { step_type: "agent_response", state: "ERROR", text: "broken" },
            { step_type: "thinking", text: "retry step" },
            { step_type: "agent_response", text: '{"answer":"agy-ok"}' },
          ],
          { type: "result", status: "SUCCESS", usage: { input_tokens: 90, output_tokens: 12, cache_read_tokens: 30 } },
        ),
      }).proc,
    );
    const client = createCliLlmClient({ config: baseConfig({ defaultBackend: "agy" }), env: {}, deps });

    const res = await client.sendStructured(baseRequest({ model: "gemini-2.5-pro" }));
    expect(res).toEqual({
      ok: true,
      value: {
        output: { answer: "agy-ok" },
        tokensIn: 90,
        tokensOut: 12,
        cacheWriteTokens: 0,
        cacheReadTokens: 30,
        thinking: "retry step",
        rawText: '{"answer":"agy-ok"}',
      },
    });
    expect(spawns[0]?.argv[0]).toBe("agy");
    expect(fsState.writtenFiles.map((f) => f.path)).toContain("/fake-tmp/fugue-cli-1/settings.json");
    expect(fsState.writtenFiles.map((f) => f.path)).toContain(
      "/fake-tmp/fugue-cli-1/.agents/plugins/fugue-isolated/agents/fugue-isolated.md",
    );
    expect(fsState.writtenFiles.map((f) => f.path)).not.toContain("/fake-tmp/fugue-cli-1/schema.json");
  });

  it("runs pi with code-fenced JSON in the last assistant message_end", async () => {
    const { deps, spawns } = createFakeRunnerDeps(() =>
      makeFakeSpawnedProcess({
        stdout: piAssistantStdout('```json\n{"answer":"pi-fenced"}\n```', {
          usage: { input: 30, output: 11, cacheRead: 5, cacheWrite: 0 },
        }),
      }).proc,
    );
    const client = createCliLlmClient({ config: baseConfig(), env: {}, deps });

    const res = await client.sendStructured(baseRequest({ model: "pi:openai/gpt-4o:low" }));
    expect(res).toEqual({
      ok: true,
      value: {
        output: { answer: "pi-fenced" },
        tokensIn: 35,
        tokensOut: 11,
        cacheWriteTokens: 0,
        cacheReadTokens: 5,
        rawText: '```json\n{"answer":"pi-fenced"}\n```',
      },
    });
    expect(spawns[0]?.argv).toContain("--provider");
    expect(spawns[0]?.argv).toContain("--thinking");
  });

  it("fails closed on sendWithTools without spawning any subprocess", async () => {
    const { deps, spawns } = createFakeRunnerDeps(() => makeFakeSpawnedProcess().proc);
    const client = createCliLlmClient({ config: baseConfig(), env: {}, deps });

    const res = await client.sendWithTools(
      { ...baseRequest(), tools: [] },
      makeNodeContext({ runId: runId("cli-run"), dagId: dagId("cli-dag"), llm: client }),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatchObject({ kind: "node-crash", retriability: "non-retriable", nodeId: NODE });
    expect(spawns).toHaveLength(0);
  });
});

describe("createCliLlmClient — pre-flight validation & config guards (zero spawns)", () => {
  it.each([999, 600_001, 1500.5, Number.NaN, -1])(
    "throws RangeError when config.timeoutMs is invalid (%p)",
    (timeoutMs) => {
      const { deps } = createFakeRunnerDeps(() => makeFakeSpawnedProcess().proc);
      expect(() => createCliLlmClient({ config: baseConfig({ timeoutMs }), env: {}, deps })).toThrow(RangeError);
    },
  );

  it.each([
    ["temperature set to 0", { temperature: 0 }],
    ["temperature below 0", { temperature: -0.1 }],
    ["temperature above 1", { temperature: 1.5 }],
    ["NUL byte in system prompt", { system: "hello\0world" }],
    ["invalid thinking budget", { thinking: { type: "enabled" as const, budgetTokens: 0 } }],
    ["empty model", { model: "" }],
    ["flag-like model", { model: "--evil" }],
    ["invalid pi thinking level", { model: "pi:openai/gpt-4o:turbo" }],
  ])("rejects %s with validation error and spawns nothing", async (_label, reqOverrides) => {
    const { deps, spawns } = createFakeRunnerDeps(() => makeFakeSpawnedProcess().proc);
    const client = createCliLlmClient({ config: baseConfig(), env: {}, deps });

    const res = await client.sendStructured(baseRequest(reqOverrides));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("validation");
    expect(spawns).toHaveLength(0);
  });

  it("returns validation error when zodToWrittenSchema throws on an unrenderable schema", async () => {
    const { deps, spawns } = createFakeRunnerDeps(() => makeFakeSpawnedProcess().proc);
    const client = createCliLlmClient({ config: baseConfig(), env: {}, deps });
    const unrenderable = {} as unknown as z.ZodType<Answer>;

    const res = await client.sendStructured(baseRequest({ schema: unrenderable }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("validation");
    expect(spawns).toHaveLength(0);
  });

  it("returns aborted immediately when req.signal is pre-aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { deps, spawns } = createFakeRunnerDeps(() => makeFakeSpawnedProcess().proc);
    const client = createCliLlmClient({ config: baseConfig(), env: {}, deps });

    const res = await client.sendStructured(baseRequest({ signal: controller.signal }));
    expect(res).toEqual({ ok: false, error: { kind: "aborted", reason: "signal" } });
    expect(spawns).toHaveLength(0);
  });

  it("rejects oversized agy stdin (>150KB) without spawning agy, and falls back if a fallback exists", async () => {
    const hugeUser = "x".repeat(160_000);
    const soloRunner = createFakeRunnerDeps(() => makeFakeSpawnedProcess().proc);
    const solo = createCliLlmClient({ config: baseConfig({ defaultBackend: "agy" }), env: {}, deps: soloRunner.deps });
    const soloRes = await solo.sendStructured(baseRequest({ model: "gemini-2.5-pro", user: hugeUser }));
    expect(soloRes.ok).toBe(false);
    if (!soloRes.ok) expect(soloRes.error).toMatchObject({ kind: "node-crash", retriability: "non-retriable" });
    expect(soloRunner.spawns).toHaveLength(0);

    const fbRunner = createFakeRunnerDeps(() =>
      makeFakeSpawnedProcess({ stdout: claudeStructuredStdout({ answer: "fell-back" }) }).proc,
    );
    const withFb = createCliLlmClient({
      config: baseConfig({ defaultBackend: "agy", fallback: [{ backend: "claude", model: "sonnet" }] }),
      env: {},
      deps: fbRunner.deps,
    });
    const fbRes = await withFb.sendStructured(baseRequest({ model: "gemini-2.5-pro", user: hugeUser }));
    expect(fbRes.ok && fbRes.value.output).toEqual({ answer: "fell-back" });
    expect(fbRunner.spawns.map((s) => s.argv[0])).toEqual(["claude"]);
  });

  it("returns node-crash without falling back when schema.safeParse throws", async () => {
    const throwingSchema = z.object({ answer: z.string() });
    Object.defineProperty(throwingSchema, "safeParse", {
      value: () => {
        throw new Error("validator exploded");
      },
    });
    const { deps, spawns } = createFakeRunnerDeps(() =>
      makeFakeSpawnedProcess({ stdout: claudeStructuredStdout({ answer: "ok" }) }).proc,
    );
    const client = createCliLlmClient({
      config: baseConfig({ fallback: [{ backend: "pi", model: "gpt-4o" }] }),
      env: {},
      deps,
    });

    const res = await client.sendStructured(baseRequest({ model: "claude:sonnet", schema: throwingSchema }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("node-crash");
    expect(spawns).toHaveLength(1);
  });
});

describe("createCliLlmClient — fallback chain, exhaustion, abort, staging failure, and non-fallback boundaries", () => {
  it("falls back across transient, ENOENT, and auth errors and accumulates TokenUsage", async () => {
    const { deps, spawns } = createFakeRunnerDeps((_call, index) => {
      if (index === 0) {
        return makeFakeSpawnedProcess({
          exitCode: 1,
          stdout: claudeErrorStdout("429 rate limit", { input_tokens: 25, output_tokens: 5 }),
        }).proc;
      }
      if (index === 1) throw codedError("spawn agy ENOENT", "ENOENT");
      if (index === 2) return makeFakeSpawnedProcess({ exitCode: 1, stderr: "401 unauthorized" }).proc;
      return makeFakeSpawnedProcess({
        stdout: piAssistantStdout('{"answer":"recovered"}', { usage: { input: 40, output: 10 } }),
      }).proc;
    });

    const client = createCliLlmClient({
      config: baseConfig({
        defaultBackend: "claude",
        fallback: [
          { backend: "claude", model: "sonnet" }, // duplicate of primary — deduplicated
          { backend: "agy", model: "gemini-2.5-pro" },
          { backend: "claude", model: "haiku" },
          { backend: "pi", provider: "openai", model: "gpt-4o" },
        ],
      }),
      env: {},
      deps,
    });

    const res = await client.sendStructured(baseRequest({ model: "claude:sonnet" }));
    expect(res).toEqual({
      ok: true,
      value: {
        output: { answer: "recovered" },
        tokensIn: 65,
        tokensOut: 15,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        rawText: '{"answer":"recovered"}',
      },
    });
    expect(spawns.map((s) => s.argv[0])).toEqual(["claude", "agy", "claude", "pi"]);
  });

  it("summarizes exhausted multi-target chains: sums all-known usage and omits usage when any spawned attempt has unknown usage", async () => {
    // (a) All spawned attempts reported usage → summed cleanly on the exhausted error.
    const allKnown = createFakeRunnerDeps((_call, idx) =>
      makeFakeSpawnedProcess({
        exitCode: 1,
        stdout:
          idx === 0
            ? claudeErrorStdout("429 rate limit", { input_tokens: 20, output_tokens: 5 })
            : piAssistantStdout("", { stopReason: "error", usage: { input: 30, output: 7 } }),
        stderr: idx === 1 ? "503 overloaded" : "",
      }).proc,
    );
    const knownClient = createCliLlmClient({
      config: baseConfig({ fallback: [{ backend: "pi", model: "gpt-4o" }] }),
      env: {},
      deps: allKnown.deps,
    });
    const knownRes = await knownClient.sendStructured(baseRequest({ model: "claude:sonnet" }));
    expect(knownRes.ok).toBe(false);
    if (!knownRes.ok) {
      expect(knownRes.error.kind).toBe("transient");
      expect(usageOfError(knownRes.error)).toEqual({
        tokensIn: 50,
        tokensOut: 12,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
      });
    }

    // (b) Attempt 1 reported usage, attempt 2 timed out (unknown usage) → error omits usage so spend authority fails closed.
    const exited2 = makeDeferred<number>();
    const mixedClient = createCliLlmClient({
      config: baseConfig({ timeoutMs: 1_000, fallback: [{ backend: "pi", model: "gpt-4o" }] }),
      env: {},
      deps: {
        fs: createFakeRunnerDeps(() => makeFakeSpawnedProcess().proc).fsState.fs,
        killGraceMs: 10,
        process: {
          spawn: (_call) => {
            if (_call.argv[0] === "claude") {
              return makeFakeSpawnedProcess({
                exitCode: 1,
                stdout: claudeErrorStdout("429 rate limit", { input_tokens: 20, output_tokens: 5 }),
              }).proc;
            }
            return makeFakeSpawnedProcess({ exited: exited2.promise }).proc;
          },
          killProcessGroup: (_pid, signal) => {
            if (signal === "SIGTERM") exited2.resolve(143);
          },
        },
      },
    });
    const mixedRes = await mixedClient.sendStructured(baseRequest({ model: "claude:sonnet" }));
    expect(mixedRes.ok).toBe(false);
    if (!mixedRes.ok) {
      expect(mixedRes.error.kind).toBe("transient");
      expect(usageOfError(mixedRes.error)).toBeUndefined();
    }
  });

  it("handles mid-chain abort (before and during attempt 2) and non-fallback terminal errors without trying attempt 3", async () => {
    // (a) Abort triggered after attempt 1 finishes (during runDir cleanup) → carries u1 and never spawns attempt 2 or 3.
    const beforeCtrl = new AbortController();
    const beforeRunner = createFakeRunnerDeps(
      () =>
        makeFakeSpawnedProcess({
          exitCode: 1,
          stdout: claudeErrorStdout("429 rate limit", { input_tokens: 15, output_tokens: 5 }),
        }).proc,
      { fsOpts: { onRmDir: () => { beforeCtrl.abort(); } } },
    );
    const beforeClient = createCliLlmClient({
      config: baseConfig({ fallback: [{ backend: "pi", model: "gpt-4o" }, { backend: "agy", model: "gemini-2.5-pro" }] }),
      env: {},
      deps: beforeRunner.deps,
    });
    const beforeRes = await beforeClient.sendStructured(baseRequest({ model: "claude:sonnet", signal: beforeCtrl.signal }));
    expect(beforeRes).toEqual({
      ok: false,
      error: {
        kind: "aborted",
        reason: "signal",
        usage: { tokensIn: 15, tokensOut: 5, cacheWriteTokens: 0, cacheReadTokens: 0 },
      },
    });
    expect(beforeRunner.spawns).toHaveLength(1);

    // (b) Abort arriving while attempt 2 is running → returns aborted without trying attempt 3.
    const duringCtrl = new AbortController();
    const attempt2Exited = makeDeferred<number>();
    const duringSpawns: string[] = [];
    const duringClient = createCliLlmClient({
      config: baseConfig({ fallback: [{ backend: "pi", model: "gpt-4o" }, { backend: "agy", model: "gemini-2.5-pro" }] }),
      env: {},
      deps: {
        fs: createFakeRunnerDeps(() => makeFakeSpawnedProcess().proc).fsState.fs,
        process: {
          spawn: (call) => {
            duringSpawns.push(call.argv[0]);
            if (duringSpawns.length === 1) {
              return makeFakeSpawnedProcess({
                exitCode: 1,
                stdout: claudeErrorStdout("429 rate limit", { input_tokens: 15, output_tokens: 5 }),
              }).proc;
            }
            queueMicrotask(() => duringCtrl.abort());
            return makeFakeSpawnedProcess({ exited: attempt2Exited.promise }).proc;
          },
          killProcessGroup: (_pid, signal) => {
            if (signal === "SIGTERM") attempt2Exited.resolve(143);
          },
        },
      },
    });
    const duringRes = await duringClient.sendStructured(baseRequest({ model: "claude:sonnet", signal: duringCtrl.signal }));
    expect(duringRes.ok).toBe(false);
    if (!duringRes.ok) expect(duringRes.error.kind).toBe("aborted");
    expect(duringSpawns).toEqual(["claude", "pi"]);

    // Non-fallback errors on attempt 2 stop immediately without trying attempt 3.
    const terminalCases = [
      {
        label: "truncated",
        stdout: piAssistantStdout("", { stopReason: "max_tokens" }),
        expectedError: { kind: "node-crash", retriability: "non-retriable" },
      },
      {
        label: "context_length_exceeded",
        stdout: piAssistantStdout("", { stopReason: "error" }),
        stderr: "context_length_exceeded",
        expectedError: { kind: "node-crash", retriability: "non-retriable" },
      },
      {
        label: "isolation-violation",
        stdout: toNdjson({ type: "tool_execution_start", toolName: "bash" }),
        expectedError: { kind: "node-crash", retriability: "non-retriable" },
      },
      {
        label: "llm-output-invalid",
        stdout: piAssistantStdout("not valid json"),
        expectedError: { kind: "llm-output-invalid" },
      },
    ] as const;

    for (const tc of terminalCases) {
      const { deps, spawns } = createFakeRunnerDeps((_call, idx) =>
        idx === 0
          ? makeFakeSpawnedProcess({
              exitCode: 1,
              stdout: claudeErrorStdout("429 rate limit", { input_tokens: 10, output_tokens: 2 }),
            }).proc
          : makeFakeSpawnedProcess({ stdout: tc.stdout, stderr: "stderr" in tc ? tc.stderr : "" }).proc,
      );
      const client = createCliLlmClient({
        config: baseConfig({
          fallback: [
            { backend: "pi", model: "gpt-4o" },
            { backend: "agy", model: "gemini-2.5-pro" },
          ],
        }),
        env: {},
        deps,
      });
      const res = await client.sendStructured(baseRequest({ model: "claude:sonnet" }));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toMatchObject(tc.expectedError);
      expect(spawns.map((s) => s.argv[0])).toEqual(["claude", "pi"]);
    }
  });

  it("falls back cleanly when attempt 1 fails FS staging (ENOSPC) or mkdtemp without throwing", async () => {
    let mkdtempCalls = 0;
    const { deps, spawns } = createFakeRunnerDeps(
      () => makeFakeSpawnedProcess({ stdout: claudeStructuredStdout({ answer: "after-fs-fail" }) }).proc,
      {
        fsOpts: {
          onMkdtemp: () => {
            mkdtempCalls += 1;
            if (mkdtempCalls === 1) throw codedError("no space left", "ENOSPC");
          },
        },
      },
    );
    const client = createCliLlmClient({
      config: baseConfig({ defaultBackend: "agy", fallback: [{ backend: "claude", model: "sonnet" }] }),
      env: {},
      deps,
    });

    const res = await client.sendStructured(baseRequest({ model: "gemini-2.5-pro" }));
    expect(res.ok && res.value.output).toEqual({ answer: "after-fs-fail" });
    expect(spawns.map((s) => s.argv[0])).toEqual(["claude"]);
  });
});

describe("createCliLlmClient — pipeline FR-021 retry, spend metering, and multi-attempt OTel spans", () => {
  it("retries once through runLlmCallPipeline (via createLlmNode) on llm-output-invalid", async () => {
    const { deps, spawns } = createFakeRunnerDeps((_call, idx) =>
      makeFakeSpawnedProcess({
        stdout:
          idx === 0
            ? toNdjson(CLAUDE_INIT, {
                type: "result",
                subtype: "success",
                result: "not-json",
                usage: { input_tokens: 10, output_tokens: 4 },
              })
            : claudeStructuredStdout({ answer: "second-try" }, { usage: { input_tokens: 12, output_tokens: 6 } }),
      }).proc,
    );
    const client = createCliLlmClient({
      config: baseConfig({ fallback: [{ backend: "pi", model: "gpt-4o" }] }),
      env: {},
      deps,
    });
    const node = createLlmNode({
      id: "summarize",
      inputSchema: z.object({ topic: z.string() }),
      outputSchema: AnswerSchema,
      promptName: "summarize",
      model: "claude:sonnet",
      buildInput: (input) => ({ topic: input.topic }),
    });
    const ctx = {
      ...makeNodeContext({ runId: runId("cli-run"), dagId: dagId("cli-dag") }),
      llm: client,
      prompts: { get: () => "Summarize {{topic}}" },
    };

    const result = await node.run({ topic: "cli" }, ctx);
    expect(result).toEqual({ ok: true, value: { answer: "second-try" } });
    expect(spawns.map((s) => s.argv[0])).toEqual(["claude", "claude"]);
  });

  it("integrates with createMeteredLlm + hostLlmPricingModel ({ kind: 'unpriced' }) for token, call, and USD ceilings", async () => {
    const parsedHost = parseHostConfig({
      DAGS_REPO_URL: "https://example.com/dags.git",
      REDIS_URL: "redis://localhost:6379",
      ADMIN_TOKEN: "test-admin-token-long-enough",
      LLM_PROVIDER: "cli",
      CLI_LLM_DEFAULT_BACKEND: "claude",
    });
    if (!parsedHost.ok) throw new Error("expected valid cli host config");
    const cliPricing = hostLlmPricingModel(parsedHost.value);
    expect(cliPricing).toEqual({ kind: "unpriced" });

    const makeMetered = (limits: Ceilings) => {
      const { deps, spawns } = createFakeRunnerDeps(() =>
        makeFakeSpawnedProcess({
          stdout: claudeStructuredStdout({ answer: "ok" }, { usage: { input_tokens: 80, output_tokens: 20 } }),
        }).proc,
      );
      const inner = createCliLlmClient({ config: baseConfig(), env: {}, deps });
      const authority = createRunSpendAuthority({
        dagId: dagId("cli-dag"),
        runId: runId("cli-run"),
        ledger: createInMemorySpendLedger(),
        hydrated: { kind: "known", spend: NO_SPEND },
        limits,
        logger: collectLogs().logger,
      });
      return { metered: createMeteredLlm(inner, "llm", authority, cliPricing), spawns };
    };

    const byTokens = makeMetered(makeLimits([{ kind: "tokens", limit: 100 }]));
    expect((await byTokens.metered.sendStructured(baseRequest({ model: "claude:sonnet" }))).ok).toBe(true);
    const tokRefused = await byTokens.metered.sendStructured(baseRequest({ model: "claude:sonnet" }));
    expect(tokRefused.ok).toBe(false);
    if (!tokRefused.ok) expect(tokRefused.error.kind).toBe("llm-budget-exceeded");
    expect(byTokens.spawns).toHaveLength(1);

    const byCalls = makeMetered(makeLimits([{ kind: "calls", limit: 1 }]));
    expect((await byCalls.metered.sendStructured(baseRequest({ model: "claude:sonnet" }))).ok).toBe(true);
    const callRefused = await byCalls.metered.sendStructured(baseRequest({ model: "claude:sonnet" }));
    expect(callRefused.ok).toBe(false);
    if (!callRefused.ok) expect(callRefused.error.kind).toBe("llm-budget-exceeded");
    expect(byCalls.spawns).toHaveLength(1);

    // Even an unprefixed PRICE_TABLE model ("gpt-4o-mini") MUST fail closed as unpriced under { kind: "unpriced" }.
    const byUsd = makeMetered(makeLimits([{ kind: "usd", limit: usdToMicros(1) }]));
    const usdRefused = await byUsd.metered.sendStructured(baseRequest({ model: "gpt-4o-mini" }));
    expect(usdRefused.ok).toBe(false);
    if (!usdRefused.ok && usdRefused.error.kind === "llm-budget-exceeded") {
      expect(usdRefused.error.cause.kind).toBe("unpriced");
    } else {
      throw new Error("expected llm-budget-exceeded with cause.kind === 'unpriced'");
    }
    expect(byUsd.spawns).toHaveLength(0);
  });

  it("stamps each attempt OTel span with its own cli.<backend> provider and per-attempt usage (not cumulative)", async () => {
    const exported: Array<{ readonly name: string; readonly attributes: Readonly<Record<string, unknown>> }> = [];
    const exporter: SpanExporter = {
      export: (spans, callback) => {
        for (const span of spans) {
          exported.push({ name: span.name, attributes: { ...span.attributes } });
        }
        callback({ code: 0 });
      },
      shutdown: async () => {},
    };
    const tracing = await initTracing({
      exporter,
      policy: alwaysOn(),
      contentFilter: IDENTITY_FILTER,
      resource: { serviceName: nonEmptyString("cli-llm-test") },
    });
    try {
      const { deps } = createFakeRunnerDeps((_call, idx) =>
        idx === 0
          ? makeFakeSpawnedProcess({
              exitCode: 1,
              stdout: claudeErrorStdout("429 rate limit", {
                input_tokens: 50,
                cache_creation_input_tokens: 15,
                cache_read_input_tokens: 35,
                output_tokens: 10,
              }),
            }).proc
          : makeFakeSpawnedProcess({
              stdout: piAssistantStdout('{"answer":"traced"}', {
                usage: { input: 20, output: 7, cacheWrite: 3, cacheRead: 5 },
              }),
            }).proc,
      );
      const client = createCliLlmClient({
        config: baseConfig({ fallback: [{ backend: "pi", model: "gpt-4o" }] }),
        env: {},
        deps,
      });
      const res = await client.sendStructured(baseRequest({ model: "claude:sonnet", tracer: otelTracer }));
      expect(res.ok).toBe(true);
      await tracing.flush();

      const claudeSpan = exported.find((s) => s.name === "chat claude:sonnet");
      const piSpan = exported.find((s) => s.name === "chat pi:gpt-4o");
      expect(claudeSpan?.attributes["gen_ai.provider.name"]).toBe("cli.claude");
      expect(claudeSpan?.attributes["gen_ai.usage.input_tokens"]).toBe(100);
      expect(claudeSpan?.attributes["gen_ai.usage.output_tokens"]).toBe(10);
      expect(claudeSpan?.attributes["gen_ai.usage.cache_creation_input_tokens"]).toBe(15);
      expect(claudeSpan?.attributes["gen_ai.usage.cache_read_input_tokens"]).toBe(35);

      expect(piSpan?.attributes["gen_ai.provider.name"]).toBe("cli.pi");
      expect(piSpan?.attributes["gen_ai.request.model"]).toBe("pi:gpt-4o");
      expect(piSpan?.attributes["gen_ai.response.model"]).toBe("pi:gpt-4o");
      expect(piSpan?.attributes["gen_ai.usage.input_tokens"]).toBe(28);
      expect(piSpan?.attributes["gen_ai.usage.output_tokens"]).toBe(7);
      expect(piSpan?.attributes["gen_ai.usage.cache_creation_input_tokens"]).toBe(3);
      expect(piSpan?.attributes["gen_ai.usage.cache_read_input_tokens"]).toBe(5);
    } finally {
      await tracing.shutdown();
    }
  });
});

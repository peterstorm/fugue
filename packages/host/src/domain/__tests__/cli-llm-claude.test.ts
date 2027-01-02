/**
 * Unit tests for `claude -p` launch planning, allowlist env hygiene, isolation
 * verification, and stream-json outcome parsing (domain/cli-llm-claude.ts).
 */

import { describe, expect, it } from "bun:test";
import {
  buildClaudeLaunchPlan,
  cleanClaudeEnv,
  parseClaudeOutcome,
  verifyClaudeIsolation,
  type ClaudeTarget,
} from "../cli-llm-claude.js";
import { makeExited, makePlanInput, ndjson, SAMPLE_JSON_SCHEMA } from "./fixtures/cli-llm-fixtures.js";

const TARGET: ClaudeTarget = { backend: "claude", model: "sonnet" };
const ISOLATED_INIT = { type: "system", subtype: "init", tools: [], mcp_servers: [] };

describe("buildClaudeLaunchPlan", () => {
  it("emits the exact isolated argv flags, stdin, allowlist env, and empty files map", () => {
    const input = makePlanInput({
      env: {
        PATH: "/usr/bin",
        HOME: "/home/tester",
        ANTHROPIC_API_KEY: "keep-key",
        CLAUDECODE: "1",
        CLAUDE_CODE_ENTRYPOINT: "cli",
        ADMIN_TOKEN: "drop-admin",
        REDIS_URL: "redis://secret@host",
        NODE_OPTIONS: "--require /evil.js",
      },
    });
    const plan = buildClaudeLaunchPlan(TARGET, input);

    expect(plan.argv).toEqual([
      "claude",
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-hook-events",
      "--permission-mode",
      "dontAsk",
      "--tools",
      "",
      "--strict-mcp-config",
      "--setting-sources",
      "",
      "--no-session-persistence",
      "--disable-slash-commands",
      "--model",
      "sonnet",
      "--system-prompt",
      input.system,
      "--json-schema",
      JSON.stringify(SAMPLE_JSON_SCHEMA),
    ]);
    expect(plan.stdin).toBe(input.user);
    expect(plan.files).toEqual({});
    expect(plan.env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/tester",
      ANTHROPIC_API_KEY: "keep-key",
    });
  });

  it("guards empty or whitespace-only system prompts with a non-empty fallback prompt", () => {
    for (const emptySys of ["", "   \n\t "]) {
      const plan = buildClaudeLaunchPlan(TARGET, makePlanInput({ system: emptySys }));
      const idx = plan.argv.indexOf("--system-prompt");
      const value = plan.argv[idx + 1] ?? "";
      expect(value.trim().length).toBeGreaterThan(0);
    }
  });

  it.each([
    [1_024, "low"],
    [2_048, "low"],
    [2_049, "medium"],
    [10_000, "medium"],
    [10_001, "high"],
  ] as const)("maps thinking budget %d to --effort %s", (budgetTokens, effort) => {
    const plan = buildClaudeLaunchPlan(
      TARGET,
      makePlanInput({ thinking: { type: "enabled", budgetTokens } }),
    );
    expect(plan.argv.slice(-2)).toEqual(["--effort", effort]);
  });
});

describe("cleanClaudeEnv", () => {
  it("drops host secrets, runtime hooks, and nested-session vars while keeping allowlisted entries", () => {
    const cleaned = cleanClaudeEnv({
      PATH: "/bin",
      HOME: "/home/u",
      LC_ALL: "C.UTF-8",
      ANTHROPIC_API_KEY: "keep-me",
      CLAUDE_CONFIG_DIR: "/cfg",
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
      ADMIN_TOKEN: "secret",
      REDIS_URL: "redis://pw@h",
      NODE_OPTIONS: "--inspect",
      CUSTOM_SECRET: "nope",
      UNSET: undefined,
    });
    expect(cleaned).toEqual({
      PATH: "/bin",
      HOME: "/home/u",
      LC_ALL: "C.UTF-8",
      ANTHROPIC_API_KEY: "keep-me",
      CLAUDE_CONFIG_DIR: "/cfg",
    });
    for (const dropped of ["ADMIN_TOKEN", "REDIS_URL", "NODE_OPTIONS", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CUSTOM_SECRET", "UNSET"]) {
      expect(Object.hasOwn(cleaned, dropped)).toBe(false);
    }
  });
});

describe("verifyClaudeIsolation", () => {
  it("reports isolated when init has empty tools/mcp_servers and only StructuredOutput tool_use occurs", () => {
    const stdout = ndjson(ISOLATED_INIT, {
      type: "assistant",
      message: { content: [{ type: "tool_use", name: "StructuredOutput", input: { answer: "ok" } }] },
    });
    expect(verifyClaudeIsolation(stdout)).toBe("isolated");

    const liveInit = {
      type: "system",
      subtype: "init",
      tools: ["StructuredOutput"],
      mcp_servers: [],
      plugins: [{ name: "cc-plugin-core", path: "builtin", source: "core@builtin" }],
      skills: [],
      slash_commands: [],
    };
    expect(verifyClaudeIsolation(ndjson(liveInit))).toBe("isolated");
  });

  it.each([
    ["non-empty tools", ndjson({ type: "system", subtype: "init", tools: ["Bash"], mcp_servers: [] })],
    ["mixed StructuredOutput and Bash tools", ndjson({ type: "system", subtype: "init", tools: ["StructuredOutput", "Bash"], mcp_servers: [] })],
    ["non-empty mcp_servers", ndjson({ type: "system", subtype: "init", tools: [], mcp_servers: [{ name: "fs" }] })],
    ["non-builtin plugins", ndjson({ ...ISOLATED_INIT, plugins: [{ name: "user-plugin", path: "/home/u/.claude/p" }] })],
    ["string plugins entry", ndjson({ ...ISOLATED_INIT, plugins: ["p1"] })],
    ["non-empty skills", ndjson({ ...ISOLATED_INIT, skills: ["s1"] })],
    ["non-empty slash_commands", ndjson({ ...ISOLATED_INIT, slash_commands: ["/help"] })],
    ["missing tools array", ndjson({ type: "system", subtype: "init", mcp_servers: [] })],
    ["hook_started frame", ndjson(ISOLATED_INIT, { type: "system", subtype: "hook_started" })],
    ["hook_response frame", ndjson({ type: "system", subtype: "hook_response" }, ISOLATED_INIT)],
    [
      "non-StructuredOutput assistant tool_use",
      ndjson(ISOLATED_INIT, { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash" }] } }),
    ],
  ])("reports broken for %s", (_label, stdout) => {
    expect(verifyClaudeIsolation(stdout)).toBe("broken");
  });

  it("reports unknown when no system init frame is present", () => {
    expect(verifyClaudeIsolation(ndjson({ type: "result", subtype: "success", result: "hi" }))).toBe("unknown");
    expect(verifyClaudeIsolation("plain banner\n")).toBe("unknown");
  });
});

describe("parseClaudeOutcome — fail-closed precedence, framing, and answer extraction", () => {
  it("reports isolation-violation on hook or disallowed tool_use even on non-zero exit or truncation", () => {
    const stdout = ndjson({ type: "system", subtype: "hook_started" });
    expect(parseClaudeOutcome(makeExited({ exitCode: 1, stdout, stderr: "rate limit" }))).toMatchObject({
      kind: "isolation-violation",
    });
    expect(parseClaudeOutcome(makeExited({ exitCode: 0, stdout, stdoutTruncated: true }))).toMatchObject({
      kind: "isolation-violation",
    });
  });

  it("handles missing init: exit-0 success is isolation-violation; exit-0 is_error and non-zero exit return cli-error", () => {
    expect(
      parseClaudeOutcome(makeExited({ exitCode: 0, stdout: ndjson({ type: "result", subtype: "success", structured_output: { answer: "ok" } }) })),
    ).toMatchObject({ kind: "isolation-violation" });

    expect(
      parseClaudeOutcome(makeExited({ exitCode: 0, stdout: ndjson({ type: "result", is_error: true, result: "401 unauthorized" }) })),
    ).toEqual({ kind: "cli-error", diagnostic: "401 unauthorized" });

    expect(
      parseClaudeOutcome(makeExited({ exitCode: 1, stdout: "", stderr: "429 rate limit exceeded" })),
    ).toEqual({ kind: "cli-error", diagnostic: "429 rate limit exceeded" });
  });

  it("extracts structured_output, concatenates split same-id assistant blocks, and sums Anthropic usage", () => {
    const stdout = `startup banner\n${ndjson(
      ISOLATED_INIT,
      { type: "assistant", message: { id: "msg-1", content: [{ type: "thinking", thinking: "part 1" }] } },
      { type: "assistant", message: { id: "msg-1", content: [{ type: "thinking", thinking: "part 2" }] } },
      {
        type: "result",
        subtype: "success",
        structured_output: { answer: "done" },
        usage: {
          input_tokens: 100,
          cache_creation_input_tokens: 40,
          cache_read_input_tokens: 60,
          output_tokens: 25,
        },
      },
    )}`;

    expect(parseClaudeOutcome(makeExited({ stdout }))).toEqual({
      kind: "structured-answer",
      value: { answer: "done" },
      rawText: '{"answer":"done"}',
      thinking: "part 1\npart 2",
      usage: { tokensIn: 200, tokensOut: 25, cacheWriteTokens: 40, cacheReadTokens: 60 },
    });
  });

  it("concatenates split same-id assistant text blocks, falls through on structured_output: null, and returns empty-output if result frame is missing", () => {
    const splitText = parseClaudeOutcome(
      makeExited({
        stdout: ndjson(
          ISOLATED_INIT,
          { type: "assistant", message: { id: "m1", content: [{ type: "text", text: '{"answer":' }] } },
          {
            type: "assistant",
            message: { id: "m1", content: [{ type: "text", text: '"concat"}' }], usage: { input_tokens: 10, output_tokens: 5 } },
          },
          { type: "result", subtype: "success" },
        ),
      }),
    );
    expect(splitText).toEqual({
      kind: "text-answer",
      text: '{"answer":"concat"}',
      usage: { tokensIn: 10, tokensOut: 5, cacheWriteTokens: 0, cacheReadTokens: 0 },
    });

    const nullStructured = parseClaudeOutcome(
      makeExited({
        stdout: ndjson(ISOLATED_INIT, { type: "result", subtype: "success", structured_output: null, result: '{"answer":"text-fallback"}' }),
      }),
    );
    expect(nullStructured).toEqual({ kind: "text-answer", text: '{"answer":"text-fallback"}' });

    const missingResult = parseClaudeOutcome(
      makeExited({
        stdout: ndjson(ISOLATED_INIT, { type: "assistant", message: { id: "m1", content: [{ type: "text", text: '{"answer":"no-result"}' }] } }),
      }),
    );
    expect(missingResult).toMatchObject({ kind: "empty-output" });
  });

  it("maps stop_reason max_tokens/context_window to truncated, refusal to cli-error, and omits all-zero usage on errors", () => {
    const maxTok = parseClaudeOutcome(
      makeExited({
        stdout: ndjson(ISOLATED_INIT, {
          type: "result",
          subtype: "success",
          stop_reason: "max_tokens",
          result: '{"partial',
          usage: { input_tokens: 10, output_tokens: 4 },
        }),
      }),
    );
    expect(maxTok).toEqual({
      kind: "truncated",
      message: "claude response truncated (stop_reason: max_tokens)",
      usage: { tokensIn: 10, tokensOut: 4, cacheWriteTokens: 0, cacheReadTokens: 0 },
    });

    const refusal = parseClaudeOutcome(
      makeExited({
        stdout: ndjson(ISOLATED_INIT, {
          type: "result",
          subtype: "success",
          stop_reason: "refusal",
          usage: { input_tokens: 0, output_tokens: 0 },
        }),
      }),
    );
    expect(refusal).toEqual({
      kind: "cli-error",
      diagnostic: "claude model refused request (stop_reason: refusal)",
    });

    const zeroUsageErr = parseClaudeOutcome(
      makeExited({
        stdout: ndjson(ISOLATED_INIT, {
          type: "result",
          subtype: "error_during_execution",
          errors: ["overloaded"],
          usage: { input_tokens: 0, output_tokens: 0 },
        }),
      }),
    );
    expect(zeroUsageErr).toEqual({ kind: "cli-error", diagnostic: "overloaded" });
    expect("usage" in zeroUsageErr).toBe(false);
  });

  it("maps error_max_structured_output_retries to schema-enforcement-failed on exit 0 and exit 1", () => {
    const stdout = ndjson(ISOLATED_INIT, {
      type: "result",
      subtype: "error_max_structured_output_retries",
      errors: ["schema did not match"],
      usage: { input_tokens: 12, output_tokens: 4 },
    });
    for (const exitCode of [0, 1]) {
      expect(parseClaudeOutcome(makeExited({ exitCode, stdout }))).toEqual({
        kind: "schema-enforcement-failed",
        message: "schema did not match",
        usage: { tokensIn: 12, tokensOut: 4, cacheWriteTokens: 0, cacheReadTokens: 0 },
      });
    }
  });
});

/**
 * Unit tests for `agy -p` launch planning, allowlist env hygiene, stdin
 * byte-cap enforcement, staged isolation files, and stream-json parsing
 * (domain/cli-llm-agy.ts).
 */

import { describe, expect, it } from "bun:test";
import { appendSchemaInstruction } from "@fuguejs/framework";
import {
  AGY_ISOLATED_AGENT_NAME,
  AGY_MAX_STDIN_BYTES,
  buildAgyLaunchPlan,
  cleanAgyEnv,
  parseAgyOutcome,
  type AgyTarget,
} from "../cli-llm-agy.js";
import { utf8ByteLength } from "../cli-llm-parse.js";
import { makeExited, makePlanInput, ndjson, SAMPLE_JSON_SCHEMA } from "./fixtures/cli-llm-fixtures.js";

const TARGET: AgyTarget = { backend: "agy", model: "gemini-2.5-pro" };

describe("buildAgyLaunchPlan", () => {
  it("builds exact argv flags (including --sandbox), NDJSON stdin, allowlist env, and isolated files", () => {
    const input = makePlanInput({
      runDir: "/tmp/agy-run-1/",
      thinking: { type: "enabled", budgetTokens: 8_000 },
      env: {
        PATH: "/usr/bin",
        GEMINI_API_KEY: "keep-gem",
        ADMIN_TOKEN: "drop-admin",
        REDIS_URL: "redis://secret@host",
        NODE_OPTIONS: "--inspect",
        DROP: undefined,
      },
    });
    const res = buildAgyLaunchPlan(TARGET, input);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const plan = res.value;
    expect(plan.argv).toEqual([
      "agy",
      "-p=",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--print-timeout",
      "0s",
      "--no-server",
      "--sandbox",
      "--disable-slash-commands",
      "--add-dir",
      "/tmp/agy-run-1/",
      "--agent",
      AGY_ISOLATED_AGENT_NAME,
      "--settings",
      "/tmp/agy-run-1/settings.json",
      "--model",
      "gemini-2.5-pro",
      "--effort",
      "medium",
    ]);

    expect(plan.stdin.endsWith("\n")).toBe(true);
    const parsedStdin: unknown = JSON.parse(plan.stdin);
    expect(parsedStdin).toEqual({
      event: "user",
      message: { content: input.user },
    });

    expect(plan.env).toEqual({
      PATH: "/usr/bin",
      GEMINI_API_KEY: "keep-gem",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    });

    const pluginKey = `.agents/plugins/${AGY_ISOLATED_AGENT_NAME}/plugin.json`;
    const agentKey = `.agents/plugins/${AGY_ISOLATED_AGENT_NAME}/agents/${AGY_ISOLATED_AGENT_NAME}.md`;
    expect(Object.keys(plan.files).sort()).toEqual([agentKey, pluginKey, "settings.json"]);

    const pluginJson: unknown = JSON.parse(plan.files[pluginKey] ?? "");
    expect(pluginJson).toMatchObject({ name: AGY_ISOLATED_AGENT_NAME, version: "1.0.0" });

    const agentMd = plan.files[agentKey] ?? "";
    expect(agentMd).toContain(`name: ${AGY_ISOLATED_AGENT_NAME}`);
    expect(agentMd).toContain("mainAgent: true");
    expect(agentMd).toContain("subagent: false");
    expect(agentMd).toContain("tools: []");
    expect(agentMd).toContain("excludeDefaultComponents: true");
    expect(agentMd).toContain("inheritCustomizations: false");
    expect(agentMd).toContain("inheritMcp: false");
    expect(agentMd).toContain("commandExecutionPolicy: off");
    expect(agentMd).toContain("model: inherit");
    expect(agentMd).toContain(appendSchemaInstruction(input.system, SAMPLE_JSON_SCHEMA));

    const settingsJson: unknown = JSON.parse(plan.files["settings.json"] ?? "");
    expect(settingsJson).toEqual({
      agentMode: "",
      toolPermission: "request-review",
      enableTerminalSandbox: false,
      allowNonWorkspaceAccess: false,
      permissions: { allow: [], deny: [] },
    });
  });

  it("omits --effort when thinking is undefined", () => {
    const res = buildAgyLaunchPlan(TARGET, makePlanInput());
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.argv).not.toContain("--effort");
  });

  it("enforces AGY_MAX_STDIN_BYTES (150,000 UTF-8 bytes) including multi-byte UTF-8 characters", () => {
    const envelopeOverhead = utf8ByteLength(
      `${JSON.stringify({ event: "user", message: { content: "" } })}\n`,
    );
    const maxAsciiLen = AGY_MAX_STDIN_BYTES - envelopeOverhead;

    expect(buildAgyLaunchPlan(TARGET, makePlanInput({ user: "a".repeat(maxAsciiLen) })).ok).toBe(true);

    const overAscii = buildAgyLaunchPlan(TARGET, makePlanInput({ user: "a".repeat(maxAsciiLen + 1) }));
    expect(overAscii.ok).toBe(false);
    if (!overAscii.ok) expect(overAscii.error).toContain("AGY_MAX_STDIN_BYTES");

    const multiByte = "😀".repeat(40_000);
    expect(multiByte.length).toBeLessThan(AGY_MAX_STDIN_BYTES);
    expect(buildAgyLaunchPlan(TARGET, makePlanInput({ user: multiByte })).ok).toBe(false);
  });
});

describe("cleanAgyEnv", () => {
  it("drops host secrets while forcing file token storage and keeping allowlisted entries", () => {
    const cleaned = cleanAgyEnv({
      HOME: "/home/u",
      GOOGLE_CLOUD_PROJECT: "proj-1",
      ADMIN_TOKEN: "secret",
      REDIS_URL: "redis://pw@h",
      NODE_OPTIONS: "--require /bad",
      UNDEF: undefined,
    });
    expect(cleaned).toEqual({
      HOME: "/home/u",
      GOOGLE_CLOUD_PROJECT: "proj-1",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    });
  });
});

describe("parseAgyOutcome", () => {
  it("tracks step_index out-of-order updates, accumulates text_delta, resets on ERROR, and normalizes usage", () => {
    const stdout = ndjson(
      { step: { step_type: "agent_response", step_index: 2, text_delta: '{"answer":' } },
      { step: { step_type: "agent_response", step_index: 1, text: '{"answer":"lower-step-ignored"}' } },
      { step: { step_type: "thinking", text: "reconsidering" } },
      { step: { step_type: "agent_response", step_index: 2, text_delta: '"from-delta"}' } },
      {
        type: "result",
        status: "SUCCESS",
        usage: { input_tokens: 150, output_tokens: 30, cache_read_tokens: 50 },
      },
    );

    expect(parseAgyOutcome(makeExited({ stdout }))).toEqual({
      kind: "text-answer",
      text: '{"answer":"from-delta"}',
      thinking: "reconsidering",
      usage: { tokensIn: 150, tokensOut: 30, cacheWriteTokens: 0, cacheReadTokens: 50 },
    });
  });

  it("extracts result.structured_output, falls back to text when structured_output is null, and requires a result frame on exit 0", () => {
    const structured = parseAgyOutcome(
      makeExited({
        stdout: ndjson({
          type: "result",
          status: "SUCCESS",
          structured_output: { answer: "typed" },
          usage: { cache_read_tokens: 40 },
        }),
      }),
    );
    expect(structured).toEqual({
      kind: "structured-answer",
      value: { answer: "typed" },
      rawText: '{"answer":"typed"}',
      usage: { tokensIn: 40, tokensOut: 0, cacheWriteTokens: 0, cacheReadTokens: 40 },
    });

    const nullFallback = parseAgyOutcome(
      makeExited({
        stdout: ndjson(
          { step: { step_type: "agent_response", text: '{"answer":"via-step"}' } },
          { type: "result", status: "SUCCESS", structured_output: null },
        ),
      }),
    );
    expect(nullFallback).toEqual({ kind: "text-answer", text: '{"answer":"via-step"}' });

    const missingResult = parseAgyOutcome(
      makeExited({
        exitCode: 0,
        stdout: ndjson({ step: { step_type: "agent_response", text: '{"answer":"orphan"}' } }),
      }),
    );
    expect(missingResult).toEqual({
      kind: "empty-output",
      diagnostic: "agy exited 0 without a result frame",
    });
  });

  it("clears prior answer when the highest agent_response step has state ERROR", () => {
    const stdout = ndjson(
      { step_type: "agent_response", step_index: 0, response: '{"answer":"stale"}' },
      { step_type: "agent_response", step_index: 1, state: "ERROR" },
      { type: "result", status: "SUCCESS" },
    );
    expect(parseAgyOutcome(makeExited({ stdout })).kind).toBe("empty-output");
  });

  it.each(["tool", "subagent", "hook", "mcp"] as const)(
    "returns isolation-violation when forbidden event %s appears (even on non-zero exit)",
    (stepType) => {
      const stdout = ndjson({ step: { step_type: stepType } }, { type: "result", status: "ERROR" });
      expect(parseAgyOutcome(makeExited({ exitCode: 1, stdout }))).toMatchObject({
        kind: "isolation-violation",
      });
    },
  );

  it("fails closed as isolation-violation on denied_actions even when an answer is present OR status/exit failed", () => {
    const withAnswer = parseAgyOutcome(
      makeExited({
        exitCode: 0,
        stdout: ndjson(
          { step: { step_type: "agent_response", text: '{"answer":"present"}' } },
          { type: "result", status: "SUCCESS", denied_actions: ["run_command"] },
        ),
      }),
    );
    expect(withAnswer).toMatchObject({ kind: "isolation-violation" });

    const withFailure = parseAgyOutcome(
      makeExited({
        exitCode: 1,
        stdout: ndjson({ type: "result", status: "FAILED", denied_actions: ["write_file"] }),
      }),
    );
    expect(withFailure).toMatchObject({ kind: "isolation-violation" });
  });

  it("returns cli-error for non-SUCCESS status, is_error, or error field, and omits all-zero failure usage", () => {
    const failed = parseAgyOutcome(
      makeExited({
        exitCode: 0,
        stdout: ndjson({
          type: "result",
          status: "FAILED",
          error: { message: "quota exceeded" },
          usage: { input_tokens: 10, output_tokens: 0 },
        }),
      }),
    );
    expect(failed).toEqual({
      kind: "cli-error",
      diagnostic: "quota exceeded",
      usage: { tokensIn: 10, tokensOut: 0, cacheWriteTokens: 0, cacheReadTokens: 0 },
    });

    const isErrZeroUsage = parseAgyOutcome(
      makeExited({
        exitCode: 0,
        stdout: ndjson({
          type: "result",
          status: "SUCCESS",
          is_error: true,
          error: "bad request",
          usage: { input_tokens: 0, output_tokens: 0 },
        }),
      }),
    );
    expect(isErrZeroUsage).toEqual({ kind: "cli-error", diagnostic: "bad request" });
    expect("usage" in isErrZeroUsage).toBe(false);
  });

  it("parses live wrapped step_update and result event envelopes and flags forbidden event names", () => {
    const stdout = ndjson(
      {
        event: "step_update",
        step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: '{"answer":' },
      },
      {
        event: "step_update",
        step_update: { step_index: 1, state: "DONE", step_type: "agent_response", text_delta: '"wrapped"}' },
      },
      {
        event: "result",
        result: {
          conversation_id: "conv-1",
          status: "SUCCESS",
          response: '{"answer":"wrapped"}',
          usage: { input_tokens: 462, output_tokens: 109, cache_read_tokens: 0 },
        },
      },
    );
    expect(parseAgyOutcome(makeExited({ stdout }))).toEqual({
      kind: "text-answer",
      text: '{"answer":"wrapped"}',
      usage: { tokensIn: 462, tokensOut: 109, cacheWriteTokens: 0, cacheReadTokens: 0 },
    });

    const forbidden = parseAgyOutcome(
      makeExited({
        stdout: ndjson(
          { event: "tool_call", tool: "bash" },
          { event: "result", result: { status: "SUCCESS", response: '{"answer":"nope"}' } },
        ),
      }),
    );
    expect(forbidden.kind).toBe("isolation-violation");
  });

  it("handles truncated stdout and non-zero exit without result frame", () => {
    expect(parseAgyOutcome(makeExited({ stdoutTruncated: true }))).toEqual({
      kind: "truncated",
      message: "agy stdout exceeded maximum capture buffer",
    });
    expect(parseAgyOutcome(makeExited({ exitCode: 2, stderr: "connection refused" }))).toEqual({
      kind: "cli-error",
      diagnostic: "connection refused",
    });
  });
});

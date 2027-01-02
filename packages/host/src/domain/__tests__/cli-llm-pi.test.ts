/**
 * Unit tests for `pi -p --mode json` launch planning, allowlist env hygiene,
 * and JSON-mode event parsing (domain/cli-llm-pi.ts).
 */

import { describe, expect, it } from "bun:test";
import { appendSchemaInstruction } from "@fuguejs/framework";
import { buildPiLaunchPlan, cleanPiEnv, parsePiOutcome, type PiTarget } from "../cli-llm-pi.js";
import { makeExited, makePlanInput, ndjson, SAMPLE_JSON_SCHEMA } from "./fixtures/cli-llm-fixtures.js";

describe("buildPiLaunchPlan", () => {
  it("places all isolation flags (--offline, --no-approve, --append-system-prompt '') before -p --mode json", () => {
    const target: PiTarget = { backend: "pi", provider: "openai", model: "gpt-4o", thinking: "xhigh" };
    const input = makePlanInput({
      thinking: { type: "enabled", budgetTokens: 1_024 },
      env: {
        PATH: "/usr/bin",
        OPENAI_API_KEY: "keep-oai",
        ADMIN_TOKEN: "drop-admin",
        REDIS_URL: "redis://pw@h",
        NODE_OPTIONS: "--inspect",
        DROP: undefined,
      },
    });
    const plan = buildPiLaunchPlan(target, input);

    expect(plan.argv).toEqual([
      "pi",
      "--no-session",
      "--no-tools",
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--offline",
      "--no-approve",
      "--system-prompt",
      appendSchemaInstruction(input.system, SAMPLE_JSON_SCHEMA),
      "--append-system-prompt",
      "",
      "--provider",
      "openai",
      "--model",
      "gpt-4o",
      "--thinking",
      "xhigh",
      "-p",
      "--mode",
      "json",
    ]);
    expect(plan.stdin).toBe(input.user);
    expect(plan.files).toEqual({});
    expect(plan.env).toEqual({
      PATH: "/usr/bin",
      OPENAI_API_KEY: "keep-oai",
      PI_OFFLINE: "1",
    });
  });

  it("omits --provider when absent, lets target :thinking override req.thinking, and falls back to req.thinking", () => {
    const bare: PiTarget = { backend: "pi", model: "gpt-4o" };
    const noThink = buildPiLaunchPlan(bare, makePlanInput());
    expect(noThink.argv).not.toContain("--provider");
    expect(noThink.argv).not.toContain("--thinking");

    const fromReq = buildPiLaunchPlan(bare, makePlanInput({ thinking: { type: "enabled", budgetTokens: 15_000 } }));
    expect(fromReq.argv.slice(-5)).toEqual(["--thinking", "high", "-p", "--mode", "json"]);

    const overrideOff = buildPiLaunchPlan(
      { backend: "pi", model: "gpt-4o", thinking: "off" },
      makePlanInput({ thinking: { type: "enabled", budgetTokens: 15_000 } }),
    );
    expect(overrideOff.argv.slice(-5)).toEqual(["--thinking", "off", "-p", "--mode", "json"]);
  });

  it("cleanPiEnv drops host secrets, forces PI_OFFLINE=1, and keeps allowlisted keys", () => {
    expect(
      cleanPiEnv({
        PATH: "/bin",
        PI_CODING_AGENT_DIR: "/pi-dir",
        ANTHROPIC_API_KEY: "ant",
        ADMIN_TOKEN: "secret",
        REDIS_URL: "redis://pw@h",
        DROP: undefined,
      }),
    ).toEqual({
      PATH: "/bin",
      PI_CODING_AGENT_DIR: "/pi-dir",
      ANTHROPIC_API_KEY: "ant",
      PI_OFFLINE: "1",
    });
  });
});

describe("parsePiOutcome", () => {
  it("ignores user echo, uses the last assistant message_end, and sums multi-turn assistant usage", () => {
    const stdout = ndjson(
      { type: "message_end", message: { role: "user", content: "prompt echo" } },
      {
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: '{"answer":"first"}' }],
          usage: { input: 5, output: 2, cacheRead: 1, cacheWrite: 0 },
        },
      },
      {
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [
            { type: "thinking", thinking: "thought 1" },
            { type: "text", text: '{"answer":"last"}' },
          ],
          usage: { input: 100, output: 40, cacheRead: 20, cacheWrite: 10 },
        },
      },
    );

    expect(parsePiOutcome(makeExited({ stdout }))).toEqual({
      kind: "text-answer",
      text: '{"answer":"last"}',
      thinking: "thought 1",
      usage: { tokensIn: 136, tokensOut: 42, cacheWriteTokens: 10, cacheReadTokens: 21 },
    });
  });

  it("normalizes Anthropic-style usage fields on assistant message_end", () => {
    const stdout = ndjson({
      type: "message_end",
      message: {
        role: "assistant",
        content: '{"answer":"ok"}',
        usage: {
          input_tokens: 50,
          output_tokens: 15,
          cache_read_input_tokens: 30,
          cache_creation_input_tokens: 20,
        },
      },
    });
    expect(parsePiOutcome(makeExited({ stdout }))).toEqual({
      kind: "text-answer",
      text: '{"answer":"ok"}',
      usage: { tokensIn: 100, tokensOut: 15, cacheWriteTokens: 20, cacheReadTokens: 30 },
    });
  });

  it("maps error/aborted/refusal/content_filter stopReasons to cli-error, omits all-zero error usage, and maps length/max_tokens to truncated", () => {
    const zeroErr = parsePiOutcome(
      makeExited({
        stdout: ndjson({
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "error",
            errorMessage: "429 Too Many Requests",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        }),
      }),
    );
    expect(zeroErr).toEqual({ kind: "cli-error", diagnostic: "429 Too Many Requests" });
    expect("usage" in zeroErr).toBe(false);

    for (const stopReason of ["aborted", "refusal", "content_filter"] as const) {
      const out = parsePiOutcome(
        makeExited({
          stdout: ndjson({ type: "message_end", message: { role: "assistant", stopReason } }),
        }),
      );
      expect(out).toEqual({
        kind: "cli-error",
        diagnostic: `pi assistant message ended with stopReason ${stopReason}`,
      });
    }

    for (const stopReason of ["length", "max_tokens"] as const) {
      const truncOut = parsePiOutcome(
        makeExited({
          stdout: ndjson({ type: "message_end", message: { role: "assistant", stopReason, content: [] } }),
        }),
      );
      expect(truncOut).toEqual({
        kind: "truncated",
        message: `pi response truncated (stopReason: ${stopReason})`,
      });
    }
  });

  it.each([
    ["tool_execution_start frame", ndjson({ type: "tool_execution_start", toolName: "bash" })],
    ["tool_execution_end frame", ndjson({ type: "tool_execution_end", toolName: "bash" })],
    ["bash_execution_start frame", ndjson({ type: "bash_execution_start", command: "ls" })],
    ["bash_execution_end frame", ndjson({ type: "bash_execution_end", exitCode: 0 })],
    ["toolResult role", ndjson({ type: "message_end", message: { role: "toolResult", content: "out" } })],
    ["bashExecution role", ndjson({ type: "message_end", message: { role: "bashExecution", content: "out" } })],
    [
      "toolCall block",
      ndjson({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", name: "read" }] } }),
    ],
    [
      "tool_use block",
      ndjson({ type: "message_end", message: { role: "assistant", content: [{ type: "tool_use", name: "read" }] } }),
    ],
  ])("returns isolation-violation on %s even when exitCode is non-zero", (_label, stdout) => {
    expect(parsePiOutcome(makeExited({ exitCode: 1, stdout }))).toMatchObject({
      kind: "isolation-violation",
    });
  });

  it("prefers lastAssistant.errorMessage over stderr on non-zero exit, and handles truncation & empty output", () => {
    const preferAssistantErr = parsePiOutcome(
      makeExited({
        exitCode: 1,
        stdout: ndjson({
          type: "message_end",
          message: { role: "assistant", errorMessage: "model quota exceeded" },
        }),
        stderr: "generic crash stderr",
      }),
    );
    expect(preferAssistantErr).toEqual({ kind: "cli-error", diagnostic: "model quota exceeded" });

    expect(parsePiOutcome(makeExited({ stdoutTruncated: true }))).toEqual({
      kind: "truncated",
      message: "pi stdout exceeded maximum capture buffer",
    });
    expect(parsePiOutcome(makeExited({ exitCode: 1, stderr: "invalid api key" }))).toEqual({
      kind: "cli-error",
      diagnostic: "invalid api key",
    });
    expect(
      parsePiOutcome(makeExited({ stdout: ndjson({ type: "message_end", message: { role: "user", content: "hi" } }) }))
        .kind,
    ).toBe("empty-output");
  });
});

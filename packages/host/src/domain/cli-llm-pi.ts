/**
 * Pure launch planner and JSON-mode event parser for `pi -p --mode json`.
 */

import { addUsage, appendSchemaInstruction } from "@fuguejs/framework";
import type { TokenUsage } from "@fuguejs/framework";
import {
  buildAllowedCliEnv,
  failureUsageOf,
  isRecord,
  nonEmptyTrimmed,
  normalizeCliUsage,
  parseJsonLines,
  readNonNegInt,
  thinkingToEffort,
  type CliAttemptOutcome,
  type CliBackendPlanInput,
  type CliExitedOutcome,
  type CliLaunchPlan,
  type UnknownRecord,
} from "./cli-llm-parse.js";
import type { CliLlmTarget, PiThinkingLevel } from "./cli-llm-target.js";

export type PiTarget = Extract<CliLlmTarget, { backend: "pi" }>;

const PI_ENV_ALLOWLIST = [
  "PI_CODING_AGENT_DIR",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "XAI_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
] as const;

/** Build an allowlist-only environment for `pi` with offline mode forced. */
export const cleanPiEnv = (
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> =>
  buildAllowedCliEnv(env, PI_ENV_ALLOWLIST, { PI_OFFLINE: "1" });

/** Build the isolated `pi -p --mode json` launch plan for one structured-output attempt. */
export const buildPiLaunchPlan = (
  target: PiTarget,
  input: CliBackendPlanInput,
): CliLaunchPlan => {
  const thinking: PiThinkingLevel | undefined =
    target.thinking ?? thinkingToEffort(input.thinking);
  const systemPrompt = appendSchemaInstruction(input.system, input.jsonSchema);
  const argv: [string, ...string[]] = [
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
    systemPrompt,
    "--append-system-prompt",
    "",
    ...(target.provider === undefined ? [] : ["--provider", target.provider]),
    "--model",
    target.model,
    ...(thinking === undefined ? [] : ["--thinking", thinking]),
    "-p",
    "--mode",
    "json",
  ];
  return {
    argv,
    stdin: input.user,
    env: cleanPiEnv(input.env),
    files: {},
  };
};

const extractPiUsage = (raw: unknown): TokenUsage | undefined => {
  if (!isRecord(raw)) return undefined;
  const input = readNonNegInt(raw.input) ?? readNonNegInt(raw.input_tokens);
  const output = readNonNegInt(raw.output) ?? readNonNegInt(raw.output_tokens);
  const cacheRead =
    readNonNegInt(raw.cacheRead) ?? readNonNegInt(raw.cache_read_input_tokens) ?? 0;
  const cacheWrite =
    readNonNegInt(raw.cacheWrite) ?? readNonNegInt(raw.cache_creation_input_tokens) ?? 0;
  if (input === undefined && output === undefined && cacheRead === 0 && cacheWrite === 0) {
    return undefined;
  }
  return normalizeCliUsage({
    tokensIn: (input ?? 0) + cacheRead + cacheWrite,
    tokensOut: output ?? 0,
    cacheWriteTokens: cacheWrite,
    cacheReadTokens: cacheRead,
  });
};

const hasToolContentBlock = (content: unknown): boolean => {
  if (!Array.isArray(content)) return false;
  return content.some(
    (block) => isRecord(block) && (block.type === "toolCall" || block.type === "tool_use"),
  );
};

const readThinkingBlock = (block: UnknownRecord): string | undefined => {
  if (typeof block.thinking === "string") return block.thinking;
  return typeof block.text === "string" ? block.text : undefined;
};

const extractMessageBlocks = (
  content: unknown,
): { readonly text?: string | undefined; readonly thinking?: string | undefined } => {
  if (typeof content === "string") return { text: nonEmptyTrimmed(content) };
  if (!Array.isArray(content)) return {};
  const texts: string[] = [];
  const thinkings: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
    if (block.type === "thinking") {
      const thought = readThinkingBlock(block);
      if (thought !== undefined) thinkings.push(thought);
    }
  }
  return {
    text: nonEmptyTrimmed(texts.join("")),
    thinking: nonEmptyTrimmed(thinkings.join("\n")),
  };
};

interface PiScan {
  readonly isolationViolation: boolean;
  readonly lastAssistant?: UnknownRecord | undefined;
  readonly totalUsage?: TokenUsage | undefined;
}

const isForbiddenPiFrame = (frame: UnknownRecord): boolean => {
  const frameType = typeof frame.type === "string" ? frame.type : "";
  if (frameType.startsWith("tool_execution_") || frameType.startsWith("bash_execution_")) {
    return true;
  }
  if (!isRecord(frame.message)) return false;
  const role = frame.message.role;
  if (role === "toolResult" || role === "bashExecution") return true;
  return hasToolContentBlock(frame.message.content);
};

const scanPiFrames = (frames: readonly UnknownRecord[]): PiScan => {
  let isolationViolation = false;
  let lastAssistant: UnknownRecord | undefined;
  let totalUsage: TokenUsage | undefined;

  for (const frame of frames) {
    if (isForbiddenPiFrame(frame)) {
      isolationViolation = true;
    }
    if (
      frame.type === "message_end" &&
      isRecord(frame.message) &&
      frame.message.role === "assistant"
    ) {
      lastAssistant = frame.message;
      const turnUsage = extractPiUsage(frame.message.usage);
      if (turnUsage !== undefined) {
        totalUsage = totalUsage === undefined ? turnUsage : addUsage(totalUsage, turnUsage);
      }
    }
  }
  return { isolationViolation, lastAssistant, totalUsage };
};

const ERROR_STOP_REASONS: ReadonlySet<string> = new Set([
  "error",
  "aborted",
  "refusal",
  "content_filter",
]);

const parsePiAssistantMessage = (
  assistant: UnknownRecord,
  proc: CliExitedOutcome,
  usage: TokenUsage | undefined,
): CliAttemptOutcome => {
  const failUsage = failureUsageOf(usage);
  const failSpread = failUsage === undefined ? {} : { usage: failUsage };
  const stopReason = typeof assistant.stopReason === "string" ? assistant.stopReason : undefined;
  if (stopReason !== undefined && ERROR_STOP_REASONS.has(stopReason)) {
    const diagnostic =
      nonEmptyTrimmed(assistant.errorMessage) ??
      nonEmptyTrimmed(proc.stderr) ??
      `pi assistant message ended with stopReason ${stopReason}`;
    return { kind: "cli-error", diagnostic, ...failSpread };
  }
  if (stopReason === "length" || stopReason === "max_tokens") {
    return {
      kind: "truncated",
      message: `pi response truncated (stopReason: ${stopReason})`,
      ...failSpread,
    };
  }
  const { text, thinking } = extractMessageBlocks(assistant.content);
  if (text !== undefined) {
    return {
      kind: "text-answer",
      text,
      ...(thinking === undefined ? {} : { thinking }),
      ...(usage === undefined ? {} : { usage }),
    };
  }
  return {
    kind: "empty-output",
    diagnostic: nonEmptyTrimmed(proc.stderr) ?? "pi assistant message contained no text blocks",
    ...failSpread,
  };
};

/** Parse an exited `pi -p --mode json` process outcome with fail-closed isolation checks. */
export const parsePiOutcome = (proc: CliExitedOutcome): CliAttemptOutcome => {
  const frames = parseJsonLines(proc.stdout);
  const scan = scanPiFrames(frames);
  const failUsage = failureUsageOf(scan.totalUsage);
  const failSpread = failUsage === undefined ? {} : { usage: failUsage };

  if (scan.isolationViolation) {
    return {
      kind: "isolation-violation",
      reason: "pi emitted a tool or bash execution event, result, or tool call block while running in isolated mode",
      ...failSpread,
    };
  }
  if (proc.stdoutTruncated) {
    return {
      kind: "truncated",
      message: "pi stdout exceeded maximum capture buffer",
      ...failSpread,
    };
  }
  if (proc.exitCode !== 0) {
    const diagnostic =
      nonEmptyTrimmed(scan.lastAssistant?.errorMessage) ??
      nonEmptyTrimmed(proc.stderr) ??
      `pi exited with code ${proc.exitCode}`;
    return { kind: "cli-error", diagnostic, ...failSpread };
  }
  if (scan.lastAssistant === undefined) {
    return {
      kind: "empty-output",
      diagnostic: nonEmptyTrimmed(proc.stderr) ?? "pi produced no assistant message_end frame",
      ...failSpread,
    };
  }
  return parsePiAssistantMessage(scan.lastAssistant, proc, scan.totalUsage);
};

/**
 * Pure launch planner, isolation verifier, and stream-json parser for `claude -p`.
 */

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
import type { CliLlmTarget } from "./cli-llm-target.js";

export type ClaudeTarget = Extract<CliLlmTarget, { backend: "claude" }>;
export type ClaudeIsolationStatus = "isolated" | "broken" | "unknown";

const DEFAULT_CLAUDE_SYSTEM_PROMPT =
  "Follow the user prompt and return valid JSON matching the schema.";

const CLAUDE_ENV_ALLOWLIST = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CONFIG_DIR",
] as const;

/** Build an allowlist-only environment for `claude -p` (never forwarding host secrets or nested-session vars). */
export const cleanClaudeEnv = (
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> => buildAllowedCliEnv(env, CLAUDE_ENV_ALLOWLIST);

/** Build the isolated `claude -p` invocation plan for one structured-output attempt. */
export const buildClaudeLaunchPlan = (
  target: ClaudeTarget,
  input: CliBackendPlanInput,
): CliLaunchPlan => {
  const effort = thinkingToEffort(input.thinking);
  const systemPrompt =
    input.system.trim().length > 0 ? input.system : DEFAULT_CLAUDE_SYSTEM_PROMPT;
  const argv: [string, ...string[]] = [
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
    target.model,
    "--system-prompt",
    systemPrompt,
    "--json-schema",
    JSON.stringify(input.jsonSchema),
    ...(effort === undefined ? [] : ["--effort", effort]),
  ];
  return {
    argv,
    stdin: input.user,
    env: cleanClaudeEnv(input.env),
    files: {},
  };
};

const isEmptyArray = (value: unknown): boolean => Array.isArray(value) && value.length === 0;
const isNonEmptyArray = (value: unknown): boolean => Array.isArray(value) && value.length > 0;

const isAllowedToolsArray = (value: unknown): boolean =>
  Array.isArray(value) && value.every((tool) => tool === "StructuredOutput");

const hasDisallowedPlugins = (value: unknown): boolean => {
  if (value === undefined) return false;
  if (!Array.isArray(value)) return true;
  return value.some((plugin) => !(isRecord(plugin) && plugin.path === "builtin"));
};

const hasDisallowedToolUse = (frame: UnknownRecord): boolean => {
  if (frame.type !== "assistant" || !isRecord(frame.message) || !Array.isArray(frame.message.content)) {
    return false;
  }
  return frame.message.content.some(
    (block) => isRecord(block) && block.type === "tool_use" && block.name !== "StructuredOutput",
  );
};

const isInitFrameBroken = (frame: UnknownRecord): boolean =>
  !isAllowedToolsArray(frame.tools) ||
  !isEmptyArray(frame.mcp_servers) ||
  hasDisallowedPlugins(frame.plugins) ||
  isNonEmptyArray(frame.skills) ||
  isNonEmptyArray(frame.slash_commands);

const inspectClaudeIsolation = (frames: readonly UnknownRecord[]): ClaudeIsolationStatus => {
  let initCount = 0;
  for (const frame of frames) {
    if (hasDisallowedToolUse(frame)) return "broken";
    if (frame.type !== "system") continue;
    const subtype = typeof frame.subtype === "string" ? frame.subtype : "";
    if (subtype.includes("hook")) return "broken";
    if (subtype === "init") {
      initCount += 1;
      if (isInitFrameBroken(frame)) return "broken";
    }
  }
  return initCount === 0 ? "unknown" : "isolated";
};

/** Verify that a `claude -p` stream-json transcript ran with no hooks, tools, plugins, skills, or MCP servers. */
export const verifyClaudeIsolation = (stdout: string): ClaudeIsolationStatus =>
  inspectClaudeIsolation(parseJsonLines(stdout));

const extractAnthropicUsage = (raw: unknown): TokenUsage | undefined => {
  if (!isRecord(raw)) return undefined;
  const input = readNonNegInt(raw.input_tokens);
  const output = readNonNegInt(raw.output_tokens);
  const cacheWrite = readNonNegInt(raw.cache_creation_input_tokens) ?? 0;
  const cacheRead = readNonNegInt(raw.cache_read_input_tokens) ?? 0;
  if (input === undefined && output === undefined && cacheWrite === 0 && cacheRead === 0) {
    return undefined;
  }
  return normalizeCliUsage({
    tokensIn: (input ?? 0) + cacheWrite + cacheRead,
    tokensOut: output ?? 0,
    cacheWriteTokens: cacheWrite,
    cacheReadTokens: cacheRead,
  });
};

interface AssistantExtract {
  readonly text?: string | undefined;
  readonly thinking?: string | undefined;
  readonly usage?: TokenUsage | undefined;
  readonly stopReason?: string | undefined;
}

const extractAssistantContent = (frames: readonly UnknownRecord[]): AssistantExtract => {
  let currentId: string | undefined;
  let currentTexts: string[] = [];
  let currentThinkings: string[] = [];
  let lastText: string | undefined;
  let lastThinking: string | undefined;
  let lastUsage: TokenUsage | undefined;
  let lastStopReason: string | undefined;

  for (const frame of frames) {
    if (frame.type !== "assistant" || !isRecord(frame.message)) continue;
    const msg = frame.message;
    const usage = extractAnthropicUsage(msg.usage);
    if (usage !== undefined) lastUsage = usage;
    if (typeof msg.stop_reason === "string") lastStopReason = msg.stop_reason;
    const msgId = typeof msg.id === "string" ? msg.id : undefined;
    if (msgId === undefined || msgId !== currentId) {
      currentId = msgId;
      currentTexts = [];
      currentThinkings = [];
    }
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (!isRecord(block)) continue;
      if (block.type === "text" && typeof block.text === "string") currentTexts.push(block.text);
      if (block.type === "thinking" && typeof block.thinking === "string") currentThinkings.push(block.thinking);
    }
    const joinedText = nonEmptyTrimmed(currentTexts.join(""));
    if (joinedText !== undefined) lastText = joinedText;
    const joinedThinking = nonEmptyTrimmed(currentThinkings.join("\n"));
    if (joinedThinking !== undefined) lastThinking = joinedThinking;
  }
  return { text: lastText, thinking: lastThinking, usage: lastUsage, stopReason: lastStopReason };
};

const findLastResultFrame = (frames: readonly UnknownRecord[]): UnknownRecord | undefined => {
  for (let i = frames.length - 1; i >= 0; i -= 1) {
    const frame = frames[i];
    if (frame !== undefined && frame.type === "result") return frame;
  }
  return undefined;
};

const extractClaudeDiagnostic = (
  resultFrame: UnknownRecord | undefined,
  stderr: string,
  exitCode: number,
): string => {
  if (resultFrame !== undefined) {
    if (Array.isArray(resultFrame.errors)) {
      const messages = resultFrame.errors.map(nonEmptyTrimmed).filter((m): m is string => m !== undefined);
      if (messages.length > 0) return messages.join("; ");
    }
    const fromResult = nonEmptyTrimmed(resultFrame.result);
    if (fromResult !== undefined) return fromResult;
  }
  return nonEmptyTrimmed(stderr) ?? `claude exited with code ${exitCode}`;
};

const checkClaudeErrorOutcome = (
  resultFrame: UnknownRecord | undefined,
  proc: CliExitedOutcome,
  failUsage: TokenUsage | undefined,
): CliAttemptOutcome | undefined => {
  const usageSpread = failUsage === undefined ? {} : { usage: failUsage };
  const subtype = typeof resultFrame?.subtype === "string" ? resultFrame.subtype : undefined;
  if (subtype === "error_max_structured_output_retries") {
    return {
      kind: "schema-enforcement-failed",
      message: extractClaudeDiagnostic(resultFrame, proc.stderr, proc.exitCode),
      ...usageSpread,
    };
  }
  if (resultFrame?.is_error === true || (subtype !== undefined && subtype.startsWith("error"))) {
    return {
      kind: "cli-error",
      diagnostic: extractClaudeDiagnostic(resultFrame, proc.stderr, proc.exitCode),
      ...usageSpread,
    };
  }
  if (proc.exitCode !== 0) {
    return {
      kind: "cli-error",
      diagnostic: extractClaudeDiagnostic(resultFrame, proc.stderr, proc.exitCode),
      ...usageSpread,
    };
  }
  return undefined;
};

const parseClaudeResultFrame = (
  resultFrame: UnknownRecord,
  assistant: AssistantExtract,
  proc: CliExitedOutcome,
  usage: TokenUsage | undefined,
): CliAttemptOutcome => {
  const failUsage = failureUsageOf(usage);
  const stopReason =
    typeof resultFrame.stop_reason === "string" ? resultFrame.stop_reason : assistant.stopReason;
  if (stopReason === "max_tokens" || stopReason === "model_context_window_exceeded") {
    return {
      kind: "truncated",
      message: `claude response truncated (stop_reason: ${stopReason})`,
      ...(failUsage === undefined ? {} : { usage: failUsage }),
    };
  }
  if (stopReason === "refusal") {
    return {
      kind: "cli-error",
      diagnostic: "claude model refused request (stop_reason: refusal)",
      ...(failUsage === undefined ? {} : { usage: failUsage }),
    };
  }
  const fallbackText = nonEmptyTrimmed(resultFrame.result) ?? assistant.text;
  if (
    Object.hasOwn(resultFrame, "structured_output") &&
    resultFrame.structured_output !== undefined &&
    (resultFrame.structured_output !== null || fallbackText === undefined)
  ) {
    const value = resultFrame.structured_output;
    return {
      kind: "structured-answer",
      value,
      rawText: JSON.stringify(value) ?? "",
      ...(assistant.thinking === undefined ? {} : { thinking: assistant.thinking }),
      ...(usage === undefined ? {} : { usage }),
    };
  }
  if (fallbackText !== undefined) {
    return {
      kind: "text-answer",
      text: fallbackText,
      ...(assistant.thinking === undefined ? {} : { thinking: assistant.thinking }),
      ...(usage === undefined ? {} : { usage }),
    };
  }
  return {
    kind: "empty-output",
    diagnostic: nonEmptyTrimmed(proc.stderr) ?? "claude produced no answer in stream-json output",
    ...(failUsage === undefined ? {} : { usage: failUsage }),
  };
};

/** Parse an exited `claude -p` process outcome with fail-closed isolation precedence. */
export const parseClaudeOutcome = (proc: CliExitedOutcome): CliAttemptOutcome => {
  const frames = parseJsonLines(proc.stdout);
  const resultFrame = findLastResultFrame(frames);
  const assistant = extractAssistantContent(frames);
  const usage = extractAnthropicUsage(resultFrame?.usage) ?? assistant.usage;
  const failUsage = failureUsageOf(usage);
  const isolation = inspectClaudeIsolation(frames);

  if (isolation === "broken") {
    return {
      kind: "isolation-violation",
      reason: "claude isolation broken: hook event, tool, plugin, skill, or MCP server detected in stream-json output",
      ...(failUsage === undefined ? {} : { usage: failUsage }),
    };
  }
  if (proc.stdoutTruncated) {
    return {
      kind: "truncated",
      message: "claude stdout exceeded maximum capture buffer",
      ...(failUsage === undefined ? {} : { usage: failUsage }),
    };
  }
  const errorOutcome = checkClaudeErrorOutcome(resultFrame, proc, failUsage);
  if (errorOutcome !== undefined) return errorOutcome;
  if (isolation === "unknown") {
    return {
      kind: "isolation-violation",
      reason: "claude stream-json output contained no system init frame to verify isolation",
      ...(failUsage === undefined ? {} : { usage: failUsage }),
    };
  }
  if (resultFrame === undefined) {
    return {
      kind: "empty-output",
      diagnostic: nonEmptyTrimmed(proc.stderr) ?? "claude exited 0 without a result frame",
      ...(failUsage === undefined ? {} : { usage: failUsage }),
    };
  }
  return parseClaudeResultFrame(resultFrame, assistant, proc, usage);
};

/**
 * Pure launch planner and stream-json parser for `agy -p`.
 *
 * Isolation is enforced by provisioning an ephemeral plugin agent with empty
 * tools, deny-all session settings, `--sandbox`, and `--disable-slash-commands`,
 * plus inspecting stream-json frames for any hook/tool/subagent/MCP activity
 * or denied action.
 */

import { appendSchemaInstruction, err, ok } from "@fuguejs/framework";
import type { Result, TokenUsage } from "@fuguejs/framework";
import {
  buildAllowedCliEnv,
  failureUsageOf,
  isRecord,
  joinPosix,
  nonEmptyTrimmed,
  normalizeCliUsage,
  parseJsonLines,
  readNonNegInt,
  thinkingToEffort,
  utf8ByteLength,
  type CliAttemptOutcome,
  type CliBackendPlanInput,
  type CliExitedOutcome,
  type CliLaunchPlan,
  type UnknownRecord,
} from "./cli-llm-parse.js";
import type { CliLlmTarget } from "./cli-llm-target.js";

export type AgyTarget = Extract<CliLlmTarget, { backend: "agy" }>;

export const AGY_MAX_STDIN_BYTES = 150_000;
export const AGY_ISOLATED_AGENT_NAME = "fugue-isolated";

const AGY_ENV_ALLOWLIST = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_CLOUD_PROJECT",
] as const;

const AGY_PLUGIN_MANIFEST = JSON.stringify(
  {
    name: AGY_ISOLATED_AGENT_NAME,
    version: "1.0.0",
    description: "Isolated no-tool structured output agent for Fugue CLI LLM provider",
  },
  null,
  2,
);

const AGY_ISOLATED_SETTINGS = JSON.stringify(
  {
    agentMode: "",
    toolPermission: "request-review",
    enableTerminalSandbox: false,
    allowNonWorkspaceAccess: false,
    permissions: { allow: [], deny: [] },
  },
  null,
  2,
);

/** Build an allowlist-only environment for `agy -p` with file-backed token storage forced. */
export const cleanAgyEnv = (
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> =>
  buildAllowedCliEnv(env, AGY_ENV_ALLOWLIST, {
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
  });

const renderIsolatedAgentMarkdown = (
  system: string,
  jsonSchema: Record<string, unknown>,
): string =>
  [
    "---",
    `name: ${AGY_ISOLATED_AGENT_NAME}`,
    "description: Isolated no-tool structured output agent for Fugue",
    "mainAgent: true",
    "subagent: false",
    "tools: []",
    "excludeDefaultComponents: true",
    "inheritCustomizations: false",
    "inheritMcp: false",
    "commandExecutionPolicy: off",
    "model: inherit",
    "---",
    "",
    appendSchemaInstruction(system, jsonSchema),
    "",
  ].join("\n");

/** Build the isolated `agy -p` launch plan, refusing payloads larger than `AGY_MAX_STDIN_BYTES`. */
export const buildAgyLaunchPlan = (
  target: AgyTarget,
  input: CliBackendPlanInput,
): Result<CliLaunchPlan, string> => {
  const stdin = `${JSON.stringify({
    event: "user",
    message: { content: input.user },
  })}\n`;
  const stdinBytes = utf8ByteLength(stdin);
  if (stdinBytes > AGY_MAX_STDIN_BYTES) {
    return err(
      `agy NDJSON stdin (${stdinBytes} bytes) exceeds AGY_MAX_STDIN_BYTES (${AGY_MAX_STDIN_BYTES} bytes)`,
    );
  }
  const effort = thinkingToEffort(input.thinking);
  const argv: [string, ...string[]] = [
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
    input.runDir,
    "--agent",
    AGY_ISOLATED_AGENT_NAME,
    "--settings",
    joinPosix(input.runDir, "settings.json"),
    "--model",
    target.model,
    ...(effort === undefined ? [] : ["--effort", effort]),
  ];
  const files: Readonly<Record<string, string>> = {
    [`.agents/plugins/${AGY_ISOLATED_AGENT_NAME}/plugin.json`]: AGY_PLUGIN_MANIFEST,
    [`.agents/plugins/${AGY_ISOLATED_AGENT_NAME}/agents/${AGY_ISOLATED_AGENT_NAME}.md`]:
      renderIsolatedAgentMarkdown(input.system, input.jsonSchema),
    "settings.json": AGY_ISOLATED_SETTINGS,
  };
  return ok({ argv, stdin, env: cleanAgyEnv(input.env), files });
};

const extractAgyUsage = (raw: unknown): TokenUsage | undefined => {
  if (!isRecord(raw)) return undefined;
  const input = readNonNegInt(raw.input_tokens);
  const output = readNonNegInt(raw.output_tokens);
  const cacheRead =
    readNonNegInt(raw.cache_read_tokens) ?? readNonNegInt(raw.cache_read_input_tokens);
  const cacheWrite =
    readNonNegInt(raw.cache_creation_input_tokens) ?? readNonNegInt(raw.cache_write_tokens);
  if (
    input === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined
  ) {
    return undefined;
  }
  const readVal = cacheRead ?? 0;
  const writeVal = cacheWrite ?? 0;
  return normalizeCliUsage({
    tokensIn: Math.max(input ?? 0, readVal + writeVal),
    tokensOut: output ?? 0,
    cacheWriteTokens: writeVal,
    cacheReadTokens: readVal,
  });
};

const extractTextFromStep = (record: UnknownRecord): string | undefined => {
  const direct =
    nonEmptyTrimmed(record.text) ??
    nonEmptyTrimmed(record.response) ??
    nonEmptyTrimmed(record.content);
  if (direct !== undefined) return direct;
  if (!Array.isArray(record.content)) return undefined;
  const parts = record.content.flatMap((item) =>
    isRecord(item) && typeof item.text === "string" ? [item.text] : [],
  );
  return nonEmptyTrimmed(parts.join(""));
};

const FORBIDDEN_AGY_KIND_RE = /hook|tool|subagent|mcp/i;

const isForbiddenAgyEvent = (frame: UnknownRecord, stepRecord: UnknownRecord): boolean => {
  const frameType = typeof frame.type === "string" ? frame.type : "";
  const frameEvent = typeof frame.event === "string" ? frame.event : "";
  const stepType = typeof stepRecord.step_type === "string" ? stepRecord.step_type : "";
  return (
    FORBIDDEN_AGY_KIND_RE.test(frameType) ||
    FORBIDDEN_AGY_KIND_RE.test(frameEvent) ||
    FORBIDDEN_AGY_KIND_RE.test(stepType)
  );
};

const extractResultFrame = (frame: UnknownRecord): UnknownRecord | undefined => {
  if (frame.event === "result" && isRecord(frame.result)) return frame.result;
  return frame.type === "result" ? frame : undefined;
};

const extractStepRecord = (frame: UnknownRecord): UnknownRecord => {
  if (isRecord(frame.step_update)) return frame.step_update;
  return isRecord(frame.step) ? frame.step : frame;
};

interface ResponseStepState {
  fullText?: string | undefined;
  deltas: string[];
  errored: boolean;
}

const resolveHighestResponse = (steps: ReadonlyMap<number, ResponseStepState>): string | undefined => {
  let highestIdx = -1;
  let highest: ResponseStepState | undefined;
  for (const [idx, state] of steps.entries()) {
    if (idx > highestIdx) {
      highestIdx = idx;
      highest = state;
    }
  }
  if (highest === undefined || highest.errored) return undefined;
  return highest.fullText ?? nonEmptyTrimmed(highest.deltas.join(""));
};

interface AgyScan {
  readonly isolationViolation: boolean;
  readonly latestAnswer?: string | undefined;
  readonly latestThinking?: string | undefined;
  readonly lastResult?: UnknownRecord | undefined;
}

const readTextDelta = (frame: UnknownRecord, stepRecord: UnknownRecord): string | undefined => {
  if (typeof stepRecord.text_delta === "string") return stepRecord.text_delta;
  return typeof frame.text_delta === "string" ? frame.text_delta : undefined;
};

const updateResponseStep = (
  steps: Map<number, ResponseStepState>,
  index: number,
  frame: UnknownRecord,
  stepRecord: UnknownRecord,
): void => {
  const entry = steps.get(index) ?? { deltas: [], errored: false };
  steps.set(index, entry);
  if (stepRecord.state === "ERROR") {
    entry.errored = true;
    entry.fullText = undefined;
    entry.deltas = [];
    return;
  }
  const delta = readTextDelta(frame, stepRecord);
  if (delta !== undefined) {
    entry.errored = false;
    entry.deltas.push(delta);
  }
  const full = extractTextFromStep(stepRecord);
  if (full !== undefined) {
    entry.errored = false;
    entry.fullText = full;
  }
};

const scanAgyFrames = (frames: readonly UnknownRecord[]): AgyScan => {
  let isolationViolation = false;
  let latestThinking: string | undefined;
  let lastResult: UnknownRecord | undefined;
  const responseSteps = new Map<number, ResponseStepState>();
  let nextIndex = 0;
  let activeUnindexedDelta: number | undefined;

  for (const frame of frames) {
    const resultRecord = extractResultFrame(frame);
    if (resultRecord !== undefined) lastResult = resultRecord;
    const stepRecord = extractStepRecord(frame);
    if (isForbiddenAgyEvent(frame, stepRecord)) {
      isolationViolation = true;
      continue;
    }
    const stepType = typeof stepRecord.step_type === "string" ? stepRecord.step_type : undefined;
    if (stepType === "thinking") {
      const thought = extractTextFromStep(stepRecord);
      if (thought !== undefined) latestThinking = thought;
      continue;
    }
    if (stepType !== "agent_response") continue;
    const explicitIdx = readNonNegInt(stepRecord.step_index) ?? readNonNegInt(frame.step_index);
    const hasDelta = typeof stepRecord.text_delta === "string" || typeof frame.text_delta === "string";
    let stepIndex: number;
    if (explicitIdx !== undefined) {
      stepIndex = explicitIdx;
      nextIndex = Math.max(nextIndex, explicitIdx + 1);
      activeUnindexedDelta = undefined;
    } else if (hasDelta && activeUnindexedDelta !== undefined) {
      stepIndex = activeUnindexedDelta;
    } else {
      stepIndex = nextIndex;
      nextIndex += 1;
      activeUnindexedDelta = hasDelta && stepRecord.state !== "ERROR" ? stepIndex : undefined;
    }
    updateResponseStep(responseSteps, stepIndex, frame, stepRecord);
  }
  return {
    isolationViolation,
    latestAnswer: resolveHighestResponse(responseSteps),
    latestThinking,
    lastResult,
  };
};

const extractAgyDiagnostic = (
  resultFrame: UnknownRecord | undefined,
  stderr: string,
  exitCode: number,
): string => {
  if (resultFrame !== undefined) {
    const errField = resultFrame.error;
    const errMsg = isRecord(errField) ? nonEmptyTrimmed(errField.message) : nonEmptyTrimmed(errField);
    if (errMsg !== undefined) return errMsg;
    const msg = nonEmptyTrimmed(resultFrame.message);
    if (msg !== undefined) return msg;
    if (typeof resultFrame.status === "string" && resultFrame.status !== "SUCCESS") {
      return `agy returned status ${resultFrame.status}`;
    }
  }
  return nonEmptyTrimmed(stderr) ?? `agy exited with code ${exitCode}`;
};

const hasDeniedActions = (resultFrame: UnknownRecord | undefined): boolean =>
  resultFrame !== undefined &&
  Array.isArray(resultFrame.denied_actions) &&
  resultFrame.denied_actions.length > 0;

const isAgyResultError = (resultFrame: UnknownRecord | undefined): boolean => {
  if (resultFrame === undefined) return false;
  if (resultFrame.is_error === true || resultFrame.error !== undefined) return true;
  return typeof resultFrame.status === "string" && resultFrame.status !== "SUCCESS";
};

const resolveAgySuccess = (
  scan: AgyScan,
  resultFrame: UnknownRecord,
  proc: CliExitedOutcome,
  usage: TokenUsage | undefined,
): CliAttemptOutcome => {
  const answer =
    scan.latestAnswer ??
    nonEmptyTrimmed(resultFrame.result) ??
    nonEmptyTrimmed(resultFrame.response) ??
    nonEmptyTrimmed(resultFrame.text);
  if (
    Object.hasOwn(resultFrame, "structured_output") &&
    resultFrame.structured_output !== undefined &&
    (resultFrame.structured_output !== null || answer === undefined)
  ) {
    const value = resultFrame.structured_output;
    return {
      kind: "structured-answer",
      value,
      rawText: JSON.stringify(value) ?? "",
      ...(scan.latestThinking === undefined ? {} : { thinking: scan.latestThinking }),
      ...(usage === undefined ? {} : { usage }),
    };
  }
  if (answer !== undefined) {
    return {
      kind: "text-answer",
      text: answer,
      ...(scan.latestThinking === undefined ? {} : { thinking: scan.latestThinking }),
      ...(usage === undefined ? {} : { usage }),
    };
  }
  const failUsage = failureUsageOf(usage);
  return {
    kind: "empty-output",
    diagnostic: nonEmptyTrimmed(proc.stderr) ?? "agy produced no answer in stream-json output",
    ...(failUsage === undefined ? {} : { usage: failUsage }),
  };
};

/** Parse an exited `agy -p` stream-json process outcome with fail-closed isolation checks. */
export const parseAgyOutcome = (proc: CliExitedOutcome): CliAttemptOutcome => {
  const frames = parseJsonLines(proc.stdout);
  const scan = scanAgyFrames(frames);
  const usage = extractAgyUsage(scan.lastResult?.usage);
  const failUsage = failureUsageOf(usage);
  const failUsageSpread = failUsage === undefined ? {} : { usage: failUsage };

  if (scan.isolationViolation) {
    return {
      kind: "isolation-violation",
      reason: "agy emitted a hook, tool, subagent, or MCP event while running in isolated mode",
      ...failUsageSpread,
    };
  }
  if (hasDeniedActions(scan.lastResult)) {
    return {
      kind: "isolation-violation",
      reason: "agy denied one or more actions while running in isolated mode",
      ...failUsageSpread,
    };
  }
  if (proc.stdoutTruncated) {
    return {
      kind: "truncated",
      message: "agy stdout exceeded maximum capture buffer",
      ...failUsageSpread,
    };
  }
  if (isAgyResultError(scan.lastResult) || proc.exitCode !== 0) {
    return {
      kind: "cli-error",
      diagnostic: extractAgyDiagnostic(scan.lastResult, proc.stderr, proc.exitCode),
      ...failUsageSpread,
    };
  }
  if (scan.lastResult === undefined) {
    return {
      kind: "empty-output",
      diagnostic: nonEmptyTrimmed(proc.stderr) ?? "agy exited 0 without a result frame",
      ...failUsageSpread,
    };
  }
  return resolveAgySuccess(scan, scan.lastResult, proc, usage);
};

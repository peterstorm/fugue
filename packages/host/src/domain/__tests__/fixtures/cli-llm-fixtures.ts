/**
 * Shared pure fixtures for CLI LLM domain tests.
 */

import type { CliBackendPlanInput, CliExitedOutcome } from "../../cli-llm-parse.js";

export const SAMPLE_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
  additionalProperties: false,
};

export const makePlanInput = (
  overrides: Partial<CliBackendPlanInput> = {},
): CliBackendPlanInput => ({
  system: "You return JSON only.",
  user: "Summarize the status.",
  jsonSchema: SAMPLE_JSON_SCHEMA,
  runDir: "/tmp/fugue-cli-llm-run1",
  env: { PATH: "/usr/bin", HOME: "/home/tester" },
  ...overrides,
});

export const makeExited = (
  overrides: Partial<Omit<CliExitedOutcome, "kind">> = {},
): CliExitedOutcome => ({
  kind: "exited",
  exitCode: 0,
  stdout: "",
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
  ...overrides,
});

export const ndjson = (...frames: readonly unknown[]): string =>
  `${frames.map((frame) => JSON.stringify(frame)).join("\n")}\n`;

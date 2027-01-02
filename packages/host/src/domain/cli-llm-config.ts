/**
 * Host configuration rules for the CLI-backed LLM provider (pure).
 *
 * Single-tenant only: CLI backends run under the host's local session and
 * environment, so both worker mode (`TENANT_ID` set) and the multi-tenant
 * supervisor refuse `LLM_PROVIDER='cli'`.
 */

import type { CliLlmBackend, CliLlmTarget } from "./cli-llm-target.js";

export const DEFAULT_CLI_LLM_TIMEOUT_MS = 120_000;
export const MIN_CLI_LLM_TIMEOUT_MS = 1_000;
export const MAX_CLI_LLM_TIMEOUT_MS = 600_000;

export type CliLlmConfig = Readonly<{
  defaultBackend: CliLlmBackend;
  fallback: readonly CliLlmTarget[];
  timeoutMs: number;
}>;

export type CliLlmIssue = Readonly<{
  field: "LLM_PROVIDER" | "CLI_LLM_DEFAULT_BACKEND";
  message: string;
}>;

export const CLI_LLM_NEEDS_ONE_TENANT: CliLlmIssue = {
  field: "LLM_PROVIDER",
  message:
    "LLM_PROVIDER='cli' works on a single-tenant host only: local CLI subprocesses cannot be isolated per tenant",
};

export type CliLlmFields = Readonly<{
  LLM_PROVIDER: string;
  CLI_LLM_DEFAULT_BACKEND?: CliLlmBackend | undefined;
  TENANT_ID?: string | undefined;
}>;

/** Cross-field validation for `LLM_PROVIDER='cli'`. */
export const cliLlmIssues = (fields: CliLlmFields): readonly CliLlmIssue[] => {
  if (fields.LLM_PROVIDER !== "cli") return [];
  const issues: CliLlmIssue[] = [];
  if (fields.CLI_LLM_DEFAULT_BACKEND === undefined) {
    issues.push({
      field: "CLI_LLM_DEFAULT_BACKEND",
      message: "Required when LLM_PROVIDER is 'cli' (one of: claude, agy, pi)",
    });
  }
  if (fields.TENANT_ID !== undefined) {
    issues.push(CLI_LLM_NEEDS_ONE_TENANT);
  }
  return issues;
};

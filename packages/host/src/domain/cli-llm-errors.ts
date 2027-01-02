/**
 * Pure diagnostic normalization, error classification, usage aggregation, and
 * fallback-chain exhaustion summarization for the CLI-backed LLM provider.
 */

import { addUsage, formatFrameworkError, usageOfError } from "@fuguejs/framework";
import type { FrameworkError, NodeId, TokenUsage } from "@fuguejs/framework";
import { match } from "ts-pattern";
import type { CliAttemptOutcome, CliProcessOutcome } from "./cli-llm-parse.js";

export const MAX_CLI_DIAGNOSTIC_CHARS = 400;

const SENSITIVE_KEY_VALUE_RE =
  /(["']?(?:api[_-]?key|x-api-key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|auth[_-]?token|authorization|password|secret)["']?\s*[:=]\s*["']?)[^\s"',;}\]]+(["']?)/gi;

const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/(:\/\/)[^:@\s/]+:[^@\s/]+@/g, "$1[redacted]@"],
  [/\b(bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [redacted]"],
  [/\b(basic)\s+[A-Za-z0-9+/=]{8,}/gi, "$1 [redacted]"],
  [/([?&]key=)[^&\s"'#]+/gi, "$1[redacted]"],
  [SENSITIVE_KEY_VALUE_RE, "$1[redacted]$2"],
  [/\bsk-[A-Za-z0-9._-]{6,}/gi, "[redacted]"],
  [/\bAIza[0-9A-Za-z_-]{35}/g, "[redacted]"],
  [/\bya29\.[0-9A-Za-z._-]+/g, "[redacted]"],
  [/1\/\/[0-9A-Za-z._-]+/g, "[redacted]"],
  [/\bgh[pousr]_[A-Za-z0-9_]+/g, "[redacted]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[redacted]"],
  [/\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted]"],
];

/** Redact credential-shaped tokens, collapse whitespace, and cap length at 400 chars. */
export const normalizeCliDiagnostic = (raw: string): string => {
  let text = raw;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_CLI_DIAGNOSTIC_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_CLI_DIAGNOSTIC_CHARS - 1)}…`;
};

export interface ClassifiedCliFailure {
  readonly error: FrameworkError;
  readonly fallbackEligible: boolean;
}

export type CliAttemptFailure =
  | Exclude<CliProcessOutcome, { kind: "exited" }>
  | Exclude<CliAttemptOutcome, { kind: "structured-answer" | "text-answer" }>;

const NON_RETRIABLE_TERMINAL_RE =
  /context[\s_-]?length|prompt is too long|too many tokens|maximum context|content[\s_-]?policy|\bcontent_filter\b|\brefusal\b|model refused/i;

const TRANSIENT_RE =
  /rate[\s_-]?limit|too many requests|\b429\b|\b502\b|\b503\b|\b504\b|\b529\b|quota|usage limit|credit balance|overloaded|service unavailable|temporarily unavailable|capacity|try again later|econnrefused|econnreset|etimedout|enotfound|ehostunreach|socket hang up|fetch failed|connection refused|connection reset|timed out|timeout|bad gateway|gateway timeout/i;

const NON_RETRIABLE_FALLBACK_RE =
  /not logged in|login required|please login|sign in|unauthorized|unauthenticated|authentication|invalid[\s_-]?api[\s_-]?key|\b401\b|\b403\b|forbidden|token expired|oauth|subscription|plan has ended|payment is past due|enoent|command not found|executable file not found|model not found|unknown model|invalid model|unsupported model|model[_ ]not[_ ]supported|no such model|does not exist/i;

/** Merge two optional `TokenUsage` values. */
export const mergeUsage = (
  acc: TokenUsage | undefined,
  next: TokenUsage | undefined,
): TokenUsage | undefined => {
  if (next === undefined) return acc;
  return acc === undefined ? next : addUsage(acc, next);
};

/** Classify a CLI error diagnostic string into a `FrameworkError` and fallback eligibility. */
export const classifyCliDiagnostic = (
  diagnostic: string,
  nodeId: NodeId,
  targetLabel: string,
  usage?: TokenUsage,
): ClassifiedCliFailure => {
  const clean = normalizeCliDiagnostic(diagnostic);
  const message = `[${targetLabel}] ${clean.length > 0 ? clean : "CLI invocation failed"}`;
  const usageSpread = usage === undefined ? {} : { usage };

  if (NON_RETRIABLE_TERMINAL_RE.test(clean)) {
    return {
      error: { kind: "node-crash", retriability: "non-retriable", nodeId, message, ...usageSpread },
      fallbackEligible: false,
    };
  }
  if (TRANSIENT_RE.test(clean)) {
    return {
      error: { kind: "transient", nodeId, message, ...usageSpread },
      fallbackEligible: true,
    };
  }
  if (NON_RETRIABLE_FALLBACK_RE.test(clean)) {
    return {
      error: { kind: "node-crash", retriability: "non-retriable", nodeId, message, ...usageSpread },
      fallbackEligible: true,
    };
  }
  return {
    error: { kind: "node-crash", retriability: "retriable", nodeId, message, ...usageSpread },
    fallbackEligible: true,
  };
};

const crashFailure = (
  nodeId: NodeId,
  message: string,
  retriability: "retriable" | "non-retriable",
  fallbackEligible: boolean,
  usage?: TokenUsage,
): ClassifiedCliFailure => ({
  error: {
    kind: "node-crash",
    retriability,
    nodeId,
    message,
    ...(usage === undefined ? {} : { usage }),
  },
  fallbackEligible,
});

/** Classify any failed CLI process or parser outcome. */
export const classifyAttemptFailure = (
  failure: CliAttemptFailure,
  nodeId: NodeId,
  targetLabel: string,
): ClassifiedCliFailure =>
  match(failure)
    .with({ kind: "aborted" }, () => ({
      error: { kind: "aborted" as const, reason: "signal" },
      fallbackEligible: false,
    }))
    .with({ kind: "timed-out" }, ({ timeoutMs, stderr }) => {
      const detail = normalizeCliDiagnostic(stderr);
      const suffix = detail.length > 0 ? `: ${detail}` : "";
      return {
        error: { kind: "transient" as const, nodeId, message: `[${targetLabel}] CLI timed out after ${timeoutMs}ms${suffix}` },
        fallbackEligible: true,
      };
    })
    .with({ kind: "spawn-error" }, ({ code, message }) =>
      crashFailure(
        nodeId,
        `[${targetLabel}] failed to spawn CLI${code === undefined ? "" : ` (${code})`}: ${normalizeCliDiagnostic(message)}`,
        "non-retriable",
        true,
      ),
    )
    .with({ kind: "isolation-violation" }, ({ reason, usage }) =>
      crashFailure(nodeId, `[${targetLabel}] CLI isolation violation: ${normalizeCliDiagnostic(reason)}`, "non-retriable", false, usage),
    )
    .with({ kind: "schema-enforcement-failed" }, ({ message, usage }) => ({
      error: {
        kind: "llm-output-invalid" as const,
        nodeId,
        message: `[${targetLabel}] CLI schema enforcement failed: ${normalizeCliDiagnostic(message)}`,
        ...(usage === undefined ? {} : { usage }),
      },
      fallbackEligible: false,
    }))
    .with({ kind: "truncated" }, ({ message, usage }) =>
      crashFailure(nodeId, `[${targetLabel}] ${normalizeCliDiagnostic(message)}`, "non-retriable", false, usage),
    )
    .with({ kind: "cli-error" }, ({ diagnostic, usage }) =>
      classifyCliDiagnostic(diagnostic, nodeId, targetLabel, usage),
    )
    .with({ kind: "empty-output" }, ({ diagnostic, usage }) =>
      crashFailure(nodeId, `[${targetLabel}] ${normalizeCliDiagnostic(diagnostic)}`, "retriable", true, usage),
    )
    .exhaustive();

export interface ExhaustedAttempt {
  readonly targetLabel: string;
  readonly error: FrameworkError;
  /** True when a subprocess actually ran and may have spent tokens even if usage was unreported. */
  readonly spawned?: boolean | undefined;
}

const accumulateAttemptUsage = (
  attempts: readonly ExhaustedAttempt[],
): TokenUsage | undefined => {
  let total: TokenUsage | undefined;
  for (const attempt of attempts) {
    const usage = usageOfError(attempt.error);
    if (usage === undefined) {
      // Fail closed when any spawned attempt ended without trustworthy usage.
      if (attempt.spawned !== false) return undefined;
      continue;
    }
    total = mergeUsage(total, usage);
  }
  return total;
};

const formatAttemptSummary = (attempt: ExhaustedAttempt): string => {
  const detail = normalizeCliDiagnostic(formatFrameworkError(attempt.error));
  return detail.includes(`[${attempt.targetLabel}]`)
    ? detail
    : `[${attempt.targetLabel}] ${detail}`;
};

/**
 * Summarize an exhausted fallback chain into one `FrameworkError`, accumulating
 * `TokenUsage` across attempts (omitting usage if any spawned attempt had unknown
 * usage) and preserving `transient` if any attempt was transient.
 */
export const summarizeExhaustedChain = (
  attempts: readonly [ExhaustedAttempt, ...ExhaustedAttempt[]],
  nodeId: NodeId,
): FrameworkError => {
  if (attempts.length === 1) return attempts[0].error;

  const usage = accumulateAttemptUsage(attempts);
  const anyTransient = attempts.some((a) => a.error.kind === "transient");
  const allNonRetriable = attempts.every(
    (a) => a.error.kind === "node-crash" && a.error.retriability === "non-retriable",
  );
  const summary = attempts.map(formatAttemptSummary).join(" | ");
  const message = `All ${attempts.length} CLI LLM targets failed: ${summary}`;

  if (anyTransient) {
    return { kind: "transient", nodeId, message, ...(usage === undefined ? {} : { usage }) };
  }
  return {
    kind: "node-crash",
    retriability: allNonRetriable ? "non-retriable" : "retriable",
    nodeId,
    message,
    ...(usage === undefined ? {} : { usage }),
  };
};

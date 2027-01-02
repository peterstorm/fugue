// Error policy shared by the Anthropic and OpenAI clients: exception
// classification, the HTTP status policy, temperature pre-flight and
// error-body truncation.

import type { Result } from "../types/result.js";
import type { FrameworkError, Retriability } from "../types/errors.js";
import type { NodeId } from "../types/ids.js";
import { err } from "../types/result.js";
import { safeErrorMessage, safeErrorStack } from "../types/safe-error.js";

/** Total property probe for provider-controlled thrown values. */
const probeProperty = (value: unknown, key: PropertyKey): unknown => {
  if (!((typeof value === "object" && value !== null) || typeof value === "function")) {
    return undefined;
  }
  try {
    return Reflect.get(value, key);
  } catch {
    // unread-failure: a hostile property probe reads as absent
    return undefined;
  }
};

const isErrorValue = (value: unknown): value is Error => {
  try {
    return value instanceof Error;
  } catch {
    // unread-failure: a hostile instanceof guard reads as not-an-error
    return false;
  }
};

/** True when `e` is an AbortError (caller cancellation or timeout). */
export const isAbort = (e: unknown): boolean =>
  isErrorValue(e) && probeProperty(e, "name") === "AbortError";

/** Truncate an API error body to prevent data leakage through error propagation paths. */
export const truncateErrorBody = (body: string, maxLen = 200): string =>
  body.length > maxLen ? body.slice(0, maxLen) + "…[truncated]" : body;

/**
 * Schema/tool-spec construction is deterministic, so a throw from it is a
 * non-retriable `validation` failure kept inside the Result boundary.
 */
export const schemaConstructionError = (e: unknown, nodeId: NodeId): Result<never, FrameworkError> =>
  err({
    kind: "validation",
    nodeId,
    message: `Schema construction failed: ${e instanceof Error ? e.message : String(e)}`,
  });

/** 429 / 408 / 409 — transient by RFC and retried by both providers' own SDKs. */
const TRANSIENT_HTTP_STATUSES: ReadonlySet<number> = new Set([408, 409, 429]);

/**
 * The one status→classification decision, shared by `httpFailureToError`
 * (raw HTTP) and the status arm of `classifyLlmError` (SDK-thrown errors) so
 * they cannot diverge:
 * - 429 / 408 / 409 → `transient`;
 * - other 4xx → non-retriable `node-crash` (deterministic client error);
 * - everything else (5xx, malformed-2xx) → retriable `node-crash`.
 */
type HttpErrorClass =
  | { readonly kind: "transient" }
  | { readonly kind: "node-crash"; readonly retriability: Retriability };

const classifyHttpStatus = (status: number): HttpErrorClass => {
  if (TRANSIENT_HTTP_STATUSES.has(status)) return { kind: "transient" };
  const retriability = status >= 400 && status < 500 ? "non-retriable" : "retriable";
  return { kind: "node-crash", retriability };
};

/**
 * The HTTP failure policy for non-OK responses on the raw-HTTP path (the
 * OpenAI client). The message carries `HTTP <status>` plus the truncated body,
 * and every arm carries the typed `httpStatus`.
 *
 * `detail` names what was wrong beyond the status (a 2xx body that is JSON of
 * the wrong shape, so it is never mistaken for a non-JSON interstitial). It
 * never changes the classification.
 */
export const httpFailureToError = (
  status: number,
  bodyText: string,
  nodeId: NodeId,
  detail?: string,
): Result<never, FrameworkError> => {
  const message = `HTTP ${status}${detail === undefined ? "" : ` (${detail})`}: ${truncateErrorBody(bodyText)}`;
  const cls = classifyHttpStatus(status);
  return cls.kind === "transient"
    ? err({ kind: "transient", nodeId, message, httpStatus: status })
    : err({ kind: "node-crash", retriability: cls.retriability, nodeId, message, httpStatus: status });
};

/**
 * Pre-flight validation of `LlmRequest.temperature`. The range is [0, 1], the
 * providers' common denominator (Anthropic caps at 1.0; OpenAI accepts up to
 * 2), so a request never means different things per provider. A non-finite or
 * out-of-range value is a typed `validation` failure instead of an opaque
 * provider HTTP 400. Returns `null` when the request is valid.
 */
export const validateTemperature = (
  temperature: number | undefined,
  nodeId: NodeId,
): Result<never, FrameworkError> | null =>
  temperature !== undefined &&
  (!Number.isFinite(temperature) || temperature < 0 || temperature > 1)
    ? err({
        kind: "validation",
        nodeId,
        message: `temperature must be a finite number in [0, 1], got ${temperature}`,
      })
    : null;

/** Pre-flight validation of an enabled thinking budget (positive safe integer). */
export const validateThinking = (
  thinking: { readonly type: "enabled"; readonly budgetTokens: number } | undefined,
  nodeId: NodeId,
): Result<never, FrameworkError> | null =>
  thinking !== undefined &&
  (!Number.isSafeInteger(thinking.budgetTokens) || thinking.budgetTokens <= 0)
    ? err({
        kind: "validation",
        nodeId,
        message: `thinking budgetTokens must be a positive safe integer, got ${thinking.budgetTokens}`,
      })
    : null;

/** Detect a timeout-induced error: `Error.cause === "timeout"`, set by `createTimeoutSignal` / `postResponses`. */
export const isTimeoutError = (e: unknown): boolean =>
  isErrorValue(e) && probeProperty(e, "cause") === "timeout";

interface ClassifyOpts {
  /** True when the request-level timeout fired. */
  readonly timedOut?: boolean;
  /** True when the caller's own signal was aborted (not our timeout). */
  readonly callerAborted?: boolean | undefined;
  readonly timeoutMs?: number;
  /**
   * Provider-specific abort predicate, checked in addition to `isAbort`:
   * Anthropic's SDK throws `APIUserAbortError`, not "AbortError".
   */
  readonly isAbortOverride?: (e: unknown) => boolean;
}

/** Classify an LLM client exception: timeout-abort, caller-abort, HTTP status, or generic crash. */
export const classifyLlmError = (
  e: unknown,
  nodeId: NodeId,
  opts?: ClassifyOpts,
): Result<never, FrameworkError> => {
  let overrideAbort = false;
  try {
    overrideAbort = opts?.isAbortOverride?.(e) === true;
  } catch {
    // unread-failure: provider abort diagnostics are advisory, generic classification remains authoritative
  }
  const aborted = isAbort(e) || overrideAbort;
  if (aborted && opts?.timedOut && !opts?.callerAborted) {
    return err({
      kind: "transient",
      nodeId,
      message: `request timed out${opts.timeoutMs ? ` after ${opts.timeoutMs}ms` : ""}`,
    });
  }
  // OpenAI path: postResponses rethrows a timeout tagged via Error.cause.
  if (isTimeoutError(e)) {
    return err({ kind: "transient", nodeId, message: safeErrorMessage(e) });
  }
  if (aborted) {
    return err({ kind: "aborted", reason: "signal" });
  }
  // SDK errors carry a duck-typed `.status`: same policy as httpFailureToError,
  // but keeping the exception's own message (and stack on crash arms).
  const status = probeProperty(e, "status");
  if (typeof status === "number") {
    const message = safeErrorMessage(e);
    const cls = classifyHttpStatus(status);
    return cls.kind === "transient"
      ? err({ kind: "transient", nodeId, message, httpStatus: status })
      : err({
          kind: "node-crash",
          retriability: cls.retriability,
          nodeId,
          message,
          stack: safeErrorStack(e),
          httpStatus: status,
        });
  }
  return err({
    kind: "node-crash",
    retriability: "retriable",
    nodeId,
    message: safeErrorMessage(e),
    stack: safeErrorStack(e),
  });
};

/** `app.onError`: maps a thrown HostError or framework error to a structured JSON response. */

import { match, P } from "ts-pattern";
import type { Context } from "hono";
import { isFrameworkErrorKind, safeErrorMessage } from "@fuguejs/framework";
import type { FrameworkErrorKind } from "@fuguejs/framework";
import type { HostError } from "../../domain/host-error.js";
import {
  discloseHostError,
  parseHostError,
  retryAfterSecondsFor,
} from "../../domain/host-error.js";
import { errorResponse } from "../response.js";
import { runAuthorityRefusalDetailsOf, runAuthorityRefusedResponse } from "../run-authority-refused-response.js";
import { logWithoutThrowing } from "../../diagnostic-logging.js";

export interface ErrorHandlerLogger {
  readonly error: (msg: string, data?: Record<string, unknown>) => void;
}

type JsonSafeTree =
  | null
  | boolean
  | number
  | string
  | readonly JsonSafeTree[]
  | { readonly [key: string]: JsonSafeTree };

/** Convert trusted snapshotted details into a deeply immutable JSON wire tree. */
const immutableJsonSafeTree = (value: unknown): JsonSafeTree => {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "symbol") return String(value);
  if (value === undefined) return null;
  if (Array.isArray(value)) return Object.freeze(value.map(immutableJsonSafeTree));
  if (typeof value === "object") {
    const copy = Object.create(null) as Record<string, JsonSafeTree>;
    for (const [key, property] of Object.entries(value)) {
      copy[key] = immutableJsonSafeTree(property);
    }
    return Object.freeze(copy);
  }
  return String(value);
};

/** Exhaustive: a new HostError kind without a row is a compile error. */
const rawDetailsFor = (error: HostError): unknown =>
  match(error)
    .with({ kind: "dag-not-found" }, (e) => ({ available: e.available }))
    .with({ kind: "input-validation-failed" }, (e) => ({ issues: e.issues }))
    .with({ kind: "validation-failed" }, (e) => ({ issues: e.issues }))
    .with({ kind: "global-concurrency-exceeded" }, () => ({ scope: "global" }))
    .with({ kind: "dag-concurrency-exceeded" }, (e) => ({ scope: "dag", dagId: e.dagId }))
    .with({ kind: "timeout" }, (e) => ({ timeoutMs: e.timeoutMs }))
    .with({ kind: "forbidden" }, (e) => ({ callerTeam: e.callerTeam, dagTeam: e.dagTeam }))
    .with({ kind: "dag-disabled" }, (e) => ({ reason: e.reason }))
    .with({ kind: "circuit-open" }, (e) => ({ retryAfterSeconds: e.retryAfterSeconds }))
    .with(
      {
        kind: P.union(
          "body-parse-failed",
          "git-clone-failed",
          "git-pull-failed",
          "git-timeout",
          "git-spawn-failed",
          "import-failed",
          "no-default-export",
          "redis-unavailable",
          "auth-service-unavailable",
          "spend-ledger-unavailable",
          "bun-install-failed",
          "config-invalid",
          "tenant-config-invalid",
          "dag-validation-failed",
          "discovery-failed",
          "async-result-expired",
          "run-not-found",
          "run-lease-lost",
          "run-not-awaiting-reauthorization",
          "notification-failed",
          "unauthorized",
          "team-already-exists",
          "team-not-found",
          "internal-invariant-violated",
          "fs-purge-failed",
        ),
      },
      () => undefined,
    )
    .with({ kind: "run-not-suspended" }, (e) => ({ status: e.status }))
    // FR-040: nothing that could confirm another tenant's existence.
    .with({ kind: "tenant-unknown" }, () => undefined)
    // FR-041: names only the caller's own tenant.
    .with({ kind: "tenant-over-quota" }, (e) => ({ scope: "tenant", tenant: e.tenant }))
    .with({ kind: "worker-unavailable" }, (e) => ({ scope: "tenant", tenant: e.tenant }))
    // Boot refusals never reach a handler; the rows exist for `.exhaustive()`.
    .with({ kind: P.union("capability-catalog-invalid", "identity-config-invalid") }, () => undefined)
    // Answered by `runAuthorityRefusedResponse` before this table is read; the row keeps it total.
    .with({ kind: "run-authority-refused" }, (e) => runAuthorityRefusalDetailsOf(e.refusal))
    .exhaustive();

const detailsFor = (error: HostError): JsonSafeTree | undefined => {
  const details = rawDetailsFor(error);
  return details === undefined ? undefined : immutableJsonSafeTree(details);
};

/** The correlation ids this HostError variant carries, if any. */
const correlationFor = (
  error: HostError,
): { readonly dagId?: string | undefined; readonly runId?: string | undefined } => {
  const stringField = (field: "dagId" | "runId"): string | undefined => {
    const value: unknown = Reflect.get(error, field);
    return typeof value === "string" ? value : undefined;
  };
  return { dagId: stringField("dagId"), runId: stringField("runId") };
};

/** `Retry-After` from the error's declared backoff (SC-012). */
const headersFor = (error: HostError): Record<string, string> | undefined => {
  const retryAfter = retryAfterSecondsFor(error);
  return retryAfter === undefined ? undefined : { "Retry-After": String(retryAfter) };
};

/** Renders what `discloseHostError`, the one disclosure authority, permits. */
const respondWithHostError = (
  logger: ErrorHandlerLogger,
  c: Context,
  hostErr: HostError,
): Response =>
  hostErr.kind === "run-authority-refused"
    ? runAuthorityRefusedResponse(c, hostErr.refusal, {}, logger)
    : respondWithDisclosure(logger, c, hostErr);

const respondWithDisclosure = (
  logger: ErrorHandlerLogger,
  c: Context,
  hostErr: HostError,
): Response =>
  match(discloseHostError(hostErr))
    .with({ kind: "server-fault" }, (disclosure) => {
      logWithoutThrowing(logger, "error", "Host error in request handler", {
        kind: hostErr.kind,
        detail: disclosure.detail,
        ...("context" in hostErr ? { context: hostErr.context } : {}),
        ...correlationFor(hostErr),
      });
      return errorResponse(c, disclosure.status, hostErr.kind, disclosure.message, {
        // No `details`: a 5xx body must not echo internal state. Headers are safe.
        ...correlationFor(hostErr),
        headers: headersFor(hostErr),
      });
    })
    // Expected, caller-driven outcomes: not logged.
    .with({ kind: "client-safe" }, (disclosure) =>
      errorResponse(c, disclosure.status, hostErr.kind, disclosure.message, {
        details: detailsFor(hostErr),
        ...correlationFor(hostErr),
        headers: headersFor(hostErr),
      }),
    )
    .exhaustive();

/** Narrow an arbitrary throw to an Error without trusting prototype traps. */
const asError = (value: unknown): Error | undefined => {
  try {
    return value instanceof Error ? value : undefined;
  } catch {
    return undefined;
  }
};

const readErrorField = (error: Error, key: "cause" | "message" | "stack"): unknown => {
  try {
    return (error as unknown as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
};

/** Accept only an own data property from the framework's closed vocabulary. */
const readFrameworkErrorKind = (value: unknown, property: "frameworkErrorKind" | "kind"): FrameworkErrorKind | undefined => {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, property);
    if (descriptor === undefined || !("value" in descriptor)) return undefined;
    return isFrameworkErrorKind(descriptor.value) ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
};

export const createErrorHandler = (
  logger: ErrorHandlerLogger,
) => (thrown: unknown, c: Context): Response => {
  const directHostError = parseHostError(thrown);
  if (directHostError !== undefined) {
    return respondWithHostError(logger, c, directHostError);
  }

  const thrownError = asError(thrown);
  const causeValue = thrownError === undefined ? undefined : readErrorField(thrownError, "cause");
  const causeHostError = parseHostError(causeValue);
  if (causeHostError !== undefined) {
    return respondWithHostError(logger, c, causeHostError);
  }

  const frameworkErrorKind = thrownError === undefined
    ? undefined
    : readFrameworkErrorKind(thrownError, "frameworkErrorKind");
  if (thrownError !== undefined && frameworkErrorKind !== undefined) {
    logWithoutThrowing(logger, "error", "Framework error in request handler", {
      kind: frameworkErrorKind,
      error: readErrorField(thrownError, "message"),
      stack: readErrorField(thrownError, "stack"),
    });
    return errorResponse(
      c,
      500,
      frameworkErrorKind,
      `Framework error: ${frameworkErrorKind}`,
    );
  }

  const causeError = asError(causeValue);
  logWithoutThrowing(logger, "error", "Unhandled error in request handler", {
    error: safeErrorMessage(thrown),
    stack: thrownError === undefined ? undefined : readErrorField(thrownError, "stack"),
    causeMessage: causeValue === undefined ? undefined : safeErrorMessage(causeValue),
    // Hono wraps a thrown value that is no Error as a cause; a framework error has no message to name it by.
    causeKind: readFrameworkErrorKind(causeValue, "kind"),
    causeStack: causeError === undefined ? undefined : readErrorField(causeError, "stack"),
  });
  return errorResponse(c, 500, "internal-error", "An unexpected error occurred");
};

/**
 * Framework error → HTTP classification (pure).
 *
 * A run ending in `Err(FrameworkError)` maps to a status, a circuit-breaker
 * decision and a disclosure. The decisions are coupled: a settled "no" is not a
 * host malfunction, so answering it 500 would mislead clients and let a burst
 * of refusals open the breaker for every caller of the DAG.
 *
 * - `policy-refusal` / `downstream-denied` → 403, never retried (ADR-0059).
 * - `rejected` → 403: a reviewer said no, and their reason is the answer (ADR-0131).
 * - `review-expired` → 403: no reviewer said yes in time (ADR-0137).
 * - `authority-unavailable` (AD-8, FR-015) → by cause (see
 *   `AUTHORITY_UNAVAILABLE_CLASS`); a transient identity failure is
 *   `infra-unreachable`, never this kind.
 * - `llm-budget-exceeded` / `fan-budget-refused` → 429, a settled per-run limit.
 * - `fan-child-failed` → the class of its primary (lowest-index) child; an
 *   attached refusal never changes the class (FR-025).
 * - `infra-unreachable` → 503, transient and a real infra signal (counts).
 * - `retry-exhausted` → by its `rootErrorKind`. Settled kinds fast-fail and
 *   normally arrive unwrapped; unwrapping is defense-in-depth.
 * - `request-rejected` → 422, the caller's fault (#59).
 * - everything else → 500, counts. `validation` stays here because the
 *   framework also raises it for its own faults.
 *
 * Only settled-answer classes disclose their formatted line (#59). Both matches
 * are `.exhaustive()` so a new kind cannot silently default to 500 + breaker.
 * The run handler calls `markSuccess` when `countsAsCircuitFailure` is false, so
 * a half-open probe is always resolved.
 */

import { match, P } from "ts-pattern";
import { z } from "zod";
import { callerSafeAuthorityUnavailable, formatFrameworkError } from "@fuguejs/framework";
import type { AuthorityUnavailableCause, CallerSafeAuthorityUnavailable, FrameworkError, NonEmptyString } from "@fuguejs/framework";
import { GENERIC_SERVER_FAULT_MESSAGE, httpStatusFor, retryAfterSecondsFor, type HostError } from "./host-error.js";

type RetryExhausted = Extract<FrameworkError, { readonly kind: "retry-exhausted" }>;

interface FrameworkErrorHttp {
  readonly status: number;
  readonly countsAsCircuitFailure: boolean;
  readonly retryAfterSeconds?: number;
}

/**
 * What a framework error's class may tell the caller (#59). `redacted`: a host
 * or DAG fault whose text names internal nodes or state; the caller reads
 * `GENERIC_SERVER_FAULT_MESSAGE`. `curated`: a settled answer written for the
 * caller (identity causes name grants, keys, capabilities and closed reasons only, INV-3).
 */
type Disclosure = "redacted" | "curated";

/** A status the caller's own request or standing decides: a refusal, a limit, a conflict. */
export type CallerStatus = 401 | 403 | 409 | 422 | 429;

/** A status a host, DAG or provider condition decides. */
export type ServerStatus = 500 | 502 | 503;

/**
 * A caller status is always `curated` (a redacted 4xx cannot be written); a
 * server status chooses either, since an identity cause at 502/503 is a settled
 * answer (AD-8).
 */
type FrameworkErrorClass = FrameworkErrorHttp &
  (
    | { readonly status: CallerStatus; readonly disclosure: "curated" }
    | { readonly status: ServerStatus; readonly disclosure: Disclosure }
  );

const SETTLED_DENIAL: FrameworkErrorClass = { status: 403, countsAsCircuitFailure: false, disclosure: "curated" };
const BUDGET_LIMIT: FrameworkErrorClass = { status: 429, countsAsCircuitFailure: false, retryAfterSeconds: 60, disclosure: "curated" };
const INFRA_OUTAGE: FrameworkErrorClass = { status: 503, countsAsCircuitFailure: true, retryAfterSeconds: 5, disclosure: "redacted" };
const EXECUTION_FAILURE: FrameworkErrorClass = { status: 500, countsAsCircuitFailure: true, disclosure: "redacted" };
/** No Retry-After: the same request gets the same answer. */
const REQUEST_REJECTED: FrameworkErrorClass = { status: 422, countsAsCircuitFailure: false, disclosure: "curated" };

type AuthorityCauseKind = AuthorityUnavailableCause["kind"];

/**
 * An identity failure's class per cause kind. None is a host fault or carries
 * identity-provider text (AD-8), none counts or carries Retry-After. Its keys are
 * the list a cause kind read from text is checked against.
 */
const AUTHORITY_UNAVAILABLE_CLASS: { readonly [K in AuthorityCauseKind]: FrameworkErrorClass } = Object.freeze({
  "federation-grant-missing": SETTLED_DENIAL,
  "capability-not-admitted": SETTLED_DENIAL,
  "authority-unconfigured": { status: 503, countsAsCircuitFailure: false, disclosure: "curated" },
  "federation-rejected": { status: 502, countsAsCircuitFailure: false, disclosure: "curated" },
  "reauthorization-required": { status: 401, countsAsCircuitFailure: false, disclosure: "curated" },
  "authority-changed": { status: 409, countsAsCircuitFailure: false, disclosure: "curated" },
});

const isAuthorityCauseKind = (kind: string): kind is AuthorityCauseKind => Object.hasOwn(AUTHORITY_UNAVAILABLE_CLASS, kind);

const wrappedAuthorityUnavailableSchema = z.object({
  kind: z.literal("authority-unavailable"),
  cause: z.object({ kind: z.string() }),
});

/**
 * The cause kind of a wrapped `authority-unavailable`, read from `lastError`,
 * which the framework writes as the JSON of the whole error (`messageOf`).
 */
const wrappedAuthorityCauseKind = (lastError: string): AuthorityCauseKind | undefined => {
  let raw: unknown;
  try {
    raw = JSON.parse(lastError);
  } catch {
    // unread-failure: unparseable lastError is not a wrapped authority error
    return undefined;
  }
  const parsed = wrappedAuthorityUnavailableSchema.safeParse(raw);
  if (!parsed.success) return undefined; // unread-failure: a non-matching payload is not a wrapped authority error
  const { kind } = parsed.data.cause;
  return isAuthorityCauseKind(kind) ? kind : undefined;
};

/** An unreadable `lastError` still means a settled authority answer: 403, never 500. */
const classifyWrappedAuthorityUnavailable = (lastError: string): FrameworkErrorClass => {
  const kind = wrappedAuthorityCauseKind(lastError);
  return kind === undefined ? SETTLED_DENIAL : AUTHORITY_UNAVAILABLE_CLASS[kind];
};

/** Execution-failure kinds (500 + breaker), enumerated so a new kind must be classified. */
const EXECUTION_FAILURE_KINDS = [
  "validation",
  "checkpoint-missing",
  "checkpoint-expired",
  "checkpoint-corrupt",
  "checkpoint-version-mismatch",
  "checkpoint-write-failed",
  "prompt-not-found",
  "cache-error",
  "node-crash",
  "llm-output-invalid",
  "cycle-detected",
  "aborted",
  "invalid-reroute",
  "transient",
  "missing-default-edge",
  "output-unreachable-under-routing",
  "predicate-malformed",
  "duplicate-edge",
  "missing-capability",
  "root-expects-input",
  "source-has-incoming",
  "invalid-dag-input-edge",
  // Classified with `validation`, their closest sibling; if that treatment is
  // revisited, these move together.
  "map-width-invalid",
  "map-width-exceeded",
] as const;

/**
 * Classify the kind that exhausted a retry budget. Only the kind string and the
 * `lastError` text survive the wrapper.
 */
const classifyRootKind = ({ rootErrorKind, lastError }: RetryExhausted): FrameworkErrorClass =>
  match(rootErrorKind)
    .with("policy-refusal", "downstream-denied", "rejected", "review-expired", () => SETTLED_DENIAL)
    .with("request-rejected", () => REQUEST_REJECTED)
    .with("authority-unavailable", () => classifyWrappedAuthorityUnavailable(lastError))
    .with("llm-budget-exceeded", "fan-budget-refused", () => BUDGET_LIMIT)
    .with("infra-unreachable", () => INFRA_OUTAGE)
    // The primary child is unknowable once wrapped: a failed execution.
    .with("fan-child-failed", () => EXECUTION_FAILURE)
    .with(P.union(...EXECUTION_FAILURE_KINDS), () => EXECUTION_FAILURE)
    .exhaustive();

/** The supervisor-boundary `HostError` kinds this module classifies (AD-10). */
type SupervisorHostErrorKind = "tenant-unknown" | "tenant-over-quota" | "worker-unavailable";

export const isSupervisorHostError = (error: HostError): error is HostError & { readonly kind: SupervisorHostErrorKind } =>
  error.kind === "tenant-unknown" || error.kind === "tenant-over-quota" || error.kind === "worker-unavailable";

/**
 * The `HostError` analogue of `classifyFrameworkError` (AD-10, ADR-0073). Status
 * and Retry-After come from `httpStatusFor` / `retryAfterSecondsFor` so they
 * cannot drift. An unknown tenant or a tenant's own quota is a settled answer and
 * never counts toward a breaker (FR-041); a worker outage is transient infra and
 * counts, like `infra-unreachable`.
 */
export const classifyHostError = (error: HostError & { readonly kind: SupervisorHostErrorKind }): FrameworkErrorHttp => {
  const counts = match(error.kind)
    .with("tenant-unknown", "tenant-over-quota", () => false)
    .with("worker-unavailable", () => true)
    .exhaustive();
  const ra = retryAfterSecondsFor(error);
  return { status: httpStatusFor(error), countsAsCircuitFailure: counts, ...(ra !== undefined ? { retryAfterSeconds: ra } : {}) };
};

export const classifyFrameworkError = (error: FrameworkError): FrameworkErrorClass =>
  match(error)
    .with({ kind: P.union("policy-refusal", "downstream-denied", "rejected", "review-expired") }, () => SETTLED_DENIAL)
    .with({ kind: "request-rejected" }, () => REQUEST_REJECTED)
    .with({ kind: "authority-unavailable" }, (e) => AUTHORITY_UNAVAILABLE_CLASS[e.cause.kind])
    .with({ kind: P.union("llm-budget-exceeded", "fan-budget-refused") }, () => BUDGET_LIMIT)
    .with({ kind: "fan-child-failed" }, (e) => classifyFrameworkError(e.primary.error))
    .with({ kind: "infra-unreachable" }, () => INFRA_OUTAGE)
    .with({ kind: "retry-exhausted" }, classifyRootKind)
    .with({ kind: P.union(...EXECUTION_FAILURE_KINDS) }, () => EXECUTION_FAILURE)
    .exhaustive();

/**
 * The structured part of a caller-facing answer: an identity failure's scope,
 * agent client and typed cause (FR-017, AS-034, ADR-0111), or a rejected
 * request's field at fault (#59). The cause carries no credential material (INV-3).
 */
export type FrameworkErrorDetails =
  | Pick<CallerSafeAuthorityUnavailable, "scope" | "agentClientId" | "cause">
  | { readonly field: NonEmptyString };

/** What a run that ended in a framework error may tell its caller (#59). */
export type FrameworkErrorDisclosure =
  | {
      readonly kind: "client-safe";
      readonly status: CallerStatus | ServerStatus;
      readonly message: string;
      readonly details?: FrameworkErrorDetails;
    }
  | {
      readonly kind: "server-fault";
      /** Only a server status is ever redacted: a 4xx always tells the caller its own fault. */
      readonly status: ServerStatus;
      readonly message: string;
      /** For the operator log alone. */
      readonly detail: string;
      /** A server fault's body never carries details: the field exists only to be absent. */
      readonly details?: undefined;
    };

type CuratedAnswer = Pick<Extract<FrameworkErrorDisclosure, { readonly kind: "client-safe" }>, "message" | "details">;

/**
 * An identity failure's caller-facing answer (#73). It takes only the
 * caller-safe view, so a full error with its AADSTS code (the operator's to
 * read) does not compile here.
 */
export const callerAnswerOfAuthorityUnavailable = (caller: CallerSafeAuthorityUnavailable): CuratedAnswer => ({
  message: formatFrameworkError(caller),
  details: { scope: caller.scope, agentClientId: caller.agentClientId, cause: caller.cause },
});

/**
 * The caller-facing answer of a `curated` error. A fan speaks through its
 * primary child (secondaries may be redacted faults), a retry wrapper by its
 * attempt count and root kind, never its node or `lastError` text.
 */
const curatedAnswerOf = (error: FrameworkError): CuratedAnswer =>
  match(error)
    .with({ kind: "fan-child-failed" }, (e) => curatedAnswerOf(e.primary.error))
    .with({ kind: "retry-exhausted" }, (e) => ({
      message: `the run gave up after ${e.attempts} attempts (${e.rootErrorKind})`,
    }))
    .with({ kind: "authority-unavailable" }, (e) => callerAnswerOfAuthorityUnavailable(callerSafeAuthorityUnavailable(e)))
    .with({ kind: "request-rejected" }, (e) => ({ message: e.message, details: { field: e.field } }))
    .with({ kind: "rejected" }, (e) => ({ message: `A reviewer rejected this run: ${e.reason}` }))
    .with({ kind: "review-expired" }, () => ({ message: "Nobody decided this run's review in time, so the run ended." }))
    // A `downstream-denied` reason is caller-facing by contract (ADR-0059's amendment).
    .with({ kind: P.union("policy-refusal", "downstream-denied") }, (e) => ({ message: formatFrameworkError(e) }))
    // Names the node and the caller's own run id (accepted in ADR-0112).
    .with({ kind: P.union("llm-budget-exceeded", "fan-budget-refused") }, (e) => ({ message: formatFrameworkError(e) }))
    // Redacted kinds never reach here; the arm keeps the match exhaustive and safe.
    .with({ kind: P.union("infra-unreachable", ...EXECUTION_FAILURE_KINDS) }, () => ({ message: GENERIC_SERVER_FAULT_MESSAGE }))
    .exhaustive();

/**
 * The disclosure decision for a run that ended in a framework error (#59), read
 * by both client surfaces (sync run response and failed run's status view).
 */
export const discloseFrameworkError = (error: FrameworkError): FrameworkErrorDisclosure => {
  const cls = classifyFrameworkError(error);
  return cls.disclosure === "curated"
    ? { kind: "client-safe", status: cls.status, ...curatedAnswerOf(error) }
    : { kind: "server-fault", status: cls.status, message: GENERIC_SERVER_FAULT_MESSAGE, detail: formatFrameworkError(error) };
};

/** What a run settled `failed` answers, wherever it is told: its status poll and its owner team's notice. */
export type FailedRunAnswer = {
  readonly kind: FrameworkError["kind"];
  readonly message: string;
  readonly details?: FrameworkErrorDetails;
};

/**
 * Disclosed as the sync run response would: a server fault reads the generic
 * message with no details (its detail was logged when the run settled failed).
 */
export const failedRunAnswerOf = (error: FrameworkError): FailedRunAnswer => {
  const { message, details } = discloseFrameworkError(error);
  return { kind: error.kind, message, ...(details !== undefined ? { details } : {}) };
};

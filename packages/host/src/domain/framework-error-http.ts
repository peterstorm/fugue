/**
 * Framework error → HTTP classification (pure; review I4).
 *
 * A DAG run that ends in `Err(FrameworkError)` must map to an HTTP status that
 * tells the client what KIND of failure it was, and must decide whether the
 * failure should count against the per-DAG circuit breaker. The two decisions
 * are coupled — a settled authorization "no" is NOT a host malfunction:
 * returning 500 for it (a) misleads clients into retrying/alerting on a
 * deliberate denial, and (b) trips `markFailure`, so a burst of policy refusals
 * could OPEN the breaker for every caller of that DAG.
 *
 * Mapping:
 *   - `policy-refusal` / `downstream-denied` → 403. A settled "no" from the
 *     broker's local gate or the downstream identity provider. Fail-closed,
 *     never retried (ADR-0059) → does NOT count as a circuit failure.
 *   - `authority-unavailable` (AD-8, FR-015) → by cause, so a client can tell
 *     the identity failures apart: `federation-grant-missing` 403,
 *     `authority-unconfigured` 503, `federation-rejected` 502,
 *     `reauthorization-required` 401, `capability-not-admitted` 403,
 *     `authority-changed` 409. Every cause is a settled answer or a
 *     configuration state a retry cannot clear: none counts as a circuit
 *     failure and none carries Retry-After. A transient identity failure is
 *     `infra-unreachable`, never this kind. Wrapped in `retry-exhausted`, the
 *     cause is read back from `lastError` (the framework's JSON of the whole
 *     error) and classifies the same; an unreadable `lastError` falls back to
 *     403, never 500.
 *   - `fan-budget-refused` → 429, the same class as `llm-budget-exceeded`:
 *     a fan's projection refusal is a settled per-run budget limit.
 *   - `fan-child-failed` → the class of its PRIMARY (lowest-index) child error.
 *
 *   Fan classification contract (F1 PR-D), pinned by
 *   `__tests__/domain/framework-error-http.test.ts`:
 *     1. A refusal is the WHOLE-FAN analogue of the per-call budget breach —
 *        same 429 class, same Retry-After, same breaker-sparing: the client
 *        must raise the ceiling (the refusal's `hint`), the host did its job.
 *     2. `fan-child-failed` is a STRUCTURAL wrapper, so it delegates —
 *        recursively through nested fans and through the `retry-exhausted`
 *        wrapper — to the error that actually decided the outcome. A child's
 *        settled denial stays 403; a child's budget breach stays 429.
 *     3. The ATTACHED refusal never changes the class: the primary alone
 *        decides, mirroring `retriabilityOf` — a refusal rides along as
 *        FR-025 data without upgrading or downgrading the client-facing
 *        status. (Only the kind survives a retry wrapper, so a wrapped
 *        `fan-child-failed` falls back to the execution-failure class.)
 *     4. Both matches remain exhaustive over `FrameworkError` kinds: a new
 *        kind without a classification is a compile error, never a silent
 *        `{500, countsAsCircuitFailure: true}` default.
 *   - `llm-budget-exceeded` → 429. A deterministic per-run usage limit, not a
 *     host fault → does NOT count as a circuit failure (one run hitting its
 *     budget must not open the breaker for everyone).
 *   - `infra-unreachable` → 503. A TRANSIENT provider-reach failure (the broker
 *     could not reach Keycloak/Entra). Retriable AND a real infra signal → it
 *     DOES count as a circuit failure.
 *   - `retry-exhausted` → classified by its `rootErrorKind`, NOT as a blanket
 *     500. The DAG retry machinery wraps a node error that exhausted its
 *     budget; the kind that matters for the client is the underlying one (an
 *     `infra-unreachable` that exhausted retries is still a 503-class outage).
 *     The settled kinds above fast-fail in the framework's retry policy and so
 *     normally arrive UNWRAPPED — unwrapping here is defense-in-depth so a
 *     wrapped settled "no" can never regress to 500 + breaker trip.
 *   - `request-rejected` → 422. A DAG rejected the caller's request on purpose
 *     (#59): the caller's fault, its message written for the caller → does NOT
 *     count as a circuit failure, no Retry-After.
 *   - everything else (node-crash, validation, …) → 500, a genuine execution
 *     failure → counts as a circuit failure. `validation` stays here: the
 *     framework also raises it for its own faults, so it cannot mean "the
 *     caller is wrong"; a DAG says that with `request-rejected`.
 *
 * Disclosure (#59): each class also says what the caller may read.
 * `discloseFrameworkError` answers a 500/503 class with a generic message and
 * hands its formatted line to the operator log; a settled answer (403, 401,
 * 409, 422, 429, an identity cause's 502/503) keeps its caller-facing line.
 *
 * Both matches are `.exhaustive()` ON PURPOSE: this classifier decides
 * 403-vs-500 AND breaker counting, so a newly added `FrameworkError` kind must
 * be a compile error here — silently defaulting a future refusal-flavoured
 * kind to `{500, countsAsCircuitFailure: true}` is exactly the I4 regression
 * class this module exists to prevent.
 *
 * `countsAsCircuitFailure` is consumed by the run handler: `true` → `markFailure`,
 * `false` → `markSuccess` (a settled refusal is a HEALTHY completion from the
 * breaker's view — the host did its job — and the half-open probe must always be
 * resolved one way or the other so it never wedges).
 */

import { match, P } from "ts-pattern";
import { z } from "zod";
import { callerSafeAuthorityUnavailable, formatFrameworkError } from "@fuguejs/framework";
import type { AuthorityUnavailableCause, CallerSafeAuthorityUnavailable, FrameworkError, NonEmptyString } from "@fuguejs/framework";
import type { HostError } from "./host-error.js";
import { GENERIC_SERVER_FAULT_MESSAGE, httpStatusFor, retryAfterSecondsFor } from "./host-error.js";

type RetryExhausted = Extract<FrameworkError, { readonly kind: "retry-exhausted" }>;

interface FrameworkErrorHttp {
  /** HTTP status to return to the client. */
  readonly status: number;
  /**
   * Whether this failure should increment the circuit breaker. `false` for
   * settled refusals / usage limits (the host functioned correctly); `true` for
   * genuine execution or infra failures.
   */
  readonly countsAsCircuitFailure: boolean;
  /** Optional `Retry-After` (seconds) for retriable/limit responses. */
  readonly retryAfterSeconds?: number;
}

/**
 * What a framework error's class may tell the caller (#59).
 *
 * - `redacted`: a host or DAG fault. Its formatted text names internal nodes
 *   and can splice internal or downstream state, so the caller reads
 *   `GENERIC_SERVER_FAULT_MESSAGE` and the operator log gets the detail.
 * - `curated`: a settled answer whose text is written for the caller: a
 *   refusal, a usage limit, an identity cause (grants, keys, capabilities and
 *   closed reasons only, INV-3), or a DAG's own rejection of the request.
 *
 * Every class constant below declares one, so a new class chooses its
 * disclosure where it is written.
 */
type Disclosure = "redacted" | "curated";

/** A status the caller's own request or standing decides: a refusal, a limit, a conflict. */
export type CallerStatus = 401 | 403 | 409 | 422 | 429;

/** A status a host, DAG or provider condition decides. */
export type ServerStatus = 500 | 502 | 503;

/**
 * A framework error's class: the HTTP answer, the breaker decision and what
 * the caller may read. A caller status is always `curated`, so a redacted 4xx
 * (an answer that tells the caller nothing about its own fault) cannot be
 * written; a server status chooses either, since an identity cause at 502/503
 * is a settled answer with a caller-facing line (AD-8).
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
/**
 * A DAG rejected the caller's request on purpose (`request-rejected`, #59):
 * the caller's fault, answered 422 with the DAG's own caller-facing message.
 * The host did its job, so it never feeds the breaker; the same request gets
 * the same answer, so it carries no Retry-After.
 */
const REQUEST_REJECTED: FrameworkErrorClass = { status: 422, countsAsCircuitFailure: false, disclosure: "curated" };

type AuthorityCauseKind = AuthorityUnavailableCause["kind"];

/**
 * An identity failure's class per cause kind; none is a host fault (AD-8),
 * and none carries identity-provider text, so every one is `curated`. The
 * mapped type makes the table total over the cause kinds at compile time,
 * and its own keys are the one list a cause kind read from text is checked
 * against.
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

/** The fields of a wrapped identity failure the status depends on: its kind and its cause's kind. */
const wrappedAuthorityUnavailableSchema = z.object({
  kind: z.literal("authority-unavailable"),
  cause: z.object({ kind: z.string() }),
});

/**
 * The cause kind of the `authority-unavailable` a `retry-exhausted` wraps,
 * read from its `lastError`: the framework writes that as the JSON of the
 * whole error for this kind (`messageOf`). `undefined` when the text is not
 * such JSON or names no known cause kind.
 */
const wrappedAuthorityCauseKind = (lastError: string): AuthorityCauseKind | undefined => {
  let raw: unknown;
  try {
    raw = JSON.parse(lastError);
  } catch {
    return undefined;
  }
  const parsed = wrappedAuthorityUnavailableSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const { kind } = parsed.data.cause;
  return isAuthorityCauseKind(kind) ? kind : undefined;
};

/**
 * A wrapped identity failure classifies by its cause, as it would unwrapped.
 * An unreadable `lastError` still says "a settled authority answer", so it
 * falls back to the 403 denial, never 500 + breaker.
 */
const classifyWrappedAuthorityUnavailable = (lastError: string): FrameworkErrorClass => {
  const kind = wrappedAuthorityCauseKind(lastError);
  return kind === undefined ? SETTLED_DENIAL : AUTHORITY_UNAVAILABLE_CLASS[kind];
};

/**
 * Every kind that classifies as a genuine execution failure (500 + breaker).
 * Enumerated — not `.otherwise()` — so adding a `FrameworkError` kind without
 * deciding its classification fails to compile (in BOTH matches below).
 */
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
  "cycle-detected",
  "aborted",
  "rejected",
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
  // A map node's width came back wrong (not an array, or over the declared
  // maximum). Deterministic and caller-data-shaped, so classified alongside
  // `validation` — its closest sibling, a node refusing its own input — rather
  // than given a new policy in a PR about fan-out. Both are non-retriable at
  // the framework level; if the 500-plus-breaker treatment of deterministic
  // caller data is ever revisited, `validation` and these move together.
  "map-width-invalid",
  "map-width-exceeded",
] as const;

/**
 * Classify the kind that exhausted a retry budget. `rootErrorKind` is a bare
 * discriminant (the wrapped error's payload is only available as `lastError`
 * text), so this matches on the kind string, reading `lastError` only for the
 * one kind whose status needs its payload.
 */
const classifyRootKind = ({ rootErrorKind, lastError }: RetryExhausted): FrameworkErrorClass =>
  match(rootErrorKind)
    .with("policy-refusal", "downstream-denied", () => SETTLED_DENIAL)
    .with("request-rejected", () => REQUEST_REJECTED)
    // The cause that picks its status is read back from `lastError`.
    .with("authority-unavailable", () => classifyWrappedAuthorityUnavailable(lastError))
    .with("llm-budget-exceeded", "fan-budget-refused", () => BUDGET_LIMIT)
    .with("infra-unreachable", () => INFRA_OUTAGE)
    // A wrapped `fan-child-failed` is classified by its PRIMARY child error in
    // `classifyFrameworkError`, but only the kind string survives the retry
    // wrapper, so the primary is unknowable here. Fall back to the execution
    // failure class: a fan whose child failed is a failed execution.
    .with("fan-child-failed", () => EXECUTION_FAILURE)
    .with(P.union(...EXECUTION_FAILURE_KINDS), () => EXECUTION_FAILURE)
    .exhaustive();

/**
 * The set of supervisor-boundary `HostError` kinds whose classification this
 * module owns (AD-10). These are the multi-tenant errors the supervisor raises
 * BEFORE/around dispatching to a worker — they are NOT execution outcomes, so
 * the same 403-vs-500 + breaker-trip reasoning that governs `FrameworkError`
 * applies: a tenant-quota refusal or an unknown-tenant rejection is the host
 * doing its job correctly, so it must NEVER count toward a circuit breaker, and
 * a transient worker outage is an infra-flavoured 503.
 */
type SupervisorHostErrorKind =
  | "tenant-unknown"
  | "tenant-over-quota"
  | "worker-unavailable";

/** Narrow a `HostError` to the supervisor-boundary kinds this module classifies. */
export const isSupervisorHostError = (
  error: HostError,
): error is HostError & { readonly kind: SupervisorHostErrorKind } =>
  error.kind === "tenant-unknown" ||
  error.kind === "tenant-over-quota" ||
  error.kind === "worker-unavailable";

/**
 * Classify a supervisor-boundary tenant `HostError` for HTTP + circuit-breaker
 * purposes — the `HostError` analogue of `classifyFrameworkError` (AD-10).
 *
 * The status is sourced from the SINGLE authoritative `httpStatusFor` mapping
 * (404 / 429 / 503 respectively) so it can never drift from the rest of the
 * host's status taxonomy. The breaker decision is the load-bearing part:
 *
 *   - `tenant-unknown` (404) and `tenant-over-quota` (429) are SETTLED, correct
 *     host behaviour — a rejection at admission/resolution, not a malfunction —
 *     so `countsAsCircuitFailure: false`. A burst of unknown-tenant probes or
 *     one tenant hammering its own quota must NOT open a breaker (and certainly
 *     must not affect any OTHER tenant — FR-041, the I4 regression class).
 *   - `worker-unavailable` (503) is a TRANSIENT outage of THIS tenant's worker
 *     — retriable and a real infra signal — so it DOES count, mirroring
 *     `infra-unreachable`. The breaker it would feed is per-tenant/per-DAG, so
 *     this never bleeds into another tenant's path (FR-041, SC-012).
 *
 * Retry-After is read from the error's own declared backoff
 * (`retryAfterSecondsFor`) so it stays in lockstep with the HTTP layer.
 *
 * `.exhaustive()` over the supervisor kinds: adding a future supervisor error
 * kind without classifying it here is a compile error — the same drift guard
 * `classifyFrameworkError` enforces.
 */
export const classifyHostError = (
  error: HostError & { readonly kind: SupervisorHostErrorKind },
): FrameworkErrorHttp =>
  match(error)
    .with({ kind: "tenant-unknown" }, (e) => ({
      status: httpStatusFor(e),
      countsAsCircuitFailure: false,
    }))
    .with({ kind: "tenant-over-quota" }, (e) => {
      const ra = retryAfterSecondsFor(e);
      return {
        status: httpStatusFor(e),
        countsAsCircuitFailure: false,
        ...(ra !== undefined ? { retryAfterSeconds: ra } : {}),
      };
    })
    .with({ kind: "worker-unavailable" }, (e) => {
      // Single-sourced from the authoritative backoff (host-error.ts) so the
      // classifier and the live error-handler middleware can never diverge.
      const ra = retryAfterSecondsFor(e);
      return {
        status: httpStatusFor(e),
        countsAsCircuitFailure: true,
        ...(ra !== undefined ? { retryAfterSeconds: ra } : {}),
      };
    })
    .exhaustive();

export const classifyFrameworkError = (error: FrameworkError): FrameworkErrorClass =>
  match(error)
    // Settled authorization "no" — fail-closed, never retried, NOT a host fault.
    // One arm for the pair, matching how `classifyRootKind` already groups them,
    // so the two classifiers cannot drift on what counts as a settled denial.
    .with({ kind: P.union("policy-refusal", "downstream-denied") }, () => SETTLED_DENIAL)
    // A DAG's deliberate rejection of the caller's request — the caller's fault.
    .with({ kind: "request-rejected" }, () => REQUEST_REJECTED)
    // An identity failure — its cause decides the status (AD-8, FR-015).
    .with({ kind: "authority-unavailable" }, (e) => AUTHORITY_UNAVAILABLE_CLASS[e.cause.kind])
    // Deterministic per-run usage limit — client should back off, not the host.
    // A fan's budget projection refusal is the same class of settled per-run
    // usage limit: the client must raise the budget, the host did its job.
    .with({ kind: P.union("llm-budget-exceeded", "fan-budget-refused") }, () => BUDGET_LIMIT)
    // A fan failed because its lowest-index child did — classify by that
    // child's error, so a child's settled denial stays a 403, not a 500.
    .with({ kind: "fan-child-failed" }, (e) => classifyFrameworkError(e.primary.error))
    // Transient provider-reach failure — retriable AND a real infra signal.
    .with({ kind: "infra-unreachable" }, () => INFRA_OUTAGE)
    // Retry wrapper — classify by what actually exhausted the budget.
    .with({ kind: "retry-exhausted" }, classifyRootKind)
    // Every other kind is a genuine execution failure.
    .with({ kind: P.union(...EXECUTION_FAILURE_KINDS) }, () => EXECUTION_FAILURE)
    .exhaustive();

/**
 * The structured part of a caller-facing answer, beside its message: an
 * identity failure's scope, agent client and typed cause (FR-017, AS-034), so a
 * caller reads `reauthorization-required{reason}` (and a refused grant's
 * claims challenge, ADR-0111) without parsing text; a rejected request's field
 * at fault (#59). The cause names only grants, keys, capabilities and closed
 * reasons (INV-3), so no credential material rides along.
 */
export type FrameworkErrorDetails =
  | Pick<CallerSafeAuthorityUnavailable, "scope" | "agentClientId" | "cause">
  | { readonly field: NonEmptyString };

/**
 * What a run that ended in a framework error may tell its caller (#59). A
 * `server-fault` carries the generic message the caller reads and the
 * `detail` only the operator log may hold, and has no place for structured
 * details; a `client-safe` answer carries its caller-facing line and details.
 */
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

/** What a caller-facing answer says: its line and, for some kinds, structured details. */
type CuratedAnswer = Pick<Extract<FrameworkErrorDisclosure, { readonly kind: "client-safe" }>, "message" | "details">;

/**
 * An identity failure's caller-facing line and details (#73), rendered from
 * the framework's caller-safe view alone. It takes only a
 * CallerSafeAuthorityUnavailable, which callerSafeAuthorityUnavailable alone
 * mints, so a full error, its AADSTS code and all, does not compile here: a
 * federation rejection's code is the operator's to read (502, the broker
 * audit, the persisted failure), never the caller's.
 */
export const callerAnswerOfAuthorityUnavailable = (caller: CallerSafeAuthorityUnavailable): CuratedAnswer => ({
  message: formatFrameworkError(caller),
  details: { scope: caller.scope, agentClientId: caller.agentClientId, cause: caller.cause },
});

/**
 * The caller-facing line and details of a `curated` error. A structural
 * wrapper speaks through what decided it: a fan through its primary child
 * (its secondaries are operator context, and one may be a redacted fault), a
 * retry wrapper by its attempt count and root kind, never its node or its
 * `lastError` text. A rejected request answers the DAG author's own
 * caller-facing message, naming no internal node, with the field at fault as
 * its details. Every other curated kind's formatted line is written for the
 * caller.
 */
const curatedAnswerOf = (error: FrameworkError): CuratedAnswer =>
  match(error)
    .with({ kind: "fan-child-failed" }, (e) => curatedAnswerOf(e.primary.error))
    .with({ kind: "retry-exhausted" }, (e) => ({
      message: `the run gave up after ${e.attempts} attempts (${e.rootErrorKind})`,
    }))
    // Rendered only from the framework's caller-safe view (#73).
    .with({ kind: "authority-unavailable" }, (e) => callerAnswerOfAuthorityUnavailable(callerSafeAuthorityUnavailable(e)))
    .with({ kind: "request-rejected" }, (e) => ({ message: e.message, details: { field: e.field } }))
    // Settled refusals: their line names the scope, agent or resource, and a
    // `downstream-denied` reason is caller-facing by contract (ADR-0059's
    // amendment); nothing internal.
    .with({ kind: P.union("policy-refusal", "downstream-denied") }, (e) => ({ message: formatFrameworkError(e) }))
    // Usage limits: the line names the node that hit the ceiling and the
    // caller's own run id, which the caller needs to act on the limit
    // (accepted in ADR-0112).
    .with({ kind: P.union("llm-budget-exceeded", "fan-budget-refused") }, (e) => ({ message: formatFrameworkError(e) }))
    // Redacted kinds never reach this table (`discloseFrameworkError` answers
    // them with the generic line); the arm keeps the match exhaustive and the
    // answer safe should a class ever turn one curated without an arm of its own.
    .with({ kind: P.union("infra-unreachable", ...EXECUTION_FAILURE_KINDS) }, () => ({ message: GENERIC_SERVER_FAULT_MESSAGE }))
    .exhaustive();

/**
 * THE disclosure decision for a run that ended in a framework error (#59),
 * the `discloseHostError` of this taxonomy: both client surfaces (the sync
 * run response and a failed run's status view) read it, so neither decides
 * what the caller sees on its own.
 *
 * A `redacted` class answers `GENERIC_SERVER_FAULT_MESSAGE` and hands the
 * formatted line back as `detail`, for the operator log alone: at 500 and 503
 * that text names internal nodes and splices internal and downstream state.
 * A `curated` class answers its caller-facing line and details.
 */
export const discloseFrameworkError = (error: FrameworkError): FrameworkErrorDisclosure => {
  const cls = classifyFrameworkError(error);
  return cls.disclosure === "curated"
    ? { kind: "client-safe", status: cls.status, ...curatedAnswerOf(error) }
    : { kind: "server-fault", status: cls.status, message: GENERIC_SERVER_FAULT_MESSAGE, detail: formatFrameworkError(error) };
};

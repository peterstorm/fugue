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
 *   - everything else (node-crash, validation, …) → 500, a genuine execution
 *     failure → counts as a circuit failure.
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
import type { AuthorityUnavailableCause, FrameworkError } from "@fuguejs/framework";
import type { HostError } from "./host-error.js";
import { httpStatusFor, retryAfterSecondsFor } from "./host-error.js";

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

const SETTLED_DENIAL: FrameworkErrorHttp = { status: 403, countsAsCircuitFailure: false };
const BUDGET_LIMIT: FrameworkErrorHttp = { status: 429, countsAsCircuitFailure: false, retryAfterSeconds: 60 };
const INFRA_OUTAGE: FrameworkErrorHttp = { status: 503, countsAsCircuitFailure: true, retryAfterSeconds: 5 };
const EXECUTION_FAILURE: FrameworkErrorHttp = { status: 500, countsAsCircuitFailure: true };

type AuthorityCauseKind = AuthorityUnavailableCause["kind"];

/**
 * An identity failure's status per cause kind; none is a host fault (AD-8).
 * The mapped type makes the table total over the cause kinds at compile time,
 * and its own keys are the one list a cause kind read from text is checked
 * against.
 */
const AUTHORITY_UNAVAILABLE_STATUS: { readonly [K in AuthorityCauseKind]: FrameworkErrorHttp } = Object.freeze({
  "federation-grant-missing": SETTLED_DENIAL,
  "capability-not-admitted": SETTLED_DENIAL,
  "authority-unconfigured": { status: 503, countsAsCircuitFailure: false },
  "federation-rejected": { status: 502, countsAsCircuitFailure: false },
  "reauthorization-required": { status: 401, countsAsCircuitFailure: false },
  "authority-changed": { status: 409, countsAsCircuitFailure: false },
});

const isAuthorityCauseKind = (kind: string): kind is AuthorityCauseKind => Object.hasOwn(AUTHORITY_UNAVAILABLE_STATUS, kind);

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
const classifyWrappedAuthorityUnavailable = (lastError: string): FrameworkErrorHttp => {
  const kind = wrappedAuthorityCauseKind(lastError);
  return kind === undefined ? SETTLED_DENIAL : AUTHORITY_UNAVAILABLE_STATUS[kind];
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
const classifyRootKind = ({ rootErrorKind, lastError }: RetryExhausted): FrameworkErrorHttp =>
  match(rootErrorKind)
    .with("policy-refusal", "downstream-denied", () => SETTLED_DENIAL)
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

export const classifyFrameworkError = (error: FrameworkError): FrameworkErrorHttp =>
  match(error)
    // Settled authorization "no" — fail-closed, never retried, NOT a host fault.
    // One arm for the pair, matching how `classifyRootKind` already groups them,
    // so the two classifiers cannot drift on what counts as a settled denial.
    .with({ kind: P.union("policy-refusal", "downstream-denied") }, () => SETTLED_DENIAL)
    // An identity failure — its cause decides the status (AD-8, FR-015).
    .with({ kind: "authority-unavailable" }, (e) => AUTHORITY_UNAVAILABLE_STATUS[e.cause.kind])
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

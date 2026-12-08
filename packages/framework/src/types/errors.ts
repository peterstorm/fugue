// Discriminated union of all framework errors.
//
// THE FAN ERROR LAYER (F1 PR-D, AD-6 / INV-2) — the contract this module owns:
//
//   Two fan outcome kinds, built ONLY through the sole constructors in
//   `types/error-factories.ts` (`frameworkError.fanBudgetRefused` /
//   `.fanChildFailed`; INV-2, enforced fail-closed by the
//   `.claude/linter/rules/inv-2-fan-errors-via-factory.json` lint rule, tests excepted):
//
//   - `fan-budget-refused { nodeId; refusal }` — the drain cause was a
//     projection refusal and NO child failed (FR-014, FR-015). It is
//     NON-RETRIABLE in `retriabilityOf` on purpose: a refusal is a function
//     of the run's ceilings and the observed per-child spend, so replaying
//     the node against the same ceiling re-derives the same verdict and the
//     root retry would only burn budget looping on it (the operator's remedy
//     is the refusal's `hint`: redeploy with a larger ceiling).
//   - `fan-child-failed { nodeId; primary; causes }` — the drain observed the
//     lowest-index child failure together with further failures and/or the
//     refusal (FR-021, FR-025). Its retriability IS the primary's, so replay
//     can clear the fan exactly when it can clear that child. The fourth
//     failure/refusal combination (one failure, no refusal) is deliberately
//     unrepresentable: that drain returns the bare primary error, which keeps
//     C=1 error identity (FR-004).
//
//   Why `FanRefusal`/`FanFailureCauses` parse LOOSELY on the wire: this
//   module's persisted layer re-establishes each FIELD's own domain (counts,
//   brands, the closed estimator set, the axis↔ceiling correlation) but
//   deliberately checks nothing BEYOND the in-memory type — the strict
//   `ceiling`-vs-`ceilings` cross-rule belongs to the refusal SEED
//   (`fan-scheduling.ts`), not to an error record read back at an unknown
//   boundary. A parse here must answer exactly one question: is this a
//   well-formed `FrameworkError` of this kind? Anything stricter would
//   re-tag a settled refusal as a generic `node-crash` — silently dropping
//   the FR-014 record that FR-025 forbids dropping.
//
//   Why the kind table is COMPILER-checked: `FRAMEWORK_ERROR_KIND_TABLE` is
//   the single list the persisted schema's enum is derived from, so a new
//   kind cannot be added to the union without extending the table (and vice
//   versa) — the failure mode that previously shipped two silently divergent
//   hand-maintained lists.

import { match, P } from "ts-pattern";
import { z } from "zod";
import { tryNodeId, tryRunId } from "./ids.js";
// The checkpoint-address ADTs and their ONE construction path live in a leaf
// module that imports only `ids.js`, so parsing a persisted record can reuse
// the builder here without creating an import cycle.
import { buildCheckpointWriteFailed } from "./checkpoint-address.js";
import type { CheckpointWriteFailedError } from "./checkpoint-address.js";
import type { RunId, NodeId } from "./ids.js";
// Type-only circular reference with `types/node.ts` (which imports
// `FrameworkError` from this module) — safe: type imports erase at compile
// time, so no runtime cycle exists.
import type { Capability } from "./node.js";
import type { Breach, CeilingKind } from "./budget.js";
import { formatBreach } from "./budget.js";
// The fan vocabulary lives in a LEAF module that never imports this one: its
// `IndexedError`/`FanFailureCauses` are generic over the failure type and are
// instantiated with `FrameworkError` here, so this edge cannot close a cycle.
import type { FanFailureCauses, FanRefusal, IndexedError } from "./fan-scheduling.js";
import { FAN_ESTIMATORS } from "./fan-scheduling.js";
import type { MapIndex } from "./map-index.js";
import { asMapIndex } from "./map-index.js";
import type { NonEmptyString } from "./non-empty-string.js";
import { asNonEmptyString } from "./non-empty-string.js";
import type { MicroUsd } from "./spend.js";
import { microUsd, unpricedModels } from "./spend.js";
import type { TokenUsage } from "./token-usage.js";
import { safeDiagnosticRender, safeErrorMessage } from "./safe-error.js";
import { aadstsCodeSchema, omitAadsts } from "./aadsts-code.js";
import type { AadstsCode, WithoutAadsts } from "./aadsts-code.js";
import { claimsChallengeSchema } from "./claims-challenge.js";
import type { ClaimsChallenge } from "./claims-challenge.js";

/** A single unsatisfied capability declaration: which node required which capability. */
export type MissingCapability = {
  readonly nodeId: NodeId;
  readonly capability: Capability;
};

/**
 * Every reason a `federation-rejected` cause can carry, the one runtime list
 * of them (#73): the federated assertion's issuer, subject or audience, or
 * unknown. Complete by construction: the cause's reason type is read off this
 * list, so a reason exists only by being listed here.
 */
export const FEDERATION_REJECTION_REASONS = ["issuer", "subject", "audience", "unknown"] as const;

/**
 * Every custody reason a `reauthorization-required` cause can carry, the one
 * runtime list of them (#73): the reasons REAUTHORIZATION_REASONS holds beside
 * Entra's `refused`, which alone may carry a claims challenge. Complete by
 * construction: the cause's custody variant reads its reason type off this list.
 */
export const CUSTODY_REAUTHORIZATION_REASONS = ["custody-expired", "custody-absent", "custody-unopenable"] as const;

// The closed vocabulary of an authority-changed capability's change, written
// once and read by both the type and its persisted parser.
const AUTHORITY_CHANGE_KINDS = ["mode-changed", "removed", "newly-brokered", "resource-changed", "permissions-changed"] as const;

/** One admitted capability whose authority the host no longer matches (AD-12). */
export type AuthorityChangedCapability = {
  readonly capability: string;
  readonly change: (typeof AUTHORITY_CHANGE_KINDS)[number];
};

/** A list with at least one element: a cause that names nothing is unrepresentable. */
type NonEmptyArray<T> = readonly [T, ...T[]];

type AuthorityChangedCause = {
  readonly kind: "authority-changed";
  readonly changes: NonEmptyArray<AuthorityChangedCapability>;
};

type FederationRejectionReason = (typeof FEDERATION_REJECTION_REASONS)[number];

declare const __federationRejectedCauseBrand: unique symbol;

/**
 * A federation rejection, in one of two variants: with Entra's AADSTS code, or
 * with no `aadsts` key at all. Never an own `aadsts: undefined` (#73):
 * `isFrameworkError` compares own data exactly, so such a cause would not be
 * canonical. Without exactOptionalPropertyTypes no literal type can refuse an
 * own `undefined` (a union member that lacks the key admits it), so the cause
 * is branded and minted only by `federationRejectedCause`, which writes the key
 * exactly when there is a code; a literal does not compile.
 */
export type FederationRejectedCause = (
  | { readonly kind: "federation-rejected"; readonly reason: FederationRejectionReason }
  | { readonly kind: "federation-rejected"; readonly reason: FederationRejectionReason; readonly aadsts: AadstsCode }
) & { readonly [__federationRejectedCauseBrand]: void };

/** The one builder of a `federation-rejected` cause: an own `aadsts` key exactly when there is a code. Pure. */
export const federationRejectedCause = (reason: FederationRejectionReason, aadsts?: AadstsCode): FederationRejectedCause =>
  (aadsts === undefined ? { kind: "federation-rejected", reason } : { kind: "federation-rejected", reason, aadsts }) as FederationRejectedCause;

/**
 * Why an agent's authority for a scope is unavailable (AD-8). Every cause is a
 * settled answer or a configuration state; a transient realm or Entra failure
 * is `infra-unreachable`, never one of these. No cause carries free text from
 * an identity provider: names (grants, configuration keys, capabilities) and
 * closed reasons only, so no credential material can ride along (INV-3). The
 * one value from an identity provider is a refusal's claims challenge, parsed
 * and bounded by `parseClaimsChallenge` and never its text (ADR-0111).
 *
 *   - `federation-grant-missing`: the realm assertion lacks the named grants.
 *   - `authority-unconfigured`: the named configuration keys are absent or were
 *     rejected (a dark Entra leg, missing admin consent).
 *   - `federation-rejected`: the identity provider refused the federated
 *     assertion's issuer, subject or audience. It may carry the identity
 *     provider's AADSTS code (#73), the operator's to read: a host decides
 *     whether its caller sees it. Build it with `federationRejectedCause`.
 *   - `reauthorization-required`: the delegated authority must be re-granted
 *     by the initiator (refused refresh; custody expired, absent, or present
 *     but unopenable, e.g. sealed under a retired key). A refusal may carry
 *     the claims the initiator's next token must carry; a custody reason never
 *     does.
 *   - `capability-not-admitted`: a brokered capability the run was not
 *     admitted for.
 *   - `authority-changed`: the host's authority for admitted capabilities
 *     drifted since admission; build it with `authorityChangedError`.
 */
export type AuthorityUnavailableCause =
  | { readonly kind: "federation-grant-missing"; readonly grants: NonEmptyArray<string> }
  | { readonly kind: "authority-unconfigured"; readonly missing: NonEmptyArray<string> }
  | FederationRejectedCause
  | { readonly kind: "reauthorization-required"; readonly reason: "refused"; readonly claims?: ClaimsChallenge }
  | { readonly kind: "reauthorization-required"; readonly reason: (typeof CUSTODY_REAUTHORIZATION_REASONS)[number] }
  | { readonly kind: "capability-not-admitted" }
  | AuthorityChangedCause;

/** A `reauthorization-required` cause's reason, read off the cause union. */
type ReauthorizationRequiredReason = Extract<AuthorityUnavailableCause, { readonly kind: "reauthorization-required" }>["reason"];

/**
 * Every reason a `reauthorization-required` cause can carry, the one runtime
 * list of them (#73): Entra's refusal, then the custody reasons. Checked
 * against the cause union both ways at compile time: `satisfies` refuses an
 * entry that is not a reason, and the completeness pin below refuses a
 * reason the list lacks, so a reason added to the cause fails to compile
 * here until it is listed. Tests and consumers enumerate the reasons from
 * this, never from a hand-written list.
 */
export const REAUTHORIZATION_REASONS = ["refused", ...CUSTODY_REAUTHORIZATION_REASONS] as const satisfies readonly ReauthorizationRequiredReason[];

/** Compile-time completeness pin: `true` only when every cause reason is listed in REAUTHORIZATION_REASONS. */
const reauthorizationReasonsListed: [Exclude<ReauthorizationRequiredReason, (typeof REAUTHORIZATION_REASONS)[number]>] extends [never]
  ? true
  : never = true;
void reauthorizationReasonsListed;

/**
 * The scope of an `authority-changed` failure: its first change's capability.
 * Minted only by `authorityChangedError`, so a scope that disagrees with the
 * changes cannot be written; it reads as the plain string it is.
 */
type AuthorityChangedScope = string & { readonly __brand: "AuthorityChangedScope" };

type AuthorityUnavailableFields = {
  readonly kind: "authority-unavailable";
  readonly agentClientId: string;
};

/**
 * The agent client `agentClientId` cannot act with authority for `scope`, for
 * `cause` (AD-8, FR-015). Non-retriable: replay re-derives the same answer.
 * For `authority-changed`, `scope` is derived from the first change, never
 * written: build that failure with `authorityChangedError`.
 */
export type AuthorityUnavailableError =
  | (AuthorityUnavailableFields & {
      readonly scope: string;
      readonly cause: Exclude<AuthorityUnavailableCause, AuthorityChangedCause>;
    })
  | (AuthorityUnavailableFields & {
      readonly scope: AuthorityChangedScope;
      readonly cause: AuthorityChangedCause;
    });

declare const __callerSafeBrand: unique symbol;

/**
 * Cause `C` as a caller may read it, the one definition of a caller-safe cause:
 * without Entra's AADSTS code (the operator's, #73), every other field as it
 * is, and branded as the caller-safe view's own. Derived by omission, so a
 * field added to a cause reaches the caller unless it is omitted here. The
 * brand makes it a proof: only callerSafeAuthorityUnavailable mints it, so a
 * full cause, code and all, is not one, however it is spelled.
 */
type CallerSafe<C> = WithoutAadsts<C> & { readonly [__callerSafeBrand]: void };

/** Any cause as a caller may read it. */
export type CallerSafeAuthorityUnavailableCause = CallerSafe<AuthorityUnavailableCause>;

/**
 * An `authority-unavailable` failure as a caller may read it: each variant
 * with its cause caller-safe (so `scope` stays correlated with its cause),
 * every other field as it is.
 */
export type CallerSafeAuthorityUnavailable = AuthorityUnavailableError extends infer E
  ? E extends { readonly cause: infer C }
    ? Omit<E, "cause"> & { readonly cause: CallerSafe<C> }
    : never
  : never;

/**
 * The one builder of CallerSafeAuthorityUnavailable, and so of every
 * caller-safe cause: every cause through omitAadsts, whatever its kind (a
 * no-op where there is no key), so what the type claims of every cause holds
 * of every value, a code smuggled onto a cause that never carries one
 * included. Every other field is kept. Idempotent. A host answering a caller
 * reads this; the operator surfaces (the persisted failure, a log line, an
 * audit record) keep the code. The one cast mints the brand over exactly that
 * omission.
 */
export const callerSafeAuthorityUnavailable = (e: AuthorityUnavailableError): CallerSafeAuthorityUnavailable =>
  ({ ...e, cause: omitAadsts(e.cause) }) as CallerSafeAuthorityUnavailable;

/**
 * The one construction of an `authority-changed` failure: `scope` is derived
 * from the first change, so the two cannot disagree. The persisted schema
 * refuses a record where they do and rebuilds the rest through here.
 */
export const authorityChangedError = (
  agentClientId: string,
  changes: NonEmptyArray<AuthorityChangedCapability>,
): AuthorityUnavailableError => ({
  kind: "authority-unavailable",
  scope: changes[0].capability as AuthorityChangedScope,
  agentClientId,
  cause: { kind: "authority-changed", changes },
});

/**
 * Tokens consumed by a call that ultimately failed. Carried on the error
 * variants emitted by the tool-use loop (`node-crash`, `transient`, `aborted`)
 * and the clients' terminal-status short-circuits (e.g. OpenAI
 * `sendStructured`'s `status:"failed"` arm, which attaches usage via
 * `responseFailedError` outside any loop) so that the partial usage burned
 * across already-completed turns — or a single non-looping call — is
 * representable on the `Err` path and can be metered UNCONDITIONALLY (FR-001:
 * 100% attribution). Absent (`undefined`) means the failure consumed no
 * attributable tokens (e.g. an upfront validation error before any turn ran).
 *
 * An ALIAS, not a distinct brand: partiality is expressed by the OPTIONALITY of
 * each variant's `usage` field, never by this type. A value here is
 * structurally a complete `TokenUsage` — it is simply the share of one that a
 * failed call burned.
 */
export type PartialTokenUsage = TokenUsage;

// The `checkpoint-write-failed` address ADTs are re-exported here so consumers
// keep reaching the whole error vocabulary through this module.
export type {
  CheckpointPlaceholderNodeId,
  CheckpointPlaceholderRunId,
  CheckpointWriteFailedError,
  CheckpointWriteNodeAddress,
  CheckpointWriteRunAddress,
} from "./checkpoint-address.js";

export type FrameworkError =
  /**
   * A fault in the DAG's OWN data flow: a node's output failed the next node's
   * schema, the capability broker refused a merge, a generated body is not
   * implemented. A server-side fault; never the caller's. For a request the
   * DAG refuses on purpose, use `request-rejected`.
   */
  | { readonly kind: "validation"; readonly nodeId: NodeId; readonly message: string; readonly path?: string }
  | {
      /**
       * The caller's REQUEST is wrong, and a node says so on purpose: the
       * request passed the DAG's published `inputSchema`, but the DAG's own
       * logic refuses it (a CVR that does not exist, a date range the data
       * does not cover). Build it with `frameworkError.requestRejected`.
       *
       * `field` names the request field at fault; a `NonEmptyString`, so a
       * refusal naming no field (empty or all whitespace) cannot be written.
       * `message` is
       * caller-facing text written by the DAG author and IS meant to reach the
       * caller, so it must carry no internal state (no node names, upstream
       * responses, ids of internal records or stack detail).
       *
       * Non-retriable: the same request gets the same answer. Distinct from
       * `validation`, which the framework also raises for its own server-side
       * faults and so cannot be read as the caller's fault.
       */
      readonly kind: "request-rejected";
      readonly nodeId: NodeId;
      readonly field: NonEmptyString;
      readonly message: string;
    }
  | {
      readonly kind: "retry-exhausted";
      readonly nodeId: NodeId;
      readonly attempts: number;
      /**
       * Human-readable summary of the final failure. For `node-crash` and
       * `transient` this is the original `message` field; for other kinds it
       * is `JSON.stringify(error)` so the structured payload is still
       * legible. Prefer `rootErrorKind` for programmatic pattern-matching.
       */
      readonly lastError: string;
      /**
       * Discriminant of the underlying error that exhausted the budget.
       * Lets consumers tell a rate-limit storm (`"transient"`) from a logic
       * crash (`"node-crash"`) without parsing `lastError`. The recursive
       * `"retry-exhausted"` value is excluded — a retry-exhausted error
       * never wraps itself.
       */
      readonly rootErrorKind: Exclude<FrameworkError["kind"], "retry-exhausted">;
    }
  | { readonly kind: "checkpoint-missing"; readonly runId: RunId }
  | {
      readonly kind: "checkpoint-expired";
      readonly runId: RunId;
      /** ISO 8601 UTC timestamp. Stored as a string so the error round-trips
       * through `JSON.stringify` / `JSON.parse` without losing type fidelity. */
      readonly expiredAt: string;
    }
  | { readonly kind: "checkpoint-corrupt"; readonly runId: RunId; readonly nodeId?: NodeId; readonly message: string }
  | {
      readonly kind: "checkpoint-version-mismatch";
      readonly runId: RunId;
      readonly expected: string;
      readonly actual: string | undefined;
    }
  | CheckpointWriteFailedError
  | { readonly kind: "prompt-not-found"; readonly promptName: string; readonly reason: string }
  | {
      readonly kind: "cache-error";
      readonly operation: string;
      readonly message: string;
      /**
       * Explicit failure-class discriminant (additive): `"permanent"` marks a
       * deterministic failure that re-running cannot clear (journal capacity
       * exhaustion, FR-015 dedup-key violations, invalid progress values,
       * non-lossless event/checkpoint values, malformed filename inputs),
       * so `retriabilityOf` can fast-fail it instead of burning the retry
       * budget. `"transient"`/absent = environment-class failures (fs/lock)
       * that replay may clear. Populated by the file backend's error shell;
       * the taxonomy's contract — a new kind can never silently default to
       * `retriable` — is what this discriminant restores for the closed
       * `cache-error` kind whose operation vocabulary mixes both classes.
       */
      readonly failureClass?: "transient" | "permanent";
    }
  | {
      readonly kind: "node-crash";
      readonly nodeId: NodeId;
      readonly message: string;
      readonly stack?: string;
      /**
       * Explicit retriability discriminant. `"non-retriable"` makes the DAG
       * transition fast-fail this error without consuming the retry budget;
       * use it for deterministic failures (tool-call iteration exhaustion,
       * schema mismatches, prompt-defect loops). `"retriable"` is the default
       * and goes through the standard backoff path.
       */
      readonly retriability: Retriability;
      /**
       * HTTP status code when this crash originated from an HTTP response —
       * a deterministic 4xx client error (non-retriable, e.g. 401/400/404), a
       * 5xx server error (retriable), or a malformed-success 2xx body — on the
       * raw-HTTP path or a duck-typed SDK error. Lets consumers branch on
       * `httpStatus === 401` instead of string-matching `HTTP 401` out of the
       * message. Absent on non-HTTP `node-crash` producers (iteration limit,
       * schema mismatch, thrown exception with no `.status`).
       */
      readonly httpStatus?: number;
      /**
       * Tokens already consumed by the failed call. The tool-use loop populates
       * this from its accumulated cross-turn totals so a crash (iteration limit,
       * schema mismatch, JSON parse failure) still attributes the burned tokens
       * (FR-001) and counts them toward the per-run budget. Absent when no
       * tokens were consumed before the failure.
       */
      readonly usage?: PartialTokenUsage;
    }
  | { readonly kind: "cycle-detected"; readonly nodeIds: readonly NodeId[] }
  | {
      readonly kind: "aborted";
      readonly reason: string;
      /**
       * Tokens already consumed before the abort signal halted the loop. See
       * `node-crash.usage`.
       */
      readonly usage?: PartialTokenUsage;
    }
  | { readonly kind: "rejected"; readonly nodeId: NodeId; readonly reason: string }
  | { readonly kind: "invalid-reroute"; readonly targetNodeId: NodeId; readonly message: string }
  | {
      readonly kind: "transient";
      readonly nodeId: NodeId;
      readonly message: string;
      /**
       * HTTP status code when the transient failure originated from an HTTP
       * response (e.g. the built-in http capability). Lets consumers branch
       * on `httpStatus === 404` instead of string-matching the message.
       */
      readonly httpStatus?: number;
      /**
       * Tokens already consumed before a transient failure (e.g. a total
       * deadline exceeded mid-loop). See `node-crash.usage`.
       */
      readonly usage?: PartialTokenUsage;
    }
  | { readonly kind: "missing-default-edge"; readonly nodeId: NodeId }
  | {
      readonly kind: "output-unreachable-under-routing";
      readonly outputNodeId: NodeId;
      readonly missedFromNode: NodeId;
    }
  | { readonly kind: "predicate-malformed"; readonly nodeId: NodeId; readonly message: string }
  | { readonly kind: "duplicate-edge"; readonly fromNodeId: NodeId; readonly toNodeId: NodeId }
  | {
      /**
       * A node has zero incoming edges but is not a source node (C0 / 0.2.0).
       * Under 0.2.0 semantics no node implicitly receives the DAG input: a root
       * is by definition a *source* (build it with `createSourceNode`, which
       * sets `isSource: true`), and any other consumption of the request must flow over
       * an explicit `DAG_INPUT` edge. This replaces the old "root inputSchema
       * matches the DAG inputSchema" rule with a structural one.
       */
      readonly kind: "root-expects-input";
      readonly nodeId: NodeId;
      readonly message: string;
    }
  | {
      /**
       * A node marked `isSource` has at least one incoming edge. A source
       * produces from the context alone and consumes no input, so an incoming
       * edge (including a `DAG_INPUT` edge) is a definition error — drop the
       * `isSource` form and accept the input, or remove the edge.
       */
      readonly kind: "source-has-incoming";
      readonly nodeId: NodeId;
      readonly message: string;
    }
  | {
      /**
       * A `DAG_INPUT` edge is malformed: `$input` appears as a `to` target, or
       * carries conditional/default routing semantics. The virtual request
       * source can only be an unconditional `from`. The offending edge endpoints
       * are carried verbatim as raw strings — one end is `$input`, which is the
       * virtual request source, not a real (brandable) node id.
       */
      readonly kind: "invalid-dag-input-edge";
      readonly edge: { readonly from: string; readonly to: string };
      readonly message: string;
    }
  | {
      /**
       * Emitted at run start when one or more nodes declare a capability
       * (`requires: ["llm"]`, etc.) that the wired NodeContext does not
       * supply. The run aborts before any `node.run` is called.
       *
       * `missing` is a non-empty tuple — an error of this kind always names at
       * least one gap, so `missing[0]` is the guaranteed first miss (read it
       * for single-gap programmatic access). The full tuple lists every
       * `(nodeId, capability)` pair so callers can fix all gaps in one pass
       * instead of replaying the run for each field. The first miss is *not*
       * duplicated as scalar fields — that would be a representable illegal
       * state (scalar disagreeing with `missing[0]`).
       */
      readonly kind: "missing-capability";
      readonly missing: readonly [MissingCapability, ...MissingCapability[]];
    }
  | {
      /**
       * Emitted by the host's metered LLM decorator (FR-103) when a per-run
       * budget is reached. The admission check runs BEFORE the call, so at most
       * one call passes a reached ceiling (FR-104); the first parallel burst
       * may overshoot by its call count while the per-call reservation estimate
       * is still unlearned, and the reservation bounds it thereafter.
       *
       * `cause` says WHICH ceiling and on WHAT figure, because a run may declare
       * several (tokens, calls, dollars) and "budget exceeded" alone is not
       * actionable when it could mean any of them. It also states outright
       * whether the SETTLED spend or the PROJECTION including in-flight
       * reservations drove the refusal — previously a single `cumulative` field
       * carried the settled figure while the decision might have come from the
       * projection, reconciled only by a comment.
       */
      readonly kind: "llm-budget-exceeded";
      readonly runId: RunId;
      readonly nodeId: NodeId;
      readonly cause: Breach;
    }
  | {
      /**
       * The capability broker could not reach the identity provider / token
       * endpoint to mint or exchange a token — a TRANSIENT infrastructure
       * failure (Keycloak down, DNS/socket error, 5xx from the mint endpoint),
       * NOT an authorization decision. Callers may retry. Kept deliberately
       * DISTINCT from `downstream-denied` (FR-502): a denial is a settled
       * authorization answer ("no"), whereas `infra-unreachable` is "we never
       * got an answer". Conflating the two would make a retry loop hammer a
       * provider that has already said no, or fail-closed on a blip that a
       * retry would clear.
       *
       * `operation` names the ROLE of the broker hop that failed, as a closed
       * literal union so a consumer can branch on it exhaustively. The roles
       * are provider-agnostic on purpose (ADR-0054: no vendor literal crosses
       * the framework boundary; ADR-0059 amendment 2026-06-12):
       *   - `mint`       — acquiring a fresh token from the local IdP
       *                    (e.g. a client-credentials grant),
       *   - `exchange`   — exchanging one local token for another
       *                    (e.g. Token Exchange V2),
       *   - `federation` — crossing a trust boundary into an external IdP
       *                    (e.g. an Entra WIF exchange),
       *   - `downstream` — the final resource request (e.g. Graph/Dynamics).
       * `hop` carries the host-specific hop name for audit/diagnostics
       * (free-form: each embedder names its own topology), and `message` the
       * diagnostic detail (status line, socket error). (FR-501)
       */
      readonly kind: "infra-unreachable";
      readonly operation: "mint" | "exchange" | "federation" | "downstream";
      readonly hop: string;
      readonly message: string;
    }
  | {
      /**
       * A required scope is not assigned to the agent's client in the identity
       * provider's policy — an AUTHORIZATION refusal raised FAIL-CLOSED by the
       * broker's local policy check BEFORE any downstream (Entra) call is made
       * (FR-501). This is the cheap, deterministic gate: if the agent client
       * was never granted `scope`, there is no point minting or exchanging a
       * token, so the broker refuses up front. Because it precedes any network
       * call it is never transient and must never be retried — distinct from
       * `infra-unreachable`.
       *
       * `scope` is the unassigned scope that triggered the refusal.
       *
       * `agentClientId` is the agent client whose policy lacks the scope (the
       * same id carried on `InvocationOrigin`), so an assignment-time refusal is
       * attributable to a concrete client without re-deriving identity. It is
       * OPTIONAL because a refusal has two possible origins:
       *   - PARSE-TIME (an unrecognised scope name, no client known yet): the
       *     field is ABSENT. NOTE: this origin is currently unrealised in
       *     production — the host's scope parser models "not a downstream
       *     scope" as first-class absence (`DownstreamScope | undefined`), not
       *     a refusal: an unknown name in a node's `requires` defers to
       *     run-start `missing-capability`, and the boot-time
       *     `AGENT_CLIENT_SCOPES` policy validator rejects a typo'd entry at
       *     startup instead. So all emitted refusals today are
       *     assignment-time. The variant keeps the absent-field shape for
       *     parsers that DO choose to surface it.
       *   - ASSIGNMENT-TIME (the broker, with a known client, finds the scope
       *     unassigned): the field is PRESENT and names that client.
       * Modelling absence as an absent field (not an empty string) keeps the
       * "unknown client" state honest rather than representable-but-illegal.
       * (FR-501)
       */
      readonly kind: "policy-refusal";
      readonly scope: string;
      readonly agentClientId?: string;
    }
  | {
      /**
       * A downstream identity decision rejected the invocation: an Entra
       * Federated Identity Credential (FIC) subject/issuer mismatch, a Workload
       * Identity Federation (WIF) rejection, or a resource-scoping denial.
       * These are deliberately COLLAPSED into one authorization category
       * (FR-502): from the node's perspective they are all "the downstream
       * said no", and a settled "no" is handled identically (fail-closed, no
       * retry) regardless of which mechanism produced it. Kept DISTINCT from
       * `infra-unreachable` — a denial is an answer, not an outage — so retry
       * policy can branch on the kind alone.
       *
       * `resource` is the downstream resource/audience that was refused (e.g. a
       * Graph or Dynamics resource id).
       *
       * `reason` is CALLER-FACING: a host answers this kind at 403 with its
       * formatted line verbatim. A producer therefore writes no upstream or
       * internal text into it (no provider message, tenant, mailbox, policy or
       * stack detail), only what the caller may read, such as the status and a
       * bounded upstream code (`Graph denied (HTTP 403, <code>)`). The
       * provider's own words go to the operator log, never to `reason`
       * (ADR-0059 amendment 2026-12-07, ADR-0112). (FR-502)
       */
      readonly kind: "downstream-denied";
      readonly resource: string;
      readonly reason: string;
    }
  | AuthorityUnavailableError
  | {
      /**
       * A `map` node's `widthFrom` field did not resolve to an array on the
       * upstream output (FR-F1-005). Fail-closed: a map over "not a list" has
       * no legal width, and guessing one (treat-as-empty, wrap-in-singleton)
       * would produce a plausible wrong answer instead of a stopped run.
       *
       * `found` is a bounded diagnostic RENDERING of what was there, never the
       * value itself — the upstream output is arbitrary caller data and this
       * error is serialized into durable control-plane records.
       */
      readonly kind: "map-width-invalid";
      readonly nodeId: NodeId;
      readonly widthFrom: string;
      readonly found: string;
    }
  | {
      /**
       * A `map` node's resolved width exceeded its author-declared `maxWidth`
       * (FR-F1-003). Both numbers are carried structurally, not just formatted
       * into the message, because the operator's next action depends on the
       * gap: a width of 26 against a max of 25 is a limit to raise, and a width
       * of 40,000 is upstream data that went wrong.
       *
       * Truncation is never a legal outcome — a truncated fan produces a
       * plausible, wrong, CHEAPER answer, which is the worst failure available
       * here.
       */
      readonly kind: "map-width-exceeded";
      readonly nodeId: NodeId;
      readonly resolvedWidth: number;
      readonly maxWidth: number;
    }
  | {
      /**
       * A fan stopped admitting children because the projected spend of the
       * remaining children would cross a run ceiling, and no child failed
       * during the drain (FR-014, FR-015). A distinct outcome — not a generic
       * failure, and not `llm-budget-exceeded`, which is a per-call refusal.
       * Non-retriable: re-running the node against the same ceiling projects
       * the same verdict. Build only via `frameworkError.fanBudgetRefused`.
       */
      readonly kind: "fan-budget-refused";
      readonly nodeId: NodeId;
      readonly refusal: FanRefusal;
    }
  | {
      /**
       * A fan observed child failures together with further failures and/or a
       * refusal in the same drain (FR-021, FR-025). `primary` is the
       * lowest-index failure; `causes` keeps everything else so a mixed drain
       * loses nothing. A lone failure with no refusal is returned bare instead.
       * Retriability follows the primary. Build only via
       * `frameworkError.fanChildFailed`.
       */
      readonly kind: "fan-child-failed";
      readonly nodeId: NodeId;
      readonly primary: IndexedError<FrameworkError>;
      readonly causes: FanFailureCauses<FrameworkError>;
    };

/** Discriminant union of all error kinds — use for consumer-side exhaustive switches. */
export type FrameworkErrorKind = FrameworkError["kind"];

// The framework owns the wire parser for its error ADT. Persistence adapters
// compose this schema into their own records instead of duplicating every
// variant and drifting when the framework error vocabulary changes.
//
// Deliberately not a count. The number was written as "27", the union grew to
// 29, and the stale figure was the visible half of a real defect: the
// `persistedFrameworkErrorKinds` enum below is a SECOND hand-maintained list of
// the same names, and it had not been extended either — so `isFrameworkErrorKind`
// returned false for two kinds the framework itself was constructing.
// `errors.test.ts` now asserts the enum and the union agree, which is the check
// a number in a comment was never going to be.
const persistedBrandedId = <T>(parse: (raw: string) => { readonly ok: true; readonly value: T } | { readonly ok: false }): z.ZodType<T> =>
  z.string().transform((value, context) => {
    const parsed = parse(value);
    if (parsed.ok) return parsed.value;
    context.addIssue({ code: "custom", message: "value is not a valid branded id" });
    return z.NEVER;
  });

const PersistedNodeIdSchema = persistedBrandedId(tryNodeId);
const PersistedRunIdSchema = persistedBrandedId(tryRunId);
// Parse, don't validate: a usage record written before prompt caching existed
// carries only the two token counts. The cache figures default to zero on the
// WIRE schema only — which is exactly what their absence means — so the parsed
// value is a complete `TokenUsage` and no in-memory consumer needs an
// `undefined` branch. The in-memory type keeps all four fields REQUIRED, so no
// construction site can silently omit one (NFR-PC-001).
const persistedUsageSchema = z
  .object({
    tokensIn: z.number(),
    tokensOut: z.number(),
    cacheWriteTokens: z.number().optional().default(0),
    cacheReadTokens: z.number().optional().default(0),
  })
  .optional();
const persistedRetriabilitySchema = z.enum(["retriable", "non-retriable"]);
// A budget breach on the wire. `MicroUsd` is an integer brand, so the parse
// re-establishes the domain the same way `PersistedCapabilitySchema` does —
// the brand declares the domain, deserialization restores it.
const PersistedMicroUsdSchema: z.ZodType<MicroUsd> = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER)
  .transform(microUsd);
const persistedUsdCeilingSchema = z.object({
  kind: z.literal("usd"),
  limit: PersistedMicroUsdSchema,
});
const persistedBasisSchema = z.enum(["settled", "projected"]);
/**
 * A count axis (tokens, calls) crossing the wire. Same sanitization discipline
 * as `PersistedMicroUsdSchema` on the cost axis, for the same reason: `budget.ts`
 * refuses a non-finite figure because `observed >= limit` is FALSE forever
 * against `NaN`/`Infinity`, so a poisoned limit is a ceiling that can never
 * refuse again. `TokensCeiling`/`CallsCeiling` are plain numbers rather than a
 * branded type, so there is no transform to apply — but "plain number" is not a
 * reason to accept a negative, fractional or infinite one from a persisted
 * payload. Live accounting never reaches this value (`usageOfError` returns
 * `undefined` for `llm-budget-exceeded`); this is the defence-in-depth layer
 * that keeps a future reader of `Breach.observed` from inheriting the hole.
 */
const persistedCountSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const persistedTokensCeilingSchema = z.object({ kind: z.literal("tokens"), limit: persistedCountSchema });
const persistedCallsCeilingSchema = z.object({ kind: z.literal("calls"), limit: persistedCountSchema });
const persistedUnpricedModelsSchema = z.array(z.string()).min(1).transform((models, context) => {
  const canonical = unpricedModels(models);
  if (canonical !== undefined) return canonical;
  context.addIssue({ code: "custom", message: "unpriced breach requires a model" });
  return z.NEVER;
});
const persistedBreachSchema = z.union([
  z.object({
    kind: z.literal("reached"),
    ceiling: persistedTokensCeilingSchema,
    basis: persistedBasisSchema,
    observed: persistedCountSchema,
  }),
  z.object({
    kind: z.literal("reached"),
    ceiling: persistedCallsCeilingSchema,
    basis: persistedBasisSchema,
    observed: persistedCountSchema,
  }),
  z.object({
    kind: z.literal("reached"),
    ceiling: persistedUsdCeilingSchema,
    basis: persistedBasisSchema,
    observed: PersistedMicroUsdSchema,
  }),
  z.object({
    kind: z.literal("unpriced"),
    ceiling: persistedUsdCeilingSchema,
    basis: persistedBasisSchema,
    models: persistedUnpricedModelsSchema,
    observedAtLeast: PersistedMicroUsdSchema,
  }),
  z.object({
    kind: z.literal("unknown-usage"),
    ceiling: persistedTokensCeilingSchema,
    basis: persistedBasisSchema,
    observedAtLeast: persistedCountSchema,
  }),
  z.object({
    kind: z.literal("unknown-usage"),
    ceiling: persistedUsdCeilingSchema,
    basis: persistedBasisSchema,
    observedAtLeast: PersistedMicroUsdSchema,
  }),
]);
const PersistedCapabilitySchema: z.ZodType<Capability> = z.string().transform((value) => value as Capability);
// A blank string (empty or all whitespace) is refused, so the parsed value is
// the `NonEmptyString` brand the in-memory type declares.
const PersistedNonEmptyStringSchema: z.ZodType<NonEmptyString> = z.string().transform((value, context) => {
  const parsed = asNonEmptyString(value);
  if (parsed !== undefined) return parsed;
  context.addIssue({ code: "custom", message: "value must contain at least one non-whitespace character" });
  return z.NEVER;
});
const PersistedMapIndexSchema: z.ZodType<MapIndex> = z.number().transform((value, context) => {
  const index = asMapIndex(value);
  if (index !== undefined) return index;
  context.addIssue({ code: "custom", message: "value is not a valid map index" });
  return z.NEVER;
});
/**
 * A fan refusal on the wire. Each field's own domain is re-established
 * (non-negative integers, the `MicroUsd` brand, the closed estimator set), and
 * `axis` discriminates the ceiling of that same axis — the in-memory
 * `FanRefusal` makes a disagreeing pair unrepresentable, so the parse restores
 * exactly that. Nothing BEYOND the type is checked (no `hint` wording, no
 * `ceiling`-vs-run-ceilings rule — that is the refusal SEED's concern): a record
 * failing this parse stops being a `FrameworkError` at every unknown boundary,
 * and `asNodeFrameworkError` would then re-tag a settled refusal as a generic
 * `node-crash`.
 */
const persistedFanRefusalFields = {
  perChildEstimate: persistedCountSchema,
  estimatorApplied: z.enum(FAN_ESTIMATORS),
  effectiveConcurrency: z.number().int().positive(),
  completed: persistedCountSchema,
  remaining: persistedCountSchema,
  lowerBound: z.boolean(),
  hint: z.string(),
  // Empty in D1; D2 (nested fans) extends this additively.
  scopePath: z.tuple([]),
};
const persistedFanRefusalSchema = z.discriminatedUnion("axis", [
  z.object({ axis: z.literal("tokens"), ceiling: persistedTokensCeilingSchema, ...persistedFanRefusalFields }),
  z.object({ axis: z.literal("calls"), ceiling: persistedCallsCeilingSchema, ...persistedFanRefusalFields }),
  z.object({ axis: z.literal("usd"), ceiling: persistedUsdCeilingSchema, ...persistedFanRefusalFields }),
]);
// The nested child error is a whole `FrameworkError`, parsed by the complete
// (transforming) schema. The explicit annotation breaks the circular type
// reference the recursion would otherwise create; `z.lazy` defers the value
// reference until parse time, after `PersistedFrameworkErrorSchema` exists.
const persistedNestedFrameworkError: z.ZodType<FrameworkError> = z.lazy(() => PersistedFrameworkErrorSchema);
const persistedIndexedErrorSchema = z.object({ index: PersistedMapIndexSchema, error: persistedNestedFrameworkError });
const persistedSecondariesSchema = z.tuple([persistedIndexedErrorSchema], persistedIndexedErrorSchema);
const persistedFanFailureCausesSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("secondaries"), secondary: persistedSecondariesSchema }),
  z.object({ kind: z.literal("refusal"), refusal: persistedFanRefusalSchema }),
  z.object({ kind: z.literal("secondaries-and-refusal"), secondary: persistedSecondariesSchema, refusal: persistedFanRefusalSchema }),
]);
// An authority-unavailable cause on the wire. Cause objects strip unknown keys,
// so a field smuggled onto a cause (a credential, say) never survives
// recovery; the closed reasons and the non-empty name and change lists are
// re-established.
const persistedAuthorityChangeSchema = z.object({
  capability: z.string(),
  change: z.enum(AUTHORITY_CHANGE_KINDS),
});
const persistedNamesSchema = z.tuple([z.string()], z.string());
// A claims challenge on the wire is parsed again (`claimsChallengeSchema`), so
// only the bounded shape `parseClaimsChallenge` writes survives recovery.
const persistedReauthorizationRequiredSchema = z.discriminatedUnion("reason", [
  z.object({ kind: z.literal("reauthorization-required"), reason: z.literal("refused"), claims: claimsChallengeSchema.optional() }),
  z.object({ kind: z.literal("reauthorization-required"), reason: z.enum(CUSTODY_REAUTHORIZATION_REASONS) }),
]);
const persistedAuthorityUnavailableCauseSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("federation-grant-missing"), grants: persistedNamesSchema }),
  z.object({ kind: z.literal("authority-unconfigured"), missing: persistedNamesSchema }),
  // An AADSTS code is parsed again (`aadstsCodeSchema`): only a positive safe
  // integer survives recovery. The cause is rebuilt through its one builder, so
  // a record with no code recovers with no `aadsts` key, never an own undefined.
  z
    .object({ kind: z.literal("federation-rejected"), reason: z.enum(FEDERATION_REJECTION_REASONS), aadsts: aadstsCodeSchema.optional() })
    .transform(({ reason, aadsts }) => federationRejectedCause(reason, aadsts)),
  persistedReauthorizationRequiredSchema,
  z.object({ kind: z.literal("capability-not-admitted") }),
  z.object({
    kind: z.literal("authority-changed"),
    changes: z.tuple([persistedAuthorityChangeSchema], persistedAuthorityChangeSchema),
  }),
]);
/**
 * Every `FrameworkError` discriminant, as a table the COMPILER keeps in
 * lockstep with the union: a kind missing from here, or a key here that is not
 * a kind, is a compile error. Same technique as `DAG_PHASE_KIND_TABLE`.
 *
 * This exists because the previous shape — a hand-written `z.enum([...])` list
 * of the same names — was a second copy of the union maintained by hand, and it
 * silently fell behind. When `map-width-invalid`/`map-width-exceeded` were
 * added, the discriminated-union schema below was extended and this list was
 * not, so `isFrameworkErrorKind` returned FALSE for two kinds the framework
 * itself constructs. Nothing failed, because agreement between the two lists
 * was checked by nobody. Deriving the enum from a compiler-checked table means
 * a new kind cannot be added to only one of them.
 */
const FRAMEWORK_ERROR_KIND_TABLE: Record<FrameworkErrorKind, true> = {
  validation: true,
  "request-rejected": true,
  "retry-exhausted": true,
  "checkpoint-missing": true,
  "checkpoint-expired": true,
  "checkpoint-corrupt": true,
  "checkpoint-version-mismatch": true,
  "checkpoint-write-failed": true,
  "prompt-not-found": true,
  "cache-error": true,
  "node-crash": true,
  "cycle-detected": true,
  aborted: true,
  rejected: true,
  "invalid-reroute": true,
  transient: true,
  "missing-default-edge": true,
  "output-unreachable-under-routing": true,
  "predicate-malformed": true,
  "duplicate-edge": true,
  "root-expects-input": true,
  "source-has-incoming": true,
  "invalid-dag-input-edge": true,
  "missing-capability": true,
  "llm-budget-exceeded": true,
  "infra-unreachable": true,
  "policy-refusal": true,
  "downstream-denied": true,
  "authority-unavailable": true,
  "map-width-invalid": true,
  "map-width-exceeded": true,
  "fan-budget-refused": true,
  "fan-child-failed": true,
};

/**
 * The runtime-enumerable set of every `FrameworkError` kind. Exported so a test
 * (or a consumer building its own boundary) can compare against the taxonomy
 * itself rather than against a number someone has to remember to bump.
 */
export const FRAMEWORK_ERROR_KINDS: readonly FrameworkErrorKind[] =
  Object.keys(FRAMEWORK_ERROR_KIND_TABLE) as FrameworkErrorKind[];

const persistedFrameworkErrorKinds = z.enum(
  // The cast is to the tuple shape `z.enum` requires; the VALUES are the
  // compiler-checked table's own keys, so the enum cannot list a kind the union
  // does not have, nor miss one it does.
  FRAMEWORK_ERROR_KINDS as unknown as [FrameworkErrorKind, ...FrameworkErrorKind[]],
);

/** Parse the standalone serialized kind marker carried by FrameworkAugmentedError. */
export const isFrameworkErrorKind = (value: unknown): value is FrameworkErrorKind =>
  persistedFrameworkErrorKinds.safeParse(value).success;

const PersistedFrameworkErrorSchemaDefinition = z.discriminatedUnion("kind", [
  z.looseObject({ kind: z.literal("validation"), nodeId: PersistedNodeIdSchema, message: z.string(), path: z.string().optional() }),
  z.looseObject({ kind: z.literal("request-rejected"), nodeId: PersistedNodeIdSchema, field: PersistedNonEmptyStringSchema, message: z.string() }),
  z.looseObject({ kind: z.literal("retry-exhausted"), nodeId: PersistedNodeIdSchema, attempts: z.number(), lastError: z.string(), rootErrorKind: persistedFrameworkErrorKinds.exclude(["retry-exhausted"]) }),
  z.looseObject({ kind: z.literal("checkpoint-missing"), runId: PersistedRunIdSchema }),
  z.looseObject({ kind: z.literal("checkpoint-expired"), runId: PersistedRunIdSchema, expiredAt: z.string() }),
  z.looseObject({ kind: z.literal("checkpoint-corrupt"), runId: PersistedRunIdSchema, nodeId: PersistedNodeIdSchema.optional(), message: z.string() }),
  z.looseObject({ kind: z.literal("checkpoint-version-mismatch"), runId: PersistedRunIdSchema, expected: z.string(), actual: z.union([z.string(), z.undefined()]) }),
  z.looseObject({ kind: z.literal("checkpoint-write-failed"), runId: PersistedRunIdSchema, nodeId: PersistedNodeIdSchema, invalidRunId: z.string().optional(), invalidNodeId: z.string().optional(), message: z.string() }),
  z.looseObject({ kind: z.literal("prompt-not-found"), promptName: z.string(), reason: z.string() }),
  z.looseObject({ kind: z.literal("cache-error"), operation: z.string(), message: z.string(), failureClass: z.enum(["transient", "permanent"]).optional() }),
  z.looseObject({ kind: z.literal("node-crash"), nodeId: PersistedNodeIdSchema, message: z.string(), stack: z.string().optional(), retriability: persistedRetriabilitySchema, httpStatus: z.number().optional(), usage: persistedUsageSchema }),
  z.looseObject({ kind: z.literal("cycle-detected"), nodeIds: z.array(PersistedNodeIdSchema) }),
  z.looseObject({ kind: z.literal("aborted"), reason: z.string(), usage: persistedUsageSchema }),
  z.looseObject({ kind: z.literal("rejected"), nodeId: PersistedNodeIdSchema, reason: z.string() }),
  z.looseObject({ kind: z.literal("invalid-reroute"), targetNodeId: PersistedNodeIdSchema, message: z.string() }),
  z.looseObject({ kind: z.literal("transient"), nodeId: PersistedNodeIdSchema, message: z.string(), httpStatus: z.number().optional(), usage: persistedUsageSchema }),
  z.looseObject({ kind: z.literal("missing-default-edge"), nodeId: PersistedNodeIdSchema }),
  z.looseObject({ kind: z.literal("output-unreachable-under-routing"), outputNodeId: PersistedNodeIdSchema, missedFromNode: PersistedNodeIdSchema }),
  z.looseObject({ kind: z.literal("predicate-malformed"), nodeId: PersistedNodeIdSchema, message: z.string() }),
  z.looseObject({ kind: z.literal("duplicate-edge"), fromNodeId: PersistedNodeIdSchema, toNodeId: PersistedNodeIdSchema }),
  z.looseObject({ kind: z.literal("root-expects-input"), nodeId: PersistedNodeIdSchema, message: z.string() }),
  z.looseObject({ kind: z.literal("source-has-incoming"), nodeId: PersistedNodeIdSchema, message: z.string() }),
  z.looseObject({ kind: z.literal("invalid-dag-input-edge"), edge: z.object({ from: z.string(), to: z.string() }), message: z.string() }),
  z.looseObject({
    kind: z.literal("missing-capability"),
    missing: z.tuple(
      [z.object({ nodeId: PersistedNodeIdSchema, capability: PersistedCapabilitySchema })],
      z.object({ nodeId: PersistedNodeIdSchema, capability: PersistedCapabilitySchema }),
    ),
  }),
  z.looseObject({ kind: z.literal("llm-budget-exceeded"), runId: PersistedRunIdSchema, nodeId: PersistedNodeIdSchema, cause: persistedBreachSchema }),
  z.looseObject({ kind: z.literal("infra-unreachable"), operation: z.enum(["mint", "exchange", "federation", "downstream"]), hop: z.string(), message: z.string() }),
  z.looseObject({ kind: z.literal("policy-refusal"), scope: z.string(), agentClientId: z.string().optional() }),
  z.looseObject({ kind: z.literal("downstream-denied"), resource: z.string(), reason: z.string() }),
  z.looseObject({
    kind: z.literal("authority-unavailable"),
    scope: z.string(),
    agentClientId: z.string(),
    cause: persistedAuthorityUnavailableCauseSchema,
  }).refine(
    (e) => e.cause.kind !== "authority-changed" || e.cause.changes[0].capability === e.scope,
    { message: "an authority-changed failure's scope is its first change's capability" },
  ),
  z.looseObject({ kind: z.literal("map-width-invalid"), nodeId: PersistedNodeIdSchema, widthFrom: z.string(), found: z.string() }),
  z.looseObject({
    kind: z.literal("map-width-exceeded"),
    nodeId: PersistedNodeIdSchema,
    // Both widths are re-validated as non-negative safe integers on the way
    // back IN: these numbers are what an operator reads to decide whether to
    // raise a limit, so a corrupt record must fail the parse rather than
    // render "width NaN of max null".
    resolvedWidth: z.number().int().nonnegative(),
    maxWidth: z.number().int().positive(),
  }),
  z.looseObject({ kind: z.literal("fan-budget-refused"), nodeId: PersistedNodeIdSchema, refusal: persistedFanRefusalSchema }),
  z.looseObject({ kind: z.literal("fan-child-failed"), nodeId: PersistedNodeIdSchema, primary: persistedIndexedErrorSchema, causes: persistedFanFailureCausesSchema }),
]);

type MissingPersistedFrameworkErrorKind = Exclude<
  FrameworkErrorKind,
  z.output<typeof PersistedFrameworkErrorSchemaDefinition>["kind"]
>;
type ExhaustivePersistedFrameworkErrorSchema = [MissingPersistedFrameworkErrorKind] extends [never]
  ? z.ZodType<FrameworkError>
  : never;

type PersistedFrameworkErrorRecord = z.output<typeof PersistedFrameworkErrorSchemaDefinition>;

/**
 * Rebuild the parsed record's correlated fields through THE ONE construction
 * path that writes them, so a persisted record can never enter the process
 * as a value its writer could not have built. Each rebuild is idempotent on
 * every record this framework writes.
 *
 *   - `checkpoint-write-failed`: the wire record is four independent fields;
 *     the in-memory ADT is two correlated address arms, re-correlated by
 *     `buildCheckpointWriteFailed` (no placeholder id without `invalidRunId`,
 *     no real id carrying one).
 *   - `authority-unavailable{authority-changed}`: the scope is derived from
 *     the first change by `authorityChangedError` (the member's refine has
 *     already refused a record where they disagree).
 */
const canonicalFrameworkErrorOf = (parsed: PersistedFrameworkErrorRecord): FrameworkError => {
  if (parsed.kind === "checkpoint-write-failed") {
    return buildCheckpointWriteFailed(
      parsed.invalidRunId ?? parsed.runId,
      parsed.invalidNodeId ?? parsed.nodeId,
      parsed.message,
    );
  }
  if (parsed.kind !== "authority-unavailable") return parsed;
  const { cause } = parsed;
  return cause.kind === "authority-changed"
    ? { ...parsed, ...authorityChangedError(parsed.agentClientId, cause.changes) }
    // Type-only copy, observably identical to `parsed`: re-attaching the
    // narrowed `cause` is what lets the compiler see a non-authority-changed
    // record (narrowing `cause` alone never narrows `parsed`).
    : { ...parsed, cause };
};

/** Loose, exhaustive wire parser for persisted `FrameworkError` control-plane data. */
export const PersistedFrameworkErrorSchema: ExhaustivePersistedFrameworkErrorSchema =
  PersistedFrameworkErrorSchemaDefinition.transform(canonicalFrameworkErrorOf);

/**
 * Compare an unknown source with its canonical parser output using data
 * properties only.
 *
 * Termination and shared-subtree fidelity are carried by two maps, not one:
 *   - `inFlight` holds the pairs currently being compared. A revisit of an
 *     in-flight pair is a CYCLE; it is assumed equal while the pair's own
 *     remaining fields still decide (the standard inductive verdict for
 *     cyclic values — a real difference is always found at a field that is
 *     compared).
 *   - `settled` caches the verdict of every completed pair. A DAG-shared
 *     subtree (one source object referenced from two fields — legal for
 *     `fan-child-failed`, whose `causes.refusal` may also sit inside a
 *     nested child's own refusal) must re-answer PER VISIT: the parser
 *     materialises one fresh canonical object per path, so pinning the first
 *     canonical (the previous single-map shape) wrongly failed such values —
 *     and `isFrameworkError` would then re-wrap a typed fan error at an
 *     unknown boundary, dropping the refusal (FR-025).
 */
const isSameOwnData = (
  source: unknown,
  canonical: unknown,
  inFlight: Map<object, Map<object, boolean>> = new Map(),
  settled: WeakMap<object, Map<object, boolean>> = new WeakMap(),
): boolean => {
  if (Object.is(source, canonical)) return true;
  if (typeof source !== "object" || source === null ||
      typeof canonical !== "object" || canonical === null) return false;
  if (Array.isArray(source) !== Array.isArray(canonical)) return false;

  if (inFlight.get(source)?.get(canonical) === true) return true;
  const cached = settled.get(source)?.get(canonical);
  if (cached !== undefined) return cached;

  let flight = inFlight.get(source);
  if (flight === undefined) inFlight.set(source, (flight = new Map()));
  flight.set(canonical, true);

  const sourceDescriptors = Object.getOwnPropertyDescriptors(source) as Record<
    PropertyKey,
    PropertyDescriptor
  >;
  const canonicalDescriptors = Object.getOwnPropertyDescriptors(canonical) as Record<
    PropertyKey,
    PropertyDescriptor
  >;
  const sourceKeys = Reflect.ownKeys(sourceDescriptors);
  const canonicalKeys = new Set(Reflect.ownKeys(canonicalDescriptors));
  const same =
    sourceKeys.length === canonicalKeys.size &&
    sourceKeys.every((key) => {
      if (!canonicalKeys.has(key)) return false;
      const sourceProperty = sourceDescriptors[key];
      const canonicalProperty = canonicalDescriptors[key];
      return sourceProperty !== undefined && canonicalProperty !== undefined &&
        Object.hasOwn(sourceProperty, "value") &&
        Object.hasOwn(canonicalProperty, "value") &&
        isSameOwnData(sourceProperty.value, canonicalProperty.value, inFlight, settled);
    });

  flight.delete(canonical);
  if (flight.size === 0) inFlight.delete(source);
  let cache = settled.get(source);
  if (cache === undefined) settled.set(source, (cache = new Map()));
  cache.set(canonical, same);
  return same;
};

/**
 * Runtime type guard for `FrameworkError` at unknown exception boundaries.
 * The exhaustive wire parser validates the complete selected variant, not
 * merely its discriminant, so `{ kind: "node-crash" }` cannot acquire typed
 * retry/authorization authority without the required payload. The original
 * value must also equal the canonical parsed data: a wire migration/default or
 * correlation repair proves the parser output, not the source object narrowed
 * by this predicate. Parsing and comparison are fenced for hostile proxies.
 *
 * DELIBERATELY EXACT, and that exactness has a cost worth naming. Because
 * `persistedUsageSchema` defaults the two cache-token fields, a pre-prompt-
 * caching `usage: { tokensIn, tokensOut }` record PARSES but does not narrow —
 * the source object is missing fields the in-memory `TokenUsage` declares
 * required. Widening this predicate to admit it would be a fail-open: every
 * caller returns or rethrows the SOURCE value, so `undefined` cache-token
 * fields would reach budget accounting. A caller that needs to RECOVER such a
 * record wants the canonical value, not a narrowed source — use
 * `asFrameworkError`.
 */
export const isFrameworkError = (value: unknown): value is FrameworkError => {
  try {
    const parsed = PersistedFrameworkErrorSchema.safeParse(value);
    return parsed.success && isSameOwnData(value, parsed.data);
  } catch {
    return false;
  }
};

/**
 * Recover a complete `FrameworkError` from an unknown boundary value — parse,
 * don't validate. Returns the CANONICAL parsed value (wire defaults applied,
 * checkpoint addresses correlated), so a record written before prompt caching
 * existed is recovered with its structured `kind`/`retriability` intact and a
 * complete `TokenUsage`, rather than being dropped as unrecognizable.
 *
 * Use this wherever an error is being carried forward from an unknown value;
 * use `isFrameworkError` only to ask whether the value in hand ALREADY is one.
 * The returned object is a new canonical value, never the hostile source.
 */
export const asFrameworkError = (value: unknown): FrameworkError | undefined => {
  try {
    const parsed = PersistedFrameworkErrorSchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Extract the partial token usage carried by a failed call, if any. Only the
 * tool-use-loop error variants (`node-crash`, `transient`, `aborted`) carry
 * usage; every other kind reads as `undefined` (no attributable tokens). Lets
 * the metering shell attribute consumed tokens on the `Err` path without
 * widening every call site to know which variants carry usage (FR-001).
 */
export const usageOfError = (e: FrameworkError): PartialTokenUsage | undefined =>
  match(e)
    .with({ kind: "node-crash" }, (e) => e.usage)
    .with({ kind: "transient" }, (e) => e.usage)
    .with({ kind: "aborted" }, (e) => e.usage)
    // Every other kind carries no attributable tokens. Listed exhaustively (not
    // `.otherwise`) so adding a new `usage?`-carrying variant without extending
    // the three arms above is a COMPILE error here — it can never silently drop
    // burned tokens and regress FR-001's 100% attribution.
    .with(
      { kind: "validation" },
      // A node refuses the request from its input alone, before any LLM call
      // it would have made for it.
      { kind: "request-rejected" },
      { kind: "retry-exhausted" },
      { kind: "checkpoint-missing" },
      { kind: "checkpoint-expired" },
      { kind: "checkpoint-corrupt" },
      { kind: "checkpoint-version-mismatch" },
      { kind: "checkpoint-write-failed" },
      { kind: "prompt-not-found" },
      { kind: "cache-error" },
      { kind: "cycle-detected" },
      { kind: "rejected" },
      { kind: "invalid-reroute" },
      { kind: "missing-default-edge" },
      { kind: "output-unreachable-under-routing" },
      { kind: "predicate-malformed" },
      { kind: "duplicate-edge" },
      { kind: "root-expects-input" },
      { kind: "source-has-incoming" },
      { kind: "invalid-dag-input-edge" },
      { kind: "missing-capability" },
      { kind: "llm-budget-exceeded" },
      { kind: "infra-unreachable" },
      { kind: "policy-refusal" },
      { kind: "downstream-denied" },
      // An authority refusal is decided before the capability is acquired.
      { kind: "authority-unavailable" },
      // A map width is decided BEFORE any child runs, so neither map error can
      // have consumed a token.
      { kind: "map-width-invalid" },
      { kind: "map-width-exceeded" },
      // A fan error summarises children whose spend was already attributed
      // when each child's own calls settled. Reading usage off the nested
      // child errors here would count those tokens a second time.
      { kind: "fan-budget-refused" },
      { kind: "fan-child-failed" },
      () => undefined,
    )
    .exhaustive();

/** Whether replay may clear a failure or must fast-fail deterministically. */
export type Retriability = "retriable" | "non-retriable";

/**
 * The kinds that carry no per-instance discriminant of their own: the failure
 * is fully described by its structured context fields. `retriabilityOf` sends
 * them down the standard backoff path and `messageOf` serialises the whole
 * value. One list of context-only kinds shared by both matches, so the set is
 * written once rather than copied. Each match still lists its other kinds
 * itself (`retriabilityOf` puts `transient` beside it) and stays
 * `.exhaustive()`; that, not this list, is what stops a kind going
 * unclassified. Being a `P.union`, every member stays visible to that check.
 */
const CONTEXT_ONLY_KINDS = P.union(
  { kind: "retry-exhausted" },
  { kind: "checkpoint-missing" },
  { kind: "checkpoint-expired" },
  { kind: "checkpoint-corrupt" },
  { kind: "checkpoint-version-mismatch" },
  { kind: "prompt-not-found" },
  { kind: "cache-error" },
  { kind: "cycle-detected" },
  { kind: "rejected" },
  { kind: "invalid-reroute" },
  { kind: "missing-default-edge" },
  { kind: "output-unreachable-under-routing" },
  { kind: "duplicate-edge" },
  { kind: "root-expects-input" },
  { kind: "source-has-incoming" },
  { kind: "invalid-dag-input-edge" },
  { kind: "infra-unreachable" },
);

/**
 * The single total classification used by the DAG retry machinery. Adding a
 * FrameworkError kind without classifying it is a compile error, so a new kind
 * can never silently default to the unsafe retriable direction.
 *
 * `non-retriable` means replay cannot clear the failure; `handleNodeFailed`
 * fast-fails it and preserves retry budget for genuinely transient failures.
 */
export const retriabilityOf = (e: FrameworkError): Retriability =>
  match(e)
    // `node-crash` carries its own explicit retriability discriminant.
    .with({ kind: "node-crash" }, (c) => c.retriability)
    // Deterministic failures — re-execution reproduces them, so fast-fail.
    .with(
      { kind: "predicate-malformed" },
      { kind: "validation" },
      // The same request gets the same answer: a refusal of the caller's
      // request is never cleared by replaying it.
      { kind: "request-rejected" },
      { kind: "checkpoint-write-failed" },
      { kind: "aborted" },
      { kind: "policy-refusal" },
      { kind: "downstream-denied" },
      // A settled authority answer or configuration state (AD-8): replay
      // re-derives it. Transient identity failures are `infra-unreachable`.
      { kind: "authority-unavailable" },
      { kind: "llm-budget-exceeded" },
      { kind: "missing-capability" },
      // `cache-error` carries an explicit discriminant where the operation
      // vocabulary mixes deterministic and environment failures: a
      // `"permanent"` class is a deterministic failure like the kinds above
      // (capacity, FR-015, losslessness — re-running reproduces it).
      { kind: "cache-error", failureClass: "permanent" },
      // Both map-width refusals are functions of the SAME upstream output the
      // retry would re-read, so a retry reproduces them exactly. Labelling them
      // retriable would burn the node's whole budget re-deriving one verdict.
      { kind: "map-width-invalid" },
      { kind: "map-width-exceeded" },
      // A projection refusal is a function of the run's ceilings and the
      // observed per-child spend; re-running the node against the same ceiling
      // projects the same verdict, so the root retry must never loop it.
      { kind: "fan-budget-refused" },
      () => "non-retriable" as const,
    )
    // The fan failed because its lowest-index child did: replay can clear the
    // fan exactly when it can clear that child.
    .with({ kind: "fan-child-failed" }, (e) => retriabilityOf(e.primary.error))
    // Everything else goes through the standard backoff path. The graph-
    // structural kinds (cycle-detected, duplicate-edge, root-expects-input, …)
    // are emitted at validation time and never reach the retry machinery, so
    // their `"retriable"` label is nominal — it faithfully preserves the
    // historical fall-through default rather than asserting they would retry.
    .with(
      { kind: "transient" },
      CONTEXT_ONLY_KINDS,
      () => "retriable" as const,
    )
    .exhaustive();

/**
 * The human-readable summary threaded into `retry-exhausted.lastError`.
 * `node-crash`/`transient` carry a purpose-written `message` that IS the whole
 * human story (their other fields — `node-crash`'s `nodeId`/`retriability`/
 * `httpStatus`/`usage`/`stack` and `transient`'s `httpStatus`/`usage` — are
 * structured discriminants for programmatic branching, not part of the
 * human failure story), so it is returned bare.
 * Every other kind is JSON-stringified: several DO carry a `message`/`reason`,
 * but alongside equally-load-bearing context (`checkpoint-corrupt` has `runId`,
 * `downstream-denied` has `resource`, …), so serialising the whole value loses
 * nothing — `formatFrameworkError` is the pretty single-line renderer where a
 * human-facing summary is wanted. Exhaustive (ts-pattern `.exhaustive()`) so a
 * new kind is a compile error here rather than silently inheriting the
 * JSON-stringify arm, and so this stays the single source of truth for the
 * retry-policy call sites (which would otherwise re-list the carrier set and drift).
 *
 * The runtime input is intentionally `unknown`: JavaScript callers and caught
 * failures can bypass the static union. Hostile/cyclic values fall through to
 * the independently guarded total formatter instead of throwing a second
 * error while the first is being summarized.
 */
export const messageOf = (e: unknown): string => {
  try {
    return match(e as FrameworkError)
      .with({ kind: "node-crash" }, { kind: "transient" }, (c) => c.message)
      // Every other kind: serialise the whole value so no context field is lost.
      // Enumerated (not `.otherwise()`) so `.exhaustive()` turns a new kind into a
      // compile error here rather than silently folding it into JSON-stringify.
      .with(
        { kind: "predicate-malformed" },
        { kind: "map-width-invalid" },
        { kind: "map-width-exceeded" },
        { kind: "fan-budget-refused" },
        { kind: "fan-child-failed" },
        { kind: "validation" },
        { kind: "request-rejected" },
        { kind: "checkpoint-write-failed" },
        { kind: "aborted" },
        { kind: "policy-refusal" },
        { kind: "downstream-denied" },
        { kind: "authority-unavailable" },
        { kind: "llm-budget-exceeded" },
        { kind: "missing-capability" },
        CONTEXT_ONLY_KINDS,
        (rest) => JSON.stringify(rest),
      )
      .exhaustive();
  } catch {
    // Exhaustive matching and JSON serialization are only total for values
    // that truly satisfy FrameworkError. Runtime callers may still hand us a
    // cyclic object or hostile Proxy; diagnostics must never throw while
    // formatting the original failure.
    return safeErrorMessage(e);
  }
};

/**
 * Human-readable single-line summary of a FrameworkError. Exhaustive —
 * adding a new `kind` without a case here is a compile error via
 * ts-pattern's `.exhaustive()`.
 */
export const formatFrameworkError = (e: FrameworkError): string =>
  match(e)
    .with({ kind: "validation" }, (e) => `${e.message} (node '${e.nodeId}')`)
    .with({ kind: "request-rejected" }, (e) => `node '${e.nodeId}' rejected the request (field '${e.field}'): ${e.message}`)
    .with({ kind: "missing-default-edge" }, (e) => `node '${e.nodeId}' has conditional out-edges but no default edge`)
    .with({ kind: "output-unreachable-under-routing" }, (e) => `outputNodeId '${e.outputNodeId}' is not reachable along unconditional + default edges (frontier at '${e.missedFromNode}')`)
    .with({ kind: "duplicate-edge" }, (e) => `duplicate edge '${e.fromNodeId}' -> '${e.toNodeId}'`)
    .with({ kind: "root-expects-input" }, (e) => `${e.message} (node '${e.nodeId}')`)
    .with({ kind: "source-has-incoming" }, (e) => `${e.message} (node '${e.nodeId}')`)
    .with({ kind: "invalid-dag-input-edge" }, (e) => `${e.message} ('${e.edge.from}' -> '${e.edge.to}')`)
    .with({ kind: "predicate-malformed" }, (e) => `${e.message} (node '${e.nodeId}')`)
    .with({ kind: "cycle-detected" }, (e) => `cycle detected: ${e.nodeIds.join(" -> ")}`)
    .with({ kind: "retry-exhausted" }, (e) => `node '${e.nodeId}' exhausted ${e.attempts} retries (root: ${e.rootErrorKind}): ${e.lastError}`)
    .with({ kind: "node-crash" }, (e) => `node '${e.nodeId}' crashed (${e.retriability}): ${e.message}`)
    .with({ kind: "aborted" }, (e) => `run aborted: ${e.reason}`)
    .with({ kind: "rejected" }, (e) => `node '${e.nodeId}' rejected: ${e.reason}`)
    .with({ kind: "transient" }, (e) => `node '${e.nodeId}' transient failure: ${e.message}`)
    .with({ kind: "prompt-not-found" }, (e) => `prompt '${e.promptName}' not found: ${e.reason}`)
    .with({ kind: "cache-error" }, (e) => `cache ${e.operation} failed: ${e.message}`)
    .with({ kind: "invalid-reroute" }, (e) => `invalid reroute to '${e.targetNodeId}': ${e.message}`)
    .with({ kind: "checkpoint-missing" }, (e) => `checkpoint missing for run '${e.runId}'`)
    .with({ kind: "checkpoint-expired" }, (e) => `checkpoint for run '${e.runId}' expired at ${e.expiredAt}`)
    .with({ kind: "checkpoint-corrupt" }, (e) => `checkpoint corrupt for run '${e.runId}'${e.nodeId ? ` (node '${e.nodeId}')` : ""}: ${e.message}`)
    .with({ kind: "checkpoint-version-mismatch" }, (e) => `checkpoint version mismatch for run '${e.runId}': expected '${e.expected}', got '${e.actual ?? "undefined"}'`)
    .with({ kind: "checkpoint-write-failed" }, (e) => {
      // Additive invalid-id fields preserve the rejected RAW bytes for
      // structured consumers, but the rendered message must stay bounded: a
      // hostile multi-KB id must not flood the log line (the same module
      // truncates hostile diagnostics everywhere else via safeDiagnosticRender).
      const run = e.invalidRunId === undefined ? e.runId : safeDiagnosticRender(e.invalidRunId);
      const node = e.invalidNodeId === undefined ? e.nodeId : safeDiagnosticRender(e.invalidNodeId);
      return `checkpoint write failed for run '${run}' node '${node}': ${e.message}`;
    })
    .with({ kind: "map-width-invalid" }, (e) => `map node '${e.nodeId}': widthFrom '${e.widthFrom}' did not resolve to an array (found ${e.found})`)
    // Both numbers in the line, in the order an operator reads them: what came
    // back, then what was allowed. The structured fields carry the same pair.
    .with({ kind: "map-width-exceeded" }, (e) => `map node '${e.nodeId}': resolved width ${e.resolvedWidth} exceeds declared maxWidth ${e.maxWidth}`)
    .with({ kind: "missing-capability" }, (e) => `missing capabilities: ${e.missing.map(m => `${m.capability} (node '${m.nodeId}')`).join(", ")}`)
    .with({ kind: "llm-budget-exceeded" }, (e) => `llm budget exceeded for run '${e.runId}' (node '${e.nodeId}'): ${formatBreach(e.cause)}`)
    .with({ kind: "infra-unreachable" }, (e) => `capability provider unreachable during '${e.operation}' (hop '${e.hop}'): ${e.message}`)
    .with({ kind: "policy-refusal" }, (e) =>
      e.agentClientId !== undefined
        ? `policy refusal: scope '${e.scope}' not assigned to agent client '${e.agentClientId}'`
        : `policy refusal: scope '${e.scope}' not recognised (agent client unknown)`)
    .with({ kind: "downstream-denied" }, (e) => `downstream denied resource '${e.resource}': ${e.reason}`)
    .with({ kind: "authority-unavailable" }, (e) =>
      `authority unavailable for scope '${e.scope}' (agent client '${e.agentClientId}'): ${formatAuthorityUnavailableCause(e.cause)}`)
    .with({ kind: "fan-budget-refused" }, (e) => `map node '${e.nodeId}' ${formatFanRefusal(e.refusal)}`)
    .with({ kind: "fan-child-failed" }, (e) => {
      const head = `map node '${e.nodeId}': child ${e.primary.index} failed: ${formatFrameworkError(e.primary.error)}`;
      return match(e.causes)
        .with({ kind: "secondaries" }, (c) => `${head}; ${formatSecondaries(c.secondary)}`)
        .with({ kind: "refusal" }, (c) => `${head}; also ${formatFanRefusal(c.refusal)}`)
        .with({ kind: "secondaries-and-refusal" }, (c) =>
          `${head}; ${formatSecondaries(c.secondary)}; also ${formatFanRefusal(c.refusal)}`)
        .exhaustive();
    })
    .exhaustive();

/** The cause's declared fields only, so nothing riding on the value is rendered (INV-3). */
const formatAuthorityUnavailableCause = (cause: AuthorityUnavailableCause): string =>
  match(cause)
    .with({ kind: "federation-grant-missing" }, (c) => `the realm assertion lacks federation grants [${c.grants.join(", ")}]`)
    .with({ kind: "authority-unconfigured" }, (c) => `the authority is not configured (missing [${c.missing.join(", ")}])`)
    .with({ kind: "federation-rejected" }, (c) =>
      `the identity provider rejected the federation (${c.reason}${"aadsts" in c ? `, AADSTS${c.aadsts}` : ""})`)
    .with({ kind: "reauthorization-required" }, (c) => `the initiator must re-authorize the delegation (${c.reason})`)
    .with({ kind: "capability-not-admitted" }, () => "the capability was not admitted to this run's authority")
    .with({ kind: "authority-changed" }, (c) =>
      `the host's authority changed since admission: ${c.changes.map((x) => `${x.capability} (${x.change})`).join(", ")}`)
    .exhaustive();

/** A figure in the unit of the ceiling axis it is measured on. */
const formatAxisAmount = (axis: CeilingKind, amount: number): string =>
  match(axis)
    // Micro-USD rendered as dollars, for human-facing text only. Plain
    // division, not `microsToUsd`: an estimate is a number, not a `MicroUsd`,
    // and a formatter must never throw while describing a failure.
    .with("usd", () => `$${(amount / 1_000_000).toFixed(6)}`)
    .with("tokens", () => `${amount} tokens`)
    .with("calls", () => `${amount} calls`)
    .exhaustive();

/**
 * The FR-014 refusal story on one line: which ceiling, what the projection
 * used, how far the fan got, at what concurrency, whether the figures are a
 * lower bound, and what the operator must do to continue.
 */
const formatFanRefusal = (r: FanRefusal): string =>
  `refused by budget projection on the ${r.axis} axis: ` +
  `${r.remaining} remaining children at ${formatAxisAmount(r.axis, r.perChildEstimate)} per child ` +
  `(estimator ${r.estimatorApplied}) would exceed the ${formatAxisAmount(r.ceiling.kind, r.ceiling.limit)} ceiling ` +
  `(completed ${r.completed}, remaining ${r.remaining}, effective concurrency ${r.effectiveConcurrency})` +
  (r.lowerBound ? "; the estimate is a lower bound — true spend may be higher" : "") +
  `. Hint: ${r.hint}`;

const formatSecondaries = (secondary: readonly IndexedError<FrameworkError>[]): string =>
  `${secondary.length} further child failure${secondary.length === 1 ? "" : "s"} ` +
  `(${secondary.map((s) => `child ${s.index}: ${s.error.kind}`).join(", ")})`;

/**
 * Error subclass thrown by `runDagAsWorkerJob` so queue adapters (BullMQ)
 * can access the structured framework error after serialization round-trips.
 *
 * Queue workers catch this and see typed fields (`frameworkErrorKind`,
 * `frameworkErrorJson`) instead of parsing the message string. The original
 * `FrameworkError` is also available via `Error.cause`.
 */
export class FrameworkAugmentedError extends Error {
  readonly frameworkErrorKind: FrameworkError["kind"];
  readonly frameworkErrorJson: string;

  constructor(message: string, error: FrameworkError) {
    super(message, { cause: error });
    this.name = "FrameworkAugmentedError";
    this.frameworkErrorKind = error.kind;
    this.frameworkErrorJson = JSON.stringify(error);
  }
}


/**
 * Normalize an arbitrary caught value into a `FrameworkError` attributed to a
 * node.
 *
 * ONE encoding of the "a node threw / returned a non-FrameworkError" rule, used
 * by every site that converts a raw failure into the modeled node outcome
 * (`run-node`'s throw and non-Result-error paths, `wave-execution`'s outer
 * catch). Two decisions in here are easy to get subtly wrong in a copy:
 *
 *   - An ALREADY-typed `FrameworkError` passes through UNCHANGED. Re-wrapping it
 *     would bury a precise `policy-refusal` or `infra-unreachable` — and its
 *     retriability — under a generic node-crash.
 *   - An untyped value becomes `non-retriable`. A throw we cannot classify is
 *     assumed deterministic: replaying it would re-run the node's side effects
 *     for a failure that will simply happen again.
 *
 * `safeErrorMessage` renders the value, so a hostile thrown object cannot throw
 * again while being described.
 *
 * The passthrough rule is also the FR-025 stake for the fan kinds: a typed
 * `fan-budget-refused`/`fan-child-failed` reaching this boundary (e.g. a node
 * body that returns a pre-assembled fan error as its `Err`) must survive
 * UNCHANGED — re-wrapping it as a `node-crash` is precisely the refusal-data
 * drop FR-025 forbids. `isFrameworkError` is the exactness gate that makes the
 * passthrough safe: only a value that IS a well-formed typed error narrows.
 */
export const asNodeFrameworkError = (caught: unknown, nodeId: NodeId): FrameworkError =>
  isFrameworkError(caught)
    ? caught
    : {
        kind: "node-crash",
        nodeId,
        retriability: "non-retriable",
        message: safeErrorMessage(caught),
      };

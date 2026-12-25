// Discriminated union of all framework errors, and its persisted wire parser.
//
// The fan kinds (AD-6 / INV-2) are built only through `frameworkError.fanBudgetRefused`
// / `.fanChildFailed` in `error-factories.ts` (lint rule
// `.claude/linter/rules/inv-2-fan-errors-via-factory.json`).
// The persisted fan layer re-establishes each field's own domain but checks nothing
// beyond the in-memory type: anything stricter would re-tag a settled refusal as a
// generic `node-crash`, dropping the FR-014 record FR-025 forbids dropping.

import { type BehaviourChange, BehaviourChangeSchema } from "./behaviour-change.js";
import { match, P } from "ts-pattern";
import { z } from "zod";
import { tryRunId } from "./ids.js";
import { PersistedNodeIdSchema, persistedBrandedId } from "./persisted-id.js";
import { buildCheckpointWriteFailed } from "./checkpoint-address.js";
import type { CheckpointWriteFailedError } from "./checkpoint-address.js";
import type { RunId, NodeId } from "./ids.js";
// Type-only cycle with `node.ts`; erased at compile time.
import type { Capability } from "./node.js";
import type { Breach, CeilingKind } from "./budget.js";
import { formatBreach } from "./budget.js";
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
import { claimsChallengeSchema, claimsField } from "./claims-challenge.js";
import type { ClaimsChallenge } from "./claims-challenge.js";

/** A single unsatisfied capability declaration: which node required which capability. */
export type MissingCapability = {
  readonly nodeId: NodeId;
  readonly capability: Capability;
};

/** Every reason a `federation-rejected` cause can carry; the cause's reason type is read off this list. */
export const FEDERATION_REJECTION_REASONS = ["issuer", "subject", "audience", "unknown"] as const;

/** The custody reasons of `reauthorization-required`, beside Entra's `refused` (which alone may carry claims). */
export const CUSTODY_REAUTHORIZATION_REASONS = ["custody-expired", "custody-absent", "custody-unopenable"] as const;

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
 * A federation rejection, with Entra's AADSTS code or with no `aadsts` key at
 * all — never an own `aadsts: undefined`, which `isFrameworkError`'s exact
 * own-data comparison would refuse. A consumer may compile without
 * exactOptionalPropertyTypes, where no literal type can forbid that, so the
 * cause is branded and minted only by `federationRejectedCause`.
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
 *     assertion's issuer, subject or audience. It may carry the AADSTS code,
 *     the operator's to read. Build it with `federationRejectedCause`.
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
 * Every reason a `reauthorization-required` cause can carry. Checked against
 * the cause union both ways at compile time: `satisfies` refuses an entry that
 * is not a reason, the pin below refuses a reason the list lacks.
 */
export const REAUTHORIZATION_REASONS = ["refused", ...CUSTODY_REAUTHORIZATION_REASONS] as const satisfies readonly ReauthorizationRequiredReason[];

const reauthorizationReasonsListed: [Exclude<ReauthorizationRequiredReason, (typeof REAUTHORIZATION_REASONS)[number]>] extends [never]
  ? true
  : never = true;
void reauthorizationReasonsListed;

/** The scope of an `authority-changed` failure: its first change's capability, minted only by `authorityChangedError`. */
type AuthorityChangedScope = string & { readonly __brand: "AuthorityChangedScope" };

type AuthorityUnavailableFields = {
  readonly kind: "authority-unavailable";
  readonly agentClientId: string;
};

/**
 * The agent client `agentClientId` cannot act with authority for `scope`, for
 * `cause` (AD-8, FR-015). Non-retriable: replay re-derives the same answer.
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
 * Cause `C` as a caller may read it: without Entra's AADSTS code (the
 * operator's), every other field as it is. Derived by omission, so a field
 * added to a cause reaches the caller unless omitted here. Branded so only
 * `callerSafeAuthorityUnavailable` mints it.
 */
type CallerSafe<C> = WithoutAadsts<C> & { readonly [__callerSafeBrand]: void };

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
 * The one builder of a caller-safe failure: every cause goes through
 * `omitAadsts` whatever its kind, so a code smuggled onto a cause that never
 * carries one is dropped too. Idempotent. Operator surfaces (persisted
 * failure, logs, audit) keep the code.
 */
export const callerSafeAuthorityUnavailable = (e: AuthorityUnavailableError): CallerSafeAuthorityUnavailable =>
  ({ ...e, cause: omitAadsts(e.cause) }) as CallerSafeAuthorityUnavailable;

/** The one construction of an `authority-changed` failure: `scope` is derived from the first change. */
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
 * Tokens consumed by a call that ultimately failed (`node-crash`, `transient`,
 * `aborted`), so the `Err` path can be metered unconditionally (FR-001).
 * An alias, not a brand: partiality is the optionality of each `usage` field.
 */
export type PartialTokenUsage = TokenUsage;

export type {
  CheckpointPlaceholderNodeId,
  CheckpointPlaceholderRunId,
  CheckpointWriteFailedError,
  CheckpointWriteNodeAddress,
  CheckpointWriteRunAddress,
} from "./checkpoint-address.js";

export type FrameworkError =
  /**
   * A fault in the DAG's own data flow (a schema mismatch between nodes, a
   * refused capability merge): server-side, never the caller's. For a request
   * the DAG refuses on purpose, use `request-rejected`.
   */
  | { readonly kind: "validation"; readonly nodeId: NodeId; readonly message: string; readonly path?: string | undefined }
  | {
      /**
       * The caller's request passed the DAG's `inputSchema` but the DAG's own
       * logic refuses it. Build it with `frameworkError.requestRejected`.
       * `message` is caller-facing, so it must carry no internal state (node
       * names, upstream responses, internal ids, stack detail).
       * Non-retriable: the same request gets the same answer.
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
      /** Human-readable summary of the final failure (`messageOf`). Match on `rootErrorKind` instead. */
      readonly lastError: string;
      /** Discriminant of the underlying error that exhausted the budget. */
      readonly rootErrorKind: Exclude<FrameworkError["kind"], "retry-exhausted">;
    }
  | { readonly kind: "checkpoint-missing"; readonly runId: RunId }
  | {
      readonly kind: "checkpoint-expired";
      readonly runId: RunId;
      /** ISO 8601 UTC timestamp, a string so the error round-trips through JSON. */
      readonly expiredAt: string;
    }
  | { readonly kind: "checkpoint-corrupt"; readonly runId: RunId; readonly nodeId?: NodeId | undefined; readonly message: string }
  | {
      readonly kind: "checkpoint-version-mismatch";
      readonly runId: RunId;
      readonly expected: string;
      readonly actual: string | undefined;
      /** The nodes and fields whose change refuses the resume, when the checkpoint carries a behaviour manifest. */
      readonly changes?: readonly [BehaviourChange, ...BehaviourChange[]] | undefined;
    }
  | CheckpointWriteFailedError
  | { readonly kind: "prompt-not-found"; readonly promptName: string; readonly reason: string }
  | {
      readonly kind: "cache-error";
      readonly operation: string;
      readonly message: string;
      /**
       * `"permanent"` marks a deterministic failure re-running cannot clear
       * (journal capacity, FR-015 dedup-key violations, non-lossless values,
       * malformed filename inputs), so `retriabilityOf` fast-fails it.
       * `"transient"`/absent: environment failures (fs/lock) replay may clear.
       */
      readonly failureClass?: "transient" | "permanent" | undefined;
    }
  | {
      readonly kind: "node-crash";
      readonly nodeId: NodeId;
      readonly message: string;
      readonly stack?: string | undefined;
      /** `"non-retriable"` fast-fails without consuming the retry budget; use it for deterministic failures. */
      readonly retriability: Retriability;
      /** HTTP status when the crash originated from an HTTP response; absent otherwise. */
      readonly httpStatus?: number | undefined;
      /** Tokens the failed call already consumed (FR-001); absent when none were. */
      readonly usage?: PartialTokenUsage | undefined;
    }
  | { readonly kind: "cycle-detected"; readonly nodeIds: readonly NodeId[] }
  | {
      readonly kind: "aborted";
      readonly reason: string;
      readonly usage?: PartialTokenUsage | undefined;
    }
  | { readonly kind: "rejected"; readonly nodeId: NodeId; readonly reason: string }
  | { readonly kind: "invalid-reroute"; readonly targetNodeId: NodeId; readonly message: string }
  | {
      readonly kind: "transient";
      readonly nodeId: NodeId;
      readonly message: string;
      readonly httpStatus?: number | undefined;
      readonly usage?: PartialTokenUsage | undefined;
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
       * A node has zero incoming edges but is not a source node. No node
       * implicitly receives the DAG input: a root is a source
       * (`createSourceNode`), and any other consumer of the request needs an
       * explicit `DAG_INPUT` edge.
       */
      readonly kind: "root-expects-input";
      readonly nodeId: NodeId;
      readonly message: string;
    }
  | {
      /** A node marked `isSource` has an incoming edge (including `DAG_INPUT`); a source consumes no input. */
      readonly kind: "source-has-incoming";
      readonly nodeId: NodeId;
      readonly message: string;
    }
  | {
      /**
       * A `DAG_INPUT` edge is malformed: `$input` as a `to` target, or with
       * conditional/default routing. The endpoints are raw strings because one
       * end is `$input`, not a brandable node id.
       */
      readonly kind: "invalid-dag-input-edge";
      readonly edge: { readonly from: string; readonly to: string };
      readonly message: string;
    }
  | {
      /**
       * Emitted at run start when nodes declare capabilities the wired
       * NodeContext does not supply; the run aborts before any `node.run`.
       * `missing` lists every gap so all can be fixed in one pass.
       */
      readonly kind: "missing-capability";
      readonly missing: readonly [MissingCapability, ...MissingCapability[]];
    }
  | {
      /**
       * Emitted by the host's metered LLM decorator (FR-103) when a per-run
       * budget is reached. Admission runs before the call, so at most one call
       * passes a reached ceiling (FR-104); the first parallel burst may
       * overshoot by its call count while the reservation estimate is unlearned.
       * `cause` names the ceiling, the figure, and whether settled spend or the
       * projection drove the refusal.
       */
      readonly kind: "llm-budget-exceeded";
      readonly runId: RunId;
      readonly nodeId: NodeId;
      readonly cause: Breach;
    }
  | {
      /**
       * The capability broker never got an answer from the identity provider or
       * token endpoint: a transient infrastructure failure, retriable. Distinct
       * from `downstream-denied` (FR-502), a settled "no" that must not be
       * retried.
       *
       * `operation` is the provider-agnostic role of the failed hop (ADR-0054;
       * ADR-0059 amendment 2026-06-12): `mint` (fresh local token), `exchange`
       * (local token for another), `federation` (into an external IdP),
       * `downstream` (the final resource request). `hop` is the host's own hop
       * name. (FR-501)
       */
      readonly kind: "infra-unreachable";
      readonly operation: "mint" | "exchange" | "federation" | "downstream";
      readonly hop: string;
      readonly message: string;
    }
  | {
      /**
       * A required scope is not assigned to the agent's client: refused
       * fail-closed by the broker's local policy check before any network call
       * (FR-501), so never transient and never retried.
       *
       * `agentClientId` is present when the broker found the scope unassigned
       * for a known client, absent for a parse-time refusal with no client
       * known (no production producer emits that today).
       */
      readonly kind: "policy-refusal";
      readonly scope: string;
      readonly agentClientId?: string | undefined;
    }
  | {
      /**
       * A downstream identity decision rejected the invocation (FIC mismatch,
       * WIF rejection, resource-scoping denial), collapsed into one settled
       * "no": fail-closed, no retry (FR-502).
       *
       * `reason` is caller-facing: a host answers this kind at 403 with its
       * formatted line verbatim, so it carries no upstream or internal text
       * (provider message, tenant, mailbox, policy, stack) — only e.g. the
       * status and a bounded upstream code. The provider's words go to the
       * operator log (ADR-0059 amendment 2026-12-07, ADR-0112).
       */
      readonly kind: "downstream-denied";
      readonly resource: string;
      readonly reason: string;
    }
  | AuthorityUnavailableError
  | {
      /**
       * A `map` node's `widthFrom` did not resolve to an array (FR-F1-005).
       * `found` is a bounded rendering, never the value: the upstream output
       * is caller data and this error is persisted.
       */
      readonly kind: "map-width-invalid";
      readonly nodeId: NodeId;
      readonly widthFrom: string;
      readonly found: string;
    }
  | {
      /**
       * A `map` node's resolved width exceeded its declared `maxWidth`
       * (FR-F1-003). Never truncated: a truncated fan is a plausible, wrong,
       * cheaper answer.
       */
      readonly kind: "map-width-exceeded";
      readonly nodeId: NodeId;
      readonly resolvedWidth: number;
      readonly maxWidth: number;
    }
  | {
      /**
       * A fan stopped admitting children because the remaining children's
       * projected spend would cross a run ceiling, and no child failed
       * (FR-014, FR-015). Non-retriable: replay projects the same verdict.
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
       * loses nothing. A lone failure with no refusal is returned bare instead
       * (FR-004). Retriability follows the primary.
       */
      readonly kind: "fan-child-failed";
      readonly nodeId: NodeId;
      readonly primary: IndexedError<FrameworkError>;
      readonly causes: FanFailureCauses<FrameworkError>;
    };

/** Discriminant union of all error kinds — use for consumer-side exhaustive switches. */
export type FrameworkErrorKind = FrameworkError["kind"];

// The framework owns the wire parser for its error ADT; persistence adapters
// compose it into their own records instead of duplicating every variant.
const PersistedRunIdSchema = persistedBrandedId(tryRunId);
// A usage record written before prompt caching carries only the two token
// counts; the cache figures default to zero on the wire schema only, so the
// in-memory type keeps all four fields required (NFR-PC-001).
const persistedUsageSchema = z
  .object({
    tokensIn: z.number(),
    tokensOut: z.number(),
    cacheWriteTokens: z.number().optional().default(0),
    cacheReadTokens: z.number().optional().default(0),
  })
  .optional();
const persistedRetriabilitySchema = z.enum(["retriable", "non-retriable"]);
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
// A count axis (tokens, calls): `observed >= limit` is false forever against
// NaN/Infinity, so a poisoned limit could never refuse again.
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
const PersistedNonEmptyStringSchema: z.ZodType<NonEmptyString> = z.string().transform((value, context) => {
  const parsed = asNonEmptyString(value);
  if (parsed !== undefined) return parsed;
  context.addIssue({ code: "custom", message: "value must contain at least one non-whitespace character" });
  return z.NEVER;
});
/** `string | undefined`, whose key plain JSON leaves out when it is `undefined`. */
const PersistedMaybeStringSchema = z.string().optional().transform((value): string | undefined => value);
const PersistedMapIndexSchema: z.ZodType<MapIndex> = z.number().transform((value, context) => {
  const index = asMapIndex(value);
  if (index !== undefined) return index;
  context.addIssue({ code: "custom", message: "value is not a valid map index" });
  return z.NEVER;
});
// A fan refusal on the wire: each field's domain and the axis↔ceiling
// correlation, nothing beyond the in-memory type (see the header).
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
// The annotation breaks the recursive type reference; `z.lazy` defers the
// value reference until `PersistedFrameworkErrorSchema` exists.
const persistedNestedFrameworkError: z.ZodType<FrameworkError> = z.lazy(() => PersistedFrameworkErrorSchema);
const persistedIndexedErrorSchema = z.object({ index: PersistedMapIndexSchema, error: persistedNestedFrameworkError });
const persistedSecondariesSchema = z.tuple([persistedIndexedErrorSchema], persistedIndexedErrorSchema);
const persistedFanFailureCausesSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("secondaries"), secondary: persistedSecondariesSchema }),
  z.object({ kind: z.literal("refusal"), refusal: persistedFanRefusalSchema }),
  z.object({ kind: z.literal("secondaries-and-refusal"), secondary: persistedSecondariesSchema, refusal: persistedFanRefusalSchema }),
]);
// Cause objects strip unknown keys, so a field smuggled onto a cause (a
// credential, say) never survives recovery.
const persistedAuthorityChangeSchema = z.object({
  capability: z.string(),
  change: z.enum(AUTHORITY_CHANGE_KINDS),
});
const persistedNamesSchema = z.tuple([z.string()], z.string());
const persistedReauthorizationRequiredSchema = z.discriminatedUnion("reason", [
  // Rebuilt through `claimsField`: a cause without a challenge is recovered without a `claims` key.
  z
    .object({ kind: z.literal("reauthorization-required"), reason: z.literal("refused"), claims: claimsChallengeSchema.optional() })
    .transform(({ kind, reason, claims }) => ({ kind, reason, ...claimsField(claims) })),
  z.object({ kind: z.literal("reauthorization-required"), reason: z.enum(CUSTODY_REAUTHORIZATION_REASONS) }),
]);
const persistedAuthorityUnavailableCauseSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("federation-grant-missing"), grants: persistedNamesSchema }),
  z.object({ kind: z.literal("authority-unconfigured"), missing: persistedNamesSchema }),
  // Rebuilt through its one builder: a cause without a code is recovered without an `aadsts` key.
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
 * Every `FrameworkError` discriminant, kept in lockstep with the union by the
 * compiler; the persisted kind enum is derived from it.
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

/** The runtime-enumerable set of every `FrameworkError` kind. */
export const FRAMEWORK_ERROR_KINDS: readonly FrameworkErrorKind[] =
  Object.keys(FRAMEWORK_ERROR_KIND_TABLE) as FrameworkErrorKind[];

const persistedFrameworkErrorKinds = z.enum(
  // Tuple-shape cast only; the values are the compiler-checked table's keys.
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
  z.looseObject({ kind: z.literal("checkpoint-version-mismatch"), runId: PersistedRunIdSchema, expected: z.string(), actual: PersistedMaybeStringSchema, changes: z.tuple([BehaviourChangeSchema], BehaviourChangeSchema).optional() }),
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
 * Rebuild the parsed record's correlated fields through the one construction
 * path that writes them (`buildCheckpointWriteFailed`, `authorityChangedError`),
 * so a persisted record never enters the process as a value its writer could
 * not have built. Idempotent on every record this framework writes.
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
    // Re-attaching the narrowed `cause` narrows the record for the compiler.
    : { ...parsed, cause };
};

/** Loose, exhaustive wire parser for persisted `FrameworkError` control-plane data. */
export const PersistedFrameworkErrorSchema: ExhaustivePersistedFrameworkErrorSchema =
  PersistedFrameworkErrorSchemaDefinition.transform(canonicalFrameworkErrorOf);

/**
 * Compare an unknown source with its canonical parser output using data
 * properties only.
 *
 *   - `inFlight` holds the pairs being compared; revisiting one is a cycle,
 *     assumed equal while the pair's remaining fields still decide.
 *   - `settled` caches each completed pair's verdict. Keyed by pair, not by
 *     source, because a shared source subtree (legal in `fan-child-failed`)
 *     parses to a fresh canonical object per path (FR-025).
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
 * The whole variant is parsed, not just its discriminant, and the source must
 * equal the canonical parse exactly: a wire default or correlation repair
 * proves the parser output, not the source being narrowed. So a pre-prompt-
 * caching usage record parses but does not narrow (its cache fields would
 * reach budget accounting as `undefined`); recover it with `asFrameworkError`.
 * Fenced for hostile proxies.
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
 * Recover a complete `FrameworkError` from an unknown boundary value: the
 * canonical parsed value (wire defaults applied, addresses correlated), never
 * the source. Use `isFrameworkError` only to ask whether a value already is one.
 */
export const asFrameworkError = (value: unknown): FrameworkError | undefined => {
  try {
    const parsed = PersistedFrameworkErrorSchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
};

/** The partial token usage a failed call carries, if any (FR-001). */
export const usageOfError = (e: FrameworkError): PartialTokenUsage | undefined =>
  match(e)
    .with({ kind: "node-crash" }, (e) => e.usage)
    .with({ kind: "transient" }, (e) => e.usage)
    .with({ kind: "aborted" }, (e) => e.usage)
    // Listed exhaustively so a new `usage?`-carrying variant is a compile error here.
    .with(
      { kind: "validation" },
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
      { kind: "authority-unavailable" },
      { kind: "map-width-invalid" },
      { kind: "map-width-exceeded" },
      // Each child's spend was attributed when its own calls settled; reading
      // the nested errors' usage would count it twice.
      { kind: "fan-budget-refused" },
      { kind: "fan-child-failed" },
      () => undefined,
    )
    .exhaustive();

/** Whether replay may clear a failure or must fast-fail deterministically. */
export type Retriability = "retriable" | "non-retriable";

/**
 * Kinds fully described by their context fields: `retriabilityOf` retries them
 * and `messageOf` serialises the whole value. A `P.union`, so each member stays
 * visible to both matches' `.exhaustive()`.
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
 * The single total classification used by the DAG retry machinery; a new kind
 * cannot silently default to retriable. `non-retriable` means replay cannot
 * clear the failure, so `handleNodeFailed` fast-fails it.
 */
export const retriabilityOf = (e: FrameworkError): Retriability =>
  match(e)
    .with({ kind: "node-crash" }, (c) => c.retriability)
    // Deterministic failures: re-execution reproduces them.
    .with(
      { kind: "predicate-malformed" },
      { kind: "validation" },
      { kind: "request-rejected" },
      { kind: "checkpoint-write-failed" },
      { kind: "aborted" },
      { kind: "policy-refusal" },
      { kind: "downstream-denied" },
      // AD-8: a settled answer; transient identity failures are `infra-unreachable`.
      { kind: "authority-unavailable" },
      { kind: "llm-budget-exceeded" },
      { kind: "missing-capability" },
      { kind: "cache-error", failureClass: "permanent" },
      // Functions of the same upstream output the retry would re-read.
      { kind: "map-width-invalid" },
      { kind: "map-width-exceeded" },
      { kind: "fan-budget-refused" },
      () => "non-retriable" as const,
    )
    // Replay can clear the fan exactly when it can clear its lowest-index child.
    .with({ kind: "fan-child-failed" }, (e) => retriabilityOf(e.primary.error))
    // The graph-structural kinds here are emitted at validation time and never
    // reach the retry machinery; their `"retriable"` label is nominal.
    .with(
      { kind: "transient" },
      CONTEXT_ONLY_KINDS,
      () => "retriable" as const,
    )
    .exhaustive();

/**
 * The summary threaded into `retry-exhausted.lastError`: the bare `message` of
 * `node-crash`/`transient`, the whole value JSON-stringified for every other
 * kind so no context field is lost. Takes `unknown` because caught failures
 * bypass the static union; a hostile or cyclic value falls back to
 * `safeErrorMessage` instead of throwing.
 */
export const messageOf = (e: unknown): string => {
  try {
    return match(e as FrameworkError)
      .with({ kind: "node-crash" }, { kind: "transient" }, (c) => c.message)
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
    return safeErrorMessage(e);
  }
};

const NAMED_CHANGES = 5;

/** The first few changes by name, so a rewritten DAG does not flood the log line. */
const describeChanges = (changes: readonly BehaviourChange[]): string => {
  const named = changes.slice(0, NAMED_CHANGES).map(({ nodeId, field, from, to }) => `node '${nodeId}' ${field}: ${from} -> ${to}`);
  const rest = changes.length - named.length;
  return ` (changed: ${[...named, ...(rest > 0 ? [`and ${rest} more`] : [])].join("; ")})`;
};

/** Human-readable single-line summary of a FrameworkError. */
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
    .with({ kind: "checkpoint-version-mismatch" }, (e) => `checkpoint version mismatch for run '${e.runId}': expected '${e.expected}', got '${e.actual ?? "undefined"}'${e.changes === undefined ? "" : describeChanges(e.changes)}`)
    .with({ kind: "checkpoint-write-failed" }, (e) => {
      // The raw invalid ids are rendered bounded: a hostile multi-KB id must not flood the log line.
      const run = e.invalidRunId === undefined ? e.runId : safeDiagnosticRender(e.invalidRunId);
      const node = e.invalidNodeId === undefined ? e.nodeId : safeDiagnosticRender(e.invalidNodeId);
      return `checkpoint write failed for run '${run}' node '${node}': ${e.message}`;
    })
    .with({ kind: "map-width-invalid" }, (e) => `map node '${e.nodeId}': widthFrom '${e.widthFrom}' did not resolve to an array (found ${e.found})`)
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
    // Plain division, not `microsToUsd`: an estimate is not a `MicroUsd`, and
    // a formatter must never throw while describing a failure.
    .with("usd", () => `$${(amount / 1_000_000).toFixed(6)}`)
    .with("tokens", () => `${amount} tokens`)
    .with("calls", () => `${amount} calls`)
    .exhaustive();

/** The FR-014 refusal story on one line. */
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
 * Thrown by `runDagAsWorkerJob` so queue adapters read the structured error
 * after serialization round-trips; the original is also `Error.cause`.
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
 * node. A typed `FrameworkError` passes through unchanged (re-wrapping would
 * bury its kind and retriability, and drop fan refusal data — FR-025). An
 * untyped value becomes a `non-retriable` crash: a throw we cannot classify is
 * assumed deterministic, and replay would re-run the node's side effects.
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

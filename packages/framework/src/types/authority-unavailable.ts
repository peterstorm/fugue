// The authority-unavailable failure (AD-8): its cause vocabulary, its constructors,
// its caller-safe form, its persisted wire schema and its one-line rendering.

import { match } from "ts-pattern";
import { z } from "zod";
import { aadstsCodeSchema, omitAadsts } from "./aadsts-code.js";
import type { AadstsCode, WithoutAadsts } from "./aadsts-code.js";
import { claimsChallengeSchema, claimsField } from "./claims-challenge.js";
import type { ClaimsChallenge } from "./claims-challenge.js";
import { byCodeUnit } from "./code-unit-order.js";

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

declare const __authorityChangesBrand: unique symbol;

/**
 * A run's authority changes in canonical form: sorted by capability, then by
 * change, no pair twice. One capability can carry two changes (its grant and
 * its resource). Minted only by `authorityChangedError`, so equal drifts are
 * equal failures whatever order they were found in.
 */
export type AuthorityChanges = NonEmptyArray<AuthorityChangedCapability> & { readonly [__authorityChangesBrand]: void };

type AuthorityChangedCause = {
  readonly kind: "authority-changed";
  readonly changes: AuthorityChanges;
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

/** A failure whose cause is `authority-changed`: canonical changes, and the scope they give. */
export type AuthorityChangedError = AuthorityUnavailableFields & {
  readonly scope: AuthorityChangedScope;
  readonly cause: AuthorityChangedCause;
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
  | AuthorityChangedError;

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

const byCapabilityThenChange = (a: AuthorityChangedCapability, b: AuthorityChangedCapability): number =>
  byCodeUnit(a.capability, b.capability) || byCodeUnit(a.change, b.change);

/**
 * The canonical form of a non-empty change list, each entry reduced to its two
 * declared fields. Idempotent; sorting and dropping repeats keep it non-empty.
 */
const canonicalChangesOf = (changes: NonEmptyArray<AuthorityChangedCapability>): AuthorityChanges =>
  changes
    .map(({ capability, change }) => ({ capability, change }))
    .sort(byCapabilityThenChange)
    .filter((change, i, sorted) => {
      const previous = sorted[i - 1];
      return previous === undefined || byCapabilityThenChange(previous, change) !== 0;
    }) as unknown as AuthorityChanges;

/**
 * The one construction of an `authority-changed` failure: the changes in
 * canonical order, and `scope` the first one's capability.
 */
export const authorityChangedError = (
  agentClientId: string,
  changes: NonEmptyArray<AuthorityChangedCapability>,
): AuthorityChangedError => {
  const canonical = canonicalChangesOf(changes);
  return {
    kind: "authority-unavailable",
    scope: canonical[0].capability as AuthorityChangedScope,
    agentClientId,
    cause: { kind: "authority-changed", changes: canonical },
  };
};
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
const persistedCauseArms = z.discriminatedUnion("kind", [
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

/** A cause's kind, with its reason where it has one: what a wire arm must exist for. */
type CauseCase<C> = C extends { readonly kind: infer K extends string; readonly reason: infer R extends string }
  ? `${K}/${R}`
  : C extends { readonly kind: infer K extends string }
    ? K
    : never;
type MissingPersistedCause = Exclude<CauseCase<AuthorityUnavailableCause>, CauseCase<z.output<typeof persistedCauseArms>>>;

/** A cause as it is stored: the changes as written, canonical once `authorityChangedError` rebuilds the failure. */
type PersistedCause =
  | Exclude<AuthorityUnavailableCause, AuthorityChangedCause>
  | { readonly kind: "authority-changed"; readonly changes: NonEmptyArray<AuthorityChangedCapability> };

/**
 * Exhaustive: a cause without a wire arm does not compile (a ZodType annotation
 * alone accepts a schema of fewer arms). Annotated, because an inferred type
 * would name this module's private brand symbols in the declaration that embeds it.
 */
export const persistedAuthorityUnavailableCauseSchema: [MissingPersistedCause] extends [never]
  ? z.ZodType<PersistedCause>
  : never = persistedCauseArms;

/** The cause's declared fields only, so nothing riding on the value is rendered (INV-3). */
export const formatAuthorityUnavailableCause = (cause: AuthorityUnavailableCause): string =>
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

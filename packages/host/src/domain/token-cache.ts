/**
 * Token Cache — pure, time-injected freshness logic for minted downstream
 * tokens, mandated by FR-207. Its stateful shell is `adapters/token-cell.ts`,
 * which the capability authority (`adapters/capability-authority.ts`)
 * instantiates once per authority mode. This module decides WHETHER a cached
 * token may be reused and HOW its lookup key is built, with zero I/O and zero
 * ambient clock — `now` is always injected so the decision is a deterministic
 * function of its inputs (Constraint: functional core stays pure).
 *
 * Three invariants live here in TYPES, not comments:
 *   - A cache MISS is the absence of a value (`undefined`), never an `Err`
 *     (FR-503) — a miss is a normal control-flow signal to mint, not a
 *     failure. `lookup` returns `CachedToken | undefined`; there is no error
 *     channel to misuse.
 *   - A `CachedToken` carries its OWN absolute expiry (`expiresAt`), so
 *     freshness is the entry's property, not a separate TTL the caller must
 *     remember to thread. `isFresh` therefore needs only `(entry, now)`.
 *   - `lookup` and `store` take only an `EncodedCacheKey`, which `cacheKeyOf`
 *     alone mints, so every entry is keyed by the FR-014 isolation unit and no
 *     caller can compose a key by hand.
 *
 * @satisfies FR-503 — token cache miss is NOT an error; it triggers a mint
 * @satisfies SC-008 — ≤ 1 token request per credential cache key (mode,
 *   identity, the user for `delegated`, capability) per TTL window: a key
 *   resolves to the same cached token for every lookup inside its freshness
 *   window, so the capability authority mints at most once per window
 *   (property-tested in token-cache.test.ts).
 * Contributes to FR-014: `cacheKeyOf` keys a credential per agent identity,
 *   per authority mode and, for `delegated`, per user, injectively.
 */

import { match } from "ts-pattern";
import type { EntraIdentityRef, GatedCapability } from "./capability-authority-contract.js";
import { addDuration, durationOfMs, MS_PER_SECOND } from "./duration.js";
import type { Brand, DurationMs, EntraObjectId, EpochMs } from "./run-authority-contract.js";

/**
 * Join key parts into one composite key, injectively WHATEVER the parts
 * contain. Each part is written as its length, a `:`, then the part itself, so
 * a reader takes the digits up to the first `:` and then exactly that many
 * code units: the encoding is prefix-free, and part counts and boundaries are
 * recoverable from the string alone. Distinct part lists therefore never
 * compose alike, even when a part carries a separator-like character
 * (`msgraph:mail.send`, a configured host with U+001F in it) or is empty.
 * This is the ONLY place the encoding (and its injectivity argument) lives:
 * `cacheKeyOf` below goes through here.
 */
const compositeKey = (...parts: readonly string[]): string => parts.map((part) => `${part.length}:${part}`).join("");

/**
 * The isolation unit of one cached downstream credential (FR-014): the agent's
 * own Entra identity, the authority mode, the user for a `delegated`
 * credential, and the capability. A `delegated` key cannot be written without
 * the user's `oid` and an `app` key cannot carry one, so no credential is keyed
 * so as to be shared across users of one mode or across the two modes. The
 * capability is the GatedCapability the mint path requests with, so a
 * credential is keyed by the very audience it was narrowed to, and the realm,
 * the policy decision point, is consulted per capability (AD-4).
 */
export type CredentialCacheKey =
  | { readonly mode: "app"; readonly identity: EntraIdentityRef; readonly capability: GatedCapability }
  | {
      readonly mode: "delegated";
      readonly identity: EntraIdentityRef;
      readonly oid: EntraObjectId;
      readonly capability: GatedCapability;
    };

/** Every component of an Entra identity, so two identities share an entry only when they are the same identity under the same model. */
const identityParts = (ref: EntraIdentityRef): readonly string[] =>
  match(ref)
    .with({ model: "agent-id" }, (r) => [r.model, r.tenant, r.blueprint, r.identity])
    .with({ model: "app-registration" }, (r) => [r.model, r.tenant, r.identity])
    .exhaustive();

const capabilityParts = (gated: GatedCapability): readonly string[] => [
  gated.capability.name,
  gated.capability.resource,
  gated.audience,
];

/** The user a key isolates: a `delegated` credential's `oid`, none for `app`. Each mode states its own. */
const userParts = (key: CredentialCacheKey): readonly string[] =>
  match(key)
    .with({ mode: "app" }, () => [])
    .with({ mode: "delegated" }, (k) => [k.oid])
    .exhaustive();

/** An encoded credential cache key: minted only by `cacheKeyOf`, the only key `lookup` and `store` take. */
export type EncodedCacheKey = Brand<string, "EncodedCacheKey">;

/**
 * Encode a credential cache key as the key `token-cell.ts` takes. Injective:
 * the leading mode and model tags fix which components the parts that follow
 * are, and `compositeKey` is injective over part lists, so distinct keys never
 * encode alike (property-tested in token-cache.test.ts).
 */
export const cacheKeyOf = (key: CredentialCacheKey): EncodedCacheKey =>
  compositeKey(key.mode, ...identityParts(key.identity), ...userParts(key), ...capabilityParts(key.capability)) as EncodedCacheKey;

/**
 * A minted token together with its absolute expiry. `expiresAt` is an absolute
 * instant (an EpochMs, NOT a relative TTL): freshness is then a pure
 * comparison against the injected `now`, independent of when the entry is read.
 * Both fields are readonly — a cached token is an immutable value.
 */
export type CachedToken = {
  readonly token: string;
  /** Absolute expiry instant. The entry is fresh while `now < expiresAt`. */
  readonly expiresAt: EpochMs;
};

/**
 * Construct a `CachedToken` from a mint instant, a relative TTL, and the token.
 * Centralises the `expiresAt = storedAt + ttl` arithmetic (the identity
 * subsystem's one instant arithmetic, `addDuration`) so callers never thread a
 * raw TTL alongside the entry, and an instant cannot be passed as the span.
 * `storedAt` and `ttl` are injected (no ambient clock).
 */
export const cacheToken = (token: string, storedAt: EpochMs, ttl: DurationMs): CachedToken => ({
  token,
  expiresAt: addDuration(storedAt, ttl),
});

/**
 * Early-refresh skew margin — a DURATION in milliseconds (not an instant). A
 * cached token is treated as stale this many millis BEFORE its real
 * `expires_in`, so a token looked up just before expiry is re-minted rather
 * than presented downstream microseconds before it lapses — which would 401 and
 * (mis)map to `downstream-denied`, the never-retried category (review I2,
 * ADR-0059).
 */
export const TOKEN_REFRESH_SKEW_MS = 60_000;

/**
 * Effective cache TTL for a freshly minted token whose issuer reported
 * `expiresInSec`: its lifetime minus `TOKEN_REFRESH_SKEW_MS`, but never less
 * than half its lifetime, so a token whose own lifetime is below `2 × skew`
 * still caches for a useful window instead of being born stale.
 *
 * Total over every `number`: a lifetime that is not a finite positive number
 * (`NaN`, `±Infinity`, `0`, negative — a misbehaving issuer) is UNCACHEABLE and
 * yields exactly `0`. A 0 TTL makes `expiresAt === storedAt`, which `isFresh`
 * reads as stale at the store instant, and `store` never binds an entry that is
 * stale when stored — so an uncacheable token is used once and never reused.
 * A finite lifetime too large to express in milliseconds is clamped to
 * `Number.MAX_SAFE_INTEGER` ms, so the result is always a finite span `>= 0`:
 * a DurationMs.
 */
export const effectiveTtlMs = (expiresInSec: number): DurationMs => {
  if (!Number.isFinite(expiresInSec) || expiresInSec <= 0) return durationOfMs(0);
  // Clamped so a huge-but-finite lifetime cannot overflow to Infinity in ms.
  const lifetimeMs = Math.min(expiresInSec * MS_PER_SECOND, Number.MAX_SAFE_INTEGER);
  const margin = Math.min(TOKEN_REFRESH_SKEW_MS, Math.floor(lifetimeMs / 2));
  return durationOfMs(lifetimeMs - margin);
};

/**
 * Freshness predicate with an EXPLICIT boundary: an entry is fresh iff
 * `now < entry.expiresAt` — strictly less-than. At the exact expiry instant
 * (`now === expiresAt`) the entry is STALE. Rationale: `expiresAt` is the first
 * instant at which the token is no longer guaranteed valid, so the half-open
 * window `[storedAt, expiresAt)` is the safe reuse window — reusing a token AT
 * its expiry risks presenting an already-rejected token downstream.
 */
export const isFresh = (entry: CachedToken, now: EpochMs): boolean => now < entry.expiresAt;

/**
 * The pure cache store: an immutable map from encoded credential cache key to cached token.
 * Modelled as a plain readonly record so the whole cache is a value (no mutable
 * Map identity to leak). Mutations (`store`) return a new store.
 */
export type TokenCache = {
  readonly entries: Readonly<Record<string, CachedToken>>;
};

/** The empty cache — no entries. */
export const emptyCache: TokenCache = { entries: {} };

/**
 * Look up a key in the cache, returning the FRESH entry or `undefined`.
 *
 * "Miss" is first-class absence, NOT an error (FR-503): an absent key and an
 * expired-but-present key both read as `undefined`, because to the caller they
 * mean the same thing — "no reusable token, go mint". The return type has no
 * error channel, so a miss can never be mistaken for a failure.
 */
export const lookup = (cache: TokenCache, key: EncodedCacheKey, now: EpochMs): CachedToken | undefined => {
  const entry = cache.entries[key];
  if (entry === undefined) return undefined;
  return isFresh(entry, now) ? entry : undefined;
};

/**
 * Return a new cache with `key` bound to `entry`, SWEEPING every entry already
 * stale at `now`. Pure — the input cache is unchanged (immutability).
 * Overwrites any existing entry for the key, which is exactly the post-mint
 * refresh path. An `entry` that is itself stale at `now` (an uncacheable 0 TTL
 * from `effectiveTtlMs`) is not bound: the key is left with no entry, so the
 * next lookup is a miss and mints again.
 *
 * The sweep bounds the cache: without it, every distinct key ever minted is
 * retained forever — unbounded growth AND retention of expired bearer strings
 * long past their useful (and safe) lifetime. A store is the only mutation
 * point, so sweeping here keeps the cache's live size proportional to the
 * FRESH keys, with `now` injected like everywhere else in this module (no
 * ambient clock).
 */
export const store = (
  cache: TokenCache,
  key: EncodedCacheKey,
  entry: CachedToken,
  now: EpochMs,
): TokenCache => {
  const entries: Record<string, CachedToken> = {};
  for (const [k, e] of Object.entries(cache.entries)) {
    if (k !== key && isFresh(e, now)) entries[k] = e;
  }
  if (isFresh(entry, now)) entries[key] = entry;
  return { entries };
};

/**
 * Token Cache — pure, time-injected freshness logic for minted downstream
 * tokens (FR-207). Its stateful shell is `adapters/token-cell.ts`.
 *
 *   - A miss is `undefined`, never an `Err` (FR-503): it is the signal to mint.
 *   - A `CachedToken` carries its own absolute expiry, so freshness needs only
 *     `(entry, now)`.
 *   - `lookup` and `store` take only an `EncodedCacheKey`, minted by
 *     `cacheKeyOf` alone, so every entry is keyed by the FR-014 isolation unit.
 *
 * @satisfies FR-503 — token cache miss is NOT an error; it triggers a mint
 * @satisfies SC-008 — ≤ 1 token request per credential cache key per TTL window
 *   (property-tested in token-cache.test.ts).
 */

import { match } from "ts-pattern";
import type { EntraIdentityRef, GatedCapability } from "./capability-authority-contract.js";
import { addDuration, durationOfMs, MS_PER_SECOND } from "./duration.js";
import type { Brand, DurationMs, EpochMs } from "./primitives.js";
import type { EntraObjectId } from "./run-authority-contract.js";

/**
 * Join key parts injectively whatever they contain: each part is written as
 * its length, a `:`, then the part, so the encoding is prefix-free and distinct
 * part lists never compose alike, even with separator-like characters or empty
 * parts.
 */
const compositeKey = (...parts: readonly string[]): string => parts.map((part) => `${part.length}:${part}`).join("");

/**
 * The isolation unit of one cached downstream credential (FR-014). A
 * `delegated` key cannot be written without the user's `oid` and an `app` key
 * cannot carry one, so no credential is shared across users or modes. The
 * capability is the GatedCapability the mint requests with, so a credential is
 * keyed by the audience it was narrowed to (AD-4).
 */
export type CredentialCacheKey =
  | { readonly mode: "app"; readonly identity: EntraIdentityRef; readonly capability: GatedCapability }
  | {
      readonly mode: "delegated";
      readonly identity: EntraIdentityRef;
      readonly oid: EntraObjectId;
      readonly capability: GatedCapability;
    };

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

const userParts = (key: CredentialCacheKey): readonly string[] =>
  match(key)
    .with({ mode: "app" }, () => [])
    .with({ mode: "delegated" }, (k) => [k.oid])
    .exhaustive();

export type EncodedCacheKey = Brand<string, "EncodedCacheKey">;

/**
 * Injective: the leading mode and model tags fix which components follow, and
 * `compositeKey` is injective over part lists (property-tested).
 */
export const cacheKeyOf = (key: CredentialCacheKey): EncodedCacheKey =>
  compositeKey(key.mode, ...identityParts(key.identity), ...userParts(key), ...capabilityParts(key.capability)) as EncodedCacheKey;

export type CachedToken = {
  readonly token: string;
  /** Absolute expiry instant. The entry is fresh while `now < expiresAt`. */
  readonly expiresAt: EpochMs;
};

export const cacheToken = (token: string, storedAt: EpochMs, ttl: DurationMs): CachedToken => ({
  token,
  expiresAt: addDuration(storedAt, ttl),
});

/**
 * A cached token is treated as stale this long before its real `expires_in`,
 * so it is re-minted rather than presented downstream just before it lapses,
 * which would 401 and map to `downstream-denied`, never retried (ADR-0059).
 */
export const TOKEN_REFRESH_SKEW_MS = 60_000;

/**
 * The token's lifetime minus `TOKEN_REFRESH_SKEW_MS`, but never less than half
 * its lifetime, so a short-lived token still caches for a useful window.
 *
 * A lifetime that is not a finite positive number (a misbehaving issuer) is
 * uncacheable and yields `0`: `store` never binds an entry stale when stored,
 * so the token is used once. A lifetime too large for milliseconds is clamped
 * to `Number.MAX_SAFE_INTEGER` ms.
 */
export const effectiveTtlMs = (expiresInSec: number): DurationMs => {
  if (!Number.isFinite(expiresInSec) || expiresInSec <= 0) return durationOfMs(0);
  const lifetimeMs = Math.min(expiresInSec * MS_PER_SECOND, Number.MAX_SAFE_INTEGER);
  const margin = Math.min(TOKEN_REFRESH_SKEW_MS, Math.floor(lifetimeMs / 2));
  return durationOfMs(lifetimeMs - margin);
};

/**
 * Fresh iff `now < expiresAt`, strictly: `expiresAt` is the first instant the
 * token is no longer guaranteed valid.
 */
export const isFresh = (entry: CachedToken, now: EpochMs): boolean => now < entry.expiresAt;

export type TokenCache = {
  readonly entries: Readonly<Record<string, CachedToken>>;
};

export const emptyCache: TokenCache = { entries: {} };

/** An absent key and an expired one both read as `undefined`: go mint (FR-503). */
export const lookup = (cache: TokenCache, key: EncodedCacheKey, now: EpochMs): CachedToken | undefined => {
  const entry = cache.entries[key];
  if (entry === undefined) return undefined;
  return isFresh(entry, now) ? entry : undefined;
};

/**
 * A new cache with `key` bound to `entry`, sweeping every entry already stale
 * at `now` so expired bearer strings are not retained and the cache stays
 * bounded. An `entry` itself stale at `now` (an uncacheable 0 TTL) is not
 * bound, so the next lookup mints again.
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

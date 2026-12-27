/**
 * Tests for the pure token cache (domain/token-cache.ts).
 *
 * Covers: the half-open freshness boundary (`now < expiresAt`), the
 * miss-is-not-an-error contract (FR-503), and the SC-008 property — within a
 * TTL window a key resolves to the SAME cached token, so the capability
 * authority mints at most once per key per window.
 */

import { describe, it, expect } from "bun:test";
import * as fc from "fast-check";
import { durationOfMs, epochMsOf } from "../duration.js";
import {
  cacheKeyOf,
  cacheToken as cacheTokenAt,
  isFresh as isFreshAt,
  lookup as lookupAt,
  store as storeAt,
  emptyCache,
  effectiveTtlMs,
  TOKEN_REFRESH_SKEW_MS,
  type CachedToken,
  type CredentialCacheKey,
  type EncodedCacheKey,
  type TokenCache,
} from "../token-cache.js";
import type { EntraIdentityRef, GatedCapability } from "../capability-authority-contract.js";
import type { CapabilityResource, EntraObjectId } from "../run-authority-contract.js";
import {
  agentIdIdentity,
  appRegistrationIdentity,
  cacheKeyFor,
  forgedAgentIdIdentity,
  forgedAppRegistrationIdentity,
  gatedCapability as gated,
  unwrap,
} from "./fixtures.js";
import { parseEntraObjectId } from "../entra-guid.js";

// The cache's clock reads are EpochMs instants and its TTLs DurationMs spans:
// the scenarios below are written in plain millis, parsed through the brands'
// own constructors here, at the test boundary.
const cacheToken = (token: string, storedAtMs: number, ttlMs: number): CachedToken =>
  cacheTokenAt(token, epochMsOf(storedAtMs), durationOfMs(ttlMs));
const isFresh = (entry: CachedToken, nowMs: number): boolean => isFreshAt(entry, epochMsOf(nowMs));
const lookup = (cache: TokenCache, key: EncodedCacheKey, nowMs: number): CachedToken | undefined =>
  lookupAt(cache, key, epochMsOf(nowMs));
const store = (cache: TokenCache, key: EncodedCacheKey, entry: CachedToken, nowMs: number): TokenCache =>
  storeAt(cache, key, entry, epochMsOf(nowMs));

// ── Credential cache key fixtures ────────────────────────────────────────────

const TENANT = "11111111-1111-4111-8111-111111111111";
const BLUEPRINT = "22222222-2222-4222-8222-222222222222";
const MAIL_AGENT = "33333333-3333-4333-8333-333333333333";
const OPS_AGENT = "44444444-4444-4444-8444-444444444444";
const USER_A = unwrap(parseEntraObjectId("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"));
const USER_B = unwrap(parseEntraObjectId("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"));
const DYN_HOST = "org.crm4.dynamics.com";
const MAIL_SEND = gated("msgraph:mail.send", "graph", DYN_HOST);
const SITES_READ = gated("msgraph:sites.read", "graph", DYN_HOST);

/** Small pools so the generator draws colliding components often: injectivity is tested on near-misses, not only on distinct draws. */
const uuidPool = fc.constantFrom(TENANT, BLUEPRINT, MAIL_AGENT, OPS_AGENT);

const identityArb: fc.Arbitrary<EntraIdentityRef> = fc.oneof(
  fc.tuple(uuidPool, uuidPool, uuidPool).map(([t, b, i]) => agentIdIdentity(t, b, i)),
  fc.tuple(uuidPool, uuidPool).map(([t, i]) => appRegistrationIdentity(t, i)),
);

const capabilityArb: fc.Arbitrary<GatedCapability> = fc
  .tuple(
    fc.constantFrom("msgraph:mail.send", "msgraph:sites.read", "crm:read"),
    fc.constantFrom<CapabilityResource>("graph", "dynamics"),
    // The org host is configuration, not a GUID or a catalog name: any host name the gate admits (dynamics-org-host.ts).
    fc.constantFrom(DYN_HOST, "other.crm.dynamics.com", "x-1f.example"),
  )
  .map(([name, resource, host]) => gated(name, resource, host));

/** The tenant's GUID drawn as an oid too, so an oid can collide with another component's value. */
const oidArb = fc.constantFrom(USER_A, USER_B, unwrap(parseEntraObjectId(TENANT)));

const credentialKeyArb: fc.Arbitrary<CredentialCacheKey> = fc.oneof(
  fc.record({ mode: fc.constant("app" as const), identity: identityArb, capability: capabilityArb }),
  fc.record({ mode: fc.constant("delegated" as const), identity: identityArb, oid: oidArb, capability: capabilityArb }),
);

/** The partition FR-014 demands: two keys name one cache entry iff every isolating component is equal. */
const sameIdentity = (a: EntraIdentityRef, b: EntraIdentityRef): boolean =>
  a.model === b.model &&
  a.tenant === b.tenant &&
  a.identity === b.identity &&
  (a.model === "agent-id" && b.model === "agent-id" ? a.blueprint === b.blueprint : true);

const sameCapability = (a: GatedCapability, b: GatedCapability): boolean =>
  a.capability.name === b.capability.name && a.capability.resource === b.capability.resource && a.audience === b.audience;

const sameEntry = (a: CredentialCacheKey, b: CredentialCacheKey): boolean => {
  if (!sameIdentity(a.identity, b.identity) || !sameCapability(a.capability, b.capability)) return false;
  if (a.mode === "app" && b.mode === "app") return true;
  if (a.mode === "delegated" && b.mode === "delegated") return a.oid === b.oid;
  return false;
};

describe("cacheKeyOf — the credential cache key ADT (FR-014)", () => {
  it("FR-014: is injective across (identity, mode, oid, capability): two keys encode equal iff they name the same entry", async () => {
    await fc.assert(
      fc.property(credentialKeyArb, credentialKeyArb, (a, b) => {
        expect(cacheKeyOf(a) === cacheKeyOf(b)).toBe(sameEntry(a, b));
      }),
      { numRuns: 2000 },
    );
  });

  it("FR-014: is deterministic: the same key always encodes to the same string, so the cell dedupes on it", async () => {
    await fc.assert(
      fc.property(credentialKeyArb, (k) => {
        expect(cacheKeyOf(k)).toBe(cacheKeyOf(structuredClone(k)));
      }),
    );
  });

  it("FR-014: never serves across authority mode: an app entry is a miss for the delegated key of the same identity and capability", () => {
    const identity = agentIdIdentity(TENANT, BLUEPRINT, MAIL_AGENT);
    const appKey = cacheKeyOf({ mode: "app", identity, capability: MAIL_SEND });
    const delegatedKey = cacheKeyOf({ mode: "delegated", identity, oid: USER_A, capability: MAIL_SEND });
    const cache = store(emptyCache, appKey, cacheToken("app-credential", 0, 60_000), 0);
    expect(lookup(cache, appKey, 1)?.token).toBe("app-credential");
    expect(lookup(cache, delegatedKey, 1)).toBeUndefined();
  });

  it("FR-014: never serves across users: one user's delegated entry is a miss for another user of the same agent and capability", () => {
    const identity = appRegistrationIdentity(TENANT, MAIL_AGENT);
    const forA = cacheKeyOf({ mode: "delegated", identity, oid: USER_A, capability: SITES_READ });
    const forB = cacheKeyOf({ mode: "delegated", identity, oid: USER_B, capability: SITES_READ });
    const cache = store(emptyCache, forA, cacheToken("user-a-credential", 0, 60_000), 0);
    expect(lookup(cache, forB, 1)).toBeUndefined();
  });

  it("FR-014: never serves across agent identities, under either identity model", () => {
    for (const [mail, ops] of [
      [agentIdIdentity(TENANT, BLUEPRINT, MAIL_AGENT), agentIdIdentity(TENANT, BLUEPRINT, OPS_AGENT)],
      [appRegistrationIdentity(TENANT, MAIL_AGENT), appRegistrationIdentity(TENANT, OPS_AGENT)],
    ] as const) {
      expect(cacheKeyOf({ mode: "app", identity: mail, capability: MAIL_SEND })).not.toBe(
        cacheKeyOf({ mode: "app", identity: ops, capability: MAIL_SEND }),
      );
    }
  });

  it("FR-014: separates two capabilities of one identity, so the realm is consulted per capability (AD-4)", () => {
    const identity = agentIdIdentity(TENANT, BLUEPRINT, MAIL_AGENT);
    expect(cacheKeyOf({ mode: "app", identity, capability: MAIL_SEND })).not.toBe(
      cacheKeyOf({ mode: "app", identity, capability: SITES_READ }),
    );
  });
});

describe("cacheKeyOf — injective whatever its components contain", () => {
  /** Components drawn mostly from the characters an encoding could confuse: the old delimiter, digits and a length separator. */
  const partArb = fc.string({
    unit: fc.constantFrom("\u001f", "0", "1", "2", ":", "a", "#"),
    maxLength: 6,
  });

  /** Keys whose every free-text component (tenant, blueprint, identity, oid) is such a string. */
  const confusableKeyArb: fc.Arbitrary<CredentialCacheKey> = fc
    .tuple(
      fc.oneof(
        fc.tuple(partArb, partArb, partArb).map(([t, b, i]) => forgedAgentIdIdentity(t, b, i)),
        fc.tuple(partArb, partArb).map(([t, i]) => forgedAppRegistrationIdentity(t, i)),
      ),
      fc.option(partArb, { nil: undefined }),
      fc.constantFrom("msgraph:mail.send", "crm:read"),
      fc.constantFrom<CapabilityResource>("graph", "dynamics"),
      // The gate admits only a host name (dynamics-org-host.ts), so the org host is drawn from colliding host names;
      // the identity and oid components above carry the confusable characters.
      fc.constantFrom("0.example", "1.example", "a-0.example", DYN_HOST),
    )
    .map(([identity, oid, name, resource, host]): CredentialCacheKey => {
      const capability = gated(name, resource, host);
      return oid === undefined
        ? { mode: "app", identity, capability }
        : // Forged like the identities above: a confusable string no oid parser admits, to probe the encoding alone.
          { mode: "delegated", identity, oid: oid as EntraObjectId, capability };
    });

  it("FR-014: two keys encode equal iff they name the same entry, even when components carry U+001F, digits or ':'", async () => {
    await fc.assert(
      fc.property(confusableKeyArb, confusableKeyArb, (a, b) => {
        expect(cacheKeyOf(a) === cacheKeyOf(b)).toBe(sameEntry(a, b));
      }),
      { numRuns: 5000 },
    );
  });

  it("FR-014: a component carrying the unit separator does not alias two components split at it", () => {
    expect(cacheKeyOf({ mode: "app", identity: forgedAppRegistrationIdentity("a\u001f", "b"), capability: MAIL_SEND })).not.toBe(
      cacheKeyOf({ mode: "app", identity: forgedAppRegistrationIdentity("a", "\u001fb"), capability: MAIL_SEND }),
    );
  });

  it("FR-014: an empty component is a component: no identity aliases one with an extra empty component", () => {
    expect(cacheKeyOf({ mode: "app", identity: forgedAgentIdIdentity("", "", "x"), capability: MAIL_SEND })).not.toBe(
      cacheKeyOf({ mode: "app", identity: forgedAppRegistrationIdentity("", "x"), capability: MAIL_SEND }),
    );
  });

  it("is the only key the cache takes: a hand-composed string does not compile as one", () => {
    // @ts-expect-error — FR-014: lookup takes only an EncodedCacheKey, which cacheKeyOf alone mints.
    expect(lookup(emptyCache, "8:app-only", 0)).toBeUndefined();
    // @ts-expect-error — FR-014: store takes only an EncodedCacheKey, which cacheKeyOf alone mints.
    expect(store(emptyCache, "8:app-only", cacheToken("t", 0, 10), 0).entries).toEqual({ "8:app-only": cacheToken("t", 0, 10) });
  });
});

describe("isFresh — half-open boundary [storedAt, expiresAt)", () => {
  const entry: CachedToken = { token: "tok", expiresAt: epochMsOf(1000) };

  it("takes its instants and spans only as EpochMs and DurationMs: a raw number, or an instant as the span, does not type", () => {
    const at = epochMsOf(500);
    // @ts-expect-error a raw millis count is not an EpochMs instant
    expect(isFreshAt(entry, 999)).toBe(true);
    // @ts-expect-error an EpochMs instant is not a DurationMs span
    cacheTokenAt("tok", at, at);
    // @ts-expect-error a raw millis count is not an EpochMs instant
    lookupAt(emptyCache, cacheKeyFor("a"), 0);
    // @ts-expect-error an expiry must be an EpochMs instant
    const raw: CachedToken = { token: "tok", expiresAt: 1000 };
    expect(raw.expiresAt).toBe(entry.expiresAt);
  });

  it("is fresh strictly before expiry (just-fresh)", () => {
    expect(isFresh(entry, 999)).toBe(true);
  });

  it("is STALE exactly at expiry (now === expiresAt)", () => {
    expect(isFresh(entry, 1000)).toBe(false);
  });

  it("is stale just after expiry (just-expired)", () => {
    expect(isFresh(entry, 1001)).toBe(false);
  });

  it("cacheToken encodes expiresAt = storedAt + ttl", () => {
    const t = cacheToken("tok", 500, 250);
    expect(t.expiresAt).toBe(epochMsOf(750));
    expect(isFresh(t, 749)).toBe(true);
    expect(isFresh(t, 750)).toBe(false);
  });
});

describe("lookup — miss is NOT an error (FR-503)", () => {
  it("an absent key reads as undefined, never an Err", () => {
    const result = lookup(emptyCache, cacheKeyFor("a"), 0);
    expect(result).toBeUndefined();
  });

  it("an expired-but-present key also reads as undefined (treated as a miss)", () => {
    const key = cacheKeyFor("a");
    const cache = store(emptyCache, key, cacheToken("tok", 0, 100), 0);
    // now == expiresAt → stale → miss
    expect(lookup(cache, key, 100)).toBeUndefined();
    // well past expiry → miss
    expect(lookup(cache, key, 500)).toBeUndefined();
  });

  it("a fresh present key returns the cached token", () => {
    const key = cacheKeyFor("a");
    const entry = cacheToken("tok-xyz", 0, 100);
    const cache = store(emptyCache, key, entry, 0);
    expect(lookup(cache, key, 50)).toEqual(entry);
  });
});

describe("store — immutable, pure", () => {
  it("does not mutate the input cache", () => {
    const key = cacheKeyFor("a");
    const next = store(emptyCache, key, cacheToken("t", 0, 10), 0);
    expect(emptyCache.entries[key]).toBeUndefined();
    expect(next.entries[key]).toBeDefined();
  });

  it("overwrites an existing key (post-mint refresh path)", () => {
    const key = cacheKeyFor("a");
    const c1 = store(emptyCache, key, cacheToken("old", 0, 100), 0);
    const c2 = store(c1, key, cacheToken("new", 200, 100), 200);
    expect(lookup(c2, key, 250)?.token).toBe("new");
  });
});

describe("store — sweeps stale entries at store time (A2: bounded growth, no expired bearers retained)", () => {
  it("drops entries already stale at store time and keeps fresh ones", () => {
    const staleKey = cacheKeyFor("a");
    const freshKey = cacheKeyFor("d");
    const newKey = cacheKeyFor("g");
    let cache = store(emptyCache, staleKey, cacheToken("stale-bearer", 0, 100), 0); // expires at 100
    cache = store(cache, freshKey, cacheToken("fresh-bearer", 0, 10_000), 0); // expires at 10_000

    // Store a new entry at t=100: `staleKey` is stale (half-open boundary) and
    // must be SWEPT — the expired bearer string is gone, not just unreadable.
    const swept = store(cache, newKey, cacheToken("new-bearer", 100, 100), 100);

    expect(swept.entries[staleKey]).toBeUndefined();
    expect(swept.entries[freshKey]?.token).toBe("fresh-bearer");
    expect(swept.entries[newKey]?.token).toBe("new-bearer");
    expect(Object.keys(swept.entries).length).toBe(2);
  });

  it("the sweep is pure — the input cache keeps its (stale) entries", () => {
    const staleKey = cacheKeyFor("a");
    const cache = store(emptyCache, staleKey, cacheToken("stale", 0, 100), 0);
    store(cache, cacheKeyFor("x"), cacheToken("t", 500, 100), 500);
    expect(cache.entries[staleKey]).toBeDefined();
  });

  it("repeated stores of distinct expired triples never grow the cache past the fresh set", () => {
    // The unbounded-growth shape: many distinct triples, each expiring before
    // the next store. Without the sweep the cache would hold all N entries.
    let cache = emptyCache;
    for (let i = 0; i < 50; i++) {
      const t = i * 1_000;
      cache = store(cache, cacheKeyFor(`id-${i}`), cacheToken(`tok-${i}`, t, 500), t);
    }
    // Every prior entry was stale at each subsequent store → only the last survives.
    expect(Object.keys(cache.entries)).toEqual([cacheKeyFor("id-49")]);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// SC-008 property: ≤ 1 mint per credential cache key per TTL window.
//
// Modelled purely: store ONE entry minted at `storedAt` with TTL `ttl`, then
// for ANY two lookup times both within `[storedAt, storedAt + ttl)` the lookup
// returns the SAME cached entry as fresh. A fresh hit means "reuse, do not
// mint", so two in-window lookups never trigger a second mint — exactly ≤ 1
// mint per window. @satisfies SC-008
// ───────────────────────────────────────────────────────────────────────────

describe("SC-008 property: a key is reused (not re-minted) within its TTL window", () => {
  it("any two lookups inside [storedAt, storedAt+ttl) see the same fresh entry", async () => {
    await fc.assert(
      fc.property(
        credentialKeyArb, // the credential cache key
        fc.string(), // token value
        fc.nat({ max: 1_000_000 }), // storedAt
        fc.integer({ min: 1, max: 1_000_000 }), // ttl (> 0 so the window is non-empty)
        fc.nat({ max: 999_999 }), // offset1 into the window (capped below by ttl)
        fc.nat({ max: 999_999 }), // offset2 into the window
        (credentialKey, token, storedAt, ttl, o1, o2) => {
          const key = cacheKeyOf(credentialKey);
          const entry = cacheToken(token, storedAt, ttl);
          const cache = store(emptyCache, key, entry, storedAt);

          // Two arbitrary instants STRICTLY inside the freshness window.
          const t1 = storedAt + (o1 % ttl);
          const t2 = storedAt + (o2 % ttl);

          const hit1 = lookup(cache, key, t1);
          const hit2 = lookup(cache, key, t2);

          // Both are fresh hits → both reuse the SAME token → at most one mint.
          expect(hit1).toEqual(entry);
          expect(hit2).toEqual(entry);
          expect(hit1?.token).toBe(hit2?.token);
        },
      ),
    );
  });

  it("at or beyond the window boundary the entry is a miss (mint is then required)", async () => {
    await fc.assert(
      fc.property(
        credentialKeyArb,
        fc.string(),
        fc.nat({ max: 1_000_000 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.nat({ max: 1_000_000 }), // extra time at/after the boundary
        (credentialKey, token, storedAt, ttl, extra) => {
          const key = cacheKeyOf(credentialKey);
          const cache = store(emptyCache, key, cacheToken(token, storedAt, ttl), storedAt);
          // now = expiresAt + extra  ⇒  now >= expiresAt ⇒ stale ⇒ miss.
          const now = storedAt + ttl + extra;
          expect(lookup(cache, key, now)).toBeUndefined();
        },
      ),
    );
  });
});

// ───────────────────────────────────────────────────────────────────────────
// Early-refresh margin (review I2): the effective TTL a freshly minted token is
// cached for. Bounds, not a recomputation: never longer than the token's real
// lifetime, never shorter than half of it, and short of it by exactly the skew
// once the lifetime is long enough to afford the full margin.
// ───────────────────────────────────────────────────────────────────────────

describe("effectiveTtlMs — early-refresh margin with a half-lifetime floor", () => {
  const expiresInSec = fc.integer({ min: 1, max: 86_400 });

  it("caches strictly inside the real lifetime and never below half of it", async () => {
    await fc.assert(
      fc.property(expiresInSec, (sec) => {
        const lifetimeMs = sec * 1000;
        const ttl = effectiveTtlMs(sec);
        expect(ttl).toBeLessThan(lifetimeMs);
        expect(ttl * 2).toBeGreaterThanOrEqual(lifetimeMs);
      }),
    );
  });

  it("refreshes exactly TOKEN_REFRESH_SKEW_MS early once the lifetime affords the full margin", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: (2 * TOKEN_REFRESH_SKEW_MS) / 1000, max: 86_400 }), (sec) => {
        expect(sec * 1000 - effectiveTtlMs(sec)).toBe(TOKEN_REFRESH_SKEW_MS);
      }),
    );
  });

  it("is monotone: a longer-lived token is never cached for less time", async () => {
    await fc.assert(
      fc.property(expiresInSec, expiresInSec, (a, b) => {
        const [shorter, longer] = a <= b ? [a, b] : [b, a];
        expect(effectiveTtlMs(shorter)).toBeLessThanOrEqual(effectiveTtlMs(longer));
      }),
    );
  });

  it("is total over every double: always a finite number >= 0, and 0 exactly for a non-finite or non-positive lifetime", async () => {
    await fc.assert(
      fc.property(fc.double(), (sec) => {
        const ttl = effectiveTtlMs(sec);
        expect(Number.isFinite(ttl)).toBe(true);
        expect(ttl).toBeGreaterThanOrEqual(0);
        const uncacheable = !Number.isFinite(sec) || sec <= 0;
        expect(ttl === 0).toBe(uncacheable);
      }),
    );
  });

  it("names the uncacheable lifetimes explicitly: NaN, ±Infinity, 0 and negatives all yield 0", () => {
    for (const sec of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -0, -1, -86_400]) {
      expect(effectiveTtlMs(sec)).toBe(durationOfMs(0));
    }
  });
});

describe("store — an uncacheable (0 TTL) token is never bound", () => {
  it("for any lifetime effectiveTtlMs reads as uncacheable, the stored key is a miss at the store instant and the input entry for the key is superseded", async () => {
    await fc.assert(
      fc.property(
        fc.oneof(fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, 0), fc.double({ max: 0 })),
        fc.nat({ max: 1_000_000 }),
        (sec, storedAt) => {
          const key = cacheKeyFor("id");
          const prior = store(emptyCache, key, cacheToken("old", storedAt, 10_000), storedAt);
          const next = store(prior, key, cacheToken("new", storedAt, effectiveTtlMs(sec)), storedAt);
          expect(next.entries[key]).toBeUndefined();
          expect(lookup(next, key, storedAt)).toBeUndefined();
        },
      ),
    );
  });
});

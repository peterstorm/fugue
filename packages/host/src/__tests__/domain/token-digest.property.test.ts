/**
 * Team-token digests (ADR-0113): the properties the token store's soundness
 * rests on. Generators build every value through the production parsers
 * (formatToken, tenantId, parseTokenStoreKeyring).
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { formatToken, type TeamTokenShaped } from "../../domain/auth.js";
import { tenantId, type TenantId } from "../../domain/tenant-id.js";
import {
  digestCensusOf,
  digestCensusReportsOf,
  digestKeySuffix,
  digestLabel,
  digestMigrationOf,
  digestStandingOf,
  parseDigestKeySuffix,
  retiredDigestsBesides,
  retiredDigestsOf,
  sameDigest,
  tenantTokenStoreKeyringShape,
  tokenDigestPostureReportOf,
  tokenDigestsOf,
  UNKEYED_POSTURE,
  type TokenDigest,
  type TokenDigestPosture,
} from "../../domain/token-digest.js";
import { parseTokenStoreKeyring } from "../../domain/token-store-keyring.js";
import { testKeyring } from "../fixtures/team-token.js";

const RUNS = { numRuns: 200 };

const token = fc.uint8Array({ minLength: 32, maxLength: 32 }).map((bytes) => formatToken(bytes) as TeamTokenShaped);

const tenant = fc
  .stringMatching(/^[A-Za-z0-9_-]{1,64}$/)
  .map((raw) => tenantId(raw))
  .filter((parsed) => parsed.ok)
  .map((parsed) => (parsed as { ok: true; value: TenantId }).value);

const kid = fc.stringMatching(/^[A-Za-z0-9_-]{1,32}$/);
const keyBytes = fc.uint8Array({ minLength: 32, maxLength: 32 });
const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

/** A keyring of 1 to 4 kids, one of them active. */
const keyring = fc
  .uniqueArray(fc.tuple(kid, keyBytes), { minLength: 1, maxLength: 4, selector: ([k]) => k })
  .chain((entries) =>
    fc.nat({ max: entries.length - 1 }).map((i) => testKeyring(entries[i]![0], Object.fromEntries(entries))),
  );

const keyedPosture = fc
  .tuple(keyring, fc.boolean())
  .map(([ring, legacyRead]): TokenDigestPosture => ({ kind: "keyed", keyring: ring, legacyRead }));

const posture = fc.oneof(fc.constant(UNKEYED_POSTURE), keyedPosture);

const suffixes = (digests: readonly TokenDigest[]): readonly string[] => digests.map(digestKeySuffix);

describe("tokenDigestsOf", () => {
  it("is deterministic: one token, tenant and posture always give the same digests", async () => {
    await fc.assert(
      fc.property(posture, tenant, token, (p, t, tok) => {
        expect(suffixes(tokenDigestsOf(p, t, tok))).toEqual(suffixes(tokenDigestsOf(p, t, tok)));
      }),
      RUNS,
    );
  });

  it("different keys under the same kid give different digests", async () => {
    await fc.assert(
      fc.property(kid, keyBytes, keyBytes, tenant, token, (k, a, b, t, tok) => {
        fc.pre(Buffer.compare(Buffer.from(a), Buffer.from(b)) !== 0);
        const under = (bytes: Uint8Array) =>
          tokenDigestsOf({ kind: "keyed", keyring: testKeyring(k, { [k]: bytes }), legacyRead: false }, t, tok)[0];
        expect(under(a).hex).not.toBe(under(b).hex);
      }),
      RUNS,
    );
  });

  it("an HMAC digest never equals the SHA-256 digest of the same token", async () => {
    await fc.assert(
      fc.property(keyedPosture, tenant, token, (p, t, tok) => {
        const [unkeyed] = tokenDigestsOf(UNKEYED_POSTURE, t, tok);
        for (const digest of tokenDigestsOf(p, t, tok).filter((d) => d.scheme === "hmac-sha256")) {
          expect(digest.hex).not.toBe(unkeyed.hex);
          expect(digestKeySuffix(digest)).not.toBe(digestKeySuffix(unkeyed));
        }
      }),
      RUNS,
    );
  });

  it("a worker's tenant-scoped keyring gives the same digests as the supervisor's master keys for that tenant", async () => {
    await fc.assert(
      fc.property(keyring, tenant, fc.boolean(), token, (ring, t, legacyRead, tok) => {
        const shape = tenantTokenStoreKeyringShape(ring, t);
        expect(shape).toBeDefined();
        if (shape === undefined) return;
        const parsed = parseTokenStoreKeyring(shape);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        expect(parsed.value.scope).toBe("tenant");
        const master = suffixes(tokenDigestsOf({ kind: "keyed", keyring: ring, legacyRead }, t, tok));
        const worker = suffixes(tokenDigestsOf({ kind: "keyed", keyring: parsed.value, legacyRead }, t, tok));
        expect(worker).toEqual(master);
        expect(tenantTokenStoreKeyringShape(parsed.value, t)).toBeUndefined();
      }),
      RUNS,
    );
  });

  it("tenant-scoped keyrings open their own tenant's digests and no other tenant's", async () => {
    await fc.assert(
      fc.property(keyring, tenant, tenant, token, (ring, a, b, tok) => {
        fc.pre(a !== b);
        const parseScoped = (t: TenantId) => {
          const shape = tenantTokenStoreKeyringShape(ring, t);
          if (shape === undefined) throw new Error("a master keyring derives a tenant keyring");
          const parsed = parseTokenStoreKeyring(shape);
          if (!parsed.ok) throw new Error(parsed.error);
          return parsed.value;
        };
        const underA = suffixes(tokenDigestsOf({ kind: "keyed", keyring: parseScoped(a), legacyRead: false }, a, tok));
        const underB = suffixes(tokenDigestsOf({ kind: "keyed", keyring: parseScoped(b), legacyRead: false }, b, tok));
        const master = (t: TenantId) => suffixes(tokenDigestsOf({ kind: "keyed", keyring: ring, legacyRead: false }, t, tok));
        expect(underA).toEqual(master(a));
        expect(underB).toEqual(master(b));
        expect(underA).not.toEqual(underB);
        // A's scoped keys, used for B, do not open B's digests either.
        const aKeysForB = suffixes(tokenDigestsOf({ kind: "keyed", keyring: parseScoped(a), legacyRead: false }, b, tok));
        expect(aKeysForB).not.toEqual(master(b));
      }),
      RUNS,
    );
  });

  it("the tenant-derived key separates tenants: one token and keyring give two tenants different digests", async () => {
    await fc.assert(
      fc.property(keyedPosture, tenant, tenant, token, (p, a, b, tok) => {
        fc.pre(a !== b);
        const hmacOf = (t: TenantId) => tokenDigestsOf(p, t, tok).filter((d) => d.scheme === "hmac-sha256").map((d) => d.hex);
        const fromA = new Set(hmacOf(a));
        for (const hex of hmacOf(b)) expect(fromA.has(hex)).toBe(false);
      }),
      RUNS,
    );
  });

  it("different tokens give different digests", async () => {
    await fc.assert(
      fc.property(posture, tenant, token, token, (p, t, a, b) => {
        fc.pre(a !== b);
        const fromA = new Set(suffixes(tokenDigestsOf(p, t, a)));
        for (const suffix of suffixes(tokenDigestsOf(p, t, b))) expect(fromA.has(suffix)).toBe(false);
      }),
      RUNS,
    );
  });

  it("reads the active kid first, every other kid once, and SHA-256 last exactly when legacy read holds", async () => {
    await fc.assert(
      fc.property(keyring, fc.boolean(), tenant, token, (ring, legacyRead, t, tok) => {
        const digests = tokenDigestsOf({ kind: "keyed", keyring: ring, legacyRead }, t, tok);
        const [active] = digests;
        expect(active).toMatchObject({ scheme: "hmac-sha256", kid: ring.active });
        const kids = digests.flatMap((d) => (d.scheme === "hmac-sha256" ? [d.kid] : []));
        expect([...kids].sort()).toEqual([...ring.keys.keys()].sort());
        expect(digests.filter((d) => d.scheme === "sha256")).toHaveLength(legacyRead ? 1 : 0);
        if (legacyRead) expect(digests.at(-1)?.scheme).toBe("sha256");
        expect(new Set(suffixes(digests)).size).toBe(digests.length);
      }),
      RUNS,
    );
  });

  it("an unkeyed posture reads the SHA-256 digest alone", async () => {
    await fc.assert(
      fc.property(tenant, token, (t, tok) => {
        const digests = tokenDigestsOf(UNKEYED_POSTURE, t, tok);
        expect(digests).toHaveLength(1);
        expect(digests[0].scheme).toBe("sha256");
      }),
      RUNS,
    );
  });

  // The scheme is a storage format: a change to the derivation strands every
  // record. This vector was cross-checked against an independent RFC 5869
  // HKDF-SHA256 and HMAC-SHA256 implementation.
  it("matches the frozen known-answer vector", () => {
    const tok = `fug_${"A".repeat(43)}` as TeamTokenShaped;
    const acme = tenantId("acme");
    if (!acme.ok) throw new Error("acme is a tenant id");
    const ring = testKeyring("k1", { k1: new Uint8Array(32).fill(1) });
    expect(suffixes(tokenDigestsOf({ kind: "keyed", keyring: ring, legacyRead: true }, acme.value, tok))).toEqual([
      "hmac-sha256:k1:4962547b82759d9c7b27c960432d21dfee8b920945d6aaec9a1a37ff8fc16a35",
      "10d1fd3b56e3fd968be962a3f67630af422984fbdcd8a9aac561bb21796e6b8d",
    ]);
  });
});

describe("retiredDigestsOf", () => {
  it("is every digest but the active one, SHA-256 included whether or not legacy read holds", async () => {
    await fc.assert(
      fc.property(keyedPosture, tenant, token, (p, t, tok) => {
        const retired = suffixes(retiredDigestsOf(p, t, tok));
        const [active] = tokenDigestsOf(p, t, tok);
        expect(retired).not.toContain(digestKeySuffix(active));
        expect(retired).toContain(digestKeySuffix(tokenDigestsOf(UNKEYED_POSTURE, t, tok)[0]));
        for (const read of tokenDigestsOf(p, t, tok).slice(1)) expect(retired).toContain(digestKeySuffix(read));
      }),
      RUNS,
    );
  });

  it("is empty when unkeyed: there is no older digest to retire", async () => {
    await fc.assert(
      fc.property(tenant, token, (t, tok) => expect(retiredDigestsOf(UNKEYED_POSTURE, t, tok)).toEqual([])),
      RUNS,
    );
  });
});

describe("digest key suffixes", () => {
  it("round trip: every digest a store writes parses back from its key suffix", async () => {
    await fc.assert(
      fc.property(posture, tenant, token, (p, t, tok) => {
        for (const digest of [...tokenDigestsOf(p, t, tok), ...retiredDigestsOf(p, t, tok)]) {
          const parsed = parseDigestKeySuffix(digestKeySuffix(digest));
          expect(parsed).toEqual(digest);
          expect(parsed !== undefined && sameDigest(parsed, digest)).toBe(true);
        }
      }),
      RUNS,
    );
  });

  it("parses only what it writes: any string that parses is that digest's own suffix", async () => {
    const suffixLike = fc.oneof(
      fc.string(),
      fc.stringMatching(/^[0-9a-fA-F]{60,68}$/),
      fc.tuple(fc.string({ maxLength: 12 }), fc.string({ maxLength: 34 }), fc.stringMatching(/^[0-9a-f]{63,65}$/)).map((parts) => parts.join(":")),
      fc.tuple(kid, fc.stringMatching(/^[0-9a-f]{64}$/)).map(([k, hex]) => `hmac-sha256:${k}:${hex}`),
    );
    await fc.assert(
      fc.property(suffixLike, (raw) => {
        const parsed = parseDigestKeySuffix(raw);
        if (parsed !== undefined) expect(digestKeySuffix(parsed)).toBe(raw);
      }),
      { numRuns: 1000 },
    );
  });

  it("refuses an uppercase hex, a wrong length, an unknown scheme and a bad kid", () => {
    const hex = "a".repeat(64);
    for (const raw of [hex.toUpperCase(), "a".repeat(63), `sha256:${hex}`, `hmac-sha256:bad kid:${hex}`, `hmac-sha256::${hex}`, `hmac-sha256:k:${hex}:x`]) {
      expect(parseDigestKeySuffix(raw)).toBeUndefined();
    }
  });

  it("a label names the scheme and kid, never the hex", async () => {
    await fc.assert(
      fc.property(posture, tenant, token, (p, t, tok) => {
        for (const digest of tokenDigestsOf(p, t, tok)) expect(digestLabel(digest)).not.toContain(digest.hex);
      }),
      RUNS,
    );
  });
});

describe("digestStandingOf", () => {
  it("agrees with the read order: the active digest is active, every other read digest awaits migration", async () => {
    await fc.assert(
      fc.property(posture, tenant, token, (p, t, tok) => {
        const [active, ...older] = tokenDigestsOf(p, t, tok);
        expect(digestStandingOf(p, active)).toBe("active");
        for (const digest of older) expect(digestStandingOf(p, digest)).toBe("awaiting");
      }),
      RUNS,
    );
  });

  it("a digest the store never reads is unreadable", async () => {
    await fc.assert(
      fc.property(keyring, keyring, tenant, token, (ring, other, t, tok) => {
        const sha = tokenDigestsOf(UNKEYED_POSTURE, t, tok)[0];
        expect(digestStandingOf({ kind: "keyed", keyring: ring, legacyRead: false }, sha)).toBe("unreadable");
        for (const foreign of tokenDigestsOf({ kind: "keyed", keyring: other, legacyRead: false }, t, tok)) {
          if (foreign.scheme === "hmac-sha256" && !ring.keys.has(foreign.kid)) {
            expect(digestStandingOf({ kind: "keyed", keyring: ring, legacyRead: true }, foreign)).toBe("unreadable");
          }
          expect(digestStandingOf(UNKEYED_POSTURE, foreign)).toBe("unreadable");
        }
      }),
      RUNS,
    );
  });
});

describe("digestMigrationOf", () => {
  const pair = fc.tuple(keyedPosture, tenant, token).map(([p, t, tok]) => {
    const [active] = tokenDigestsOf(p, t, tok);
    return { active, older: retiredDigestsOf(p, t, tok) };
  });

  it("a hit on the active digest moves nothing, whatever the team record names", async () => {
    await fc.assert(
      fc.property(pair, fc.boolean(), ({ active, older }, recordKnown) => {
        const named = older[0];
        expect(digestMigrationOf(active, active, recordKnown && named !== undefined ? { digest: named } : undefined)).toEqual({ kind: "none" });
      }),
      RUNS,
    );
  });

  it("an older hit moves when the record names it, finishes when the record names the active digest, and is otherwise unowned", async () => {
    await fc.assert(
      fc.property(pair, ({ active, older }) => {
        for (const hit of older) {
          const owner = { digest: hit };
          expect(digestMigrationOf(hit, active, owner)).toEqual({ kind: "move", teamRecord: owner });
          const moved = { digest: active };
          expect(digestMigrationOf(hit, active, moved)).toEqual({ kind: "finish", teamRecord: moved });
          expect(digestMigrationOf(hit, active, undefined)).toEqual({ kind: "unowned" });
          for (const elsewhere of older.filter((d) => !sameDigest(d, hit))) {
            expect(digestMigrationOf(hit, active, { digest: elsewhere })).toEqual({ kind: "unowned" });
          }
        }
      }),
      RUNS,
    );
  });
});

describe("retiredDigestsBesides", () => {
  /** Digests of several tokens under one posture: the active one and a mix of others, duplicates included. */
  const lists = fc.tuple(keyring, tenant, fc.array(token, { minLength: 1, maxLength: 3 })).chain(([ring, t, toks]) => {
    const all = toks.flatMap((tok) => tokenDigestsOf({ kind: "keyed", keyring: ring, legacyRead: true }, t, tok));
    const [active] = all;
    return fc
      .array(fc.subarray(all), { maxLength: 3 })
      .map((picked) => ({ active: active!, lists: picked }));
  });

  it("names every given digest but the active one, each once", async () => {
    await fc.assert(
      fc.property(lists, ({ active, lists: given }) => {
        const retired = suffixes(retiredDigestsBesides(active, ...given));
        expect(new Set(retired).size).toBe(retired.length);
        expect(retired).not.toContain(digestKeySuffix(active));
        const expected = new Set(given.flat().map(digestKeySuffix));
        expected.delete(digestKeySuffix(active));
        expect(new Set(retired)).toEqual(expected);
      }),
      RUNS,
    );
  });

  it("is idempotent, and the order of its lists does not matter", async () => {
    await fc.assert(
      fc.property(lists, ({ active, lists: given }) => {
        const once = retiredDigestsBesides(active, ...given);
        expect(suffixes(retiredDigestsBesides(active, once))).toEqual(suffixes(once));
        expect(new Set(suffixes(retiredDigestsBesides(active, ...[...given].reverse())))).toEqual(new Set(suffixes(once)));
      }),
      RUNS,
    );
  });

  it("keeps a digest the current posture no longer derives: a move never forgets an older copy", async () => {
    await fc.assert(
      fc.property(keyring, keyring, tenant, token, (before, after, t, tok) => {
        const recorded = retiredDigestsOf({ kind: "keyed", keyring: before, legacyRead: true }, t, tok);
        const posture: TokenDigestPosture = { kind: "keyed", keyring: after, legacyRead: true };
        const [active] = tokenDigestsOf(posture, t, tok);
        const merged = suffixes(retiredDigestsBesides(active, recorded, retiredDigestsOf(posture, t, tok)));
        for (const digest of recorded) {
          if (!sameDigest(digest, active)) expect(merged).toContain(digestKeySuffix(digest));
        }
      }),
      RUNS,
    );
  });
});

describe("digestCensusOf", () => {
  it("counts every record once by standing and once by label", async () => {
    const recorded = fc.array(fc.tuple(posture, tenant, token), { maxLength: 8 }).map((rows) =>
      rows.flatMap(([p, t, tok]) => [...tokenDigestsOf(p, t, tok), ...retiredDigestsOf(p, t, tok)]),
    );
    await fc.assert(
      fc.property(posture, recorded, (p, digests) => {
        const census = digestCensusOf(p, digests);
        expect(census.active + census.awaiting + census.unreadable).toBe(digests.length);
        expect(Object.values(census.byLabel).reduce((a, b) => a + b, 0)).toBe(digests.length);
        expect(Object.isFrozen(census) && Object.isFrozen(census.byLabel)).toBe(true);
      }),
      RUNS,
    );
  });
});

describe("boot reports", () => {
  it("the posture report names the active kid and never a key", async () => {
    await fc.assert(
      fc.property(keyedPosture, fc.constantFrom("info" as const, "warn" as const), (p, level) => {
        const report = tokenDigestPostureReportOf(p, level);
        expect(report.level).toBe("info");
        if (p.kind === "keyed") {
          expect(report.message).toContain(`'${p.keyring.active}'`);
          for (const key of p.keyring.keys.values()) expect(report.message).not.toContain(base64(key));
        }
      }),
      RUNS,
    );
  });

  it("an unkeyed posture is reported at the caller's level", () => {
    for (const level of ["info", "warn"] as const) {
      expect(tokenDigestPostureReportOf(UNKEYED_POSTURE, level)).toMatchObject({ level, message: expect.stringContaining("unkeyed SHA-256") });
    }
  });

  it("warns for unreadable records, informs for awaiting ones, and says when all are active", () => {
    expect(digestCensusReportsOf({ active: 2, awaiting: 0, unreadable: 0, byLabel: {} })).toEqual([
      { level: "info", message: "[token-store] all 2 team-token records are under the active digest" },
    ]);
    const mixed = digestCensusReportsOf({ active: 1, awaiting: 2, unreadable: 3, byLabel: {} });
    expect(mixed.map((r) => r.level)).toEqual(["warn", "info"]);
    expect(mixed[0]!.message).toContain("3 of 6");
    expect(mixed[1]!.message).toContain("2 of 6");
  });
});

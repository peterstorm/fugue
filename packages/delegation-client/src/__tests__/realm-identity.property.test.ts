/**
 * realmIdentityOf and accountFor:
 *
 *   - round trip: a realm token naming entra_oid and entra_tid, in any letter
 *     case, reads back as that identity, lowercased
 *   - total: any string reads as an identity or a fault naming why, never a
 *     throw, and no fault carries the token
 *   - accountFor returns only an account whose object id and tenant are the
 *     identity's (case blind), and returns one whenever one is there, in any
 *     order of the accounts
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { accountFor, realmIdentityOf, type RealmIdentity } from "../realm-identity.js";
import { guidArb, jwtOf } from "./wire.js";

const identityOf = (oid: string, tid: string): RealmIdentity => {
  const read = realmIdentityOf(jwtOf({ entra_oid: oid, entra_tid: tid }));
  if (!read.ok) throw new Error("identity expected");
  return read.value;
};

describe("realmIdentityOf", () => {
  test("round trip: the claims a realm token names read back, lowercased, whatever else it carries", async () => {
    await fc.assert(
      fc.property(guidArb, guidArb, fc.dictionary(fc.stringMatching(/^[a-z]{1,8}$/), fc.jsonValue()), (oid, tid, others) => {
        expect<unknown>(realmIdentityOf(jwtOf({ ...others, entra_oid: oid, entra_tid: tid }))).toEqual({ ok: true, value: { oid: oid.toLowerCase(), tid: tid.toLowerCase() } });
      }),
    );
  });

  test("a token without both claims as GUIDs names no identity", async () => {
    await fc.assert(
      fc.property(guidArb, fc.constantFrom("entra_oid", "entra_tid"), fc.oneof(fc.constant(undefined), fc.string(), fc.integer()), (id, field, value) => {
        fc.pre(typeof value !== "string" || !/^[0-9a-f-]{36}$/i.test(value));
        const claims = { entra_oid: id, entra_tid: id, [field]: value };
        expect<unknown>(realmIdentityOf(jwtOf(claims))).toEqual({ ok: false, error: { kind: "realm-token-unreadable", why: "no-entra-identity" } });
      }),
    );
  });

  test("total: any string reads as an identity or a fault naming why, and no fault carries the token", async () => {
    await fc.assert(
      fc.property(fc.oneof(fc.string(), fc.string().map((s) => `a.${s}.b`), fc.base64String().map((s) => `a.${s}.b`)), (token) => {
        const read = realmIdentityOf(token);
        if (read.ok) return;
        expect(["not-a-jwt", "payload-not-json", "no-entra-identity"]).toContain(read.error.why);
        if (token.length > 3) expect(JSON.stringify(read.error)).not.toContain(token);
      }),
    );
    expect<unknown>(realmIdentityOf(`a.${Buffer.from("not json").toString("base64url")}.b`)).toEqual({ ok: false, error: { kind: "realm-token-unreadable", why: "payload-not-json" } });
    expect<unknown>(realmIdentityOf("opaque")).toEqual({ ok: false, error: { kind: "realm-token-unreadable", why: "not-a-jwt" } });
  });
});

describe("accountFor", () => {
  const accountArb = fc.record({ localAccountId: guidArb, tenantId: guidArb, username: fc.string() });

  test("only an account whose object id and tenant are the identity's, case blind; one whenever one is there, in any order", async () => {
    await fc.assert(
      fc.property(fc.array(accountArb, { maxLength: 6 }), guidArb, guidArb, fc.boolean(), fc.nat(), (others, oid, tid, present, at) => {
        const identity = identityOf(oid, tid);
        const mine = { localAccountId: oid.toUpperCase(), tenantId: tid, username: "me" };
        const accounts = present ? [...others.slice(0, at % (others.length + 1)), mine, ...others.slice(at % (others.length + 1))] : others;
        const found = accountFor(accounts, identity);
        const anyMatch = accounts.some((a) => a.localAccountId.toLowerCase() === identity.oid && a.tenantId.toLowerCase() === identity.tid);
        expect(found !== undefined).toBe(anyMatch);
        if (found !== undefined) {
          expect(found.localAccountId.toLowerCase()).toBe(identity.oid);
          expect(found.tenantId.toLowerCase()).toBe(identity.tid);
        }
        expect(accountFor([...accounts].reverse(), identity) !== undefined).toBe(anyMatch);
      }),
    );
  });

  test("the same object id in another tenant is another account", async () => {
    await fc.assert(
      fc.property(guidArb, guidArb, guidArb, (oid, tid, otherTid) => {
        fc.pre(tid.toLowerCase() !== otherTid.toLowerCase());
        expect(accountFor([{ localAccountId: oid, tenantId: otherTid }], identityOf(oid, tid))).toBeUndefined();
      }),
    );
  });
});

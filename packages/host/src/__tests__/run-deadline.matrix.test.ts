/**
 * INV-8 matrix: the run deadline is fixed at establishment and never extended.
 *
 * This file covers the owner, `domain/delegated-custody.ts`, through its own
 * entry points. It generates establishments, re-authorization times and
 * custody maxima, and asserts:
 *
 *   - establishment: `openDelegationWindow` sets deadline = t + window and
 *     custody expiry = `custodyExpiryFor(t, max, deadline)`, the one expiry rule
 *   - re-authorization: `renewDelegationWindow` and `renewedAuthority` (the only
 *     builder of a re-established authority) keep the deadline through any
 *     sequence of re-authorizations and bound every custody expiry by it and by
 *     now + custodySecondsToMs(max); the reestablish guard and
 *     `reauthorizationOpen` agree on when the window is open
 *   - the custody max: `parseCustodySeconds` admits only whole seconds up to
 *     the run TTL
 *   - the record TTL: `parseRecordTtlSeconds` admits only whole seconds > 0, so
 *     the TTL a re-authorized custody is bounded by is never zero or unbounded
 *   - redeem: from the custody expiry on, `beginRedeem` reads nothing and
 *     `reauthorizationReasonOf` answers custody-expired
 *   - the run-store boundary: `parseDelegationWindow` refuses an expiry past
 *     its deadline; `planReauthorizedRecord` (IN-23) persists only a renewal
 *     that keeps the record's deadline, and refuses a moved deadline, another
 *     run, custody sealed under any binding but the re-established authority's,
 *     a closed window and custody outliving the record
 *
 * The establishment row drives the sibling `adapters/delegation-establishment.ts`
 * over fake transports (realm mint, Entra on-behalf-of), the real custody
 * cipher and the in-memory custody store:
 *
 *   - `establishDelegation` sets the deadline once, through
 *     `openDelegationWindow(t, window, max)` at its one post-exchange clock
 *     read, so however long the exchange takes the deadline is t + window
 *   - `reestablishDelegation` returns the same deadline through any sequence of
 *     re-authorizations, and a custody expiry of `custodyExpiryFor(t, max,
 *     deadline)`, never past the deadline nor t + max
 *
 * A mutant owner adding time to the deadline, or deriving the expiry from
 * now + max alone, fails here.
 *
 * The run-store sibling row (LC-2) drives `hitl/adapters/run-store.ts` over an
 * in-memory HitlRedisPort: a park `awaiting-reauthorization`, its
 * `reauthorized` mark and the resume persist only LC-2's status fields, never
 * a deadline, re-establishment afterwards still answers the established one,
 * and a status smuggling a deadline is read back without it. The record's
 * authority is the deadline's one home at rest: a delegated run's persisted
 * authority round-trips unchanged through those writes, and an authority
 * smuggling a second deadline (or missing its initiator's principal) is
 * refused as corrupt. Its re-authorization commit, markReauthorized, writes
 * the record under the re-established authority, whose deadline is the
 * established one, beside the custody, TTL from the commit's own clock read;
 * a Reestablished whose deadline moved is refused before any write, and under
 * one second of custody left at the commit is window-closed (IN-13), zero
 * keys written.
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { dagId as dagIdOf, nodeId as nodeIdOf, ok, runId as runIdOf, type Result } from "@fuguejs/framework";
import { createCustodyCipher } from "../adapters/custody-cipher.js";
import { establishDelegation, reestablishDelegation } from "../adapters/delegation-establishment.js";
import type { AgentClientId, Team } from "../domain/auth.js";
import type {
  AcquiredCredential,
  EntraAgentAuthority,
  EntraIdentityRef,
  FederatedAssertion,
  RealmAssertionMint,
} from "../domain/capability-authority-contract.js";
import type {
  CustodyBinding,
  EstablishDelegationDeps,
  HeldFor,
  RecordVersion,
  Reestablished,
  ReestablishDelegationDeps,
  SealedFor,
} from "../domain/delegated-custody-contract.js";
import type { ReauthorizationReason } from "../domain/capability-authority-contract.js";
import { markTeam } from "../domain/auth.js";
import { unbrokeredAccessOf } from "../domain/run-authority.js";
import { redactSecret } from "../domain/redacted-secret.js";
import { createRedisRunStore } from "../hitl/adapters/run-store.js";
import { createRunLeaseAuthority } from "../hitl/ports.js";
import type { RunStatusUpdate } from "../hitl/run-status.js";
import { tryRunTimestampMs } from "../hitl/types.js";
import { createInMemoryRedis } from "./acceptance/support/identity-fakes.js";
import { createDelegatedCustodyStoreFake } from "./fixtures/delegated-custody-store-fake.js";
import {
  beginRedeem,
  custodyBindingOf,
  custodyExpiryFor,
  custodySecondsToMs,
  custodyTtlSecOf,
  openDelegationWindow,
  parseCustodySeconds,
  parseDelegationWindow,
  parseRecordTtlSeconds,
  planReauthorizedRecord,
  reauthorizationOpen,
  reauthorizationReasonOf,
  renewDelegationWindow,
  renewedAuthority,
  transitionCustody,
  type RecordTtlSeconds,
} from "../domain/delegated-custody.js";
import { addDuration, durationOfMs, epochMsOf } from "../domain/duration.js";
import type {
  AdmittedCapability,
  AdmittedRun,
  BoundAuthority,
  CustodyKeyring,
  CustodySeconds,
  DelegatingAccess,
  DelegatingEntraLeg,
  DelegationWindow,
  EntraClientId,
  EntraObjectId,
  EntraTenantId,
  EpochMs,
  PendingPlan,
  RunAuthority,
  RealmSubject,
  UserDelegatedAuthority,
  VerifiedDelegationGrant,
} from "../domain/run-authority-contract.js";
import type { TenantId } from "../domain/tenant-id.js";

// ── Generated establishments and re-authorizations ───────────────────────────

const RUN_TTL_SEC = 604_800;

const unwrap = <T, E>(r: Result<T, E>): T => {
  if (!r.ok) throw new Error(`expected Ok, got ${JSON.stringify(r.error)}`);
  return r.value;
};

const capOf = (seconds: number): CustodySeconds => unwrap(parseCustodySeconds(seconds, RUN_TTL_SEC));
const recordTtlOf = (seconds: number): RecordTtlSeconds => unwrap(parseRecordTtlSeconds(seconds));

/** Stands in for the BoundAuthority establishDelegation returns; its window is the owner's openDelegationWindow. */
const boundOf = (delegation: DelegationWindow, id = "run-1"): BoundAuthority<UserDelegatedAuthority> =>
  ({
    runId: runIdOf(id),
    authority: {
      kind: "user-delegated",
      agentClientId: "agent-a" as AgentClientId,
      initiator: {
        realmSub: "realm-user-1" as RealmSubject,
        entra: { oid: "00000000-0000-4000-8000-000000000001" as EntraObjectId, tid: "00000000-0000-4000-8000-0000000000aa" as EntraTenantId },
      },
      access: { kind: "delegating", passThrough: new Set<string>() } as unknown as DelegatingAccess,
      delegation,
    },
  }) as BoundAuthority<UserDelegatedAuthority>;

/** Stands in for CustodyCipher.seal: ciphertext only, under the binding. */
const sealedFor = (bound: BoundAuthority<UserDelegatedAuthority>): SealedFor =>
  ({ binding: custodyBindingOf(bound), credential: { kid: "k1", iv: "aXY", ciphertext: "Y2lwaGVy" } }) as SealedFor;

const instantArb = fc.integer({ min: 1_600_000_000_000, max: 2_000_000_000_000 });
const capSecondsArb = fc.oneof(fc.integer({ min: 1, max: RUN_TTL_SEC }), fc.constantFrom(1, 60, 3600, RUN_TTL_SEC));
const capArb = capSecondsArb.map(capOf);
/** Run windows from zero to twice the run TTL, so the deadline lands both before and after now + max. */
const windowArb = fc.oneof(fc.integer({ min: 0, max: 2 * RUN_TTL_SEC * 1000 }), fc.constantFrom(0, 999, 1000, RUN_TTL_SEC * 1000));
/** Re-authorization offsets from the previous instant, some past the deadline. */
const reauthorizationsArb = fc.array(fc.tuple(fc.integer({ min: 0, max: 3 * 24 * 3_600_000 }), capArb), { minLength: 1, maxLength: 6 });

const establishmentArb = fc.record({ t: instantArb, windowMs: windowArb, cap: capArb });

type Establishment = { readonly t: number; readonly windowMs: number; readonly cap: CustodySeconds };
const establish = ({ t, windowMs, cap }: Establishment): DelegationWindow => openDelegationWindow(epochMsOf(t), durationOfMs(windowMs), cap);

/** The custody expiry INV-8 allows at `now` under `max`: never past the deadline, never past now + max. */
const expectBounded = (w: DelegationWindow, now: EpochMs, max: CustodySeconds, deadline: EpochMs): void => {
  expect(w.runDeadlineMs).toBe(deadline);
  expect(w.custodyExpiresAtMs).toBeLessThanOrEqual(deadline);
  expect(w.custodyExpiresAtMs).toBeLessThanOrEqual(addDuration(now, custodySecondsToMs(max)));
  expect(w.custodyExpiresAtMs).toBe(epochMsOf(Math.min(now + max * 1000, deadline)));
};

// ── Owner rows ───────────────────────────────────────────────────────────────

describe("INV-8 owner: establishment fixes the deadline", () => {
  test("openDelegationWindow: deadline = t + window, custody expiry = min(t + max, deadline)", () => {
    fc.assert(
      fc.property(establishmentArb, (e) => {
        const w = establish(e);
        expectBounded(w, epochMsOf(e.t), e.cap, epochMsOf(e.t + e.windowMs));
      }),
    );
  });

  test("the window clamps the expiry to the deadline: a max reaching past it, at establishment or any later renewal, lands exactly on it", () => {
    fc.assert(
      fc.property(instantArb, capArb, fc.integer({ min: 1, max: 3_600_000 }), fc.integer({ min: 0, max: 3 * RUN_TTL_SEC * 1000 }), (t, max, short, later) => {
        const deadline = t + Math.max(0, max * 1000 - short);
        const w = openDelegationWindow(epochMsOf(t), durationOfMs(deadline - t), max);
        expect<number>(w.custodyExpiresAtMs).toBe(deadline);
        // A renewal at or past where now + max meets the deadline: the deadline, never later.
        const at = epochMsOf(Math.max(t + later, deadline - max * 1000));
        expect<number>(renewDelegationWindow(w, at, max).custodyExpiresAtMs).toBe(deadline);
        expect<number>(renewedAuthority(boundOf(w), at, max).authority.delegation.custodyExpiresAtMs).toBe(deadline);
      }),
    );
  });

  test("custodyExpiryFor is the one expiry rule: the bound is the deadline whenever it is the nearer one", () => {
    fc.assert(
      fc.property(instantArb, capArb, fc.integer({ min: 0, max: 2 * RUN_TTL_SEC * 1000 }), (now, max, ahead) => {
        const deadline = epochMsOf(now + ahead);
        const expiry = custodyExpiryFor(epochMsOf(now), max, deadline);
        expect(expiry).toBe(epochMsOf(ahead < max * 1000 ? now + ahead : now + max * 1000));
      }),
    );
  });
});

describe("INV-8 owner: re-authorization never moves the deadline", () => {
  test("renewDelegationWindow and renewedAuthority keep the deadline across any sequence of re-authorizations", () => {
    fc.assert(
      fc.property(establishmentArb, reauthorizationsArb, (e, steps) => {
        const deadline = epochMsOf(e.t + e.windowMs);
        let bound = boundOf(establish(e));
        let window = bound.authority.delegation;
        let now = e.t;
        for (const [elapsed, max] of steps) {
          now += elapsed;
          const at = epochMsOf(now);
          window = renewDelegationWindow(window, at, max);
          bound = renewedAuthority(bound, at, max);
          expectBounded(window, at, max, deadline);
          expectBounded(bound.authority.delegation, at, max, deadline);
          expect(bound.authority.delegation).toEqual(window);
          expect(bound.runId).toBe(runIdOf("run-1"));
        }
      }),
    );
  });

  test("a re-established custody's TTL never reaches past the deadline", () => {
    fc.assert(
      fc.property(establishmentArb, fc.integer({ min: 0, max: 3 * RUN_TTL_SEC * 1000 }), capArb, (e, elapsed, max) => {
        const at = epochMsOf(e.t + elapsed);
        const renewed = renewedAuthority(boundOf(establish(e)), at, max);
        const ttl = custodyTtlSecOf(custodyBindingOf(renewed).expiresAtMs, at);
        expect(at + ttl * 1000).toBeLessThanOrEqual(e.t + e.windowMs);
      }),
    );
  });

  test("the reestablish guard accepts exactly the renewals with at least a second left before the deadline", () => {
    fc.assert(
      fc.property(establishmentArb, fc.integer({ min: 0, max: 3 * RUN_TTL_SEC * 1000 }), capArb, (e, elapsed, max) => {
        const at = epochMsOf(e.t + elapsed);
        const renewed = renewedAuthority(boundOf(establish(e)), at, max);
        const held = transitionCustody({ kind: "revoked", reason: "refused" }, { kind: "reestablish", sealed: sealedFor(renewed), nowMs: at, cap: max });
        // The renewed expiry is min(at + max, deadline) and max ≥ 1 s, so the guard passes iff the window is open.
        expect(held.ok).toBe(reauthorizationOpen(renewed.authority.delegation, at));
        expect(held.ok).toBe(e.t + e.windowMs - at >= 1000);
      }),
    );
  });

  test("the reestablish guard refuses cap-exceeded exactly when the sealed expiry reaches past now + the guard's max", () => {
    fc.assert(
      fc.property(establishmentArb, fc.integer({ min: 0, max: RUN_TTL_SEC * 1000 }), capArb, capArb, (e, elapsed, sealedMax, guardMax) => {
        const at = epochMsOf(e.t + elapsed);
        const renewed = renewedAuthority(boundOf(establish(e)), at, sealedMax);
        const expiry = renewed.authority.delegation.custodyExpiresAtMs;
        const held = transitionCustody({ kind: "absent" }, { kind: "reestablish", sealed: sealedFor(renewed), nowMs: at, cap: guardMax });
        if (custodyTtlSecOf(expiry, at) < 1) expect(held).toEqual({ ok: false, error: { kind: "past-expiry" } });
        else if (expiry > addDuration(at, custodySecondsToMs(guardMax))) expect(held).toEqual({ ok: false, error: { kind: "cap-exceeded" } });
        else expect(held.ok).toBe(true);
      }),
    );
  });

  test("reauthorizationOpen reads the deadline, never the custody expiry", () => {
    fc.assert(
      fc.property(establishmentArb, fc.integer({ min: -2000, max: 2000 }), (e, offset) => {
        const w = establish(e);
        const at = epochMsOf(Math.max(0, w.runDeadlineMs + offset));
        expect(reauthorizationOpen(w, at)).toBe(w.runDeadlineMs - at >= 1000);
      }),
    );
  });
});

describe("INV-8 owner: the custody max that bounds every expiry", () => {
  test("parseCustodySeconds admits exactly the whole seconds 0 < s ≤ the run TTL, so no max reaches past the run record", () => {
    fc.assert(
      fc.property(fc.integer({ min: 60, max: 2 * RUN_TTL_SEC }), fc.integer({ min: -5, max: 3 * RUN_TTL_SEC }), (runTtlSec, s) => {
        const parsed = parseCustodySeconds(s, runTtlSec);
        if (s <= 0) expect(parsed).toEqual({ ok: false, error: { kind: "custody-max-invalid", maxSec: s } });
        else if (s > runTtlSec) expect(parsed).toEqual({ ok: false, error: { kind: "custody-max-exceeds-run-ttl", maxSec: s, runTtlSec } });
        else expect(parsed).toEqual({ ok: true, value: s as CustodySeconds });
      }),
    );
  });

  test("a fractional or non-finite max is refused: the expiry bound is whole seconds", () => {
    for (const s of [0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(parseCustodySeconds(s, RUN_TTL_SEC)).toEqual({ ok: false, error: { kind: "custody-max-invalid", maxSec: s } });
    }
  });
});

describe("INV-8 owner: the record TTL that bounds a re-authorized custody", () => {
  test("parseRecordTtlSeconds admits exactly the whole seconds > 0, unchanged", () => {
    fc.assert(
      fc.property(fc.oneof(fc.integer({ min: -5, max: 3 * RUN_TTL_SEC }), fc.double()), (s) => {
        const parsed = parseRecordTtlSeconds(s);
        if (Number.isInteger(s) && s > 0) expect<number>(unwrap(parsed)).toBe(s);
        else expect(parsed).toEqual({ ok: false, error: { kind: "record-ttl-invalid", ttlSec: s } });
      }),
    );
  });

  test("zero, negative, fractional and non-finite record TTLs are refused; one second is admitted", () => {
    for (const s of [0, -1, 0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(parseRecordTtlSeconds(s)).toEqual({ ok: false, error: { kind: "record-ttl-invalid", ttlSec: s } });
    }
    expect<number>(unwrap(parseRecordTtlSeconds(1))).toBe(1);
  });
});

describe("INV-8 owner: no redeem outlives the custody expiry the deadline bounds", () => {
  test("from the renewed custody expiry on, a redeem reads nothing and an absent custody reads custody-expired", () => {
    fc.assert(
      fc.property(establishmentArb, fc.integer({ min: 0, max: 3 * RUN_TTL_SEC * 1000 }), capArb, fc.integer({ min: -3000, max: 3000 }), (e, elapsed, max, offset) => {
        const renewed = renewedAuthority(boundOf(establish(e)), epochMsOf(e.t + elapsed), max);
        const binding = custodyBindingOf(renewed);
        const at = epochMsOf(Math.max(0, binding.expiresAtMs + offset));
        const expired = at >= binding.expiresAtMs;
        expect(beginRedeem({ binding, nowMs: at })).toEqual(
          expired
            ? { kind: "finish", result: { kind: "fault", fault: { kind: "reauthorization-required", reason: "custody-expired" } }, log: [] }
            : { kind: "perform", context: { binding, nowMs: at }, progress: { kind: "read" } },
        );
        expect(reauthorizationReasonOf({ kind: "absent" }, binding, at)).toBe(expired ? "custody-expired" : "custody-absent");
        // Past the run deadline the custody expiry has always passed.
        if (at >= e.t + e.windowMs) expect(expired).toBe(true);
      }),
    );
  });
});

describe("INV-8 owner: the run-store boundary", () => {
  test("parseDelegationWindow accepts a persisted window iff its expiry is not after its deadline, and keeps both", () => {
    fc.assert(
      fc.property(instantArb, fc.integer({ min: -RUN_TTL_SEC * 1000, max: 10_000 }), (deadline, offset) => {
        const parsed = parseDelegationWindow({ runDeadlineMs: deadline, custodyExpiresAtMs: deadline + offset });
        if (offset > 0) {
          expect(parsed).toEqual({ ok: false, error: "authority-corrupt" });
          return;
        }
        expect(parsed).toEqual({ ok: true, value: { runDeadlineMs: deadline, custodyExpiresAtMs: deadline + offset } as DelegationWindow });
      }),
    );
  });

  test("planReauthorizedRecord persists a renewal with the record's deadline and refuses every moved one", () => {
    const RECORD_TTL_SEC = RUN_TTL_SEC;
    const version = { runId: runIdOf("run-1"), key: "fugue:t:run:run-1", raw: "{}" } as RecordVersion;
    fc.assert(
      fc.property(
        establishmentArb,
        fc.integer({ min: 0, max: RUN_TTL_SEC * 1000 }),
        capArb,
        fc.integer({ min: -3_600_000, max: 3_600_000 }),
        (e, elapsed, max, shift) => {
          const recorded = boundOf(establish(e));
          const at = epochMsOf(e.t + elapsed);
          const renewed = renewedAuthority(recorded, at, max);
          const moved =
            shift === 0
              ? renewed
              : boundOf(
                  unwrap(
                    parseDelegationWindow({
                      runDeadlineMs: Math.max(0, renewed.authority.delegation.runDeadlineMs + shift),
                      custodyExpiresAtMs: Math.min(
                        renewed.authority.delegation.custodyExpiresAtMs,
                        Math.max(0, renewed.authority.delegation.runDeadlineMs + shift),
                      ),
                    }),
                  ),
                );
          const reestablished = { bound: moved, held: { kind: "held", sealed: sealedFor(moved) } as HeldFor } as Reestablished;
          const planned = planReauthorizedRecord(
            { version, authority: recorded.authority, ttlSec: recordTtlOf(RECORD_TTL_SEC), encodeWith: (authority) => JSON.stringify(authority.delegation) },
            reestablished,
            at,
          );
          if (shift !== 0) {
            expect(planned).toEqual({ ok: false, error: { kind: "deadline-changed" } });
            return;
          }
          if (!reauthorizationOpen(renewed.authority.delegation, at)) {
            expect(planned).toEqual({ ok: false, error: { kind: "window-closed" } });
            return;
          }
          expect(planned.ok).toBe(true);
          if (planned.ok) {
            const persisted = unwrap(parseDelegationWindow(JSON.parse(planned.value.value)));
            expect(persisted.runDeadlineMs).toBe(recorded.authority.delegation.runDeadlineMs);
          }
        },
      ),
    );
  });

  describe("planReauthorizedRecord's other refusals write nothing either", () => {
    const T = 1_900_000_000_000;
    const recorded = boundOf(openDelegationWindow(epochMsOf(T), durationOfMs(RUN_TTL_SEC * 1000), capOf(3600)));
    const versionOf = (id: string) => ({ runId: runIdOf(id), key: `fugue:t:run:${id}`, raw: "{}" }) as RecordVersion;
    const recordOf = (ttlSec = RUN_TTL_SEC, id = "run-1") => ({
      version: versionOf(id),
      authority: recorded.authority,
      ttlSec: recordTtlOf(ttlSec),
      encodeWith: (authority: UserDelegatedAuthority) => JSON.stringify(authority.delegation),
    });
    const reestablishedOf = (bound: BoundAuthority<UserDelegatedAuthority>, sealedUnder = bound) =>
      ({ bound, held: { kind: "held", sealed: sealedFor(sealedUnder) } as HeldFor }) as Reestablished;

    test("a Reestablished of another run, by its bound alone or by its sealed binding alone: run-mismatch", () => {
      const at = epochMsOf(T + 1000);
      const renewed = renewedAuthority(recorded, at, capOf(3600));
      const otherRun = boundOf(renewed.authority.delegation, "run-2");
      const mismatch = { ok: false, error: { kind: "invariant-violated", check: "run-mismatch" } } as const;
      expect(planReauthorizedRecord(recordOf(), reestablishedOf(otherRun, renewed), at)).toEqual(mismatch);
      expect(planReauthorizedRecord(recordOf(), reestablishedOf(renewed, otherRun), at)).toEqual(mismatch);
      expect(planReauthorizedRecord(recordOf(RUN_TTL_SEC, "run-2"), reestablishedOf(renewed), at)).toEqual(mismatch);
      expect(planReauthorizedRecord(recordOf(), reestablishedOf(renewed), at).ok).toBe(true);
    });

    test("a held sealed under any binding but the re-established authority's (agent, initiator or expiry): custody-binding-mismatch", () => {
      fc.assert(
        fc.property(fc.integer({ min: 1, max: 3_600_000 }), fc.boolean(), capArb, (shift, later, max) => {
          const at = epochMsOf(T + 1000);
          const renewed = renewedAuthority(recorded, at, max);
          const binding = custodyBindingOf(renewed);
          const mismatch = { ok: false, error: { kind: "custody-binding-mismatch" } } as const;
          const sealedUnder = (b: CustodyBinding) =>
            ({ bound: renewed, held: { kind: "held", sealed: { binding: b, credential: sealedFor(renewed).credential } as SealedFor } as HeldFor }) as Reestablished;
          // An expiry the re-established authority does not carry, nearer or farther: the deadline-bounded one is the only one committed.
          const moved = epochMsOf(later ? binding.expiresAtMs + shift : binding.expiresAtMs - shift);
          expect(planReauthorizedRecord(recordOf(), sealedUnder({ ...binding, expiresAtMs: moved } as CustodyBinding), at)).toEqual(mismatch);
          expect(planReauthorizedRecord(recordOf(), sealedUnder({ ...binding, agentClientId: "agent-b" } as CustodyBinding), at)).toEqual(mismatch);
          expect(
            planReauthorizedRecord(recordOf(), sealedUnder({ ...binding, entra: { ...binding.entra, oid: "00000000-0000-4000-8000-000000000002" } } as CustodyBinding), at),
          ).toEqual(mismatch);
          expect(
            planReauthorizedRecord(recordOf(), sealedUnder({ ...binding, entra: { ...binding.entra, tid: "00000000-0000-4000-8000-0000000000bb" } } as CustodyBinding), at),
          ).toEqual(mismatch);
          expect(planReauthorizedRecord(recordOf(), sealedUnder(binding), at).ok).toBe(true);
        }),
      );
    });

    test("under one second of custody TTL left at the commit's own clock: window-closed", () => {
      fc.assert(
        fc.property(fc.integer({ min: 0, max: 5000 }), capArb, (late, max) => {
          const at = epochMsOf(T + 1000);
          const renewed = renewedAuthority(recorded, at, max);
          const commitAt = epochMsOf(renewed.authority.delegation.custodyExpiresAtMs - 1000 + late);
          const planned = planReauthorizedRecord(recordOf(), reestablishedOf(renewed), commitAt);
          if (late === 0) expect(planned.ok).toBe(true);
          else expect(planned).toEqual({ ok: false, error: { kind: "window-closed" } });
        }),
      );
    });

    test("custody whose TTL exceeds the record's: custody-outlives-record", () => {
      fc.assert(
        fc.property(capArb, fc.integer({ min: -3, max: 3 }), (max, delta) => {
          const at = epochMsOf(T + 1000);
          const renewed = renewedAuthority(recorded, at, max);
          const custodyTtl = custodyTtlSecOf(renewed.authority.delegation.custodyExpiresAtMs, at);
          // A record TTL is whole seconds > 0 (parseRecordTtlSeconds), so the smallest record is one second.
          const recordTtl = Math.max(1, custodyTtl + delta);
          const planned = planReauthorizedRecord(recordOf(recordTtl), reestablishedOf(renewed), at);
          if (recordTtl >= custodyTtl) expect(planned.ok).toBe(true);
          else expect(planned).toEqual({ ok: false, error: { kind: "invariant-violated", check: "custody-outlives-record" } });
        }),
      );
    });
  });
});

// ── Sibling row: establishment (adapters/delegation-establishment.ts) ────────

/**
 * Fake transports and a controllable clock: the realm mint and Entra answer at
 * once, the on-behalf-of exchange advancing the clock, so the
 * post-exchange read is observable. Custody is the real cipher over the
 * in-memory store.
 */
const establishmentWorld = (start: number, cap: CustodySeconds, exchangeMs: number) => {
  let nowMs = start;
  const clock = (): EpochMs => epochMsOf(nowMs);
  const capability = { name: "msgraph:sites.read", resource: "graph" } as AdmittedCapability;
  const identity = { model: "app-registration", tenant: "00000000-0000-4000-8000-0000000000aa", identity: "11111111-1111-4111-8111-111111111111" } as EntraIdentityRef;
  const keys = { active: "k1", keys: new Map([["k1", crypto.getRandomValues(new Uint8Array(32))]]) } as unknown as CustodyKeyring;
  const leg = {
    kind: "wired",
    directory: { model: "app-registration", tenant: identity.tenant, agents: new Map([["agent-a", identity.identity as EntraClientId]]) },
    delegation: { kind: "wired", keys, maxSec: cap, clients: new Set(), scope: "access_as_user" },
  } as unknown as DelegatingEntraLeg;
  const mint: RealmAssertionMint = {
    mintFederationAssertion: async (_agent, admitted) => ok({ token: redactSecret("assertion"), capability: admitted } as FederatedAssertion),
  };
  const credential = { accessToken: redactSecret("access"), expiresInSec: 3600 } as unknown as AcquiredCredential;
  let issued = 0;
  const entra: EntraAgentAuthority = {
    acquireApp: async () => {
      throw new Error("establishment never acquires app authority");
    },
    establishDelegation: async () => {
      nowMs += exchangeMs;
      issued += 1;
      return ok({ access: credential, refresh: redactSecret(`refresh-${issued}`) });
    },
    redeemDelegation: async () => {
      throw new Error("establishment never redeems");
    },
  };
  const store = createDelegatedCustodyStoreFake({ tenant: "acme" as TenantId, now: clock });
  const shared = {
    identityOf: () => ok(identity),
    assignedScopes: () => new Set([capability.name]),
    mint,
    entra,
    cipher: createCustodyCipher(keys),
    leg,
    now: clock,
  };
  const establishDeps: EstablishDelegationDeps = { ...shared, custody: store };
  const reestablishDeps: ReestablishDelegationDeps = { ...shared, custody: store };
  const admitted = {
    runId: runIdOf("run-1"),
    dagId: dagIdOf("dag-1"),
    ownerTeam: "team-a" as Team,
    plan: {
      kind: "user-delegated-pending",
      agentClientId: "agent-a" as AgentClientId,
      initiator: boundOf(openDelegationWindow(epochMsOf(start), durationOfMs(1000), cap)).authority.initiator,
      access: {
        kind: "delegating",
        delegated: new Map([[capability.name, { mode: "delegated", capability }]]),
        app: new Map(),
        passThrough: new Set<string>(),
      } as unknown as DelegatingAccess,
      grant: { token: redactSecret("user-token") } as unknown as VerifiedDelegationGrant,
    },
  } as AdmittedRun<PendingPlan>;
  return {
    establishDeps,
    reestablishDeps,
    admitted,
    grant: admitted.plan.grant,
    now: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
};

describe("INV-8 sibling: establishment sets the deadline once, re-establishment keeps it", () => {
  test("establishDelegation: deadline = t + window at its post-exchange read t, through openDelegationWindow, however long the exchange", async () => {
    await fc.assert(
      fc.asyncProperty(establishmentArb, fc.integer({ min: 0, max: 30_000 }), async (e, exchangeMs) => {
        const world = establishmentWorld(e.t, e.cap, exchangeMs);
        const result = await establishDelegation(world.establishDeps, world.admitted, durationOfMs(e.windowMs));
        const t = epochMsOf(e.t + exchangeMs);
        if (e.windowMs < 1000) {
          expect(result).toEqual({ ok: false, error: { kind: "window-closed" } });
          return;
        }
        const bound = unwrap(result);
        expect(bound.runId).toBe(world.admitted.runId);
        expect(bound.authority.delegation).toEqual(openDelegationWindow(t, durationOfMs(e.windowMs), e.cap));
        expectBounded(bound.authority.delegation, t, e.cap, epochMsOf(t + e.windowMs));
        // A deadline taken before the exchange would be exchangeMs earlier: never.
        expect(bound.authority.delegation.runDeadlineMs - e.windowMs).toBe(t);
      }),
      { numRuns: 60 },
    );
  });

  test("reestablishDelegation returns the established deadline through any sequence of re-authorizations, the expiry custodyExpiryFor(t, max, deadline)", async () => {
    await fc.assert(
      fc.asyncProperty(establishmentArb, reauthorizationsArb, fc.integer({ min: 0, max: 5_000 }), async (e, steps, exchangeMs) => {
        fc.pre(e.windowMs >= 1000);
        const world = establishmentWorld(e.t, e.cap, exchangeMs);
        const established = unwrap(await establishDelegation(world.establishDeps, world.admitted, durationOfMs(e.windowMs)));
        const deadline = established.authority.delegation.runDeadlineMs;
        let bound = established;
        for (const [elapsed] of steps) {
          world.advance(elapsed);
          const result = await reestablishDelegation(world.reestablishDeps, bound, world.grant);
          const t = epochMsOf(world.now());
          if (deadline - t < 1000) {
            expect(result).toEqual({ ok: false, error: { kind: "window-closed" } });
            continue;
          }
          const { bound: renewed, held } = unwrap(result);
          expect(renewed.runId).toBe(established.runId);
          expectBounded(renewed.authority.delegation, t, e.cap, deadline);
          expect(renewed.authority.delegation.custodyExpiresAtMs).toBe(custodyExpiryFor(t, e.cap, deadline));
          expect(renewed.authority.delegation).toEqual(renewDelegationWindow(bound.authority.delegation, t, e.cap));
          expect(held.sealed.binding).toEqual(custodyBindingOf(renewed));
          bound = renewed;
        }
      }),
      { numRuns: 40 },
    );
  });
});

// ── Sibling row: the run store's LC-2 statuses (hitl/adapters/run-store.ts) ──

describe("INV-8 sibling: the run store's LC-2 statuses carry no deadline, so no status write moves one", () => {
  const TENANT_ID = "acme" as TenantId;
  const runKey = `fugue:${TENANT_ID}:hitl:run:run-1`;
  const lockKey = `fugue:${TENANT_ID}:hitl:lock:run-1`;
  const reasonArb = fc.constantFrom<ReauthorizationReason>("refused", "custody-expired", "custody-absent");
  const UNBROKERED: RunAuthority = { kind: "unbrokered", principal: { kind: "agent" }, access: unbrokeredAccessOf([]) };

  /** The run's record in the Redis run store over an in-memory HitlRedisPort, written under one held lease. */
  const runStoreOver = async (now: () => number, authority: RunAuthority = UNBROKERED) => {
    const memory = createInMemoryRedis();
    const leases = createRunLeaseAuthority();
    const store = createRedisRunStore(memory.redis, TENANT_ID, { ttlSec: RUN_TTL_SEC, now }, leases.verifier);
    const at = unwrap(tryRunTimestampMs(now()));
    unwrap(await store.create({
      runId: runIdOf("run-1"),
      dagId: dagIdOf("dag-1"),
      ownerTeam: markTeam("team-a"),
      input: null,
      authority,
      status: { kind: "queued" },
      checkpoint: "{}",
      createdAtMs: at,
      updatedAtMs: at,
    }));
    const locked = unwrap(await memory.redis.setNx(lockKey, "worker", { expiresInSec: 60 }));
    if (!locked) throw new Error("could not take the run lock");
    const lease = leases.issuer.issue(runIdOf("run-1"), "worker", new AbortController().signal);
    /** The status as it sits at rest, parsed from the raw record bytes. */
    const statusAtRest = async (): Promise<unknown> => {
      const raw = unwrap(await memory.redis.get(runKey));
      if (raw === null) throw new Error("record missing");
      const parsed: unknown = JSON.parse(raw);
      return typeof parsed === "object" && parsed !== null && "status" in parsed ? parsed.status : undefined;
    };
    return { store, lease, memory, statusAtRest };
  };

  test("park, re-authorized mark and resume through the store persist only LC-2's fields, and re-establishment afterwards still answers the established deadline", async () => {
    await fc.assert(
      fc.asyncProperty(establishmentArb, reasonArb, fc.integer({ min: 0, max: 60_000 }), async (e, reason, elapsed) => {
        fc.pre(e.windowMs >= 1000 + elapsed);
        const world = establishmentWorld(e.t, e.cap, 0);
        const established = unwrap(await establishDelegation(world.establishDeps, world.admitted, durationOfMs(e.windowMs)));
        const deadline = established.authority.delegation.runDeadlineMs;
        const run = await runStoreOver(world.now);
        const parked: RunStatusUpdate = { kind: "awaiting-reauthorization", nodeId: nodeIdOf("read-sites"), capability: "msgraph:sites.read", reason };
        const marked: RunStatusUpdate = { kind: "reauthorized", nodeId: nodeIdOf("read-sites") };

        unwrap(await run.store.setStatus(run.lease, { kind: "running" }));
        unwrap(await run.store.setStatus(run.lease, parked));
        expect(await run.statusAtRest()).toEqual(parked);
        world.advance(elapsed);
        unwrap(await run.store.setStatus(run.lease, marked));
        expect(await run.statusAtRest()).toEqual(marked);
        unwrap(await run.store.setStatus(run.lease, { kind: "running" }));

        const renewed = unwrap(await reestablishDelegation(world.reestablishDeps, established, world.grant));
        expect(renewed.bound.authority.delegation.runDeadlineMs).toBe(deadline);
        expect(renewed.bound.authority.delegation.custodyExpiresAtMs).toBeLessThanOrEqual(deadline);
      }),
      { numRuns: 30 },
    );
  });

  test("a persisted awaiting status smuggling a deadline is read back without it: the deadline has no second home", async () => {
    const run = await runStoreOver(() => 1_900_000_000_000);
    unwrap(await run.store.setStatus(run.lease, { kind: "running" }));
    const parked: RunStatusUpdate = { kind: "awaiting-reauthorization", nodeId: nodeIdOf("read-sites"), capability: "msgraph:sites.read", reason: "refused" };
    unwrap(await run.store.setStatus(run.lease, parked));
    const raw = unwrap(await run.memory.redis.get(runKey));
    if (raw === null) throw new Error("record missing");
    const record: unknown = JSON.parse(raw);
    if (typeof record !== "object" || record === null) throw new Error("record is not an object");
    unwrap(await run.memory.redis.set(runKey, JSON.stringify({ ...record, status: { ...parked, runDeadlineMs: 9_999_999_999_999 } })));

    const read = unwrap(await run.store.getMetadata(runIdOf("run-1")));
    expect(read?.status).toEqual(parked);
  });

  test("a delegated run's persisted authority (initiator and delegation window) round-trips through park, mark and resume unchanged: its deadline at rest is the established one, and re-establishment still answers it", async () => {
    await fc.assert(
      fc.asyncProperty(establishmentArb, reasonArb, fc.integer({ min: 0, max: 60_000 }), async (e, reason, elapsed) => {
        fc.pre(e.windowMs >= 1000 + elapsed);
        const world = establishmentWorld(e.t, e.cap, 0);
        const established = unwrap(await establishDelegation(world.establishDeps, world.admitted, durationOfMs(e.windowMs)));
        const deadline = established.authority.delegation.runDeadlineMs;
        const run = await runStoreOver(world.now, established.authority);
        const authorityAtRest = async () => unwrap(await run.store.getMetadata(runIdOf("run-1")))?.authority;

        unwrap(await run.store.setStatus(run.lease, { kind: "running" }));
        unwrap(await run.store.setStatus(run.lease, { kind: "awaiting-reauthorization", nodeId: nodeIdOf("read-sites"), capability: "msgraph:sites.read", reason }));
        expect(await authorityAtRest()).toEqual(established.authority);
        world.advance(elapsed);
        unwrap(await run.store.setStatus(run.lease, { kind: "reauthorized", nodeId: nodeIdOf("read-sites") }));
        unwrap(await run.store.setStatus(run.lease, { kind: "running" }));
        const atRest = await authorityAtRest();
        expect(atRest).toEqual(established.authority);
        expect(atRest?.kind === "user-delegated" && atRest.delegation.runDeadlineMs).toBe(deadline);

        const renewed = unwrap(await reestablishDelegation(world.reestablishDeps, established, world.grant));
        expect(renewed.bound.authority.initiator).toEqual(established.authority.initiator);
        expect(renewed.bound.authority.delegation.runDeadlineMs).toBe(deadline);
      }),
      { numRuns: 20 },
    );
  });

  test("a persisted authority smuggling a second deadline is refused as corrupt, and so is one whose initiator lost its Entra principal: the deadline has one home", async () => {
    const world = establishmentWorld(1_900_000_000_000, capOf(900), 0);
    const established = unwrap(await establishDelegation(world.establishDeps, world.admitted, durationOfMs(600_000)));
    const run = await runStoreOver(() => 1_900_000_000_000, established.authority);
    const raw = unwrap(await run.memory.redis.get(runKey));
    if (raw === null) throw new Error("record missing");
    const record = JSON.parse(raw) as { authority: { initiator: Record<string, unknown> } };
    expect(unwrap(await run.store.getMetadata(runIdOf("run-1")))?.authority).toEqual(established.authority);

    unwrap(await run.memory.redis.set(runKey, JSON.stringify({ ...record, authority: { ...record.authority, runDeadlineMs: 9_999_999_999_999 } })));
    expect((await run.store.getMetadata(runIdOf("run-1"))).ok).toBe(false);

    const { entra: _dropped, ...withoutPrincipal } = record.authority.initiator;
    unwrap(await run.memory.redis.set(runKey, JSON.stringify({ ...record, authority: { ...record.authority, initiator: withoutPrincipal } })));
    expect((await run.store.getMetadata(runIdOf("run-1"))).ok).toBe(false);
  });

  // ── markReauthorized: the run store's half of the fenced commit ─────────────

  const custodyKey = `fugue:${TENANT_ID}:authority:custody:run-1`;

  /** A delegated run established at e.t, its record parked in the Redis run store. */
  const parkedDelegatedRun = async (e: Establishment) => {
    const world = establishmentWorld(e.t, e.cap, 0);
    const established = unwrap(await establishDelegation(world.establishDeps, world.admitted, durationOfMs(e.windowMs)));
    const run = await runStoreOver(world.now, established.authority);
    unwrap(await run.store.setStatus(run.lease, { kind: "running" }));
    unwrap(await run.store.setStatus(run.lease, { kind: "awaiting-reauthorization", nodeId: nodeIdOf("read-sites"), capability: "msgraph:sites.read", reason: "refused" }));
    const versioned = async () => {
      const read = unwrap(await run.store.getRunVersioned(runIdOf("run-1")));
      if (read === undefined) throw new Error("record missing");
      return read;
    };
    return { world, established, run, versioned };
  };

  test("markReauthorized commits the record under the re-established authority, its deadline the established one, and custody beside it, TTL from the commit's one clock read", async () => {
    await fc.assert(
      fc.asyncProperty(establishmentArb, fc.integer({ min: 0, max: 60_000 }), async (e, elapsed) => {
        fc.pre(e.windowMs >= 2000 + elapsed);
        const parked = await parkedDelegatedRun(e);
        const deadline = parked.established.authority.delegation.runDeadlineMs;
        parked.world.advance(elapsed);
        const { version } = await parked.versioned();
        const reestablished = unwrap(await reestablishDelegation(parked.world.reestablishDeps, parked.established, parked.world.grant));

        expect(await parked.run.store.markReauthorized(version, reestablished)).toEqual(ok("marked"));

        const read = unwrap(await parked.run.store.getMetadata(runIdOf("run-1")));
        expect(read?.status).toEqual({ kind: "reauthorized", nodeId: nodeIdOf("read-sites") });
        const atRest = read?.authority;
        expect(atRest?.kind === "user-delegated" && atRest.delegation.runDeadlineMs).toBe(deadline);
        expect(atRest).toEqual(reestablished.bound.authority);
        const t = epochMsOf(parked.world.now());
        expect(parked.run.memory.ttlSecOf(custodyKey)).toBe(custodyTtlSecOf(reestablished.held.sealed.binding.expiresAtMs, t));
        expect(parked.run.memory.ttlSecOf(custodyKey)).toBeLessThanOrEqual(RUN_TTL_SEC);
      }),
      { numRuns: 25 },
    );
  });

  test("a Reestablished whose deadline moved is refused before any write: the record and the custody keyspace are as they were", async () => {
    await fc.assert(
      fc.asyncProperty(establishmentArb, fc.integer({ min: 1, max: 86_400_000 }), async (e, later) => {
        fc.pre(e.windowMs >= 2000);
        const parked = await parkedDelegatedRun(e);
        const { version } = await parked.versioned();
        const reestablished = unwrap(await reestablishDelegation(parked.world.reestablishDeps, parked.established, parked.world.grant));
        const { delegation } = reestablished.bound.authority;
        // Adversarial input: a re-established authority with a later deadline, as no owner builds one.
        const moved = {
          ...reestablished,
          bound: { ...reestablished.bound, authority: { ...reestablished.bound.authority, delegation: { ...delegation, runDeadlineMs: delegation.runDeadlineMs + later } } },
        } as Reestablished;
        const before = parked.run.memory.entries(`fugue:${TENANT_ID}:`);

        const answered = await parked.run.store.markReauthorized(version, moved);

        expect(answered.ok).toBe(false);
        if (!answered.ok) expect(answered.error.kind).toBe("internal-invariant-violated");
        expect(parked.run.memory.entries(`fugue:${TENANT_ID}:`)).toEqual(before);
        expect(parked.run.memory.entries(custodyKey)).toEqual([]);
      }),
      { numRuns: 20 },
    );
  });

  test("IN-13: under one second of custody left at the commit's own clock read is window-closed, zero keys written", async () => {
    const e = { t: 1_900_000_000_000, windowMs: 600_000, cap: capOf(900) };
    const parked = await parkedDelegatedRun(e);
    const { version } = await parked.versioned();
    const reestablished = unwrap(await reestablishDelegation(parked.world.reestablishDeps, parked.established, parked.world.grant));
    parked.world.advance(reestablished.held.sealed.binding.expiresAtMs - parked.world.now() - 500);
    const before = parked.run.memory.entries(`fugue:${TENANT_ID}:`);

    expect(await parked.run.store.markReauthorized(version, reestablished)).toEqual({ ok: true, value: "window-closed" });
    expect(parked.run.memory.entries(`fugue:${TENANT_ID}:`)).toEqual(before);
  });
});

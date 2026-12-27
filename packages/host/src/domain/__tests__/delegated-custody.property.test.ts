/**
 * Property tests for delegated-custody.ts: the LC-1 custody machine, its
 * guards and the window, binding and TTL rules around it.
 *
 * - exactly LC-1's (state, event) pairs are accepted; every other pair is
 *   `undeclared{from, event}`; only reestablish leaves revoked, only establish
 *   and reestablish leave absent
 * - every guard: establish and reestablish refuse an expiry with under one
 *   whole second of TTL (past-expiry) and an expiry beyond now + cap
 *   (cap-exceeded), over the binding sealed into the event
 * - refuse drops the sealed bytes; the successor type follows the event
 *   (@ts-expect-error: establish's successor is never revoked); no state or
 *   successor carries an expiry of its own
 * - establishFaultOf row by row (IN-19: past-expiry → window-closed)
 * - custodyTtlSecOf is ⌊(expiry − now) / 1000⌋, never beyond the remaining window
 * - reauthorizationReasonOf per LC-1; reauthorizationOpen iff ≥ 1 s remains
 * - custodyExpiryFor ≤ both bounds; under the default HITL_RUN_TTL_SEC it lands
 *   604800000 ms after now
 * - parseCustodySeconds' and parseRecordTtlSeconds' bounds; the binding, its canonical AAD; the window
 *   builders and the run-store parse; boundFromRenewal; parseReestablished (Ok
 *   iff the held is sealed under custodyBindingOf(bound)); planReauthorizedRecord
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { runId as runIdOf } from "@fuguejs/framework";
import { HostConfigSchema } from "../config.js";
import type {
  CustodyBinding,
  CustodyEvent,
  CustodyState,
  CustodyTransitionFault,
  HeldFor,
  RecordVersion,
  RevokedCustody,
} from "../delegated-custody-contract.js";
import {
  custodyAadOf,
  custodyBindingOf,
  custodyExpiryFor,
  custodySecondsToMs,
  custodyTtlSecOf,
  establishFaultOf,
  openDelegationWindow,
  parseDelegationWindow,
  parseRecordTtlSeconds,
  parseReestablished,
  planReauthorizedRecord,
  reauthorizationOpen,
  reauthorizationReasonOf,
  renewDelegationWindow,
  transitionCustody,
} from "../delegated-custody.js";
import { parseCustodySeconds } from "./fixtures/custody-seconds.js";
import { boundFromRenewal } from "../bound-authority.js";
import { addDuration, durationOfMs, durationOfSeconds, epochMsOf } from "../duration.js";
import type { BoundAuthority, CustodySeconds, UserDelegatedAuthority } from "../run-authority-contract.js";
import { unwrap } from "./fixtures.js";
import {
  BINDING_FIELDS,
  SEALED_CREDENTIAL,
  bindingOf,
  boundOf,
  forgedBindingOf,
  heldForOf,
  perturbed,
  reestablishedOf,
  sealedFor,
} from "./fixtures/custody.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

/** HITL_RUN_TTL_SEC as production configures it when unset. */
const DEFAULT_HITL_RUN_TTL_SEC: number = HostConfigSchema.shape.HITL_RUN_TTL_SEC.parse(undefined);

const capOf = (seconds: number): CustodySeconds => unwrap(parseCustodySeconds(seconds, DEFAULT_HITL_RUN_TTL_SEC));

/*
 * The binding, the sealed credential and the bound authority come from
 * fixtures/custody.ts. Each test opens the bound authority's window with the
 * real openDelegationWindow, so its deadline and expiry are the builder's.
 */

const ABSENT: CustodyState = { kind: "absent" };
const HELD_STATE: CustodyState = { kind: "held", sealed: SEALED_CREDENTIAL };
const REVOKED: CustodyState = { kind: "revoked", reason: "refused" };
const STATES = [ABSENT, HELD_STATE, REVOKED] as const;

/** LC-1's transition table: the only accepted pairs. */
const DECLARED: ReadonlySet<string> = new Set([
  "absent/establish",
  "held/refuse",
  "absent/reestablish",
  "held/reestablish",
  "revoked/reestablish",
]);

/** The states LC-1 declares `event` from: read off the transition table. */
const declaredSourcesOf = (event: CustodyEvent["kind"]): readonly CustodyState[] =>
  STATES.filter((state) => DECLARED.has(`${state.kind}/${event}`));

/** The AAD as one comparable string: two bindings share an AAD iff their keys are equal. */
const aadKey = (binding: CustodyBinding): string => Array.from(custodyAadOf(binding)).join(",");

// ── Arbitraries ──────────────────────────────────────────────────────────────

const instantArb = fc.integer({ min: 1_600_000_000_000, max: 2_000_000_000_000 });
const capSecondsArb = fc.integer({ min: 1, max: DEFAULT_HITL_RUN_TTL_SEC });
const capArb = capSecondsArb.map(capOf);

type SealingEvent = Extract<CustodyEvent, { readonly kind: "establish" | "reestablish" }>;

/** A guard-passing event: expiry in [now + 1 s, now + cap]. */
const guardedEventArb = (kind: SealingEvent["kind"]): fc.Arbitrary<SealingEvent> =>
  fc
    .tuple(instantArb, capSecondsArb)
    .chain(([now, capSec]) =>
      fc.integer({ min: 1000, max: capSec * 1000 }).map((ahead) => ({
        kind,
        sealed: sealedFor(bindingOf(now + ahead)),
        nowMs: epochMsOf(now),
        cap: capOf(capSec),
      })),
    );

const eventArb: fc.Arbitrary<CustodyEvent> = fc.oneof(
  guardedEventArb("establish"),
  guardedEventArb("reestablish"),
  fc.constant({ kind: "refuse" } as const),
);

/** An expiry anywhere around [now, now + cap]: past, sub-second, inside, at the cap and beyond it. */
const anyExpiryEventArb = (kind: "establish" | "reestablish") =>
  fc
    .tuple(instantArb, capSecondsArb, fc.integer({ min: -5_000, max: 5_000 }), fc.constantFrom("near-now", "near-cap", "inside"))
    .chain(([now, capSec, jitter, where]) =>
      (where === "inside" ? fc.integer({ min: 0, max: capSec * 1000 }) : fc.constant(where === "near-now" ? jitter : capSec * 1000 + jitter)).map(
        (offset) => ({ kind, now, capSec, expiry: Math.max(0, now + offset) }),
      ),
    );

/** A delegated run's establishment: instant, run window and custody max. */
const establishmentArb = fc.record({
  t: instantArb,
  windowMs: fc.integer({ min: 0, max: 30 * 24 * 3_600_000 }),
  capSec: capSecondsArb,
});

// ── LC-1: the transition table ───────────────────────────────────────────────

describe("transitionCustody: exactly LC-1's pairs", () => {
  test("a pair is accepted iff LC-1 declares it; every other pair is undeclared{from, event}", async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...STATES), eventArb, (state, event) => {
        const result = transitionCustody(state, event);
        const declared = DECLARED.has(`${state.kind}/${event.kind}`);
        expect(result.ok).toBe(declared);
        if (!declared) expect(result).toEqual({ ok: false, error: { kind: "undeclared", from: state.kind, event: event.kind } });
      }),
    );
  });

  test("only reestablish leaves revoked; only establish and reestablish leave absent; refuse leaves held alone", async () => {
    await fc.assert(
      fc.property(eventArb, (event) => {
        const leaves = (state: CustodyState) => transitionCustody(state, event).ok;
        expect(leaves(REVOKED)).toBe(event.kind === "reestablish");
        expect(leaves(ABSENT)).toBe(event.kind === "establish" || event.kind === "reestablish");
        if (event.kind === "refuse") expect(STATES.filter(leaves)).toEqual([HELD_STATE]);
      }),
    );
  });
});

describe("transitionCustody: the successors", () => {
  test("refuse yields exactly revoked{refused}: the sealed bytes are dropped", () => {
    const result = transitionCustody(HELD_STATE, { kind: "refuse" });
    expect(result).toEqual({ ok: true, value: { kind: "revoked", reason: "refused" } });
    expect(JSON.stringify(result)).not.toContain("Y2lwaGVy");
  });

  test("a guard-passing establish or reestablish from each declared source state is accepted, held over the event's own sealed value, and carries nothing else", async () => {
    const declaredPairArb = fc
      .constantFrom<SealingEvent["kind"]>("establish", "reestablish")
      .chain((kind) => fc.tuple(fc.constantFrom(...declaredSourcesOf(kind)), guardedEventArb(kind)));
    await fc.assert(
      fc.property(declaredPairArb, ([state, event]) => {
        // A declared pair whose event passes the guards is never refused: a refusal fails the property.
        const successor = unwrap(transitionCustody(state, event));
        if (successor.kind !== "held") throw new Error(`expected held, got ${successor.kind}`);
        expect(successor.sealed).toBe(event.sealed);
        // No caller-chosen expiry: the successor's only expiry is the sealed binding's.
        expect(Object.keys(successor).sort()).toEqual(["kind", "sealed"]);
      }),
    );
  });

  test("the successor type follows the event", () => {
    const event = { kind: "establish", sealed: sealedFor(bindingOf(2_000_000_000_000)), nowMs: epochMsOf(1_999_999_000_000), cap: capOf(3600) } as const;
    const established = transitionCustody(ABSENT, event);
    if (!established.ok) throw new Error("expected the guard to pass");
    const held: HeldFor = established.value;
    // @ts-expect-error — establish's successor is HeldFor, never the revoked state.
    const notRevoked: RevokedCustody = established.value;
    const refused = transitionCustody(HELD_STATE, { kind: "refuse" });
    if (!refused.ok) throw new Error("expected refuse from held");
    const revoked: RevokedCustody = refused.value;
    // @ts-expect-error — refuse's successor is the revoked state, never a HeldFor.
    const notHeld: HeldFor = refused.value;
    expect([held.kind, notRevoked.kind, revoked.kind, notHeld.kind]).toEqual(["held", "held", "revoked", "revoked"]);
  });

  test("no state carries a binding or an expiry", () => {
    for (const state of STATES) {
      expect(Object.keys(state)).not.toContain("binding");
      expect(Object.keys(state)).not.toContain("expiresAtMs");
    }
  });
});

describe("transitionCustody: the establish and reestablish guards", () => {
  for (const kind of ["establish", "reestablish"] as const) {
    test(`${kind}: past-expiry iff under 1 s of TTL, else cap-exceeded iff beyond now + cap, else held`, async () => {
      await fc.assert(
        fc.property(anyExpiryEventArb(kind), ({ now, capSec, expiry }) => {
          const event = { kind, sealed: sealedFor(bindingOf(expiry)), nowMs: epochMsOf(now), cap: capOf(capSec) };
          const result = transitionCustody(ABSENT, event);
          const remainingMs = expiry - now;
          const expected: CustodyTransitionFault["kind"] | "held" =
            remainingMs < 1000 ? "past-expiry" : remainingMs > capSec * 1000 ? "cap-exceeded" : "held";
          expect(result.ok ? "held" : result.error.kind).toBe(expected);
        }),
      );
    });

    test(`${kind}: the boundaries are exact (1 s of TTL passes, 999 ms does not; now + cap passes, one ms beyond does not)`, () => {
      const now = 1_900_000_000_000;
      const at = (expiry: number, capSec = 3600) =>
        transitionCustody(kind === "establish" ? ABSENT : REVOKED, {
          kind,
          sealed: sealedFor(bindingOf(expiry)),
          nowMs: epochMsOf(now),
          cap: capOf(capSec),
        });
      expect(at(now + 1000).ok).toBe(true);
      expect(at(now + 999)).toEqual({ ok: false, error: { kind: "past-expiry" } });
      expect(at(now)).toEqual({ ok: false, error: { kind: "past-expiry" } });
      expect(at(now - 1)).toEqual({ ok: false, error: { kind: "past-expiry" } });
      expect(at(now + 3_600_000).ok).toBe(true);
      expect(at(now + 3_600_001)).toEqual({ ok: false, error: { kind: "cap-exceeded" } });
      // A 1 s cap admits exactly one expiry instant window: [now + 1 s, now + 1 s].
      expect(at(now + 1000, 1).ok).toBe(true);
      expect(at(now + 1001, 1)).toEqual({ ok: false, error: { kind: "cap-exceeded" } });
    });
  }

  test("an undeclared pair is reported before any guard", () => {
    const expired = { kind: "establish", sealed: sealedFor(bindingOf(0)), nowMs: epochMsOf(1_900_000_000_000), cap: capOf(60) } as const;
    expect(transitionCustody(HELD_STATE, expired)).toEqual({ ok: false, error: { kind: "undeclared", from: "held", event: "establish" } });
  });
});

describe("establishFaultOf (IN-19)", () => {
  test("past-expiry → window-closed, never unreachable", () => {
    expect(establishFaultOf({ kind: "past-expiry" })).toEqual({ kind: "window-closed" });
  });

  test("cap-exceeded and undeclared → custody-defect naming the fault", () => {
    expect(establishFaultOf({ kind: "cap-exceeded" })).toEqual({ kind: "custody-defect", fault: "cap-exceeded" });
    for (const from of ["absent", "held", "revoked"] as const) {
      for (const event of ["establish", "refuse", "reestablish"] as const) {
        expect(establishFaultOf({ kind: "undeclared", from, event })).toEqual({ kind: "custody-defect", fault: "undeclared" });
      }
    }
  });
});

// ── Time rules ───────────────────────────────────────────────────────────────

describe("custodyTtlSecOf", () => {
  test("is the whole seconds left: ttl × 1000 ≤ expiry − now < (ttl + 1) × 1000", async () => {
    await fc.assert(
      fc.property(instantArb, fc.integer({ min: -100_000_000, max: 100_000_000 }), (now, offset) => {
        const expiry = Math.max(0, now + offset);
        const ttl = custodyTtlSecOf(epochMsOf(expiry), epochMsOf(now));
        expect(Number.isInteger(ttl)).toBe(true);
        expect(ttl * 1000).toBeLessThanOrEqual(expiry - now);
        expect((ttl + 1) * 1000).toBeGreaterThan(expiry - now);
      }),
    );
  });

  test("a record under that TTL never outlives the binding expiry", async () => {
    await fc.assert(
      fc.property(instantArb, fc.integer({ min: 0, max: 100_000_000 }), (now, ahead) => {
        const ttl = custodyTtlSecOf(epochMsOf(now + ahead), epochMsOf(now));
        expect(now + ttl * 1000).toBeLessThanOrEqual(now + ahead);
      }),
    );
  });

  test("examples: 1999 ms → 1, 1000 ms → 1, 999 ms → 0, −1 ms → −1", () => {
    const now = epochMsOf(1_900_000_000_000);
    const ttl = (ms: number) => custodyTtlSecOf(epochMsOf(now + ms), now);
    expect([ttl(1999), ttl(1000), ttl(999), ttl(0), ttl(-1)]).toEqual([1, 1, 0, 0, -1]);
  });
});

describe("reauthorizationOpen: THE window rule", () => {
  test("open iff at least one whole second remains to the run deadline", async () => {
    await fc.assert(
      fc.property(establishmentArb, fc.integer({ min: -10_000, max: 40 * 24 * 3_600_000 }), ({ t, windowMs, capSec }, elapsed) => {
        const w = openDelegationWindow(epochMsOf(t), durationOfMs(windowMs), capOf(capSec));
        const now = Math.max(0, t + elapsed);
        expect(reauthorizationOpen(w, epochMsOf(now))).toBe(w.runDeadlineMs - now >= 1000);
        expect(reauthorizationOpen(w, epochMsOf(now))).toBe(custodyTtlSecOf(w.runDeadlineMs, epochMsOf(now)) >= 1);
      }),
    );
  });

  test("the boundary: 1000 ms before the deadline is open, 999 ms is closed", () => {
    const w = openDelegationWindow(epochMsOf(1_900_000_000_000), durationOfSeconds(60), capOf(60));
    expect(reauthorizationOpen(w, epochMsOf(w.runDeadlineMs - 1000))).toBe(true);
    expect(reauthorizationOpen(w, epochMsOf(w.runDeadlineMs - 999))).toBe(false);
    expect(reauthorizationOpen(w, w.runDeadlineMs)).toBe(false);
  });
});

describe("reauthorizationReasonOf", () => {
  test("revoked → refused, whatever the time", async () => {
    await fc.assert(
      fc.property(instantArb, instantArb, (expiry, now) => {
        expect(reauthorizationReasonOf({ kind: "revoked", reason: "refused" }, bindingOf(expiry), epochMsOf(now))).toBe("refused");
      }),
    );
  });

  test("absent → custody-expired iff now ≥ the binding expiry, else custody-absent", async () => {
    await fc.assert(
      fc.property(instantArb, fc.integer({ min: -5000, max: 5000 }), (expiry, offset) => {
        const now = expiry + offset;
        expect(reauthorizationReasonOf({ kind: "absent" }, bindingOf(expiry), epochMsOf(now))).toBe(
          now >= expiry ? "custody-expired" : "custody-absent",
        );
      }),
    );
  });
});

describe("custodyExpiryFor and custodySecondsToMs", () => {
  test("custodySecondsToMs(s) is s × 1000 ms", async () => {
    await fc.assert(fc.property(capSecondsArb, (s) => expect<number>(custodySecondsToMs(capOf(s))).toBe(s * 1000)));
  });

  test("the expiry is never past the run deadline nor past now + max, and is one of the two", async () => {
    await fc.assert(
      fc.property(instantArb, capArb, fc.integer({ min: -1_000_000, max: 2 * DEFAULT_HITL_RUN_TTL_SEC * 1000 }), (now, cap, ahead) => {
        const deadline = epochMsOf(Math.max(0, now + ahead));
        const capBound = addDuration(epochMsOf(now), custodySecondsToMs(cap));
        const expiry = custodyExpiryFor(epochMsOf(now), cap, deadline);
        expect(expiry).toBeLessThanOrEqual(deadline);
        expect(expiry).toBeLessThanOrEqual(capBound);
        expect([deadline, capBound]).toContain(expiry);
      }),
    );
  });

  test("FR-017: under the default HITL_RUN_TTL_SEC and an unset custody max, the expiry lands 604800000 ms after now", async () => {
    expect(DEFAULT_HITL_RUN_TTL_SEC).toBe(604_800);
    const max = unwrap(parseCustodySeconds(undefined, DEFAULT_HITL_RUN_TTL_SEC));
    await fc.assert(
      fc.property(instantArb, (now) => {
        const t = epochMsOf(now);
        const deadline = addDuration(t, durationOfSeconds(DEFAULT_HITL_RUN_TTL_SEC));
        expect<number>(custodyExpiryFor(t, max, deadline)).toBe(now + 604_800_000);
        expect<number>(openDelegationWindow(t, durationOfSeconds(DEFAULT_HITL_RUN_TTL_SEC), max).custodyExpiresAtMs).toBe(now + 604_800_000);
      }),
    );
  });
});

describe("parseCustodySeconds", () => {
  test("accepts exactly the whole seconds 0 < s ≤ HITL_RUN_TTL_SEC, unchanged", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 60, max: 10 * 604_800 }), fc.integer({ min: -10, max: 11 * 604_800 }), (runTtlSec, s) => {
        const parsed = parseCustodySeconds(s, runTtlSec);
        expect(parsed.ok).toBe(s > 0 && s <= runTtlSec);
        if (parsed.ok) expect<number>(parsed.value).toBe(s);
      }),
    );
  });

  test("above HITL_RUN_TTL_SEC → custody-max-exceeds-run-ttl naming both values", () => {
    expect(parseCustodySeconds(3601, 3600)).toEqual({
      ok: false,
      error: { kind: "custody-max-exceeds-run-ttl", maxSec: 3601, runTtlSec: 3600 },
    });
  });

  test("zero, negative, fractional or non-finite → custody-max-invalid", () => {
    for (const s of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(parseCustodySeconds(s, 3600)).toEqual({ ok: false, error: { kind: "custody-max-invalid", maxSec: s } });
    }
  });

  test("unset → min(604800, HITL_RUN_TTL_SEC)", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 60, max: 10 * 604_800 }), (runTtlSec) => {
        expect<number>(unwrap(parseCustodySeconds(undefined, runTtlSec))).toBe(Math.min(604_800, runTtlSec));
      }),
    );
  });
});

describe("parseRecordTtlSeconds", () => {
  test("accepts exactly the whole seconds > 0, unchanged", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: -10, max: 10 * 604_800 }), (s) => {
        const parsed = parseRecordTtlSeconds(s);
        expect(parsed.ok).toBe(s > 0);
        if (parsed.ok) expect<number>(parsed.value).toBe(s);
      }),
    );
  });

  test("any number: accepted iff whole, finite and > 0", async () => {
    await fc.assert(
      fc.property(fc.oneof(fc.double(), fc.integer()), (s) => {
        expect(parseRecordTtlSeconds(s).ok).toBe(Number.isInteger(s) && s > 0);
      }),
    );
  });

  test("zero, negative, fractional or non-finite → record-ttl-invalid naming the value", () => {
    for (const s of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(parseRecordTtlSeconds(s)).toEqual({ ok: false, error: { kind: "record-ttl-invalid", ttlSec: s } });
    }
  });

  test("one second is the smallest record TTL", () => {
    expect<number>(unwrap(parseRecordTtlSeconds(1))).toBe(1);
  });
});

// ── The delegation window (INV-8 builders) ───────────────────────────────────

describe("the delegation window", () => {
  test("openDelegationWindow: the deadline is t + window, and the custody expiry is custodyExpiryFor(t, max, deadline)", async () => {
    await fc.assert(
      fc.property(establishmentArb, ({ t, windowMs, capSec }) => {
        const w = openDelegationWindow(epochMsOf(t), durationOfMs(windowMs), capOf(capSec));
        expect<number>(w.runDeadlineMs).toBe(t + windowMs);
        expect(w.custodyExpiresAtMs).toBe(custodyExpiryFor(epochMsOf(t), capOf(capSec), w.runDeadlineMs));
        expect(w.custodyExpiresAtMs).toBeLessThanOrEqual(w.runDeadlineMs);
      }),
    );
  });

  test("renewDelegationWindow keeps the deadline and re-derives the expiry from the renewal instant", async () => {
    await fc.assert(
      fc.property(establishmentArb, fc.integer({ min: 0, max: 40 * 24 * 3_600_000 }), capArb, ({ t, windowMs, capSec }, later, max) => {
        const w = openDelegationWindow(epochMsOf(t), durationOfMs(windowMs), capOf(capSec));
        const now = epochMsOf(t + later);
        const renewed = renewDelegationWindow(w, now, max);
        expect(renewed.runDeadlineMs).toBe(w.runDeadlineMs);
        expect(renewed.custodyExpiresAtMs).toBe(custodyExpiryFor(now, max, w.runDeadlineMs));
      }),
    );
  });

  test("INV-8 by construction: open, any renewals and parse round-trips interleaved keep the deadline and never let the expiry pass it", async () => {
    const stepArb = fc.oneof(
      fc.record({ kind: fc.constant("renew" as const), elapsed: fc.integer({ min: 0, max: 40 * 24 * 3_600_000 }), max: capArb }),
      fc.record({ kind: fc.constant("round-trip" as const) }),
    );
    await fc.assert(
      fc.property(establishmentArb, fc.array(stepArb, { maxLength: 8 }), ({ t, windowMs, capSec }, steps) => {
        const deadline = t + windowMs;
        let w = openDelegationWindow(epochMsOf(t), durationOfMs(windowMs), capOf(capSec));
        let now = t;
        const windows = [w];
        for (const step of steps) {
          if (step.kind === "renew") {
            now += step.elapsed;
            w = renewDelegationWindow(w, epochMsOf(now), step.max);
          } else {
            const raw: unknown = JSON.parse(JSON.stringify(w));
            const parsed = parseDelegationWindow(raw);
            if (!parsed.ok) throw new Error("a built window must parse");
            w = parsed.value;
          }
          windows.push(w);
        }
        for (const built of windows) {
          expect<number>(built.runDeadlineMs).toBe(deadline);
          expect<number>(built.custodyExpiresAtMs).toBeLessThanOrEqual(deadline);
        }
      }),
    );
  });

  test("INV-8 clamp: a custody max reaching past the deadline yields exactly the deadline, at establishment and at renewal", async () => {
    await fc.assert(
      fc.property(instantArb, capArb, fc.integer({ min: 0, max: 3_600_000 }), fc.integer({ min: 0, max: 40 * 24 * 3_600_000 }), (t, max, short, later) => {
        // A run window shorter than the custody max: the deadline is the nearer bound.
        const windowMs = Math.max(0, max * 1000 - 1 - short);
        const w = openDelegationWindow(epochMsOf(t), durationOfMs(windowMs), max);
        expect<number>(w.custodyExpiresAtMs).toBe(t + windowMs);
        const renewed = renewDelegationWindow(w, epochMsOf(t + later), max);
        expect<number>(renewed.custodyExpiresAtMs).toBe(Math.min(t + later + max * 1000, t + windowMs));
      }),
    );
  });

  test("parseDelegationWindow round-trips every built window through JSON", async () => {
    await fc.assert(
      fc.property(establishmentArb, ({ t, windowMs, capSec }) => {
        const w = openDelegationWindow(epochMsOf(t), durationOfMs(windowMs), capOf(capSec));
        const raw: unknown = JSON.parse(JSON.stringify(w));
        expect(parseDelegationWindow(raw)).toEqual({ ok: true, value: w });
      }),
    );
  });

  test("parseDelegationWindow accepts iff both are finite instants and the expiry is not after the deadline", async () => {
    await fc.assert(
      fc.property(instantArb, fc.integer({ min: -10_000, max: 10_000 }), (deadline, offset) => {
        const expiry = deadline + offset;
        expect(parseDelegationWindow({ runDeadlineMs: deadline, custodyExpiresAtMs: expiry }).ok).toBe(expiry <= deadline);
      }),
    );
  });

  test("parseDelegationWindow refuses every malformed record as authority-corrupt", () => {
    const corrupt = { ok: false, error: "authority-corrupt" } as const;
    for (const raw of [
      undefined,
      null,
      "window",
      42,
      [],
      {},
      { runDeadlineMs: 1000 },
      { custodyExpiresAtMs: 1000 },
      { runDeadlineMs: "1000", custodyExpiresAtMs: 900 },
      { runDeadlineMs: 1000, custodyExpiresAtMs: "900" },
      { runDeadlineMs: Number.POSITIVE_INFINITY, custodyExpiresAtMs: 900 },
      { runDeadlineMs: Number.NaN, custodyExpiresAtMs: 900 },
      { runDeadlineMs: 1000, custodyExpiresAtMs: -1 },
      { runDeadlineMs: -1, custodyExpiresAtMs: -2 },
      { runDeadlineMs: 1000, custodyExpiresAtMs: 1001 },
    ]) {
      expect(parseDelegationWindow(raw)).toEqual(corrupt);
    }
  });
});

// ── The binding and its AAD ──────────────────────────────────────────────────

describe("custodyBindingOf and custodyAadOf", () => {
  test("the binding is {runId, agentClientId, initiator.entra, delegation.custodyExpiresAtMs}", async () => {
    await fc.assert(
      fc.property(establishmentArb, fc.integer({ min: 1, max: 1000 }), ({ t, windowMs, capSec }, person) => {
        const bound = boundOf({ id: "run-b", agent: "agent-b", person, delegation: openDelegationWindow(epochMsOf(t), durationOfMs(windowMs), capOf(capSec)) });
        expect(custodyBindingOf(bound)).toEqual({
          runId: bound.runId,
          agentClientId: bound.authority.agentClientId,
          entra: bound.authority.initiator.entra,
          expiresAtMs: bound.authority.delegation.custodyExpiresAtMs,
        } as CustodyBinding);
      }),
    );
  });

  test("the AAD is deterministic and changes with every binding field", () => {
    const delegation = openDelegationWindow(epochMsOf(1_900_000_000_000), durationOfSeconds(3600), capOf(3600));
    const base = boundOf({ delegation });
    const aad = (b: BoundAuthority<UserDelegatedAuthority>) => aadKey(custodyBindingOf(b));
    expect(aad(base)).toEqual(aad(boundOf({ delegation })));
    const variants = [
      boundOf({ id: "run-2", delegation }),
      boundOf({ agent: "agent-z", delegation }),
      boundOf({ person: 2, delegation }),
      boundOf({ delegation: renewDelegationWindow(delegation, epochMsOf(1_900_000_000_001), capOf(60)) }),
    ];
    for (const variant of variants) expect(aad(variant)).not.toEqual(aad(base));
  });

  test("the AAD is injective over generated bindings", async () => {
    const fieldArb = fc.stringMatching(/^[A-Za-z0-9_:"\\,-]{1,8}$/);
    await fc.assert(
      fc.property(fc.tuple(fieldArb, fieldArb, fieldArb, fieldArb, instantArb), fc.tuple(fieldArb, fieldArb, fieldArb, fieldArb, instantArb), (a, b) => {
        // Off-grammar ids on purpose (the encoding's own quote, backslash and comma): forged, never parsed.
        const binding = ([runId, agentClientId, oid, tid, expiresAtMs]: readonly [string, string, string, string, number]) =>
          forgedBindingOf({ runId, agentClientId, oid, tid, expiresAtMs });
        const same = JSON.stringify(a) === JSON.stringify(b);
        expect(aadKey(binding(a)) === aadKey(binding(b))).toBe(same);
      }),
    );
  });
});

// ── boundFromRenewal and planReauthorizedRecord (INV-8 owner) ────────────────

describe("boundFromRenewal", () => {
  test("keeps every field but the custody expiry, which is custodyExpiryFor(now, max, deadline)", async () => {
    await fc.assert(
      fc.property(establishmentArb, fc.integer({ min: 0, max: 40 * 24 * 3_600_000 }), capArb, ({ t, windowMs, capSec }, later, max) => {
        const bound = boundOf({ delegation: openDelegationWindow(epochMsOf(t), durationOfMs(windowMs), capOf(capSec)) });
        const now = epochMsOf(t + later);
        const renewed = boundFromRenewal(bound, now, max);
        expect(renewed).toEqual({
          ...bound,
          authority: {
            ...bound.authority,
            delegation: { runDeadlineMs: bound.authority.delegation.runDeadlineMs, custodyExpiresAtMs: custodyExpiryFor(now, max, bound.authority.delegation.runDeadlineMs) },
          },
        } as BoundAuthority<UserDelegatedAuthority>);
        expect(renewed.authority.access).toBe(bound.authority.access);
        expect(renewed.authority.initiator).toBe(bound.authority.initiator);
      }),
    );
  });
});

describe("parseReestablished: the only Reestablished builder", () => {
  /** A HeldFor as the LC-1 reestablish guard mints it, over custody sealed under `binding` (one second of TTL left). */
  const heldUnder = (binding: CustodyBinding): HeldFor =>
    unwrap(
      transitionCustody(ABSENT, {
        kind: "reestablish" as const,
        sealed: sealedFor(binding),
        nowMs: epochMsOf(binding.expiresAtMs - 1000),
        cap: capOf(1),
      }),
    );

  /** A re-established authority: boundFromRenewal over an established one, `later` ms on. */
  const renewedArb = fc
    .tuple(establishmentArb, fc.integer({ min: 0, max: 40 * 24 * 3_600_000 }), capArb, fc.integer({ min: 1, max: 1000 }))
    .map(([{ t, windowMs, capSec }, later, max, person]) =>
      boundFromRenewal(
        boundOf({ person, delegation: openDelegationWindow(epochMsOf(t), durationOfMs(windowMs), capOf(capSec)) }),
        epochMsOf(t + later),
        max,
      ),
    );

  test("a held sealed under custodyBindingOf(bound) is Reestablished, carrying that bound and that held unchanged", async () => {
    await fc.assert(
      fc.property(renewedArb, (bound) => {
        const held = heldUnder(custodyBindingOf(bound));
        const parsed = parseReestablished(bound, held);
        if (!parsed.ok) throw new Error(`expected Ok, got ${JSON.stringify(parsed.error)}`);
        expect(parsed.value.bound).toBe(bound);
        expect(parsed.value.held).toBe(held);
        expect(Object.keys(parsed.value).sort()).toEqual(["bound", "held"]);
      }),
    );
  });

  test("a held sealed under a binding differing from custodyBindingOf(bound) in any one field: custody-binding-mismatch", async () => {
    await fc.assert(
      fc.property(renewedArb, fc.constantFrom(...BINDING_FIELDS), fc.integer({ min: 1, max: 3_600_000 }), (bound, field, n) => {
        expect(parseReestablished(bound, heldUnder(perturbed(custodyBindingOf(bound), field, n)))).toEqual({
          ok: false,
          error: { kind: "custody-binding-mismatch" },
        });
      }),
    );
  });

  test("the invariant: Ok iff the held's AAD is the AAD the bound derives, so a Reestablished's custody opens under its own authority", async () => {
    await fc.assert(
      fc.property(renewedArb, renewedArb, (bound, other) => {
        const held = heldUnder(custodyBindingOf(other));
        const sameAad = aadKey(held.sealed.binding) === aadKey(custodyBindingOf(bound));
        expect(parseReestablished(bound, held).ok).toBe(sameAad);
      }),
    );
  });

  test("an authority renewed after the custody was sealed is refused: the held is the earlier binding's", () => {
    const established = boundOf({ delegation: openDelegationWindow(epochMsOf(1_900_000_000_000), durationOfSeconds(86_400), capOf(3600)) });
    const renewed = boundFromRenewal(established, epochMsOf(1_900_000_060_000), capOf(3600));
    expect(parseReestablished(renewed, heldUnder(custodyBindingOf(established)))).toEqual({
      ok: false,
      error: { kind: "custody-binding-mismatch" },
    });
    expect(parseReestablished(renewed, heldUnder(custodyBindingOf(renewed))).ok).toBe(true);
  });
});

describe("planReauthorizedRecord (IN-23)", () => {
  const T = 1_900_000_000_000;
  const RECORD_TTL_SEC = 7 * 24 * 3600;
  const delegation = openDelegationWindow(epochMsOf(T), durationOfSeconds(RECORD_TTL_SEC), capOf(3600));
  const recordBound = boundOf({ delegation });

  const versionOf = (id = "run-1"): RecordVersion =>
    (({
      runId: runIdOf(id),
      key: `fugue:t:run:${id}`,
      raw: '{"status":"awaiting-reauthorization"}'
    }) as RecordVersion);

  /**
   * Stands in for reestablishDelegation's Reestablished: boundFromRenewal's
   * bound, with custody sealed under the given binding: its own unless a test
   * names another (which parseReestablished itself would refuse).
   */
  const reestablishedUnder = (bound: BoundAuthority<UserDelegatedAuthority>, sealedBinding = custodyBindingOf(bound)) =>
    reestablishedOf(bound, heldForOf(sealedFor(sealedBinding)));

  const recordOf = (overrides: { version?: RecordVersion; ttlSec?: number } = {}) => ({
    version: overrides.version ?? versionOf(),
    authority: recordBound.authority,
    ttlSec: unwrap(parseRecordTtlSeconds(overrides.ttlSec ?? RECORD_TTL_SEC)),
    encodeWith: (authority: UserDelegatedAuthority) => JSON.stringify({ authority }),
  });

  test("accepts a re-established authority of the same run with the same deadline, encoding it under the record's TTL", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: RECORD_TTL_SEC * 1000 - 1000 }), capArb, (later, max) => {
        const now = epochMsOf(T + later);
        const renewed = boundFromRenewal(recordBound, now, max);
        const planned = planReauthorizedRecord(recordOf(), reestablishedUnder(renewed), now);
        if (custodyTtlSecOf(renewed.authority.delegation.custodyExpiresAtMs, now) < 1) {
          expect(planned).toEqual({ ok: false, error: { kind: "window-closed" } });
          return;
        }
        expect(planned).toEqual({
          ok: true,
          value: { version: versionOf(), value: JSON.stringify({ authority: renewed.authority }), ttlSec: RECORD_TTL_SEC },
        } as unknown as ReturnType<typeof planReauthorizedRecord>);
      }),
    );
  });

  test("refuses a re-established authority whose deadline moved (INV-8): deadline-changed", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 3_600_000 }), fc.boolean(), (shift, later) => {
        const moved = epochMsOf(later ? delegation.runDeadlineMs + shift : delegation.runDeadlineMs - shift);
        const shifted = boundOf({ delegation: unwrap(parseDelegationWindow({ runDeadlineMs: moved, custodyExpiresAtMs: delegation.custodyExpiresAtMs - shift })) });
        expect(planReauthorizedRecord(recordOf(), reestablishedUnder(shifted), epochMsOf(T))).toEqual({
          ok: false,
          error: { kind: "deadline-changed" },
        });
      }),
    );
  });

  test("refuses a Reestablished of another run, by its bound or by its sealed binding: run-mismatch", () => {
    const now = epochMsOf(T + 1000);
    const renewed = boundFromRenewal(recordBound, now, capOf(3600));
    const runMismatch = { ok: false, error: { kind: "invariant-violated", check: "run-mismatch" } } as const;
    expect(planReauthorizedRecord(recordOf({ version: versionOf("run-2") }), reestablishedUnder(renewed), now)).toEqual(runMismatch);
    expect(
      planReauthorizedRecord(recordOf(), reestablishedUnder(renewed, custodyBindingOf(boundOf({ id: "run-2", delegation: renewed.authority.delegation }))), now),
    ).toEqual(runMismatch);
  });

  test("refuses custody that would outlive the record: custody-outlives-record", () => {
    const now = epochMsOf(T + 1000);
    const renewed = boundFromRenewal(recordBound, now, capOf(3600));
    const custodyTtl = custodyTtlSecOf(renewed.authority.delegation.custodyExpiresAtMs, now);
    expect(planReauthorizedRecord(recordOf({ ttlSec: custodyTtl }), reestablishedUnder(renewed), now).ok).toBe(true);
    expect(planReauthorizedRecord(recordOf({ ttlSec: custodyTtl - 1 }), reestablishedUnder(renewed), now)).toEqual({
      ok: false,
      error: { kind: "invariant-violated", check: "custody-outlives-record" },
    });
  });

  test("refuses custody with under one second of TTL left at the plan's instant: window-closed", () => {
    const at = epochMsOf(T + 1000);
    const renewed = boundFromRenewal(recordBound, at, capOf(3600));
    const late = epochMsOf(renewed.authority.delegation.custodyExpiresAtMs - 999);
    expect(planReauthorizedRecord(recordOf(), reestablishedUnder(renewed), late)).toEqual({ ok: false, error: { kind: "window-closed" } });
    const justInTime = epochMsOf(renewed.authority.delegation.custodyExpiresAtMs - 1000);
    expect(planReauthorizedRecord(recordOf(), reestablishedUnder(renewed), justInTime).ok).toBe(true);
  });

  test("encodes the re-established authority, never the record's old one", () => {
    const now = epochMsOf(T + 60_000);
    const renewed = boundFromRenewal(recordBound, now, capOf(3600));
    const seen: UserDelegatedAuthority[] = [];
    const planned = planReauthorizedRecord(
      { ...recordOf(), encodeWith: (authority) => (seen.push(authority), "encoded") },
      reestablishedUnder(renewed),
      now,
    );
    expect(planned.ok).toBe(true);
    expect(seen).toEqual([renewed.authority]);
  });
});

/**
 * The in-memory DelegatedCustodyStore's own mechanics
 * (fixtures/delegated-custody-store-fake.ts), the store later tasks use in
 * place of Redis (D2).
 *
 * The port's semantics (put is SET NX over whatever the live key holds and
 * keeps runs apart; a record lives its whole-second TTL; revoke is
 * set-if-value on the bytes read, never creates and fails closed under one
 * whole millisecond or a non-finite expiry; delete is idempotent and releases
 * only its own run) are the contract's: fixtures/custody-store-contract.ts,
 * run over this fake and the Redis store alike by
 * custody-store.contract.test.ts, so the two cannot disagree on an edge
 * without a failing row.
 *
 * What stays here is the fake's own: its clock takes fractional milliseconds,
 * as a NumericDate expiry falls between them, which neither a live Redis nor
 * the contract's whole-millisecond controlled clock can step to.
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { runId } from "@fuguejs/framework";
import { createCustodyCipher } from "../adapters/custody-cipher.js";
import { transitionCustody } from "../domain/delegated-custody.js";
import { parseCustodySeconds } from "../domain/__tests__/fixtures/custody-seconds.js";
import type { CustodyBinding, CustodyRead, HeldFor, HeldRead } from "../domain/delegated-custody-contract.js";
import { epochMsOf } from "../domain/duration.js";
import { custodyKeyOf, encodeCustody } from "../domain/port/delegated-custody-store.js";
import { redactSecret } from "../domain/redacted-secret.js";
import type { EpochMs } from "../domain/run-authority-contract.js";
import { tenantId } from "../domain/tenant-id.js";
import { createDelegatedCustodyStoreFake, type DelegatedCustodyStoreFake } from "./fixtures/delegated-custody-store-fake.js";
import { agentOf, custodyBindingFor, custodyKeyringOf, initiatorOf, required } from "./fixtures/delegation-fixtures.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const NOW = 1_700_000_000_000;
const HOUR_MS = 3_600_000;

const TENANT = required(tenantId("tenant-a"), "tenant");
const CAP = required(parseCustodySeconds(86_400, 86_400), "custody cap");

/** A keyring as DELEGATED_CUSTODY_KEYS parses: one 32-byte key, active. */
const KEYRING = custodyKeyringOf();

const RUN_A = runId("run-a");

const AGENT = agentOf("agent-mail");
const INITIATOR = initiatorOf("realm-user-mail", "00000000-0000-0000-0000-00000000a11c", "00000000-0000-0000-0000-0000000071d0");

/** custodyBindingOf run A expiring at `expiresAtMs`, over a parsed delegation window. */
const bindingOf = (expiresAtMs: number): CustodyBinding =>
  custodyBindingFor({ runId: RUN_A, agent: AGENT, initiator: INITIATOR, expiresAtMs: epochMsOf(expiresAtMs) });

/** The store's clock, advanced by the test to any instant, fractional milliseconds included. */
type TestClock = { readonly now: () => EpochMs; readonly set: (ms: number) => void };

const testClock = (startMs: number): TestClock => {
  let current = epochMsOf(startMs);
  return {
    now: () => current,
    set: (ms) => {
      current = epochMsOf(ms);
    },
  };
};

type World = {
  readonly clock: TestClock;
  readonly store: DelegatedCustodyStoreFake;
  /** A fresh seal for `binding`, guard-checked by transitionCustody at the clock's instant. */
  readonly heldFor: (binding: CustodyBinding) => Promise<HeldFor>;
  /** get, unwrapped: a store fault fails the test. */
  readonly read: (binding: CustodyBinding) => Promise<CustodyRead>;
  /** get, required to be held. */
  readonly heldRead: (binding: CustodyBinding) => Promise<HeldRead>;
};

const worldAt = (startMs: number = NOW): World => {
  const clock = testClock(startMs);
  const store = createDelegatedCustodyStoreFake({ tenant: TENANT, now: clock.now });
  const cipher = createCustodyCipher(KEYRING);

  const heldFor = async (binding: CustodyBinding): Promise<HeldFor> => {
    const sealed = await cipher.seal(binding, redactSecret("sentinel-refresh-token"));
    return required(transitionCustody({ kind: "absent" }, { kind: "establish", sealed, nowMs: clock.now(), cap: CAP }), "establish");
  };

  const read = async (binding: CustodyBinding): Promise<CustodyRead> => required(await store.get(binding), "store get");

  const heldRead = async (binding: CustodyBinding): Promise<HeldRead> => {
    const current = await read(binding);
    if (current.kind !== "held") throw new Error(`expected a held record, read ${current.kind}`);
    return current;
  };

  return { clock, store, heldFor, read, heldRead };
};

const REVOKED = { kind: "revoked", reason: "refused" } as const;

// ── A fractional clock ───────────────────────────────────────────────────────

describe("custody store fake: its clock takes fractional milliseconds", () => {
  it("revokes a live record exactly when a whole millisecond remains, the marker never outliving the binding expiry (property)", async () => {
    // Hundredths of a millisecond: how far the binding expiry falls past the record's whole-second TTL, and how
    // long before that TTL ends the revoke lands. The held record is live at the revoke in every case.
    const fraction = fc.integer({ min: 0, max: 99_999 }).map((n) => n / 100);
    const lead = fc.integer({ min: 1, max: 100_000 }).map((n) => n / 100);
    await fc.assert(
      fc.asyncProperty(fraction, lead, async (expiryFraction, revokeLead) => {
        const world = worldAt();
        const binding = bindingOf(NOW + HOUR_MS + expiryFraction);
        const held = await world.heldFor(binding);
        await world.store.put(held, world.clock.now());
        const read = await world.heldRead(binding);
        world.clock.set(NOW + HOUR_MS - revokeLead);
        const revokedAt = world.clock.now();
        const remaining = binding.expiresAtMs - revokedAt;

        const revoked = await world.store.revoke(read, revokedAt);

        if (remaining < 1) {
          expect(revoked).toEqual({ ok: true, value: "not-current" });
          expect(world.store.atRest()).toEqual(new Map([[custodyKeyOf(TENANT, RUN_A), encodeCustody(held)]]));
          return;
        }
        expect(revoked).toEqual({ ok: true, value: "revoked" });
        const markerEndsAt = revokedAt + Math.floor(remaining);
        expect(markerEndsAt).toBeLessThanOrEqual(binding.expiresAtMs);
        world.clock.set(markerEndsAt - 0.5);
        expect(await world.read(binding)).toEqual(REVOKED);
        world.clock.set(markerEndsAt);
        expect(await world.read(binding)).toEqual({ kind: "absent" });
      }),
      { numRuns: 80, examples: [[0.25, 0.5], [0, 0.99], [0.5, 0.5], [0.5, 0.75], [500.5, 1]] },
    );
  });

  it("a held record a quarter millisecond short of its binding expiry lives to its whole-second TTL, not past it", async () => {
    const world = worldAt();
    // TTL 3600 s: the held record lives until NOW + HOUR_MS, a quarter millisecond before the binding expiry.
    const binding = bindingOf(NOW + HOUR_MS + 0.25);
    await world.store.put(await world.heldFor(binding), world.clock.now());

    world.clock.set(NOW + HOUR_MS - 0.5);
    expect((await world.read(binding)).kind).toBe("held");
    world.clock.set(NOW + HOUR_MS);
    expect(await world.read(binding)).toEqual({ kind: "absent" });
    expect(world.store.atRest().size).toBe(0);
  });
});

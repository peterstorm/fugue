/**
 * Tests for the in-memory DelegatedCustodyStore (fixtures/delegated-custody-store-fake.ts),
 * the store later tasks use in place of Redis (D2). Each test drives the fake's
 * own clock, as Redis judges expiry by its server clock, and asserts the port's
 * documented semantics: put is SET NX and refuses a live key; a record past its
 * whole-second TTL reads absent and a put over it succeeds; revoke is
 * set-if-value on the bytes read, so a replaced or expired record is
 * not-current and nothing is written, and it never creates a record; delete is
 * idempotent.
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import type { RunId } from "@fuguejs/framework";
import { createCustodyCipher } from "../adapters/custody-cipher.js";
import type { AgentClientId } from "../domain/auth.js";
import { parseCustodySeconds, transitionCustody } from "../domain/delegated-custody.js";
import type { CustodyBinding, CustodyRead, HeldFor, HeldRead } from "../domain/delegated-custody-contract.js";
import { epochMsOf } from "../domain/duration.js";
import { custodyKeyOf, encodeCustody } from "../domain/port/delegated-custody-store.js";
import { redactSecret } from "../domain/redacted-secret.js";
import type { CustodyKeyring, EntraObjectId, EntraTenantId, EpochMs } from "../domain/run-authority-contract.js";
import { tenantId } from "../domain/tenant-id.js";
import { createDelegatedCustodyStoreFake, type DelegatedCustodyStoreFake } from "./fixtures/delegated-custody-store-fake.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const NOW = 1_700_000_000_000;
const HOUR_MS = 3_600_000;

const parsedTenant = tenantId("tenant-a");
if (!parsedTenant.ok) throw new Error("fixture tenant id must parse");
const TENANT = parsedTenant.value;

const parsedCap = parseCustodySeconds(86_400, 86_400);
if (!parsedCap.ok) throw new Error("fixture custody cap must parse");
const CAP = parsedCap.value;

/** Test-only: a keyring as loadConfig's parser would build it (one 32-byte key, active). */
const KEYS: ReadonlyMap<string, Uint8Array> = new Map([["k1", crypto.getRandomValues(new Uint8Array(32))]]);
const KEYRING = { active: "k1", keys: KEYS } as CustodyKeyring;

const RUN_A = "run-a" as RunId;
const RUN_B = "run-b" as RunId;

/** Test-only: custodyBindingOf's shape for a run expiring at `expiresAtMs`. */
const bindingOf = (runId: RunId, expiresAtMs: number): CustodyBinding =>
  ({
    runId,
    agentClientId: "agent-mail" as AgentClientId,
    entra: {
      oid: "00000000-0000-0000-0000-00000000a11c" as EntraObjectId,
      tid: "00000000-0000-0000-0000-0000000071d0" as EntraTenantId,
    },
    expiresAtMs: epochMsOf(expiresAtMs),
  }) as CustodyBinding;

/** The store's clock, advanced by the test: what Redis's server clock is to the Redis store. */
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
  /** A fresh seal for `binding` (a new iv, so new bytes), guard-checked by transitionCustody at the clock's instant. */
  readonly heldFor: (binding: CustodyBinding) => Promise<HeldFor>;
  /** put at the clock's instant, as the lifecycle passes its own clock read. */
  readonly put: (held: HeldFor) => ReturnType<DelegatedCustodyStoreFake["put"]>;
  /** revoke at the clock's instant. */
  readonly revoke: (read: HeldRead) => ReturnType<DelegatedCustodyStoreFake["revoke"]>;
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
    const held = transitionCustody({ kind: "absent" }, { kind: "establish", sealed, nowMs: clock.now(), cap: CAP });
    if (!held.ok) throw new Error(`fixture establish refused: ${held.error.kind}`);
    return held.value;
  };

  const read = async (binding: CustodyBinding): Promise<CustodyRead> => {
    const result = await store.get(binding);
    if (!result.ok) throw new Error(`store get failed: ${result.error.kind}`);
    return result.value;
  };

  const heldRead = async (binding: CustodyBinding): Promise<HeldRead> => {
    const current = await read(binding);
    if (current.kind !== "held") throw new Error(`expected a held record, read ${current.kind}`);
    return current;
  };

  return {
    clock,
    store,
    heldFor,
    put: (held) => store.put(held, clock.now()),
    revoke: (record) => store.revoke(record, clock.now()),
    read,
    heldRead,
  };
};

const REVOKED = { kind: "revoked", reason: "refused" } as const;
const REVOKED_BYTES = encodeCustody(REVOKED);

// ── put: SET NX ──────────────────────────────────────────────────────────────

describe("custody store fake: put is SET NX", () => {
  it("establishes the sealed bytes under the run's key, read back with those exact bytes as the version", async () => {
    const world = worldAt();
    const binding = bindingOf(RUN_A, NOW + HOUR_MS);
    const held = await world.heldFor(binding);

    expect(await world.put(held)).toEqual({ ok: true, value: undefined });

    const bytes = encodeCustody(held);
    expect(world.store.atRest()).toEqual(new Map([[custodyKeyOf(TENANT, RUN_A), bytes]]));
    const read = await world.heldRead(binding);
    expect(read.sealed).toEqual(held.sealed.credential);
    expect(read.version.raw).toBe(bytes);
    expect(read.version.runId).toBe(RUN_A);
    expect(read.binding).toEqual(binding);
  });

  it("refuses a put over a live held record: an invariant violation naming the run, and the first record stays", async () => {
    const world = worldAt();
    const binding = bindingOf(RUN_A, NOW + HOUR_MS);
    const first = await world.heldFor(binding);
    await world.put(first);

    const second = await world.put(await world.heldFor(binding));

    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.kind).toBe("internal-invariant-violated");
      expect(JSON.stringify(second.error)).toContain(RUN_A);
    }
    expect(world.store.atRest()).toEqual(new Map([[custodyKeyOf(TENANT, RUN_A), encodeCustody(first)]]));
  });

  it("refuses a put over a live revoked marker: the key is live whatever it holds", async () => {
    const world = worldAt();
    const binding = bindingOf(RUN_A, NOW + HOUR_MS);
    await world.put(await world.heldFor(binding));
    await world.revoke(await world.heldRead(binding));

    expect((await world.put(await world.heldFor(binding))).ok).toBe(false);
    expect(await world.read(binding)).toEqual(REVOKED);
  });

  it("keeps runs apart: one run's live record never blocks another run's put", async () => {
    const world = worldAt();
    const a = await world.heldFor(bindingOf(RUN_A, NOW + HOUR_MS));
    const b = await world.heldFor(bindingOf(RUN_B, NOW + HOUR_MS));

    expect((await world.put(a)).ok).toBe(true);
    expect((await world.put(b)).ok).toBe(true);
    expect(world.store.atRest()).toEqual(
      new Map([
        [custodyKeyOf(TENANT, RUN_A), encodeCustody(a)],
        [custodyKeyOf(TENANT, RUN_B), encodeCustody(b)],
      ]),
    );
  });

  it("refuses a binding with under one second left, writing nothing", async () => {
    const world = worldAt();
    const binding = bindingOf(RUN_A, NOW + 1_500);
    const held = await world.heldFor(binding);
    world.clock.set(NOW + 600);

    const put = await world.put(held);

    expect(put.ok).toBe(false);
    if (!put.ok) expect(put.error.kind).toBe("internal-invariant-violated");
    expect(world.store.atRest().size).toBe(0);
    expect(await world.read(binding)).toEqual({ kind: "absent" });
  });
});

// ── TTL expiry ───────────────────────────────────────────────────────────────

describe("custody store fake: the record expires after its whole-second TTL", () => {
  it("reads held until the TTL elapses, then absent, and the expired key is gone from the keyspace", async () => {
    const world = worldAt();
    // 3600.5 s to the binding expiry: a TTL of 3600 whole seconds.
    const binding = bindingOf(RUN_A, NOW + HOUR_MS + 500);
    await world.put(await world.heldFor(binding));

    world.clock.set(NOW + HOUR_MS - 1);
    expect((await world.read(binding)).kind).toBe("held");

    world.clock.set(NOW + HOUR_MS);
    expect(await world.read(binding)).toEqual({ kind: "absent" });
    expect(world.store.atRest().size).toBe(0);
  });

  it("accepts a put once the earlier record's TTL has elapsed, and reads the new record", async () => {
    const world = worldAt();
    await world.put(await world.heldFor(bindingOf(RUN_A, NOW + HOUR_MS)));

    world.clock.set(NOW + HOUR_MS);
    const renewed = bindingOf(RUN_A, NOW + 2 * HOUR_MS);
    const held = await world.heldFor(renewed);

    expect(await world.put(held)).toEqual({ ok: true, value: undefined });
    expect((await world.heldRead(renewed)).version.raw).toBe(encodeCustody(held));
  });

  it("reads held exactly while the clock is before put's instant plus custodyTtlSecOf whole seconds (property)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1_000, max: 2 * HOUR_MS }),
        fc.integer({ min: 0, max: 2 * HOUR_MS }),
        async (remainingMs, probeMs) => {
          const world = worldAt();
          const binding = bindingOf(RUN_A, NOW + remainingMs);
          await world.put(await world.heldFor(binding));
          const ttlMs = Math.floor(remainingMs / 1_000) * 1_000;

          world.clock.set(NOW + probeMs);

          expect((await world.read(binding)).kind).toBe(probeMs < ttlMs ? "held" : "absent");
        },
      ),
      { numRuns: 60 },
    );
  });
});

// ── revoke: set-if-value, never creates ──────────────────────────────────────

describe("custody store fake: revoke is set-if-value on the bytes read", () => {
  it("replaces the read's bytes with the revoked marker, which expires at the binding's expiry", async () => {
    const world = worldAt();
    const expiresAtMs = NOW + HOUR_MS + 500;
    const binding = bindingOf(RUN_A, expiresAtMs);
    await world.put(await world.heldFor(binding));
    const read = await world.heldRead(binding);
    world.clock.set(NOW + 1_000);

    expect(await world.revoke(read)).toEqual({ ok: true, value: "revoked" });
    expect(world.store.atRest()).toEqual(new Map([[custodyKeyOf(TENANT, RUN_A), REVOKED_BYTES]]));

    // The marker outlives the held record's whole-second TTL, up to the binding expiry itself.
    world.clock.set(expiresAtMs - 1);
    expect(await world.read(binding)).toEqual(REVOKED);
    world.clock.set(expiresAtMs);
    expect(await world.read(binding)).toEqual({ kind: "absent" });
  });

  it("answers not-current for a read whose record was replaced, and the replacement stays as it was", async () => {
    const world = worldAt();
    const original = bindingOf(RUN_A, NOW + HOUR_MS);
    await world.put(await world.heldFor(original));
    const stale = await world.heldRead(original);
    await world.store.delete(RUN_A);
    const replacementBinding = bindingOf(RUN_A, NOW + 2 * HOUR_MS);
    const replacement = await world.heldFor(replacementBinding);
    await world.put(replacement);

    expect(await world.revoke(stale)).toEqual({ ok: true, value: "not-current" });
    expect(world.store.atRest()).toEqual(new Map([[custodyKeyOf(TENANT, RUN_A), encodeCustody(replacement)]]));

    // Nothing was written: the replacement keeps its own TTL, past the stale read's binding expiry.
    world.clock.set(NOW + HOUR_MS);
    expect((await world.heldRead(replacementBinding)).version.raw).toBe(encodeCustody(replacement));
  });

  it("answers not-current for a read already revoked: the marker is not the bytes read", async () => {
    const world = worldAt();
    const binding = bindingOf(RUN_A, NOW + HOUR_MS);
    await world.put(await world.heldFor(binding));
    const read = await world.heldRead(binding);
    await world.revoke(read);

    expect(await world.revoke(read)).toEqual({ ok: true, value: "not-current" });
    expect(world.store.atRest()).toEqual(new Map([[custodyKeyOf(TENANT, RUN_A), REVOKED_BYTES]]));
  });

  it("answers not-current for a read whose record's TTL elapsed before its binding expiry, and does not recreate it", async () => {
    const world = worldAt();
    // TTL 3600 s; binding expiry 500 ms later, so the revocation write itself is still well-formed.
    const binding = bindingOf(RUN_A, NOW + HOUR_MS + 500);
    await world.put(await world.heldFor(binding));
    const read = await world.heldRead(binding);
    world.clock.set(NOW + HOUR_MS + 200);

    expect(await world.revoke(read)).toEqual({ ok: true, value: "not-current" });
    expect(world.store.atRest().size).toBe(0);
    expect(await world.read(binding)).toEqual({ kind: "absent" });
  });

  it("answers not-current once the read's binding expiry has passed, writing nothing", async () => {
    const world = worldAt();
    const expiresAtMs = NOW + HOUR_MS;
    const binding = bindingOf(RUN_A, expiresAtMs);
    await world.put(await world.heldFor(binding));
    const read = await world.heldRead(binding);
    world.clock.set(expiresAtMs);

    expect(await world.revoke(read)).toEqual({ ok: true, value: "not-current" });
    expect(world.store.atRest().size).toBe(0);
    expect(await world.read(binding)).toEqual({ kind: "absent" });
  });

  it("floors a fractional binding expiry: the marker expires at the last whole millisecond before it", async () => {
    const world = worldAt();
    const binding = bindingOf(RUN_A, NOW + HOUR_MS + 500.5);
    await world.put(await world.heldFor(binding));
    const read = await world.heldRead(binding);
    world.clock.set(NOW + 1_000);

    expect(await world.revoke(read)).toEqual({ ok: true, value: "revoked" });

    // 3_599_500.5 ms left at the revoke, floored to 3_599_500: gone half a millisecond before the binding expiry.
    world.clock.set(NOW + HOUR_MS + 499);
    expect(await world.read(binding)).toEqual(REVOKED);
    world.clock.set(NOW + HOUR_MS + 500);
    expect(await world.read(binding)).toEqual({ kind: "absent" });
  });

  it("answers not-current with under one whole millisecond to the binding expiry, leaving the live record as it was", async () => {
    const world = worldAt();
    // TTL 3600 s: the held record lives until NOW + HOUR_MS, a quarter millisecond before the binding expiry.
    const binding = bindingOf(RUN_A, NOW + HOUR_MS + 0.25);
    const held = await world.heldFor(binding);
    await world.put(held);
    const read = await world.heldRead(binding);
    world.clock.set(NOW + HOUR_MS - 0.5);

    expect(await world.revoke(read)).toEqual({ ok: true, value: "not-current" });
    expect(world.store.atRest()).toEqual(new Map([[custodyKeyOf(TENANT, RUN_A), encodeCustody(held)]]));
  });

  it("revokes a live record exactly when a whole millisecond remains, the marker never outliving the binding expiry (property)", async () => {
    // Hundredths of a millisecond: how far the binding expiry falls past the record's whole-second TTL, and how
    // long before that TTL ends the revoke lands. The held record is live at the revoke in every case.
    const fraction = fc.integer({ min: 0, max: 99_999 }).map((n) => n / 100);
    const lead = fc.integer({ min: 1, max: 100_000 }).map((n) => n / 100);
    await fc.assert(
      fc.asyncProperty(fraction, lead, async (expiryFraction, revokeLead) => {
        const world = worldAt();
        const binding = bindingOf(RUN_A, NOW + HOUR_MS + expiryFraction);
        const held = await world.heldFor(binding);
        await world.put(held);
        const read = await world.heldRead(binding);
        world.clock.set(NOW + HOUR_MS - revokeLead);
        const revokedAt = world.clock.now();
        const remaining = binding.expiresAtMs - revokedAt;

        const revoked = await world.revoke(read);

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

  it.each([
    ["a NaN binding expiry", Number.NaN],
    ["an infinite binding expiry", Number.POSITIVE_INFINITY],
  ])("answers not-current for a read carrying %s, writing no marker that never expires", async (_, expiresAtMs) => {
    const world = worldAt();
    const binding = bindingOf(RUN_A, NOW + HOUR_MS);
    const held = await world.heldFor(binding);
    await world.put(held);
    const read = await world.heldRead(binding);
    // epochMsOf refuses a non-finite instant, so the row forges one past it: the shared rule fails closed regardless.
    const forged: HeldRead = { ...read, binding: { ...read.binding, expiresAtMs: expiresAtMs as EpochMs } };

    expect(await world.revoke(forged)).toEqual({ ok: true, value: "not-current" });
    expect(world.store.atRest()).toEqual(new Map([[custodyKeyOf(TENANT, RUN_A), encodeCustody(held)]]));
  });

  it("never creates a record: revoking a read of a deleted record leaves the key absent", async () => {
    const world = worldAt();
    const binding = bindingOf(RUN_A, NOW + HOUR_MS);
    await world.put(await world.heldFor(binding));
    const read = await world.heldRead(binding);
    await world.store.delete(RUN_A);

    expect(await world.revoke(read)).toEqual({ ok: true, value: "not-current" });
    expect(world.store.atRest().size).toBe(0);
    expect(await world.read(binding)).toEqual({ kind: "absent" });
    // The key is still free for establishment: revoke left no marker behind.
    expect((await world.put(await world.heldFor(binding))).ok).toBe(true);
  });
});

// ── delete: idempotent ───────────────────────────────────────────────────────

describe("custody store fake: delete is idempotent", () => {
  it("deletes a held record, and deleting it again is still ok", async () => {
    const world = worldAt();
    const binding = bindingOf(RUN_A, NOW + HOUR_MS);
    await world.put(await world.heldFor(binding));

    expect(await world.store.delete(RUN_A)).toEqual({ ok: true, value: undefined });
    expect(await world.store.delete(RUN_A)).toEqual({ ok: true, value: undefined });
    expect(await world.read(binding)).toEqual({ kind: "absent" });
    expect(world.store.atRest().size).toBe(0);
  });

  it("deletes a revoked marker, and a run that was never established", async () => {
    const world = worldAt();
    const binding = bindingOf(RUN_A, NOW + HOUR_MS);
    await world.put(await world.heldFor(binding));
    await world.revoke(await world.heldRead(binding));

    expect(await world.store.delete(RUN_A)).toEqual({ ok: true, value: undefined });
    expect(await world.read(binding)).toEqual({ kind: "absent" });
    expect(await world.store.delete(RUN_B)).toEqual({ ok: true, value: undefined });
    expect(world.store.atRest().size).toBe(0);
  });

  it("deletes only its own run's record", async () => {
    const world = worldAt();
    await world.put(await world.heldFor(bindingOf(RUN_A, NOW + HOUR_MS)));
    const b = await world.heldFor(bindingOf(RUN_B, NOW + HOUR_MS));
    await world.put(b);

    await world.store.delete(RUN_A);

    expect(world.store.atRest()).toEqual(new Map([[custodyKeyOf(TENANT, RUN_B), encodeCustody(b)]]));
  });

  it("frees the key for establishment: a put after delete succeeds", async () => {
    const world = worldAt();
    const binding = bindingOf(RUN_A, NOW + HOUR_MS);
    await world.put(await world.heldFor(binding));
    await world.store.delete(RUN_A);
    const held = await world.heldFor(binding);

    expect(await world.put(held)).toEqual({ ok: true, value: undefined });
    expect((await world.heldRead(binding)).version.raw).toBe(encodeCustody(held));
  });
});

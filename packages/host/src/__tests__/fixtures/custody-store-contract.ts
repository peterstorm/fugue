/**
 * The DelegatedCustodyStore contract: one case table every custody store
 * runs, so the fake the owner rows trust (delegated-custody-store-fake.ts)
 * cannot drift from the production Redis store
 * (adapters/delegated-custody-store-redis.ts).
 *
 *   - the key is under the tenant prefix, from binding.runId; ciphertext only
 *     at rest
 *   - put never overwrites, whatever the live key holds (a held record or a
 *     revoked marker), keeps runs apart, and refuses under one second from
 *     the binding expiry
 *   - revoke guards on the CustodyVersion bytes read: it never creates, nor
 *     overwrites a record replaced (under the same binding or another) or
 *     expired after its read; with under one
 *     whole millisecond to the binding expiry, or a non-finite one, there is
 *     nothing current to revoke
 *   - delete is idempotent, releases a revoked marker too, and only its own run
 *   - expiry: a held record lives exactly its whole-second TTL, then reads
 *     absent and frees the run's put slot; a revoked marker lives to its
 *     binding expiry, floored to whole milliseconds
 *
 * `runCustodyStoreContract(open, clock)` registers one test per case, each
 * over a fresh world from `open`; a case pinning an expiry to the millisecond
 * runs only over an exact clock. custody-store.contract.test.ts runs it over
 * every store; `established`, `heldReadIn` and `sealedHeld` are the table's
 * own builders, shared with the rows beside it.
 *
 * The backends the table runs over live here too, beside the contract they
 * implement: `fakeCustodyBackend` (the in-memory store the owner rows trust)
 * and `inMemoryRedisCustodyBackend` (the production Redis store over an
 * in-memory HitlRedisPort). The INV-4 and INV-7 matrices open the same ones.
 *
 * Every value is built through production's own door: the keyring through
 * parseCustodyKeyring, the binding through custodyBindingOf over a parsed
 * delegation window, the held successor through LC-1's establish guard.
 */

import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { ok, runId } from "@fuguejs/framework";
import { createCustodyCipher } from "../../adapters/custody-cipher.js";
import { createRedisDelegatedCustodyStore } from "../../adapters/delegated-custody-store-redis.js";
import type { CustodyBinding, CustodyRead, DelegatedCustodyStore, HeldFor, HeldRead } from "../../domain/delegated-custody-contract.js";
import { transitionCustody } from "../../domain/delegated-custody.js";
import { parseCustodySeconds } from "../../domain/__tests__/fixtures/custody-seconds.js";
import { durationOfMs, epochMsOf } from "../../domain/duration.js";
import { custodyKeyOf, encodeCustody } from "../../domain/port/delegated-custody-store.js";
import { redactSecret } from "../../domain/redacted-secret.js";
import type { DurationMs, EpochMs } from "../../domain/run-authority-contract.js";
import type { TenantId } from "../../domain/tenant-id.js";
import { createInMemoryRedis, type InMemoryRedis } from "../acceptance/support/identity-fakes.js";
import { createDelegatedCustodyStoreFake } from "./delegated-custody-store-fake.js";
import { agentOf, custodyBindingFor, custodyKeyringOf, initiatorOf, required } from "./delegation-fixtures.js";

// ── The custody store backends ───────────────────────────────────────────────

/** A custody store and a scan of every live custody record it holds, key → stored bytes. */
export type OpenedCustody = { readonly store: DelegatedCustodyStore; readonly atRest: () => ReadonlyMap<string, string> };

/** A custody store backend, opened over the clock it judges expiry by. */
export type CustodyBackend = { readonly name: string; readonly open: (now: () => EpochMs) => OpenedCustody };

/** The in-memory test fake, the store the owner rows trust. */
export const fakeCustodyBackend = (tenant: TenantId): CustodyBackend => ({
  name: "the custody store fake",
  open: (now) => {
    const fake = createDelegatedCustodyStoreFake({ tenant, now });
    return { store: fake, atRest: fake.atRest };
  },
});

/** The production Redis store over an in-memory HitlRedisPort (a fresh one per open by default), its TTLs on the wall clock. */
export const inMemoryRedisCustodyBackend = (
  tenant: TenantId,
  options: { readonly memory?: InMemoryRedis; readonly name?: string } = {},
): CustodyBackend => ({
  name: options.name ?? "the Redis custody store over the in-memory HitlRedisPort",
  open: () => {
    const memory = options.memory ?? createInMemoryRedis();
    const custodyPrefix = `fugue:${tenant}:authority:custody:`;
    return {
      store: createRedisDelegatedCustodyStore(memory.redis, tenant),
      atRest: () => new Map(memory.entries(custodyPrefix).map(({ key, value }) => [key, value] as const)),
    };
  },
});

// ── The contract ─────────────────────────────────────────────────────────────

/** One custody store under test, with its tenant and clock. */
export type ContractWorld = {
  readonly tenant: TenantId;
  readonly store: DelegatedCustodyStore;
  readonly now: () => EpochMs;
  /** Moves the clock the store judges expiry by `by` forward: a controlled clock's step, or a real wait for a live server's. */
  readonly advance: (by: DurationMs) => Promise<void>;
  /** Every live custody record of the tenant, key → stored bytes, as a scan of the backend finds it. */
  readonly atRest: () => Promise<ReadonlyMap<string, string>>;
};

/** The refresh credential every contract case seals: it must never appear at rest. */
export const CONTRACT_SECRET = "contract-sentinel-refresh-7e1a3c5b9d0f2e4a6c8b0d2f4e6a8c0b";
/** A revoked record's bytes at rest. */
export const REVOKED_AT_REST = encodeCustody({ kind: "revoked", reason: "refused" });

const CONTRACT_AGENT = agentOf("agent-contract");
const CONTRACT_INITIATOR = initiatorOf(
  "realm-sub-contract",
  "5d5d5d5d-0000-4000-8000-00000000005d",
  "5f5f5f5f-0000-4000-8000-00000000005f",
);
const CONTRACT_CIPHER = createCustodyCipher(custodyKeyringOf());
/** The widest custody max: a contract case's expiry is bounded by its binding alone. */
const MAX_CUSTODY = required(parseCustodySeconds(604_800, 604_800), "custody max");

/** The binding of the contract's delegated run `id`, its custody expiring at `expiresAtMs`. */
export const contractBinding = (id: string, expiresAtMs: EpochMs): CustodyBinding =>
  custodyBindingFor({ runId: runId(id), agent: CONTRACT_AGENT, initiator: CONTRACT_INITIATOR, expiresAtMs });

/** Establishment's successor through LC-1's own guard: CONTRACT_SECRET sealed under `binding` at `nowMs`. */
export const sealedHeld = async (binding: CustodyBinding, nowMs: EpochMs): Promise<HeldFor> => {
  const sealed = await CONTRACT_CIPHER.seal(binding, redactSecret(CONTRACT_SECRET));
  const held = transitionCustody({ kind: "absent" }, { kind: "establish", sealed, nowMs, cap: MAX_CUSTODY });
  if (!held.ok) throw new Error(`establish refused: ${held.error.kind}`);
  return held.value;
};

/** The held custody `world` reads for `binding`; any other read fails the row. */
export const heldReadIn = async (world: ContractWorld, binding: CustodyBinding): Promise<HeldRead> => {
  const read = await world.store.get(binding);
  if (!read.ok || read.value.kind !== "held") throw new Error(`expected held custody, got ${JSON.stringify(read)}`);
  return read.value;
};

/** Establishes `id` in the world, expiring `lifetimeMs` from now; answers its binding and what was written. */
export const established = async (world: ContractWorld, id: string, lifetimeMs = 600_000) => {
  const binding = contractBinding(id, epochMsOf(world.now() + lifetimeMs));
  const held = await sealedHeld(binding, world.now());
  expect(await world.store.put(held, world.now())).toEqual(ok(undefined));
  return { binding, held };
};

/**
 * The clock a world's store judges expiry by: `exact`, a controlled clock
 * stepped to the millisecond (the fake, the in-memory Redis); `server`, a live
 * server's own, which time reaches only by waiting, so a case pinning an
 * expiry to the millisecond cannot run over it.
 */
export type ContractClock = "exact" | "server";

type ContractCase = {
  readonly name: string;
  /** The case pins an expiry boundary to the millisecond: it runs only over an exact clock. */
  readonly exactClock?: true;
  readonly run: (world: ContractWorld) => Promise<void>;
};

/** A revoked{refused} read, as get answers one. */
const REVOKED_READ = ok<CustodyRead>({ kind: "revoked", reason: "refused" });

const CONTRACT_CASES: readonly ContractCase[] = [
  {
    name: "a run never written reads absent, and nothing is at rest",
    run: async (world) => {
      expect(await world.store.get(contractBinding("never-written", epochMsOf(world.now() + 60_000)))).toEqual(ok({ kind: "absent" }));
      expect((await world.atRest()).size).toBe(0);
    },
  },
  {
    name: "put stores ciphertext only, under fugue:<tenant>:authority:custody:<binding.runId>; get answers it held with the bytes read and its binding",
    run: async (world) => {
      const { binding, held } = await established(world, "established");
      const key = custodyKeyOf(world.tenant, binding.runId);
      const atRest = await world.atRest();
      const raw = atRest.get(key) ?? "";

      expect(key).toBe(`fugue:${world.tenant}:authority:custody:established`);
      expect([...atRest.keys()]).toEqual([key]);
      expect(raw).toBe(encodeCustody(held));
      expect(raw).not.toContain(CONTRACT_SECRET);
      expect<unknown>(await world.store.get(binding)).toEqual(
        ok({ kind: "held", sealed: held.sealed.credential, version: { runId: binding.runId, raw }, binding }),
      );
    },
  },
  {
    name: "put never overwrites: a second establishment for the run is an Err naming the run, and the first bytes stay",
    run: async (world) => {
      const { binding } = await established(world, "written-once");
      const first = await world.atRest();
      const second = await world.store.put(await sealedHeld(binding, world.now()), world.now());

      expect(second.ok ? undefined : second.error.kind).toBe("internal-invariant-violated");
      expect(JSON.stringify(second)).toContain(binding.runId);
      expect(await world.atRest()).toEqual(first);
    },
  },
  {
    name: "put over a live revoked marker is an Err: the key is live whatever it holds, and the marker stays",
    run: async (world) => {
      const { binding } = await established(world, "revoked-then-put");
      expect(await world.store.revoke(await heldReadIn(world, binding), world.now())).toEqual(ok("revoked"));

      const again = await world.store.put(await sealedHeld(binding, world.now()), world.now());

      expect(again.ok ? undefined : again.error.kind).toBe("internal-invariant-violated");
      expect(await world.store.get(binding)).toEqual(REVOKED_READ);
      expect([...(await world.atRest()).values()]).toEqual([REVOKED_AT_REST]);
    },
  },
  {
    name: "runs are kept apart: one run's live record never blocks another run's put, and both are at rest under their own keys",
    run: async (world) => {
      const a = await established(world, "apart-a");
      const b = await established(world, "apart-b");

      expect(await world.atRest()).toEqual(
        new Map([
          [custodyKeyOf(world.tenant, a.binding.runId), encodeCustody(a.held)],
          [custodyKeyOf(world.tenant, b.binding.runId), encodeCustody(b.held)],
        ]),
      );
    },
  },
  {
    name: "put under one second from the binding expiry is an Err, nothing written",
    run: async (world) => {
      const binding = contractBinding("past-expiry", epochMsOf(world.now() + 5_000));
      const late = await world.store.put(await sealedHeld(binding, world.now()), epochMsOf(world.now() + 4_500));

      expect(late.ok ? undefined : late.error.kind).toBe("internal-invariant-violated");
      expect((await world.atRest()).size).toBe(0);
      expect(await world.store.get(binding)).toEqual(ok({ kind: "absent" }));
    },
  },
  {
    name: "revoke replaces exactly the held bytes read with revoked{refused}: no ciphertext stays, get reads revoked",
    run: async (world) => {
      const { binding } = await established(world, "refused");

      expect(await world.store.revoke(await heldReadIn(world, binding), world.now())).toEqual(ok("revoked"));
      expect([...(await world.atRest()).values()]).toEqual([REVOKED_AT_REST]);
      expect(await world.store.get(binding)).toEqual(ok({ kind: "revoked", reason: "refused" }));
    },
  },
  {
    name: "a binding expiry in fractional milliseconds (a JWT NumericDate's) is established and revoked like any other",
    run: async (world) => {
      const { binding } = await established(world, "fractional-expiry", 600_000.5);

      expect(await world.store.revoke(await heldReadIn(world, binding), world.now())).toEqual(ok("revoked"));
      expect(await world.store.get(binding)).toEqual(REVOKED_READ);
    },
  },
  {
    name: "a fractional binding expiry floors the revoked marker's lifetime: it reads revoked to the last whole millisecond before the expiry, then absent",
    exactClock: true,
    run: async (world) => {
      // 2_500.5 ms left at the revoke, floored to 2_500: gone half a millisecond before the binding expiry.
      const { binding } = await established(world, "fractional-floor", 2_500.5);
      expect(await world.store.revoke(await heldReadIn(world, binding), world.now())).toEqual(ok("revoked"));

      await world.advance(durationOfMs(2_499));
      expect(await world.store.get(binding)).toEqual(REVOKED_READ);
      await world.advance(durationOfMs(1));
      expect(await world.store.get(binding)).toEqual(ok({ kind: "absent" }));
      expect((await world.atRest()).size).toBe(0);
    },
  },
  {
    name: "revoke with under one whole millisecond to the binding expiry is not-current, leaving the live record as it was",
    run: async (world) => {
      const { binding, held } = await established(world, "last-millisecond");

      expect(await world.store.revoke(await heldReadIn(world, binding), epochMsOf(binding.expiresAtMs - 0.5))).toEqual(ok("not-current"));
      expect([...(await world.atRest()).values()]).toEqual([encodeCustody(held)]);
    },
  },
  {
    name: "revoke of a read carrying a NaN or an infinite binding expiry is not-current: no marker that never expires is written",
    run: async (world) => {
      const { binding, held } = await established(world, "non-finite-expiry");
      const read = await heldReadIn(world, binding);
      for (const expiresAtMs of [Number.NaN, Number.POSITIVE_INFINITY]) {
        // epochMsOf refuses a non-finite instant, so the case forges one past it: the shared rule fails closed regardless.
        const forged: HeldRead = { ...read, binding: { ...read.binding, expiresAtMs: expiresAtMs as EpochMs } };
        expect(await world.store.revoke(forged, world.now())).toEqual(ok("not-current"));
      }
      expect([...(await world.atRest()).values()]).toEqual([encodeCustody(held)]);
    },
  },
  {
    name: "revoke guards on the version read: the same read revoked twice is not-current the second time",
    run: async (world) => {
      const { binding } = await established(world, "revoked-twice");
      const read = await heldReadIn(world, binding);

      expect(await world.store.revoke(read, world.now())).toEqual(ok("revoked"));
      expect(await world.store.revoke(read, world.now())).toEqual(ok("not-current"));
      expect([...(await world.atRest()).values()]).toEqual([REVOKED_AT_REST]);
    },
  },
  {
    name: "revoke never creates: a record deleted after its read stays absent, and its put slot stays free",
    run: async (world) => {
      const { binding } = await established(world, "released-before-revoke");
      const read = await heldReadIn(world, binding);
      await world.store.delete(binding.runId);

      expect(await world.store.revoke(read, world.now())).toEqual(ok("not-current"));
      expect((await world.atRest()).size).toBe(0);
      expect(await world.store.get(binding)).toEqual(ok({ kind: "absent" }));
      // No marker was left behind: the run is established anew.
      const renewed = await sealedHeld(binding, world.now());
      expect(await world.store.put(renewed, world.now())).toEqual(ok(undefined));
      expect([...(await world.atRest()).values()]).toEqual([encodeCustody(renewed)]);
    },
  },
  {
    name: "revoke after the held record's whole-second TTL elapsed, before its binding expiry, is not-current and recreates nothing",
    run: async (world) => {
      // 2.5 s to the binding expiry: a TTL of 2 s, so the revoke lands with the record gone and the binding open.
      const { binding } = await established(world, "expired-before-revoke", 2_500);
      const read = await heldReadIn(world, binding);
      await world.advance(durationOfMs(2_250));

      expect(await world.store.revoke(read, world.now())).toEqual(ok("not-current"));
      expect((await world.atRest()).size).toBe(0);
      expect(await world.store.get(binding)).toEqual(ok({ kind: "absent" }));
    },
  },
  {
    name: "revoke guards on the bytes, not the binding: a record replaced after its read under the SAME binding, with new ciphertext, stays held",
    run: async (world) => {
      const { binding } = await established(world, "resealed-after-read");
      const stale = await heldReadIn(world, binding);
      await world.store.delete(binding.runId);
      const resealed = await sealedHeld(binding, world.now());
      expect(await world.store.put(resealed, world.now())).toEqual(ok(undefined));
      // Only the stored bytes tell the two apart: a guard on the binding's fields would see the stale read as current.
      expect(encodeCustody(resealed)).not.toBe(stale.version.raw);

      expect(await world.store.revoke(stale, world.now())).toEqual(ok("not-current"));
      expect([...(await world.atRest()).values()]).toEqual([encodeCustody(resealed)]);
      expect(await heldReadIn(world, binding)).toMatchObject({ version: { raw: encodeCustody(resealed) }, binding });
    },
  },
  {
    name: "revoke never overwrites a record replaced after its read: the replacement's bytes stay, with their own TTL past the stale read's binding expiry",
    run: async (world) => {
      // The stale read's binding expires in 1.5 s; the replacement's record lives 3 s.
      const { binding } = await established(world, "replaced-after-read", 1_500);
      const stale = await heldReadIn(world, binding);
      await world.store.delete(binding.runId);
      const later = contractBinding("replaced-after-read", epochMsOf(world.now() + 3_500));
      const replacement = await sealedHeld(later, world.now());
      expect(await world.store.put(replacement, world.now())).toEqual(ok(undefined));

      expect(await world.store.revoke(stale, world.now())).toEqual(ok("not-current"));
      expect([...(await world.atRest()).values()]).toEqual([encodeCustody(replacement)]);

      // Nothing was written: past the stale binding's expiry, the replacement is still held as it was.
      await world.advance(durationOfMs(2_000));
      expect(await heldReadIn(world, later)).toMatchObject({ version: { raw: encodeCustody(replacement) } });
    },
  },
  {
    name: "revoke at the binding expiry is not-current: nothing current to revoke, nothing written",
    run: async (world) => {
      const { binding, held } = await established(world, "revoke-at-expiry");

      expect(await world.store.revoke(await heldReadIn(world, binding), binding.expiresAtMs)).toEqual(ok("not-current"));
      expect([...(await world.atRest()).values()]).toEqual([encodeCustody(held)]);
    },
  },
  {
    name: "delete is idempotent: a held record, its repeat and a run never written all answer Ok and leave nothing",
    run: async (world) => {
      const { binding } = await established(world, "deleted");

      expect(await world.store.delete(binding.runId)).toEqual(ok(undefined));
      expect(await world.store.delete(binding.runId)).toEqual(ok(undefined));
      expect(await world.store.delete(runId("never-written"))).toEqual(ok(undefined));
      expect(await world.store.get(binding)).toEqual(ok({ kind: "absent" }));
      expect((await world.atRest()).size).toBe(0);
    },
  },
  {
    name: "delete releases a revoked marker too, and frees the run's put slot",
    run: async (world) => {
      const { binding } = await established(world, "deleted-revoked");
      expect(await world.store.revoke(await heldReadIn(world, binding), world.now())).toEqual(ok("revoked"));

      expect(await world.store.delete(binding.runId)).toEqual(ok(undefined));
      expect(await world.store.get(binding)).toEqual(ok({ kind: "absent" }));
      expect((await world.atRest()).size).toBe(0);
      const renewed = await sealedHeld(binding, world.now());
      expect(await world.store.put(renewed, world.now())).toEqual(ok(undefined));
      expect(await heldReadIn(world, binding)).toMatchObject({ version: { raw: encodeCustody(renewed) } });
    },
  },
  {
    name: "delete releases only its own run: another run's record stays at rest as it was",
    run: async (world) => {
      const a = await established(world, "deleted-own");
      const b = await established(world, "kept-other");

      expect(await world.store.delete(a.binding.runId)).toEqual(ok(undefined));
      expect(await world.atRest()).toEqual(new Map([[custodyKeyOf(world.tenant, b.binding.runId), encodeCustody(b.held)]]));
    },
  },
  {
    name: "a held record past its whole-second TTL reads absent, nothing at rest, and its put slot is free: the run is established anew",
    run: async (world) => {
      // 1.5 s to the binding expiry: a TTL of one whole second.
      const { binding } = await established(world, "expired-held", 1_500);
      const later = contractBinding("expired-held", epochMsOf(world.now() + 600_000));
      const refused = await world.store.put(await sealedHeld(later, world.now()), world.now());
      expect(refused.ok ? undefined : refused.error.kind).toBe("internal-invariant-violated");

      await world.advance(durationOfMs(1_600));
      expect(await world.store.get(binding)).toEqual(ok({ kind: "absent" }));
      expect((await world.atRest()).size).toBe(0);
      const renewed = await sealedHeld(later, world.now());
      expect(await world.store.put(renewed, world.now())).toEqual(ok(undefined));
      expect([...(await world.atRest()).values()]).toEqual([encodeCustody(renewed)]);
    },
  },
  {
    name: "a held record reads held exactly while the clock is before put's instant plus its whole-second TTL (property)",
    exactClock: true,
    run: async (world) => {
      let probed = 0;
      await fc.assert(
        fc.asyncProperty(fc.integer({ min: 1_000, max: 7_200_000 }), fc.integer({ min: 0, max: 7_200_000 }), async (remainingMs, probeMs) => {
          probed += 1;
          const { binding } = await established(world, `ttl-probe-${probed}`, remainingMs);
          const ttlMs = Math.floor(remainingMs / 1_000) * 1_000;

          await world.advance(durationOfMs(probeMs));

          expect(await world.store.get(binding)).toMatchObject(ok({ kind: probeMs < ttlMs ? "held" : "absent" }));
        }),
        { numRuns: 40 },
      );
    },
  },
  {
    name: "a revoked marker lives to its binding expiry, past the held record's whole-second TTL: revoked until then, then absent with nothing at rest",
    run: async (world) => {
      // 2.5 s to the binding expiry: the held record's TTL is 2 s, the marker's what is left of the 2.5 s.
      const { binding } = await established(world, "expired-revoked", 2_500);
      expect(await world.store.revoke(await heldReadIn(world, binding), world.now())).toEqual(ok("revoked"));

      await world.advance(durationOfMs(2_100));
      expect(await world.store.get(binding)).toEqual(ok({ kind: "revoked", reason: "refused" }));
      expect([...(await world.atRest()).values()]).toEqual([REVOKED_AT_REST]);

      await world.advance(durationOfMs(700));
      expect(await world.store.get(binding)).toEqual(ok({ kind: "absent" }));
      expect((await world.atRest()).size).toBe(0);
    },
  },
];

/**
 * Registers every contract case as a test, each over a fresh world from
 * `open`. Over a server clock the exact-clock cases are skipped, named.
 */
export const runCustodyStoreContract = (open: () => Promise<ContractWorld> | ContractWorld, clock: ContractClock = "exact"): void => {
  for (const { name, exactClock, run } of CONTRACT_CASES) {
    test.skipIf(exactClock === true && clock === "server")(name, async () => run(await open()));
  }
};

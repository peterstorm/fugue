/**
 * The Redis DelegatedCustodyStore (D2): the production custody store for sync
 * and HITL runs, over the tenant's HitlRedisPort (requireHitlRedisPort narrows
 * the shared RedisPort to it at boot).
 *
 * Every key, stored byte, TTL and read comes from the port's shared half
 * (domain/port/delegated-custody-store.ts), the functions the in-memory test
 * fake uses too; this module only performs each write as one Redis command:
 *
 *   - put: one SET NX with the whole-second TTL custodyTtlSecOf(binding expiry,
 *     nowMs), so an idle record is evicted by its binding expiry and never
 *     outlives the run record (≤ HITL_RUN_TTL_SEC). An existing key is an Err,
 *     nothing written: custody is written once (D1).
 *   - revoke: one set-if-value guarded on the raw bytes the read returned,
 *     never a re-encoding, expiring at the binding's expiry. A missing key or a
 *     record replaced since the read fails the guard: nothing is created or
 *     overwritten, the answer is not-current. No Lua: the tenant ACL denies
 *     EVAL (ADR-0067), so the guard is the port's WATCH/MULTI transaction.
 *     The PX is revocationOf's RevocationTtlMs, a whole millisecond count of at
 *     least 1, so the revoked marker never outlives the binding expiry.
 *   - get: the bytes under the binding's run key, parsed by readCustody.
 *   - delete: DEL, idempotent.
 *
 * Ciphertext only: the store never sees plaintext, and a Redis failure is the
 * port's Err, never a custody state.
 *
 * createReauthorizationCommit (AD-13, INV-7): the one writer of a run record
 * and its custody together. Its decision is the pure
 * decideReauthorizationCommit, which takes exactly what it reads (the record,
 * and of the Reestablished only the bound's run id and the held custody): the
 * three refusals below, or the write plan the adapter executes and whose Redis
 * answer it maps. The commit itself takes the whole Reestablished, the proof
 * that its custody is sealed under the re-established authority's own
 * binding, and hands it to the decision as it stands. One setAllIfValues
 * guarded on the record bytes
 * the run store read (never a re-encoding) writes the re-authorized record at
 * its TTL and the re-established custody at custodyTtlSecOf(binding expiry,
 * nowMs), or nothing (`not-current`: a concurrent presentation won, or the
 * record ended or was evicted since the read). Under one second of custody
 * left at the commit's own clock read is `window-closed` (IN-13), and a held
 * of another run or a custody TTL above the record's is a defect; each writes
 * zero keys. The commit never rejects (IN-42): a rejected Redis call is
 * `store-failed`.
 */

import { err, ok, safeErrorMessage, type Result, type RunId } from "@fuguejs/framework";
import type {
  CreateReauthorizationCommitFn,
  DelegatedCustodyStore,
  HeldFor,
  ReauthorizationCommitFault,
  ReauthorizedRecord,
} from "../domain/delegated-custody-contract.js";
import { custodyTtlSecOf } from "../domain/delegated-custody.js";
import { internalInvariantViolated } from "../domain/host-error.js";
import { custodyKeyOf, encodeCustody, establishmentOf, readCustody, revocationOf } from "../domain/port/delegated-custody-store.js";
import type { EpochMs } from "../domain/run-authority-contract.js";
import type { TenantId } from "../domain/tenant-id.js";
import type { HitlRedisPort, RedisGuardedWrite, RedisValueGuard } from "../ports.js";

/** The four commands the store performs. */
type CustodyRedis = Pick<HitlRedisPort, "get" | "setNx" | "setIfValue" | "del">;

export const createRedisDelegatedCustodyStore = (redis: CustodyRedis, tenant: TenantId): DelegatedCustodyStore => ({
  put: async (held, nowMs) => {
    const write = establishmentOf(tenant, held, nowMs);
    if (!write.ok) return write;
    const { key, value, expiresInSec } = write.value;
    const created = await redis.setNx(key, value, { expiresInSec });
    if (!created.ok) return created;
    return created.value
      ? ok(undefined)
      : err(internalInvariantViolated("custody is already established for this run", { runId: held.sealed.binding.runId }));
  },

  revoke: async (read, nowMs) => {
    const write = revocationOf(tenant, read, nowMs);
    if (!write.ok) return ok(write.error);
    const { key, expected, value, expiresInMs } = write.value;
    const replaced = await redis.setIfValue(key, expected, key, value, { expiresInMs });
    if (!replaced.ok) return replaced;
    return ok(replaced.value ? "revoked" : "not-current");
  },

  get: async (binding) => {
    const raw = await redis.get(custodyKeyOf(tenant, binding.runId));
    return raw.ok ? readCustody(binding, raw.value ?? undefined) : raw;
  },

  delete: async (runId) => {
    const deleted = await redis.del(custodyKeyOf(tenant, runId));
    return deleted.ok ? ok(undefined) : deleted;
  },
});

/** The commit's one guarded write, as setAllIfValues takes it: the record bytes read, then the record and the custody. */
export type ReauthorizationCommitWrite = {
  readonly guards: readonly [RedisValueGuard, ...RedisValueGuard[]];
  readonly writes: readonly [RedisGuardedWrite, ...RedisGuardedWrite[]];
};

/** Why the commit writes nothing before asking Redis anything: every ReauthorizationCommitFault but store-failed. */
export type ReauthorizationCommitRefusal = Exclude<ReauthorizationCommitFault, { readonly kind: "store-failed" }>;

/**
 * What the commit's decision reads of a Reestablished: the re-established
 * authority's run id and its guard-checked custody, nothing else. A
 * Reestablished is one as it stands, so the commit hands its proof over
 * unchanged.
 */
export type ReestablishedCustody = {
  readonly bound: { readonly runId: RunId };
  readonly held: HeldFor;
};

/**
 * The commit's decision (pure): a held or a bound of another run than the
 * record's is run-mismatch; under one second of custody left at `nowMs` is
 * window-closed (IN-13); custody outliving the record is
 * custody-outlives-record. Otherwise the one write: guarded on the record
 * bytes read (never a re-encoding), the re-authorized record at its TTL, then
 * the re-established custody at custodyTtlSecOf(binding expiry, nowMs).
 */
export const decideReauthorizationCommit = (
  tenant: TenantId,
  record: ReauthorizedRecord,
  { bound, held }: ReestablishedCustody,
  nowMs: EpochMs,
): Result<ReauthorizationCommitWrite, ReauthorizationCommitRefusal> => {
  const { runId, key, raw } = record.version;
  const { binding } = held.sealed;
  if (bound.runId !== runId || binding.runId !== runId) return err({ kind: "invariant-violated", check: "run-mismatch" });
  const custodyTtlSec = custodyTtlSecOf(binding.expiresAtMs, nowMs);
  if (custodyTtlSec < 1) return err({ kind: "window-closed" });
  if (custodyTtlSec > record.ttlSec) return err({ kind: "invariant-violated", check: "custody-outlives-record" });
  return ok({
    guards: [{ key, expectedValue: raw }],
    writes: [
      { key, value: record.value, opts: { expiresInSec: record.ttlSec } },
      { key: custodyKeyOf(tenant, runId), value: encodeCustody(held), opts: { expiresInSec: custodyTtlSec } },
    ],
  });
};

export const createReauthorizationCommit: CreateReauthorizationCommitFn = (redis, tenant) => async (record, reestablished, nowMs) => {
  const decided = decideReauthorizationCommit(tenant, record, reestablished, nowMs);
  if (!decided.ok) return decided;
  const { runId } = record.version;
  const written = await redis
    .setAllIfValues(decided.value.guards, decided.value.writes)
    .catch((rejection: unknown) => err(internalInvariantViolated("the re-authorization commit's Redis call rejected", { runId, error: safeErrorMessage(rejection) })));
  if (!written.ok) return err({ kind: "store-failed", error: written.error });
  return ok(written.value ? "committed" : "not-current");
};

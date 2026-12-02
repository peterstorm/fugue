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
 * and its custody together. One setAllIfValues guarded on the record bytes
 * the run store read (never a re-encoding) writes the re-authorized record at
 * its TTL and the re-established custody at custodyTtlSecOf(binding expiry,
 * nowMs), or nothing (`not-current`: a concurrent presentation won, or the
 * record ended or was evicted since the read). Under one second of custody
 * left at the commit's own clock read is `window-closed` (IN-13), and a held
 * of another run or a custody TTL above the record's is a defect; each writes
 * zero keys. The commit never rejects (IN-42): a rejected Redis call is
 * `store-failed`.
 */

import { err, ok, safeErrorMessage } from "@fuguejs/framework";
import type { CreateReauthorizationCommitFn, DelegatedCustodyStore } from "../domain/delegated-custody-contract.js";
import { custodyTtlSecOf } from "../domain/delegated-custody.js";
import { internalInvariantViolated } from "../domain/host-error.js";
import { custodyKeyOf, encodeCustody, establishmentOf, readCustody, revocationOf } from "../domain/port/delegated-custody-store.js";
import type { TenantId } from "../domain/tenant-id.js";
import type { HitlRedisPort } from "../ports.js";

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

export const createReauthorizationCommit: CreateReauthorizationCommitFn = (redis, tenant) => async (record, reestablished, nowMs) => {
  const { runId, key, raw } = record.version;
  const { binding } = reestablished.held.sealed;
  if (reestablished.bound.runId !== runId || binding.runId !== runId) return err({ kind: "invariant-violated", check: "run-mismatch" });
  const custodyTtlSec = custodyTtlSecOf(binding.expiresAtMs, nowMs);
  if (custodyTtlSec < 1) return err({ kind: "window-closed" });
  if (custodyTtlSec > record.ttlSec) return err({ kind: "invariant-violated", check: "custody-outlives-record" });
  const written = await redis
    .setAllIfValues(
      [{ key, expectedValue: raw }],
      [
        { key, value: record.value, opts: { expiresInSec: record.ttlSec } },
        { key: custodyKeyOf(tenant, runId), value: encodeCustody(reestablished.held), opts: { expiresInSec: custodyTtlSec } },
      ],
    )
    .catch((rejection: unknown) => err(internalInvariantViolated("the re-authorization commit's Redis call rejected", { runId, error: safeErrorMessage(rejection) })));
  if (!written.ok) return err({ kind: "store-failed", error: written.error });
  return ok(written.value ? "committed" : "not-current");
};

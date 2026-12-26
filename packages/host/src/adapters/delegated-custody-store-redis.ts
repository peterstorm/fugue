/**
 * The Redis DelegatedCustodyStore (D2) over the tenant's HitlRedisPort. Keys,
 * bytes, TTLs and reads come from the port's shared half
 * (domain/port/delegated-custody-store.ts); this module performs each write as
 * one Redis command. Ciphertext only; a Redis failure is the port's Err, never
 * a custody state.
 *
 *   - put: SET NX with TTL custodyTtlSecOf(binding expiry, nowMs), so custody
 *     never outlives the run record. An existing key is an Err: written once (D1).
 *   - revoke: set-if-value guarded on the raw bytes the read returned, PX at
 *     the binding's expiry. A missing or replaced record answers not-current.
 *     No Lua: the tenant ACL denies EVAL (ADR-0067).
 *   - get: parsed by readCustody. delete: DEL, idempotent.
 *
 * createReauthorizationCommit (AD-13, INV-7) is the one writer of a run record
 * and its custody together: decideReauthorizationCommit decides; one
 * setAllIfValues guarded on the record bytes the run store read writes both or
 * nothing (`not-current`). It never rejects (IN-42): a rejected Redis call is
 * `store-failed`.
 */

import { err, ok, safeErrorMessage } from "@fuguejs/framework";
import type { CreateReauthorizationCommitFn, DelegatedCustodyStore } from "../domain/delegated-custody-contract.js";
import { internalInvariantViolated } from "../domain/host-error.js";
import {
  custodyKeyOf,
  decideReauthorizationCommit,
  establishmentOf,
  readCustody,
  revocationOf,
} from "../domain/port/delegated-custody-store.js";
import type { TenantId } from "../domain/tenant-id.js";
import type { HitlRedisPort } from "../ports.js";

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
  const decided = decideReauthorizationCommit(record, reestablished, nowMs);
  if (!decided.ok) return decided;
  const { replaces, record: recordBytes, custody } = decided.value;
  const { runId } = replaces;
  const written = await redis
    .setAllIfValues(
      [{ key: replaces.key, expectedValue: replaces.raw }],
      [
        { key: replaces.key, value: recordBytes.value, opts: { expiresInSec: recordBytes.expiresInSec } },
        { key: custodyKeyOf(tenant, runId), value: custody.value, opts: { expiresInSec: custody.expiresInSec } },
      ],
    )
    .catch((rejection: unknown) => err(internalInvariantViolated("the re-authorization commit's Redis call rejected", { runId, error: safeErrorMessage(rejection) })));
  if (!written.ok) return err({ kind: "store-failed", error: written.error });
  return ok(written.value ? "committed" : "not-current");
};

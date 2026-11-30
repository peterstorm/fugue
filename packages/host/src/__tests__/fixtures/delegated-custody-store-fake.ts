/**
 * In-memory DelegatedCustodyStore for tests (D2): the production store's
 * semantics over a Map instead of Redis, never composed in production.
 *
 * Every key, stored byte, TTL and read comes from the port's shared half
 * (domain/port/delegated-custody-store.ts), the same functions the Redis store
 * uses; this module only emulates the Redis primitives they target: SET NX,
 * set-if-value and key expiry, judged by the fake's own clock as Redis judges
 * by its server clock. It holds ciphertext only, as the Redis store does.
 */

import { err, ok } from "@fuguejs/framework";
import type { DelegatedCustodyStore } from "../../domain/delegated-custody-contract.js";
import { internalInvariantViolated } from "../../domain/host-error.js";
import { custodyKeyOf, establishmentOf, readCustody, revocationOf } from "../../domain/port/delegated-custody-store.js";
import type { EpochMs } from "../../domain/run-authority-contract.js";
import type { TenantId } from "../../domain/tenant-id.js";

export type DelegatedCustodyStoreFake = DelegatedCustodyStore & {
  /** Every live record's stored bytes by key: what a scan of the tenant's custody keyspace returns. */
  readonly atRest: () => ReadonlyMap<string, string>;
};

type Entry = { readonly value: string; readonly expiresAtMs: number };

export const createDelegatedCustodyStoreFake = (deps: {
  readonly tenant: TenantId;
  readonly now: () => EpochMs;
}): DelegatedCustodyStoreFake => {
  const entries = new Map<string, Entry>();

  /** The live value under `key`; an entry past its expiry is evicted, as Redis does on access. */
  const liveValue = (key: string): string | undefined => {
    const entry = entries.get(key);
    if (entry === undefined) return undefined;
    if (deps.now() < entry.expiresAtMs) return entry.value;
    entries.delete(key);
    return undefined;
  };

  return {
    put: async (held, nowMs) => {
      const write = establishmentOf(deps.tenant, held, nowMs);
      if (!write.ok) return write;
      const { key, value, expiresInSec } = write.value;
      if (liveValue(key) !== undefined) {
        return err(internalInvariantViolated("custody is already established for this run", { runId: held.sealed.binding.runId }));
      }
      entries.set(key, { value, expiresAtMs: deps.now() + expiresInSec * 1000 });
      return ok(undefined);
    },

    revoke: async (read, nowMs) => {
      const write = revocationOf(deps.tenant, read, nowMs);
      if (!write.ok) return ok(write.error);
      const { key, expected, value, expiresInMs } = write.value;
      if (liveValue(key) !== expected) return ok("not-current");
      entries.set(key, { value, expiresAtMs: deps.now() + expiresInMs });
      return ok("revoked");
    },

    get: async (binding) => readCustody(binding, liveValue(custodyKeyOf(deps.tenant, binding.runId))),

    delete: async (runId) => {
      entries.delete(custodyKeyOf(deps.tenant, runId));
      return ok(undefined);
    },

    atRest: () =>
      new Map(
        [...entries.keys()].flatMap((key) => {
          const value = liveValue(key);
          return value === undefined ? [] : [[key, value] as const];
        }),
      ),
  };
};

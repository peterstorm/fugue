/**
 * The HITL adapter tests' one in-memory HitlRedisPort: Redis's string and set
 * semantics over one Map of strings and one Map of sets, and the guarded
 * transaction of map-guarded-writes. Every suite spreads it and overrides only
 * the method a row varies (a fault, a recording wrapper), so the port's
 * contract is stated once and a new port method is added here once.
 *
 *   - Expiry is not modelled: an expiry is accepted and handed to `onWrite`,
 *     and `compareAndExpire` answers whether the key holds the expected value.
 *     A suite that judges TTLs records them through `onWrite`.
 *   - `del` and `setNxIfPresent`'s guard see string and set keys alike, as
 *     Redis's DEL and EXISTS do.
 */

import { ok } from "@fuguejs/framework";
import type { HitlRedisPort, RedisExpiry } from "../../../../ports.js";
import { mapGuardedWrites } from "../../../../domain/__tests__/fixtures/map-guarded-writes.js";

/** The expiry a key-creating write carried: a guarded write's, or setNx's and setNxIfPresent's optional seconds. */
export type WriteExpiry = RedisExpiry | { readonly expiresInSec?: number } | undefined;

/** A key-creating write as it lands: which command wrote it, the key, and the expiry it carried. */
export type LandedWrite = {
  readonly command: "setNx" | "setNxIfPresent" | "setAllIfValues";
  readonly key: string;
  readonly opts: WriteExpiry;
};

export type InMemoryHitlRedis = {
  readonly redis: HitlRedisPort;
  /** The live string keys: a test seeds a raw value here, bypassing the adapter's serialization, or reads what landed. */
  readonly kv: Map<string, string>;
  /** The live set keys and their members. */
  readonly sets: Map<string, Set<string>>;
};

const setCommandsOver = (sets: Map<string, Set<string>>): Pick<HitlRedisPort, "sAdd" | "sRem" | "sMembers"> => ({
  async sAdd(key, member) {
    const set = sets.get(key) ?? new Set<string>();
    const added = set.has(member) ? 0 : 1;
    set.add(member);
    sets.set(key, set);
    return ok(added);
  },
  async sRem(key, member) {
    const set = sets.get(key);
    if (set === undefined || !set.delete(member)) return ok(0);
    if (set.size === 0) sets.delete(key);
    return ok(1);
  },
  async sMembers(key) { return ok([...(sets.get(key) ?? [])]); },
});

export const createInMemoryHitlRedis = (
  options: {
    /** String keys present before the first command. */
    readonly preset?: Readonly<Record<string, string>>;
    /** Sees each key-creating write as it lands (a recording fake's expiries, say). */
    readonly onWrite?: (write: LandedWrite) => void;
  } = {},
): InMemoryHitlRedis => {
  const kv = new Map<string, string>(Object.entries(options.preset ?? {}));
  const sets = new Map<string, Set<string>>();
  const onWrite = options.onWrite ?? (() => {});
  const exists = (key: string): boolean => kv.has(key) || (sets.get(key)?.size ?? 0) > 0;

  const redis: HitlRedisPort = {
    async get(key) { return ok(kv.get(key) ?? null); },
    async del(key, ...additionalKeys) {
      return ok([key, ...additionalKeys].filter((k) => {
        const present = exists(k);
        kv.delete(k);
        sets.delete(k);
        return present;
      }).length);
    },
    async setNx(key, value, opts) {
      if (kv.has(key)) return ok(false);
      onWrite({ command: "setNx", key, opts });
      kv.set(key, value);
      return ok(true);
    },
    async compareAndDelete(key, expected) {
      if (kv.get(key) !== expected) return ok(false);
      kv.delete(key);
      return ok(true);
    },
    async compareAndExpire(key, expected) { return ok(kv.get(key) === expected); },
    ...mapGuardedWrites(kv, ({ key, opts }) => onWrite({ command: "setAllIfValues", key, opts })),
    async setNxIfPresent(guard, key, value, opts) {
      if (!exists(guard) || opts.guardIn?.includes(kv.get(guard) ?? "") === false) return ok("not-present");
      if (kv.has(key)) return ok("exists");
      onWrite({ command: "setNxIfPresent", key, opts });
      kv.set(key, value);
      return ok("created");
    },
    ...setCommandsOver(sets),
  };
  return { redis, kv, sets };
};

/**
 * The HitlRedisPort's guarded writes over one Map, shared by every in-memory
 * Redis fake in the host's tests (the HITL adapters' and the adapters'
 * createMemoryRedis alike): every guard is read, then every write made, in one
 * synchronous step, as the WATCH/MULTI transaction commits all or nothing.
 * `setIfValue` is `setAllIfValues`' one-guard, one-write case, as in the
 * production adapter, so a fake implements the transaction once.
 *
 * It lives here, beside admitted-run.ts, so neither subsystem's test fixtures
 * depend on the other's, and inside the host's type-checked project (which
 * excludes src/__tests__/): the adapters' memory-redis.ts and the HITL
 * adapters' in-memory-hitl-redis.ts are both type-checked, and a type-checked
 * file cannot import from an excluded one. It needs only the ports and the
 * framework, both inside the domain boundary.
 */

import { ok } from "@fuguejs/framework";
import type { HitlRedisPort, RedisGuardedWrite } from "../../../ports.js";

export type MapGuardedWrites = Pick<HitlRedisPort, "setIfValue" | "setAllIfValues">;

/** The guarded writes over the store; the write hook sees each write as it lands (a recording fake's opts, say). */
export const mapGuardedWrites = (
  store: Map<string, string>,
  onWrite: (write: RedisGuardedWrite) => void = () => {},
): MapGuardedWrites => {
  const setAllIfValues: HitlRedisPort["setAllIfValues"] = async (guards, writes) => {
    if (guards.some((guard) => store.get(guard.key) !== guard.expectedValue)) return ok(false);
    for (const write of writes) {
      onWrite(write);
      store.set(write.key, write.value);
    }
    return ok(true);
  };
  return {
    setAllIfValues,
    setIfValue: (guardKey, expectedValue, key, value, opts) =>
      setAllIfValues([{ key: guardKey, expectedValue }], [{ key, value, opts }]),
  };
};

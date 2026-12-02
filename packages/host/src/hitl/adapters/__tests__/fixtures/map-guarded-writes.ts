/**
 * The HitlRedisPort's guarded writes over one Map, for the HITL adapter tests'
 * in-memory Redis fakes: every guard is read, then every write made, in one
 * synchronous step, as the WATCH/MULTI transaction commits all or nothing.
 * `setIfValue` is `setAllIfValues`' one-guard, one-write case, as in the
 * production adapter, so a fake implements the transaction once.
 */

import { ok } from "@fuguejs/framework";
import type { HitlRedisPort, RedisGuardedWrite } from "../../../../ports.js";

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

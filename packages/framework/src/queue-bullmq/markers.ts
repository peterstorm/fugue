// createRedisMarkerStore — Redis-backed MarkerStore with TTL.
// One of the files check-imports.ts allows to import ioredis.

import type Redis from "ioredis";
import type { MarkerStore } from "../queue/types.js";

/** Rewrap a Redis failure with the operation and key, keeping the driver error as `cause`. */
const redisOp = async <T>(op: string, key: string, call: () => Promise<T>): Promise<T> => {
  try {
    return await call();
  } catch (e) {
    throw new Error(
      `[RedisMarkerStore] ${op} failed for key "${key}": ${e instanceof Error ? e.message : String(e)}`,
      { cause: e },
    );
  }
};

/** Redis-backed MarkerStore over `SET key 1 EX ttl` / `EXISTS key` / `DEL key` (FR-043). */
export function createRedisMarkerStore(redis: Redis): MarkerStore {
  return {
    async set(key: string, ttlSeconds: number): Promise<void> {
      // A caller bug, kept outside `redisOp` so it is not rewrapped as a Redis failure.
      if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
        throw new RangeError(
          `ttlSeconds must be a finite positive number, got ${ttlSeconds}`,
        );
      }
      await redisOp("set", key, () => redis.set(key, "1", "EX", Math.ceil(ttlSeconds)));
    },

    async exists(key: string): Promise<boolean> {
      return (await redisOp("exists", key, () => redis.exists(key))) > 0;
    },

    async delete(key: string): Promise<void> {
      await redisOp("delete", key, () => redis.del(key));
    },
  };
}

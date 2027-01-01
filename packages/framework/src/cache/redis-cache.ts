import type Redis from "ioredis";
import type { z } from "zod";
import type { Result } from "../types/result.js";
import type { FrameworkError } from "../types/errors.js";
import { ok, err } from "../types/result.js";
import type { Cache } from "./cache.js";
import { fwLogger } from "../logger.js";

const cacheError = (
  operation: string,
  message: string,
  failureClass?: "transient" | "permanent",
): FrameworkError => ({
  kind: "cache-error",
  operation,
  message,
  ...(failureClass === undefined ? {} : { failureClass }),
});

export class RedisCache implements Cache {
  constructor(private readonly redis: Redis) {}

  async get<T>(key: string, schema: z.ZodType<T>): Promise<Result<T | null, FrameworkError>> {
    try {
      const raw = await this.redis.get(key);
      if (raw === null) return ok(null);
      const parsed: unknown = JSON.parse(raw);
      const validated = schema.safeParse(parsed);
      if (!validated.success) {
        return err(cacheError("get-schema-mismatch", `key="${key}": ${validated.error.message}`));
      }
      return ok(validated.data);
    } catch (e) {
      const message = `key="${key}": ${e instanceof Error ? e.message : String(e)}`;
      fwLogger().warn(`[RedisCache.get] ${message}`);
      return err(cacheError("get", message));
    }
  }

  async set<T>(key: string, value: T, ttlSec: number): Promise<Result<void, FrameworkError>> {
    // Serialization (non-retriable) is distinguished from a Redis failure (retriable).
    let serialized: string;
    try {
      serialized = JSON.stringify(value);
    } catch (e) {
      const message = `key="${key}": serialization failed: ${e instanceof Error ? e.message : String(e)}`;
      fwLogger().error(`[RedisCache.set] ${message}`);
      return err(cacheError("set-serialize", message, "permanent"));
    }
    try {
      await this.redis.set(key, serialized, "EX", ttlSec);
      return ok(undefined);
    } catch (e) {
      const message = `key="${key}": ${e instanceof Error ? e.message : String(e)}`;
      fwLogger().warn(`[RedisCache.set] ${message}`);
      return err(cacheError("set", message));
    }
  }
}

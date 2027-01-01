import type { z } from "zod";
import type { Result } from "../types/result.js";
import type { FrameworkError } from "../types/errors.js";
import { ok, err } from "../types/result.js";
import { safeErrorMessage } from "../types/safe-error.js";

const schemaMismatchError = (key: string, message: string): FrameworkError => ({
  kind: "cache-error",
  operation: "get-schema-mismatch",
  message: `key="${key}": ${message}`,
});

export interface Cache {
  /**
   * Get a cached value validated against `schema`: `ok(null)` on miss, and a
   * `cache-error` with operation `get-schema-mismatch` when the stored value no
   * longer fits (e.g. after a deploy); match on it to recompute on drift.
   */
  get<T>(key: string, schema: z.ZodType<T>): Promise<Result<T | null, FrameworkError>>;
  set<T>(key: string, value: T, ttlSec: number): Promise<Result<void, FrameworkError>>;
}

interface InMemoryCacheOpts {
  /** Injectable clock; defaults to `Date.now`. */
  readonly now?: () => number;
}

/** In-memory cache with TTL support — use in tests. */
export class InMemoryCache implements Cache {
  private readonly store = new Map<string, { value: string; expiresAt: number }>();
  private readonly now: () => number;

  constructor(opts?: InMemoryCacheOpts) {
    this.now = opts?.now ?? Date.now;
  }

  private readClock(operation: "get" | "set", key: string): Result<number, FrameworkError> {
    // A throwing or non-finite clock surfaces as a typed cache-error.
    try {
      const nowMs = this.now();
      return Number.isFinite(nowMs)
        ? ok(nowMs)
        : err({ kind: "cache-error", operation, message: `key="${key}": clock returned a non-finite timestamp` });
    } catch (error) {
      return err({ kind: "cache-error", operation, message: `key="${key}": clock failed: ${safeErrorMessage(error)}` });
    }
  }

  async get<T>(key: string, schema: z.ZodType<T>): Promise<Result<T | null, FrameworkError>> {
    const entry = this.store.get(key);
    if (!entry) return ok(null);
    const now = this.readClock("get", key);
    if (!now.ok) return now;
    if (now.value > entry.expiresAt) {
      this.store.delete(key);
      return ok(null);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(entry.value);
    } catch (e) {
      const message = `key="${key}": JSON.parse failed: ${safeErrorMessage(e)}`;
      return err({ kind: "cache-error", operation: "get", message });
    }
    const validated = schema.safeParse(parsed);
    if (!validated.success) return err(schemaMismatchError(key, validated.error.message));
    return ok(validated.data);
  }

  async set<T>(key: string, value: T, ttlSec: number): Promise<Result<void, FrameworkError>> {
    // A cyclic value or a throwing clock is a typed cache-error, never a rejection.
    let json: string;
    try {
      json = JSON.stringify(value);
    } catch (e) {
      return err({ kind: "cache-error", operation: "set", message: `key="${key}": JSON.stringify failed: ${safeErrorMessage(e)}`, failureClass: "permanent" });
    }
    const now = this.readClock("set", key);
    if (!now.ok) return now;
    this.store.set(key, {
      value: json,
      expiresAt: now.value + ttlSec * 1000,
    });
    return ok(undefined);
  }
}

/**
 * Redis worker registry: the durable record of each tenant's live worker (AD-2),
 * `fugue:supervisor:workers:<tenant>` → `{ pid, udsPath, startedAt, health,
 * eagerPin }`. Workers outlive a supervisor restart (they are thin-init's
 * children), so the new supervisor re-adopts them from here plus a UDS liveness
 * probe (multi-tenant spec SC-006, FR-019/FR-020).
 *
 * Fail-closed: a failed mandatory Redis op is `redis-unavailable` and fires
 * `onRedisDead`. Pruning stale or corrupt entries is best-effort and only logged.
 * The `scan` runs on the supervisor keyspace, never a tenant ACL.
 */

import { ok, err, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { redisUnavailable } from "../../domain/host-error.js";
import type { HostError } from "../../domain/host-error.js";
import { tenantId } from "../../domain/tenant.js";
import type { TenantId } from "../../domain/tenant.js";
import type { WorkerPhase } from "./worker-lifecycle.js";
import type { RedisPort, LogPort } from "../../ports.js";

export const WORKER_KEY_PREFIX = "fugue:supervisor:workers:";
const workerKey = (tenant: TenantId): string => `${WORKER_KEY_PREFIX}${tenant}`;

/** Derived from the lifecycle phases so the persisted enum cannot drift (C4). */
type WorkerHealth = Extract<WorkerPhase, "live" | "draining">;

/**
 * Routing and liveness metadata only, never a secret (multi-tenant spec FR-005).
 * `eagerPin` (AD-7) is a fallback: the registry config is authoritative on
 * re-adoption, so a pin toggled while the supervisor was down is honoured.
 */
export interface WorkerRecord {
  readonly tenant: TenantId;
  readonly pid: number;
  readonly udsPath: string;
  readonly startedAt: number;
  readonly health: WorkerHealth;
  readonly eagerPin: boolean;
}

interface AdoptableWorker {
  readonly record: WorkerRecord;
}

const serialize = (r: WorkerRecord): string =>
  JSON.stringify({ pid: r.pid, udsPath: r.udsPath, startedAt: r.startedAt, health: r.health, eagerPin: r.eagerPin });

/** `undefined` for a corrupt record, which the caller prunes best-effort. */
const deserialize = (tenant: TenantId, raw: string): WorkerRecord | undefined => {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof obj !== "object" || obj === null) return undefined;
  const o = obj as Record<string, unknown>;
  // 0 / negative are not real pids; a `kill(0, …)` probe against them is meaningless.
  if (typeof o.pid !== "number" || !Number.isInteger(o.pid) || o.pid <= 0) return undefined;
  if (typeof o.udsPath !== "string" || o.udsPath.length === 0) return undefined;
  if (typeof o.startedAt !== "number" || !Number.isFinite(o.startedAt) || o.startedAt < 0) return undefined;
  if (o.health !== "live" && o.health !== "draining") return undefined;
  // An older record without the field is still adoptable; the registry is authoritative.
  const eagerPin = o.eagerPin === true;
  return { tenant, pid: o.pid, udsPath: o.udsPath, startedAt: o.startedAt, health: o.health, eagerPin };
};

const tenantFromKey = (key: string): TenantId | undefined => {
  if (!key.startsWith(WORKER_KEY_PREFIX)) return undefined;
  const suffix = key.slice(WORKER_KEY_PREFIX.length);
  const parsed = tenantId(suffix);
  return parsed.ok ? parsed.value : undefined;
};

interface WorkerRegistryHooks {
  readonly onRedisDead?: () => void;
  readonly onRedisAlive?: () => void;
}

const warnWithoutThrowing = (
  logger: LogPort | undefined,
  message: string,
  data?: Record<string, unknown>,
): void => {
  try {
    logger?.warn(message, data);
  } catch {
    // Diagnostics must never replace a typed or best-effort registry outcome.
  }
};

const invokeHookWithoutThrowing = (
  logger: LogPort | undefined,
  name: "onRedisDead" | "onRedisAlive",
  hook: (() => void) | undefined,
): void => {
  try {
    hook?.();
  } catch (error) {
    warnWithoutThrowing(logger, `[worker-registry] ${name} hook threw — preserving Redis outcome`, {
      error: safeErrorMessage(error),
    });
  }
};

export type UdsLivenessProbe = (record: WorkerRecord) => Promise<boolean>;

export interface WorkerRegistry {
  readonly put: (record: WorkerRecord) => Promise<Result<void, HostError>>;
  /** A corrupt record reads as null and is pruned best-effort. */
  readonly get: (tenant: TenantId) => Promise<Result<WorkerRecord | null, HostError>>;
  /** Idempotent. */
  readonly remove: (tenant: TenantId) => Promise<Result<void, HostError>>;
  /** Probe every registered worker; adopt the live, prune the dead (multi-tenant spec SC-006). */
  readonly reconcileReadopt: () => Promise<Result<{ readonly adopted: readonly AdoptableWorker[]; readonly pruned: readonly TenantId[] }, HostError>>;
}

export const createWorkerRegistry = (
  redis: RedisPort,
  probe: UdsLivenessProbe,
  hooks: WorkerRegistryHooks = {},
  logger?: LogPort,
): WorkerRegistry => {
  const dead = (op: string): HostError => {
    invokeHookWithoutThrowing(logger, "onRedisDead", hooks.onRedisDead);
    return redisUnavailable(op);
  };
  const alive = (): void => {
    invokeHookWithoutThrowing(logger, "onRedisAlive", hooks.onRedisAlive);
  };
  /** A mandatory Redis op: a throw or a Left is `redis-unavailable` and fires `onRedisDead`. */
  const mandatory = async <T>(
    op: string,
    threwMessage: string,
    data: Record<string, unknown>,
    call: () => Promise<Result<T, HostError>>,
  ): Promise<Result<T, HostError>> => {
    let r: Result<T, HostError>;
    try {
      r = await call();
    } catch (e) {
      warnWithoutThrowing(logger, threwMessage, { ...data, error: safeErrorMessage(e) });
      return err(dead(op));
    }
    return r.ok ? r : err(dead(op));
  };

  return {
    put: async (record) => {
      const r = await mandatory(
        "worker-registry-put",
        "[worker-registry] Redis set threw — treating as disconnected",
        { tenant: record.tenant },
        () => redis.set(workerKey(record.tenant), serialize(record)),
      );
      if (!r.ok) return r;
      alive();
      return ok(undefined);
    },

    get: async (tenant) => {
      const r = await mandatory(
        "worker-registry-get",
        "[worker-registry] Redis get threw — treating as disconnected",
        { tenant },
        () => redis.get(workerKey(tenant)),
      );
      if (!r.ok) return r;
      alive();
      if (r.value === null || r.value === "") return ok(null);
      const record = deserialize(tenant, r.value);
      if (record === undefined) {
        // Warn so a corrupt record is not silently indistinguishable from an
        // unregistered tenant.
        const key = workerKey(tenant);
        warnWithoutThrowing(logger, "[worker-registry] corrupt worker record — treating as absent, pruning", {
          tenant,
          key,
        });
        // A prune failure must not fail the read; the next reconcile prunes it.
        // One log line per failed prune, whichever way it failed.
        let pruneFailure: string | undefined;
        try {
          const prune = await redis.del(key);
          if (!prune.ok) pruneFailure = "reported unavailable";
        } catch (e) {
          pruneFailure = `threw: ${safeErrorMessage(e)}`;
        }
        if (pruneFailure !== undefined) {
          warnWithoutThrowing(logger, "[worker-registry] corrupt-record prune failed — leaving to reconcile", {
            tenant,
            key,
            reason: pruneFailure,
          });
        }
        return ok(null);
      }
      return ok(record);
    },

    remove: async (tenant) => {
      const r = await mandatory(
        "worker-registry-remove",
        "[worker-registry] Redis del threw — treating as disconnected",
        { tenant },
        () => redis.del(workerKey(tenant)),
      );
      if (!r.ok) return r;
      alive();
      return ok(undefined);
    },

    reconcileReadopt: async () => {
      // SCAN may return a key twice across pages; keying by tenant prevents a
      // double adopt.
      const recordsByTenant = new Map<TenantId, WorkerRecord>();
      const corruptKeys: string[] = [];
      let cursor = "0";
      const pattern = `${WORKER_KEY_PREFIX}*`;
      do {
        const scanR = await mandatory(
          "worker-registry-reconcile",
          "[worker-registry] Redis scan threw during reconcile — treating as disconnected",
          {},
          () => redis.scan(pattern, cursor),
        );
        if (!scanR.ok) return scanR;
        for (const key of scanR.value.keys) {
          const tenant = tenantFromKey(key);
          if (tenant === undefined) {
            warnWithoutThrowing(logger, "[worker-registry] pruning unparseable worker key", { key });
            corruptKeys.push(key);
            continue;
          }
          const valR = await mandatory(
            "worker-registry-reconcile",
            "[worker-registry] Redis get threw during reconcile — treating as disconnected",
            { key },
            () => redis.get(key),
          );
          if (!valR.ok) return valR;
          if (valR.value === null || valR.value === "") continue;
          const record = deserialize(tenant, valR.value);
          if (record === undefined) {
            warnWithoutThrowing(logger, "[worker-registry] pruning corrupt worker record", { key });
            corruptKeys.push(key);
            continue;
          }
          recordsByTenant.set(record.tenant, record);
        }
        cursor = scanR.value.cursor;
      } while (cursor !== "0");

      const adopted: AdoptableWorker[] = [];
      const pruned: TenantId[] = [];
      for (const record of recordsByTenant.values()) {
        let live = false;
        try {
          live = await probe(record);
        } catch (e) {
          warnWithoutThrowing(logger, "[worker-registry] UDS probe threw — treating worker as dead", {
            tenant: record.tenant,
            error: safeErrorMessage(e),
          });
          live = false;
        }
        if (live) {
          adopted.push({ record });
        } else {
          pruned.push(record.tenant);
        }
      }

      // Best-effort: adopted workers must still be returned so routing resumes
      // (multi-tenant spec FR-020); an outage would already have failed above.
      const deleteKeys = [
        ...pruned.map((t) => workerKey(t)),
        ...corruptKeys,
      ];
      for (const key of deleteKeys) {
        try {
          const delR = await redis.del(key);
          if (!delR.ok) {
            warnWithoutThrowing(logger, "[worker-registry] prune del failed (continuing)", { key });
          }
        } catch (e) {
          warnWithoutThrowing(logger, "[worker-registry] prune del threw (continuing)", {
            key,
            error: safeErrorMessage(e),
          });
        }
      }

      alive();
      return ok({ adopted, pruned });
    },
  };
};

/** In-memory `RedisPort` fake; `setFail` drives the fail-closed path. */
interface InMemoryWorkerRedisFake {
  readonly redis: RedisPort;
  readonly store: Map<string, string>;
  setFail: (fail: boolean) => void;
}

export const createInMemoryWorkerRedisFake = (): InMemoryWorkerRedisFake => {
  const store = new Map<string, string>();
  let failing = false;
  const failErr = (op: string): Result<never, HostError> => err(redisUnavailable(op));

  const redis: RedisPort = {
    get: async (key) => (failing ? failErr("get") : ok(store.get(key) ?? null)),
    set: async (key, value) => {
      if (failing) return failErr("set");
      store.set(key, value);
      return ok(null);
    },
    del: async (key) => {
      if (failing) return failErr("del");
      const had = store.delete(key);
      return ok(had ? 1 : 0);
    },
    scan: async (pattern, cursor = "0") => {
      if (failing) return failErr("scan");
      void cursor;
      const prefix = pattern.endsWith("*") ? pattern.slice(0, -1) : pattern;
      const keys = Array.from(store.keys()).filter((k) => k.startsWith(prefix));
      return ok({ cursor: "0", keys });
    },
    setNx: async (key, value) => {
      if (failing) return failErr("setNx");
      if (store.has(key)) return ok(false);
      store.set(key, value);
      return ok(true);
    },
    compareAndDelete: async (key, expected) => {
      if (failing) return failErr("compareAndDelete");
      if (store.get(key) !== expected) return ok(false);
      store.delete(key);
      return ok(true);
    },
    sAdd: async () => (failing ? failErr("sAdd") : ok(1)),
    sRem: async () => (failing ? failErr("sRem") : ok(1)),
    sMembers: async () => (failing ? failErr("sMembers") : ok([])),
  };

  return {
    redis,
    store,
    setFail: (fail) => {
      failing = fail;
    },
  };
};

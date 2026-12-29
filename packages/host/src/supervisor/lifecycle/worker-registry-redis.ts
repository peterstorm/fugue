/**
 * Redis worker registry: the durable record of each tenant's live worker (AD-2),
 * `fugue:supervisor:workers:<tenant>` → `{ pid, udsPath, startedAt,
 * health }`. Workers outlive a supervisor restart (they are thin-init's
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
 * A record written before ADR-0135 also holds an `eagerPin`, which is not read:
 * the tenant's config says it.
 */
export interface WorkerRecord {
  readonly tenant: TenantId;
  readonly pid: number;
  readonly udsPath: string;
  readonly startedAt: number;
  readonly health: WorkerHealth;
}

interface AdoptableWorker {
  readonly record: WorkerRecord;
}

const serialize = (r: WorkerRecord): string =>
  JSON.stringify({ pid: r.pid, udsPath: r.udsPath, startedAt: r.startedAt, health: r.health });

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
  return { tenant, pid: o.pid, udsPath: o.udsPath, startedAt: o.startedAt, health: o.health };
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

interface RegistryCtx {
  readonly redis: RedisPort;
  readonly probe: UdsLivenessProbe;
  readonly hooks: WorkerRegistryHooks;
  readonly logger: LogPort | undefined;
}

const alive = ({ hooks, logger }: RegistryCtx): void => {
  invokeHookWithoutThrowing(logger, "onRedisAlive", hooks.onRedisAlive);
};

/** A mandatory Redis op: a throw or a Left is `redis-unavailable` and fires `onRedisDead`. */
const mandatory = async <T>(
  { hooks, logger }: RegistryCtx,
  op: string,
  threwMessage: string,
  run: () => Promise<Result<T, HostError>>,
  data: Readonly<Record<string, unknown>> = {},
): Promise<Result<T, HostError>> => {
  try {
    const r = await run();
    if (r.ok) return r;
  } catch (e) {
    warnWithoutThrowing(logger, threwMessage, { ...data, error: safeErrorMessage(e) });
  }
  invokeHookWithoutThrowing(logger, "onRedisDead", hooks.onRedisDead);
  return err(redisUnavailable(op));
};

const putRecord = async (ctx: RegistryCtx, record: WorkerRecord): Promise<Result<void, HostError>> => {
  const r = await mandatory(
    ctx,
    "worker-registry-put",
    "[worker-registry] Redis set threw — treating as disconnected",
    () => ctx.redis.set(workerKey(record.tenant), serialize(record)),
    { tenant: record.tenant },
  );
  if (!r.ok) return r;
  alive(ctx);
  return ok(undefined);
};

/**
 * A prune failure must not fail the read; the next reconcile prunes it. One log
 * line per failed prune, whichever way it failed.
 */
const pruneCorruptRecord = async ({ redis, logger }: RegistryCtx, tenant: TenantId): Promise<void> => {
  const key = workerKey(tenant);
  let pruneFailure: string | undefined;
  try {
    const prune = await redis.del(key);
    if (!prune.ok) pruneFailure = "reported unavailable";
  } catch (e) {
    pruneFailure = `threw: ${safeErrorMessage(e)}`;
  }
  if (pruneFailure === undefined) return;
  warnWithoutThrowing(logger, "[worker-registry] corrupt-record prune failed — leaving to reconcile", {
    tenant,
    key,
    reason: pruneFailure,
  });
};

const getRecord = async (ctx: RegistryCtx, tenant: TenantId): Promise<Result<WorkerRecord | null, HostError>> => {
  const r = await mandatory(
    ctx,
    "worker-registry-get",
    "[worker-registry] Redis get threw — treating as disconnected",
    () => ctx.redis.get(workerKey(tenant)),
    { tenant },
  );
  if (!r.ok) return r;
  alive(ctx);
  if (r.value === null || r.value === "") return ok(null);
  const record = deserialize(tenant, r.value);
  if (record !== undefined) return ok(record);
  // Warn so a corrupt record is not silently indistinguishable from an
  // unregistered tenant.
  warnWithoutThrowing(ctx.logger, "[worker-registry] corrupt worker record — treating as absent, pruning", {
    tenant,
    key: workerKey(tenant),
  });
  await pruneCorruptRecord(ctx, tenant);
  return ok(null);
};

const removeRecord = async (ctx: RegistryCtx, tenant: TenantId): Promise<Result<void, HostError>> => {
  const r = await mandatory(
    ctx,
    "worker-registry-remove",
    "[worker-registry] Redis del threw — treating as disconnected",
    () => ctx.redis.del(workerKey(tenant)),
    { tenant },
  );
  if (!r.ok) return r;
  alive(ctx);
  return ok(undefined);
};

/** What a scanned key holds; `gone` when it was deleted since the scan. */
type ScannedKey =
  | { readonly kind: "record"; readonly record: WorkerRecord }
  | { readonly kind: "corrupt" }
  | { readonly kind: "gone" };

const readScannedKey = async (ctx: RegistryCtx, key: string): Promise<Result<ScannedKey, HostError>> => {
  const tenant = tenantFromKey(key);
  if (tenant === undefined) {
    warnWithoutThrowing(ctx.logger, "[worker-registry] pruning unparseable worker key", { key });
    return ok({ kind: "corrupt" });
  }
  const value = await mandatory(
    ctx,
    "worker-registry-reconcile",
    "[worker-registry] Redis get threw during reconcile — treating as disconnected",
    () => ctx.redis.get(key),
    { key },
  );
  if (!value.ok) return value;
  if (value.value === null || value.value === "") return ok({ kind: "gone" });
  const record = deserialize(tenant, value.value);
  if (record !== undefined) return ok({ kind: "record", record });
  warnWithoutThrowing(ctx.logger, "[worker-registry] pruning corrupt worker record", { key });
  return ok({ kind: "corrupt" });
};

interface ScannedRegistry {
  readonly records: readonly WorkerRecord[];
  readonly corruptKeys: readonly string[];
}

const scanRegistry = async (ctx: RegistryCtx): Promise<Result<ScannedRegistry, HostError>> => {
  // SCAN may return a key twice across pages; keying by tenant prevents a
  // double adopt.
  const recordsByTenant = new Map<TenantId, WorkerRecord>();
  const corruptKeys: string[] = [];
  let cursor = "0";
  do {
    const page = await mandatory(
      ctx,
      "worker-registry-reconcile",
      "[worker-registry] Redis scan threw during reconcile — treating as disconnected",
      () => ctx.redis.scan(`${WORKER_KEY_PREFIX}*`, cursor),
    );
    if (!page.ok) return page;
    for (const key of page.value.keys) {
      const scanned = await readScannedKey(ctx, key);
      if (!scanned.ok) return scanned;
      if (scanned.value.kind === "record") recordsByTenant.set(scanned.value.record.tenant, scanned.value.record);
      if (scanned.value.kind === "corrupt") corruptKeys.push(key);
    }
    cursor = page.value.cursor;
  } while (cursor !== "0");
  return ok({ records: [...recordsByTenant.values()], corruptKeys });
};

const probeRecord = async ({ probe, logger }: RegistryCtx, record: WorkerRecord): Promise<boolean> => {
  try {
    return await probe(record);
  } catch (e) {
    warnWithoutThrowing(logger, "[worker-registry] UDS probe threw — treating worker as dead", {
      tenant: record.tenant,
      error: safeErrorMessage(e),
    });
    return false;
  }
};

/**
 * Best-effort: adopted workers must still be returned so routing resumes
 * (multi-tenant spec FR-020); an outage would already have failed the scan.
 */
const pruneKeys = async ({ redis, logger }: RegistryCtx, keys: readonly string[]): Promise<void> => {
  for (const key of keys) {
    try {
      const deleted = await redis.del(key);
      if (!deleted.ok) warnWithoutThrowing(logger, "[worker-registry] prune del failed (continuing)", { key });
    } catch (e) {
      warnWithoutThrowing(logger, "[worker-registry] prune del threw (continuing)", { key, error: safeErrorMessage(e) });
    }
  }
};

const reconcileReadopt: (ctx: RegistryCtx) => ReturnType<WorkerRegistry["reconcileReadopt"]> = async (ctx) => {
  const scanned = await scanRegistry(ctx);
  if (!scanned.ok) return scanned;
  const adopted: AdoptableWorker[] = [];
  const pruned: TenantId[] = [];
  for (const record of scanned.value.records) {
    if (await probeRecord(ctx, record)) adopted.push({ record });
    else pruned.push(record.tenant);
  }
  await pruneKeys(ctx, [...pruned.map(workerKey), ...scanned.value.corruptKeys]);
  alive(ctx);
  return ok({ adopted, pruned });
};

export const createWorkerRegistry = (
  redis: RedisPort,
  probe: UdsLivenessProbe,
  hooks: WorkerRegistryHooks = {},
  logger?: LogPort,
): WorkerRegistry => {
  const ctx: RegistryCtx = { redis, probe, hooks, logger };
  return {
    put: (record) => putRecord(ctx, record),
    get: (tenant) => getRecord(ctx, tenant),
    remove: (tenant) => removeRecord(ctx, tenant),
    reconcileReadopt: () => reconcileReadopt(ctx),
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

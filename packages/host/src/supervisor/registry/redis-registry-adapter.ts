/**
 * Redis-backed tenant registry: the shell around `tenant-registry.ts`
 * (multi-tenant spec FR-022, FR-023, FR-024, AD-5). It persists each config under
 * `fugue:tenants:<id>` (a secrets reference only, AD-6), publishes each mutation
 * on `fugue:tenants:events`, and hydrates on startup. A reconfigure takes effect
 * on the next spawn; nothing here touches a running worker.
 *
 * Fail-closed: any Redis failure (a `!ok` or a throw) is `redis-unavailable` and
 * fires `onRedisDead`; success fires `onRedisAlive`. It never throws. New runs
 * are refused while degraded (FR-022); live workers keep serving (FR-023).
 */

import { ok, err, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { redisUnavailable, tenantConfigInvalid } from "../../domain/host-error.js";
import type { HostError } from "../../domain/host-error.js";
import { tenantId, markSecretsRef } from "../../domain/tenant.js";
import type { TenantId } from "../../domain/tenant.js";
import { parseTeamsBotAppId } from "./parse-tenant-config.js";
import { markTeam } from "../../domain/auth.js";
import type { RedisPort, RedisPubSubPort, LogPort } from "../../ports.js";
import { match } from "ts-pattern";
import {
  emptyRegistry,
  registryOf,
  removeRetainedEntry,
  tenantConfig,
  register as coreRegister,
  deregister as coreDeregister,
  reconfigure as coreReconfigure,
  lookup as coreLookup,
} from "./tenant-registry.js";
import type {
  ActiveTenantConfig,
  DeregisteredTenantConfig,
  TenantConfig,
  TenantRegistry,
} from "./tenant-registry.js";

const TENANT_PURGE_LEASE: unique symbol = Symbol("TenantPurgeLease");

/** Runtime-proven reservation that prevents tenant revival during destruction. */
export type TenantPurgeLease = Readonly<{
  readonly tenant: TenantId;
  readonly [TENANT_PURGE_LEASE]: true;
}>;

export type BeginPurgeOutcome =
  | { readonly kind: "acquired"; readonly lease: TenantPurgeLease }
  | { readonly kind: "superseded" };

/** What the final compare-and-delete under an authentic purge lease did. */
export type HardDeleteOutcome = "deleted" | "superseded";

export const TENANT_KEY_PREFIX = "fugue:tenants:";
const tenantKey = (id: TenantId): string => `${TENANT_KEY_PREFIX}${id}`;

export const TENANT_EVENTS_CHANNEL = "fugue:tenants:events";

/** Id and kind only, never the config body: a subscriber re-reads `fugue:tenants:<id>`. */
interface TenantEvent {
  readonly kind: "registered" | "deregistered" | "reconfigured";
  readonly tenant: TenantId;
}

/** The operation a purge-fenced transition names when it tells the caller to retry. */
const RETRY_NOUN: Readonly<Record<TenantEvent["kind"], string>> = {
  registered: "registration",
  deregistered: "deregistration",
  reconfigured: "reconfiguration",
};

const parseEvent = (raw: string): TenantEvent | undefined => {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof obj !== "object" || obj === null) return undefined;
  const o = obj as Record<string, unknown>;
  if (o.kind !== "registered" && o.kind !== "deregistered" && o.kind !== "reconfigured") return undefined;
  if (typeof o.tenant !== "string") return undefined;
  const idR = tenantId(o.tenant);
  if (!idR.ok) return undefined;
  return { kind: o.kind, tenant: idR.value };
};

/**
 * Wired to `redisDied` / `redisRecovered`; an inapplicable transition is a no-op,
 * so they may fire on every operation, like `redis-probe.ts`.
 */
interface RegistryDegradedHooks {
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
    // Diagnostics must never replace a typed adapter outcome.
  }
};

const callHookWithoutThrowing = (hook: (() => void) | undefined): void => {
  try {
    hook?.();
  } catch {
    // Host-state diagnostics are advisory; the adapter's own gate is authoritative.
  }
};

/** Spelled out field by field so the persisted record visibly carries only a secrets reference. */
const serialize = (cfg: TenantConfig): string => {
  const base = {
    status: cfg.status,
    id: cfg.id,
    team: cfg.team,
    keycloakClientMapping: cfg.keycloakClientMapping,
    fsRoot: cfg.fsRoot,
    dagsRoot: cfg.dagsRoot,
    secretsRef: cfg.secretsRef, // REFERENCE only
    admission: cfg.admission,
    eagerPin: cfg.eagerPin,
    teamsBotAppId: cfg.teamsBotAppId, // absent from the JSON when undefined
  };
  return JSON.stringify(
    match(cfg)
      .with({ status: "active" }, () => base)
      .with({ status: "deregistered" }, (d) => ({ ...base, deregisteredAt: d.deregisteredAt }))
      .exhaustive(),
  );
};

type CorruptTenantRecord = {
  readonly kind: "corrupt-tenant-record";
  readonly reason: string;
};

const corruptTenantRecord = (reason: string): Result<never, CorruptTenantRecord> =>
  err({ kind: "corrupt-tenant-record", reason });

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface RecordShell {
  readonly id: TenantId;
  readonly secretsRef: string;
  readonly km: Record<string, unknown>;
  readonly adm: Record<string, unknown>;
}

const parseRecordShell = (o: Record<string, unknown>): Result<RecordShell, CorruptTenantRecord> => {
  if (typeof o.id !== "string") return corruptTenantRecord("id must be a string");
  const idR = tenantId(o.id);
  if (!idR.ok) return corruptTenantRecord("id is invalid");
  if (typeof o.secretsRef !== "string" || o.secretsRef.trim() === "") {
    return corruptTenantRecord("secretsRef must be a non-blank string");
  }
  if (o.status !== "active" && o.status !== "deregistered") {
    return corruptTenantRecord("status must be active or deregistered");
  }
  if (o.status === "deregistered" && typeof o.deregisteredAt !== "number") {
    return corruptTenantRecord("deregisteredAt must be numeric for a deregistered tenant");
  }
  if (!isPlainObject(o.keycloakClientMapping)) {
    return corruptTenantRecord("keycloakClientMapping must be an object");
  }
  if (!isPlainObject(o.admission)) {
    return corruptTenantRecord("admission must be an object");
  }
  return ok({ id: idR.value, secretsRef: o.secretsRef, km: o.keycloakClientMapping, adm: o.admission });
};

const parseAgentClientIdsByDagRecord = (
  rawAgentMap: unknown,
): Result<Record<string, string>, CorruptTenantRecord> => {
  if (!isPlainObject(rawAgentMap)) {
    return corruptTenantRecord("agentClientIdsByDag must be an object");
  }
  const agentClientIdsByDag: Record<string, string> = {};
  for (const [dag, value] of Object.entries(rawAgentMap)) {
    if (typeof value !== "string") {
      return corruptTenantRecord("agentClientIdsByDag values must be strings");
    }
    agentClientIdsByDag[dag] = value;
  }
  return ok(agentClientIdsByDag);
};

const tenantFromRecord = (
  o: Record<string, unknown>,
  shell: RecordShell,
): Result<TenantConfig, CorruptTenantRecord> => {
  const { km, adm } = shell;
  const { team: rawTeam, fsRoot: rawFsRoot, dagsRoot: rawDagsRoot } = o;
  const { realm: rawRealm, clientId: rawClientId } = km;
  if (
    typeof rawTeam !== "string" ||
    typeof rawRealm !== "string" ||
    typeof rawClientId !== "string" ||
    typeof rawFsRoot !== "string" ||
    typeof rawDagsRoot !== "string"
  ) {
    return corruptTenantRecord("team, realm, clientId, fsRoot, and dagsRoot must be strings");
  }
  const agentMap = parseAgentClientIdsByDagRecord(km.agentClientIdsByDag);
  if (!agentMap.ok) return agentMap;
  const { maxConcurrentRuns, maxQueuedRuns } = adm;
  if (typeof maxConcurrentRuns !== "number" || typeof maxQueuedRuns !== "number") {
    return corruptTenantRecord("admission limits must be numbers");
  }
  if (typeof o.eagerPin !== "boolean") {
    return corruptTenantRecord("eagerPin must be a boolean");
  }
  const teamsBot = parseTeamsBotAppId(o.teamsBotAppId);
  if (!teamsBot.ok) return corruptTenantRecord("teamsBotAppId must be an Entra application id");
  const parsed = tenantConfig({
    id: shell.id,
    team: markTeam(rawTeam),
    keycloakClientMapping: { realm: rawRealm, clientId: rawClientId, agentClientIdsByDag: agentMap.value },
    fsRoot: rawFsRoot,
    dagsRoot: rawDagsRoot,
    secretsRef: markSecretsRef(shell.secretsRef),
    admission: { maxConcurrentRuns, maxQueuedRuns },
    eagerPin: o.eagerPin,
    ...teamsBot.value,
  });
  if (!parsed.ok) return corruptTenantRecord("record violates tenant configuration invariants");
  if (o.status === "active") return ok(parsed.value);
  return ok({
    ...parsed.value,
    status: "deregistered",
    deregisteredAt: o.deregisteredAt as number,
  });
};

const deserialize = (raw: string): Result<TenantConfig, CorruptTenantRecord> => {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return corruptTenantRecord("invalid JSON");
  }
  if (!isPlainObject(obj)) {
    return corruptTenantRecord("record must be an object");
  }
  const shell = parseRecordShell(obj);
  if (!shell.ok) return shell;
  return tenantFromRecord(obj, shell.value);
};

/**
 * Every mutation applies the pure transition, persists the record and publishes
 * the event; on a Redis failure the in-memory view is not advanced.
 */
export interface RedisTenantRegistry {
  readonly snapshot: () => TenantRegistry;
  /**
   * The in-flight/status path: not blocked while Redis is degraded (multi-tenant
   * spec FR-023). New-run admission must use `resolveForNewRun`.
   */
  readonly lookup: (id: TenantId) => Result<ActiveTenantConfig, HostError>;
  /**
   * `redis-unavailable` while degraded, so no new run starts on possibly stale
   * config (multi-tenant spec FR-022).
   */
  readonly resolveForNewRun: (id: TenantId) => Result<ActiveTenantConfig, HostError>;
  /**
   * The liveness probe's edge (multi-tenant spec FR-022): the supervisor's data
   * path is read-only, so without it only a failed write would close the gate.
   */
  readonly markRedisDegraded: (dead: boolean) => void;
  readonly register: (cfg: ActiveTenantConfig, now: number) => Promise<Result<void, HostError>>;
  readonly deregister: (id: TenantId, now: number) => Promise<Result<void, HostError>>;
  readonly reconfigure: (cfg: ActiveTenantConfig, now: number) => Promise<Result<void, HostError>>;
  /**
   * Reserve the exact observed tombstone. While the lease is live, every mutation
   * of that tenant (and hydrate) is refused, closing the revival window.
   */
  readonly beginPurge: (tombstone: DeregisteredTenantConfig) => Promise<Result<BeginPurgeOutcome, HostError>>;
  /**
   * The final purge step (multi-tenant spec FR-030): remove the tombstone record
   * entirely and announce `deregistered`. Accepts only an issued lease and
   * rechecks the tombstone inside the mutation turn before deleting.
   */
  readonly hardDelete: (lease: TenantPurgeLease) => Promise<Result<HardDeleteOutcome, HostError>>;
  /** Release a retained tombstone after partial purge failure. Idempotent. */
  readonly releasePurge: (lease: TenantPurgeLease) => Promise<void>;
  readonly hydrate: () => Promise<Result<TenantRegistry, HostError>>;
}

export const createRedisTenantRegistry = (
  redis: RedisPort,
  pubsub: RedisPubSubPort,
  hooks: RegistryDegradedHooks = {},
  logger?: LogPort,
  seed: TenantRegistry = emptyRegistry(),
): RedisTenantRegistry => {
  let registry = seed;
  const purgeTombstones = new WeakMap<TenantPurgeLease, DeregisteredTenantConfig>();
  const activePurgeLeases = new Map<TenantId, TenantPurgeLease>();
  // `resolveForNewRun` gates on either flag; the clearing is asymmetric on purpose.
  // A successful write clears only `writeDegraded` (a write can succeed mid-outage).
  // A probe-confirmed recovery clears both: the probe is the continuous signal, and
  // without it a write blip with no later write would wedge the gate shut forever.
  let writeDegraded = false;
  let probeDegraded = false;

  const dead = (operation: string): HostError => {
    // Latch first, so no callback can leave the gate stale.
    writeDegraded = true;
    callHookWithoutThrowing(hooks.onRedisDead);
    return redisUnavailable(operation);
  };
  const alive = (): void => {
    writeDegraded = false;
    callHookWithoutThrowing(hooks.onRedisAlive);
  };

  /**
   * A throw and a `!ok` both mean Redis is unreachable and fail closed the same
   * way, so a half-applied write can never look successful. Only a throw is logged.
   */
  const redisStep = async <T>(
    op: string,
    threwMessage: string,
    run: () => Promise<Result<T, HostError>>,
    context: Readonly<Record<string, unknown>> = {},
  ): Promise<Result<T, HostError>> => {
    try {
      const result = await run();
      return result.ok ? result : err(dead(op));
    } catch (e) {
      const failure = dead(op);
      warnWithoutThrowing(logger, threwMessage, { op, ...context, error: safeErrorMessage(e) });
      return err(failure);
    }
  };

  const persistAndAnnounce = async (
    cfg: TenantConfig,
    event: TenantEvent,
    op: string,
  ): Promise<Result<void, HostError>> => {
    const setResult = await redisStep(
      op,
      "[tenant-registry] Redis set threw — treating as disconnected",
      () => redis.set(tenantKey(cfg.id), serialize(cfg)),
    );
    if (!setResult.ok) {
      return err(setResult.error);
    }

    const pubResult = await redisStep(
      op,
      "[tenant-registry] Redis publish threw — treating as disconnected",
      () => pubsub.publish(TENANT_EVENTS_CHANNEL, JSON.stringify(event)),
    );
    if (!pubResult.ok) {
      return err(pubResult.error);
    }

    alive();
    return ok(undefined);
  };

  // Every mutation is a read-modify-write across an await, so two concurrent ones
  // would snapshot the same base and the second commit would drop the first's
  // tenant. Chaining makes each read `registry` only after the prior commit. A
  // failing op does not break the chain; its caller still gets the real Result.
  let mutationGate: Promise<unknown> = Promise.resolve();
  const serializeMutation = <T>(op: () => Promise<T>): Promise<T> => {
    const result = mutationGate.then(op, op);
    mutationGate = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  /**
   * The one commit sequence for every transition, serialized: refuse a tenant
   * under purge, run the pure core, skip a same-reference no-op (and its
   * duplicate event), persist the entry the core committed (never the caller's
   * input), and advance memory only after Redis accepted it.
   */
  const commitTransition = (
    event: TenantEvent,
    transition: () => Result<TenantRegistry, HostError>,
    op: string,
  ): Promise<Result<void, HostError>> =>
    serializeMutation(async () => {
      const id = event.tenant;
      if (activePurgeLeases.has(id)) {
        return err(tenantConfigInvalid(`tenant '${id}' is being purged; ${RETRY_NOUN[event.kind]} must retry`));
      }
      const next = transition();
      if (!next.ok) return err(next.error);
      if (next.value === registry) return ok(undefined);
      const committed = next.value.entries.get(id)!;
      const persisted = await persistAndAnnounce(committed, event, op);
      if (!persisted.ok) return persisted;
      registry = next.value;
      return ok(undefined);
    });

  return {
    snapshot: () => registry,

    lookup: (id) => coreLookup(registry, id),

    resolveForNewRun: (id) =>
      writeDegraded || probeDegraded
        ? err(redisUnavailable("tenant-resolve"))
        : coreLookup(registry, id),

    markRedisDegraded: (isDead) => {
      // No hooks here: the supervisor's probe already drives the host-state machine.
      probeDegraded = isDead;
      if (!isDead) writeDegraded = false;
    },

    register: (cfg, now) =>
      commitTransition(
        { kind: "registered", tenant: cfg.id },
        () => coreRegister(registry, cfg, now),
        "tenant-register",
      ),

    deregister: (id, now) =>
      commitTransition(
        { kind: "deregistered", tenant: id },
        () => coreDeregister(registry, id, now),
        "tenant-deregister",
      ),

    reconfigure: (cfg, now) =>
      commitTransition(
        { kind: "reconfigured", tenant: cfg.id },
        () => coreReconfigure(registry, cfg, now),
        "tenant-reconfigure",
      ),

    beginPurge: (tombstone) =>
      serializeMutation(async () => {
        const existing = registry.entries.get(tombstone.id);
        if (
          existing === undefined ||
          existing.status !== "deregistered" ||
          existing.deregisteredAt !== tombstone.deregisteredAt ||
          activePurgeLeases.has(tombstone.id)
        ) {
          return ok({ kind: "superseded" } as const);
        }
        const lease: TenantPurgeLease = Object.freeze({
          tenant: tombstone.id,
          [TENANT_PURGE_LEASE]: true as const,
        });
        purgeTombstones.set(lease, tombstone);
        activePurgeLeases.set(tombstone.id, lease);
        return ok({ kind: "acquired", lease } as const);
      }),

    hardDelete: (lease) =>
      serializeMutation(async () => {
        const tombstone = purgeTombstones.get(lease);
        if (tombstone === undefined || activePurgeLeases.get(lease.tenant) !== lease) {
          return err({
            kind: "internal-invariant-violated",
            message: "tenant hard-delete requires an authentic active purge lease",
            context: { tenant: lease.tenant },
          });
        }
        const id = tombstone.id;
        const existing = registry.entries.get(id);
        if (existing === undefined || existing.status !== "deregistered" || existing.deregisteredAt !== tombstone.deregisteredAt) {
          return ok("superseded" as const);
        }
        const delResult = await redisStep(
          "tenant-hard-delete",
          "[tenant-registry] Redis del threw during hardDelete — treating as disconnected",
          () => redis.del(tenantKey(id)),
          { tenant: id },
        );
        if (!delResult.ok) return delResult;
        const pubResult = await redisStep(
          "tenant-hard-delete",
          "[tenant-registry] Redis publish threw during hardDelete — treating as disconnected",
          () => pubsub.publish(TENANT_EVENTS_CHANNEL, JSON.stringify({ kind: "deregistered", tenant: id })),
          { tenant: id },
        );
        if (!pubResult.ok) return pubResult;
        registry = removeRetainedEntry(registry, id);
        activePurgeLeases.delete(id);
        purgeTombstones.delete(lease);
        alive();
        return ok("deleted" as const);
      }),

    releasePurge: (lease) =>
      serializeMutation(async () => {
        if (activePurgeLeases.get(lease.tenant) === lease) {
          activePurgeLeases.delete(lease.tenant);
        }
        purgeTombstones.delete(lease);
      }),

    hydrate: () => serializeMutation(async () => {
      if (activePurgeLeases.size > 0) {
        return err({
          kind: "internal-invariant-violated",
          message: "tenant registry hydration cannot replace a snapshot during an active purge",
          context: { activePurges: activePurgeLeases.size },
        });
      }
      const configs: TenantConfig[] = [];
      let cursor = "0";
      const pattern = `${TENANT_KEY_PREFIX}*`;
      do {
        const scanResult = await redisStep(
          "tenant-hydrate",
          "[tenant-registry] Redis scan threw during hydrate — treating as disconnected",
          () => redis.scan(pattern, cursor),
        );
        if (!scanResult.ok) return scanResult;
        for (const key of scanResult.value.keys) {
          const valR = await redisStep(
            "tenant-hydrate",
            "[tenant-registry] Redis get threw during hydrate — treating as disconnected",
            () => redis.get(key),
            { key },
          );
          if (!valR.ok) return valR;
          if (valR.value === null || valR.value === "") continue;
          const parsed = deserialize(valR.value);
          if (!parsed.ok) {
            warnWithoutThrowing(logger, "[tenant-registry] Corrupt tenant config aborted hydrate", {
              key,
              reason: parsed.error.reason,
            });
            return err({
              kind: "config-invalid",
              message: `persisted tenant registry contains a corrupt record at '${key}': ${parsed.error.reason}`,
            });
          }
          configs.push(parsed.value);
        }
        cursor = scanResult.value.cursor;
      } while (cursor !== "0");

      // The reads stay inside the mutation gate so no register commits between a
      // stale scan and this replacement.
      const hydrated = registryOf(configs);
      if (!hydrated.ok) return hydrated;
      registry = hydrated.value;
      alive();
      return ok(registry);
    }),
  };
};

/** A throwing or rejecting handler is contained and logged, never an unhandled pub/sub exception. */
const createEventDispatcher = (
  onEvent: (event: TenantEvent) => void | Promise<void>,
  logger: LogPort | undefined,
): ((event: TenantEvent) => void) => {
  const reportHandlerFailure = (event: TenantEvent, error: unknown): void => {
    let message: string;
    try {
      message = error instanceof Error ? error.message : String(error);
    } catch {
      message = "<unprintable tenant-event handler failure>";
    }
    try {
      logger?.error("[tenant-registry] Tenant event handler failed — event isolated", {
        kind: event.kind,
        tenant: event.tenant,
        error: message,
      });
    } catch {
      // A failing diagnostic must not escape either.
    }
  };

  const dispatchEvent = (event: TenantEvent): void => {
    try {
      void Promise.resolve(onEvent(event)).catch((error: unknown) => {
        reportHandlerFailure(event, error);
      });
    } catch (error) {
      reportHandlerFailure(event, error);
    }
  };

  return dispatchEvent;
};

/**
 * Malformed messages are logged and dropped so a poisoned message cannot crash
 * the subscriber. A subscribe failure fires the degraded hook.
 */
export const subscribeTenantEvents = async (
  pubsub: RedisPubSubPort,
  onEvent: (event: TenantEvent) => void | Promise<void>,
  hooks: RegistryDegradedHooks = {},
  logger?: LogPort,
): Promise<Result<{ readonly unsubscribe: () => Promise<void> }, HostError>> => {
  const dispatchEvent = createEventDispatcher(onEvent, logger);

  let sub;
  try {
    sub = await pubsub.subscribe(TENANT_EVENTS_CHANNEL, (raw) => {
      const event = parseEvent(raw);
      if (event === undefined) {
        warnWithoutThrowing(logger, "[tenant-registry] Dropping malformed tenant event", { raw: raw.slice(0, 120) });
        return;
      }
      dispatchEvent(event);
    });
  } catch (e) {
    warnWithoutThrowing(logger, "[tenant-registry] Redis subscribe threw — treating as disconnected", {
      error: safeErrorMessage(e),
    });
    callHookWithoutThrowing(hooks.onRedisDead);
    return err(redisUnavailable("tenant-subscribe"));
  }
  if (!sub.ok) {
    callHookWithoutThrowing(hooks.onRedisDead);
    return err(redisUnavailable("tenant-subscribe"));
  }
  callHookWithoutThrowing(hooks.onRedisAlive);
  return ok(sub.value);
};

/** In-memory `RedisPort` + `RedisPubSubPort` fake; `setFail(true)` makes every op `!ok`. */
interface InMemoryRedisFake {
  readonly redis: RedisPort;
  readonly pubsub: RedisPubSubPort;
  readonly store: Map<string, string>;
  readonly published: Array<{ channel: string; message: string }>;
  setFail: (fail: boolean) => void;
}

/** Both ports read the same outage switch. */
interface FakeState {
  readonly store: Map<string, string>;
  readonly sets: Map<string, Set<string>>;
  readonly published: Array<{ channel: string; message: string }>;
  readonly subscribers: Map<string, Set<(m: string) => void>>;
  failing: boolean;
}

const fakeFailErr = (op: string): Result<never, HostError> => err(redisUnavailable(op));

const createFakeKeyValuePort = (
  state: FakeState,
): Pick<RedisPort, "get" | "set" | "del" | "scan" | "setNx" | "compareAndDelete"> => {
  const { store } = state;
  return {
    get: async (key) => (state.failing ? fakeFailErr("get") : ok(store.get(key) ?? null)),
    set: async (key, value) => {
      if (state.failing) return fakeFailErr("set");
      store.set(key, value);
      return ok(null);
    },
    del: async (key) => {
      if (state.failing) return fakeFailErr("del");
      const had = store.delete(key);
      return ok(had ? 1 : 0);
    },
    scan: async (pattern, cursor = "0") => {
      if (state.failing) return fakeFailErr("scan");
      void cursor;
      const prefix = pattern.endsWith("*") ? pattern.slice(0, -1) : pattern;
      const keys = Array.from(store.keys()).filter((k) => k.startsWith(prefix));
      return ok({ cursor: "0", keys });
    },
    setNx: async (key, value) => {
      if (state.failing) return fakeFailErr("setNx");
      if (store.has(key)) return ok(false);
      store.set(key, value);
      return ok(true);
    },
    compareAndDelete: async (key, expected) => {
      if (state.failing) return fakeFailErr("compareAndDelete");
      if (store.get(key) !== expected) return ok(false);
      store.delete(key);
      return ok(true);
    },
  };
};

const createFakeSetPort = (state: FakeState): Pick<RedisPort, "sAdd" | "sRem" | "sMembers"> => {
  const { sets } = state;
  return {
    sAdd: async (key, member) => {
      if (state.failing) return fakeFailErr("sAdd");
      const set = sets.get(key) ?? new Set<string>();
      const had = set.has(member);
      set.add(member);
      sets.set(key, set);
      return ok(had ? 0 : 1);
    },
    sRem: async (key, member) => {
      if (state.failing) return fakeFailErr("sRem");
      const set = sets.get(key);
      if (!set || !set.has(member)) return ok(0);
      set.delete(member);
      return ok(1);
    },
    sMembers: async (key) => {
      if (state.failing) return fakeFailErr("sMembers");
      return ok(Array.from(sets.get(key) ?? []));
    },
  };
};

const createFakeRedisPort = (state: FakeState): RedisPort => ({
  ...createFakeKeyValuePort(state),
  ...createFakeSetPort(state),
});

const createFakePubSubPort = (state: FakeState): RedisPubSubPort => ({
  publish: async (channel, message) => {
    if (state.failing) return fakeFailErr("publish");
    state.published.push({ channel, message });
    const subs = state.subscribers.get(channel);
    if (subs) for (const h of subs) h(message);
    return ok(undefined);
  },
  subscribe: async (channel, handler) => {
    if (state.failing) return fakeFailErr("subscribe");
    let set = state.subscribers.get(channel);
    if (!set) {
      set = new Set();
      state.subscribers.set(channel, set);
    }
    set.add(handler);
    return ok({
      unsubscribe: async () => {
        set?.delete(handler);
      },
    });
  },
});

export const createInMemoryRedisFake = (): InMemoryRedisFake => {
  const state: FakeState = {
    store: new Map(),
    sets: new Map(),
    published: [],
    subscribers: new Map(),
    failing: false,
  };

  return {
    redis: createFakeRedisPort(state),
    pubsub: createFakePubSubPort(state),
    store: state.store,
    published: state.published,
    setFail: (fail) => {
      state.failing = fail;
    },
  };
};

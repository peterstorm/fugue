/**
 * @fuguejs/host — the supervisor binary: the composition root for the single
 * inbound listener (FR-001). It hydrates the tenant registry, wires the worker
 * lifecycle and re-adopts live workers before serving (SC-006, FR-020).
 *
 * It never reads a tenant secret (FR-005, AD-6). The only credential it stamps
 * on proxied requests is the platform-internal `FUGUE_SUPERVISOR_HMAC_KEY`.
 */

import path from "node:path";
import { rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { parseHostConfig, tokenDigestPostureOf } from "./domain/config.js";
import { formatHostError, fsPurgeFailed } from "./domain/host-error.js";
import type { HostError } from "./domain/host-error.js";
import type { Result } from "@fuguejs/framework";
import { ok, err, safeErrorMessage } from "@fuguejs/framework";
import type { LogPort, TokenStorePort } from "./ports.js";
import { createSupervisor, createTerminationHandler } from "./supervisor/supervisor.js";
import { configuredReviewPage } from "./http/review-page.js";
import type { ServedReviewPage } from "./http/review-page.js";
import type { AdmissionPort, AdmissionOutcome, AuthDeps } from "./supervisor/supervisor.js";
import {
  initTenantConcurrency,
  withTenantLimit,
  admitTenant,
  releaseTenant,
  forgetTenant,
} from "./supervisor/admission.js";
import type { TenantConcurrencyState } from "./supervisor/admission.js";
import { createRedisTenantRegistry } from "./supervisor/registry/redis-registry-adapter.js";
import type { RedisTenantRegistry } from "./supervisor/registry/redis-registry-adapter.js";
import { activeTenants } from "./supervisor/registry/tenant-registry.js";
import { markTenant, tenantId } from "./domain/tenant.js";
import type { Tenant, TenantId, TenantRegistryView } from "./domain/tenant.js";
import { createWorkerLifecycle } from "./supervisor/lifecycle/worker-lifecycle-manager.js";
import type { TenantSpawnConfig, TenantSpawnConfigView, WorkerLifecycleConfig } from "./supervisor/lifecycle/worker-lifecycle-manager.js";
import { createBunSpawnAdapter } from "./supervisor/lifecycle/bun-spawn-adapter.js";
import { createWorkerRegistry } from "./supervisor/lifecycle/worker-registry-redis.js";
import type { UdsLivenessProbe } from "./supervisor/lifecycle/worker-registry-redis.js";
import { purgeTenantKeyspace } from "./supervisor/lifecycle/purge-keyspace.js";
import { makeBunUdsTransport, PROBE_UDS_TIMEOUT_MS, buildProbeRequest } from "./supervisor/uds-proxy.js";
import type { AdminTenantsDeps } from "./http/handlers/admin/tenants.js";
import {
  runGracePurgeSweep,
  purgeSucceeded,
} from "./supervisor/lifecycle/grace-window-purge.js";
import type { GracePurgeDeps } from "./supervisor/lifecycle/grace-window-purge.js";
import { apply as applyAclUser, revoke as revokeAclUser } from "./supervisor/secrets/redis-acl-provisioner.js";
import {
  createLogAuditSink,
  createRedisStreamAuditSink,
  createCompoundAuditSink,
} from "./supervisor/audit/audit-sink-log-redis.js";
import type { AuditPort } from "./supervisor/audit/audit-port.js";
import { openSupervisorTokenStores, type SupervisorTokenStores } from "./supervisor/token-stores.js";
import { createRedisBundle } from "./adapters/redis-bundle.js";
import { runBootstrap } from "./supervisor/bootstrap/run-bootstrap.js";
import { createRealmJwtVerifier } from "./adapters/realm-jwt-verifier.js";
import type { RealmJwtDeps } from "./http/middleware/auth.js";
import type { AuthenticatedUser, Team } from "./domain/auth.js";
import { createJsonConsoleLogger, warnIfRedisUnauthenticated } from "./entrypoint-wiring.js";

type RedisBundleValue = Extract<Awaited<ReturnType<typeof createRedisBundle>>, { readonly ok: true }>["value"];
type SupervisorConfig = ReturnType<typeof parseHostConfigOrExit>;
type TenantRegistryHandle = RedisTenantRegistry;
type Lifecycle = ReturnType<typeof createWorkerLifecycle>;

type FailClosed = (message: string) => Promise<never>;

/** Shared by the admission gate and the grace-purge reclaim, which both read-modify-write it. */
interface AdmissionCell {
  tenantConc: TenantConcurrencyState;
}

type SweepTimers = readonly ReturnType<typeof setInterval>[];

const parseHostConfigOrExit = (logger: LogPort) => {
  logger.info("[supervisor] parsing configuration");
  const configResult = parseHostConfig(process.env as Record<string, string | undefined>);
  if (!configResult.ok) {
    logger.error(`[supervisor] configuration error: ${formatHostError(configResult.error)}`);
    process.exit(1);
  }
  return configResult.value;
};

const connectRedisOrExit = async (config: SupervisorConfig, logger: LogPort): Promise<RedisBundleValue> => {
  const redisResult = await createRedisBundle(config.REDIS_URL, logger);
  if (!redisResult.ok) {
    logger.error(`[supervisor] Redis connectivity failed: ${formatHostError(redisResult.error)}`);
    process.exit(1);
  }
  return redisResult.value;
};

/**
 * The one fail-closed boot exit: log, release Redis (else every restart loop
 * leaks a connection), exit non-zero so thin-init retries.
 */
const createFailClosed = (logger: LogPort, disconnect: () => Promise<void>): FailClosed =>
  async (message) => {
    logger.error(message);
    await disconnect();
    process.exit(1);
  };

/**
 * Team → Tenant, memoized on the snapshot reference: transitions are immutable,
 * so the per-request lookup is amortized O(1). `markTenant`, the single producer,
 * mints each principal; first-writer-wins if two active tenants shared a team.
 */
const createRegistryView = (registry: TenantRegistryHandle): TenantRegistryView => {
  let teamIndex: { snap: ReturnType<typeof registry.snapshot>; map: Map<Team, Tenant> } | undefined;
  const teamToTenant = (): Map<Team, Tenant> => {
    const snap = registry.snapshot();
    if (teamIndex && teamIndex.snap === snap) return teamIndex.map;
    const map = new Map<Team, Tenant>();
    for (const cfg of activeTenants(snap)) {
      if (!map.has(cfg.team)) map.set(cfg.team, markTenant(cfg.id, cfg.team));
    }
    teamIndex = { snap, map };
    return map;
  };
  return { tenantForTeam: (team: Team): Tenant | undefined => teamToTenant().get(team) };
};

const noopRelease = (): void => {};

/**
 * New-run admission (FR-022, FR-032/FR-038, AD-9): `resolveForNewRun` fails
 * closed while degraded (404), then the per-tenant ceiling gives a 429 with
 * Retry-After. The live-worker bound is the lifecycle's alone (FR-033). The
 * ceiling is refreshed from live config on every admit, so a reconfigure needs
 * no listener. Admit and release are synchronous, so each read-modify-write of
 * the cell is atomic on Bun's single thread.
 */
const createAdmissionPort = (registry: TenantRegistryHandle, cell: AdmissionCell, logger: LogPort): AdmissionPort => ({
  admit: (tenant: Tenant): AdmissionOutcome => {
    const resolved = registry.resolveForNewRun(tenant.id);
    if (!resolved.ok) return { decision: { kind: "unknown" }, release: noopRelease };

    const ceiling = resolved.value.admission.maxConcurrentRuns;
    cell.tenantConc = withTenantLimit(cell.tenantConc, tenant.id, ceiling);

    const r = admitTenant(cell.tenantConc, tenant.id, Date.now());
    if (r.ok) {
      cell.tenantConc = r.value.state;
      const token = r.value.token;
      return {
        decision: { kind: "admitted" },
        release: () => {
          cell.tenantConc = releaseTenant(cell.tenantConc, token);
        },
      };
    }
    if (r.error.kind === "tenant-over-quota") {
      return {
        decision: { kind: "over-quota", retryAfterSeconds: r.error.retryAfterSeconds },
        release: noopRelease,
      };
    }
    // Unreachable in practice (see `admitTenant`); logged so it is observable.
    logger.error("[supervisor] admission residual rejection", { kind: r.error.kind });
    return { decision: { kind: "unavailable" }, release: noopRelease };
  },
});

/**
 * Any non-2xx or transport failure is not live. Its own short deadline: an
 * unbounded probe would stall the sweep on the very wedged worker it detects.
 */
const createUdsProbe = (config: SupervisorConfig): UdsLivenessProbe => {
  const probeTransport = makeBunUdsTransport(PROBE_UDS_TIMEOUT_MS);
  return async (record) => {
    const req = buildProbeRequest(config.FUGUE_SUPERVISOR_HMAC_KEY, record.tenant);
    const r = await probeTransport(record.udsPath, req);
    return r.ok && r.value.status >= 200 && r.value.status < 300;
  };
};

const createSpawnConfigView = (registry: TenantRegistryHandle): TenantSpawnConfigView => ({
  spawnConfigFor: (tenant: TenantId): TenantSpawnConfig | undefined => {
    const cfg = registry.snapshot().entries.get(tenant);
    if (cfg === undefined || cfg.status !== "active") return undefined;
    return {
      secretsRef: cfg.secretsRef,
      eagerPin: cfg.eagerPin,
      maxQueuedRuns: cfg.admission.maxQueuedRuns,
      dagsRoot: cfg.dagsRoot,
    };
  },
});

/** Slack past the worker's `DRAIN_TIMEOUT_MS` for its teardown, so a cooperating worker exits first. */
const DRAIN_KILL_GRACE_MS = 15_000;

const workerLifecycleConfig = (config: SupervisorConfig, workerEntry: string): WorkerLifecycleConfig => ({
  udsDir: config.WORKER_UDS_DIR,
  workerEntry,
  idleEvictMs: config.WORKER_IDLE_EVICT_MS,
  ...(config.WORKER_HEAP_CAP_MB !== undefined ? { heapCapMb: config.WORKER_HEAP_CAP_MB } : {}),
  ...(config.SUPERVISOR_MAX_LIVE_WORKERS !== undefined ? { maxLiveWorkers: config.SUPERVISOR_MAX_LIVE_WORKERS } : {}),
  spawnReadyTimeoutMs: 10_000,
  spawnReadyPollMs: 100,
  maxRestartsPerWindow: config.SUPERVISOR_MAX_WORKER_RESTARTS,
  restartWindowMs: config.SUPERVISOR_WORKER_RESTART_WINDOW_MS,
  drainKillAfterMs: config.DRAIN_TIMEOUT_MS + DRAIN_KILL_GRACE_MS,
});

interface LifecycleWiring {
  readonly lifecycle: Lifecycle;
  readonly workerRegistry: ReturnType<typeof createWorkerRegistry>;
}

const buildWorkerLifecycle = (
  config: SupervisorConfig,
  redisBundle: RedisBundleValue,
  registry: TenantRegistryHandle,
  logger: LogPort,
): LifecycleWiring => {
  const { redis, aclAdmin } = redisBundle;
  const udsProbe = createUdsProbe(config);
  const workerRegistry = createWorkerRegistry(redis, udsProbe, {}, logger);
  const spawnAdapter = createBunSpawnAdapter(process.env as Record<string, string | undefined>, logger);
  // A sibling of this binary in src/ or dist/.
  const workerEntry = path.join(path.dirname(process.argv[1] ?? ""), "worker-main.ts");

  const lifecycle = createWorkerLifecycle({
    // Two narrow ports for tests; one Bun adapter in production.
    spawn: spawnAdapter,
    proc: spawnAdapter,
    registry: workerRegistry,
    probe: udsProbe,
    tenants: createSpawnConfigView(registry),
    clock: () => Date.now(),
    // ADR-0067: a fresh scoped credential per spawn over the admin connection.
    ...(config.SUPERVISOR_REDIS_ACL_ENABLED
      ? {
          provisionRedisAcl: (tenant: TenantId) =>
            applyAclUser(aclAdmin, tenant, { generateRandomBytes: () => crypto.getRandomValues(new Uint8Array(32)) }),
        }
      : {}),
    config: workerLifecycleConfig(config, workerEntry),
    logger,
  });
  return { lifecycle, workerRegistry };
};

/**
 * The schedule skeleton every sweep shares: a throw is logged, never an
 * unhandled rejection, and the unref'd timer never holds the process open.
 */
const startSweep = (
  logger: LogPort,
  label: string,
  intervalMs: number,
  sweep: () => Promise<unknown>,
): ReturnType<typeof setInterval> => {
  const timer = setInterval(() => {
    void sweep().catch((error) => {
      try {
        logger.error(`[supervisor] ${label} threw`, { error: safeErrorMessage(error) });
      } catch {
        // The sweep rejection remains contained when diagnostics fail.
      }
    });
  }, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  logger.info(`[supervisor] ${label} started`, { intervalMs });
  return timer;
};

/**
 * Idle eviction (AD-7, FR-017) runs at a quarter of the TTL, so a worker lingers
 * at most about one sweep past it, floored so a tiny TTL cannot busy-loop. The
 * liveness sweep (SC-006, FR-014/FR-015) is described on `WorkerLifecyclePort`.
 */
const startLifecycleSweeps = (config: SupervisorConfig, lifecycle: Lifecycle, logger: LogPort): SweepTimers => {
  const sweepIntervalMs = Math.max(1000, Math.floor(config.WORKER_IDLE_EVICT_MS / 4));
  const idleSweepTimer = startSweep(logger, "idle-evict sweep", sweepIntervalMs, () => lifecycle.idleEvictSweep());
  const livenessSweepTimer = startSweep(logger, "liveness sweep", config.WORKER_LIVENESS_SWEEP_MS, () => lifecycle.livenessSweep());
  return [idleSweepTimer, livenessSweepTimer];
};

/**
 * Re-adopt before serving (SC-006, FR-020). On failure, exit: serving with an
 * empty table would spawn a new worker onto the socket a surviving worker still
 * holds (split-brain). thin-init restarts and retries within its budget.
 */
const readoptWorkersOrFailClosed = async (
  lifecycle: Lifecycle,
  logger: LogPort,
  failClosed: FailClosed,
): Promise<void> => {
  const readopt = await lifecycle.reconcileReadopt();
  if (!readopt.ok) {
    return failClosed(`[supervisor] worker re-adoption failed — exiting fail-closed (thin-init will restart and retry): ${formatHostError(readopt.error)}`);
  }
  if (readopt.value.adopted.length > 0 || readopt.value.pruned.length > 0) {
    logger.info("[supervisor] worker re-adoption complete", {
      adopted: readopt.value.adopted.length,
      pruned: readopt.value.pruned.length,
    });
  }
};

/** Routing resolves team tokens under the reserved platform tenant (ADR-0113). */
const openTokenStores = async (
  config: SupervisorConfig,
  redis: RedisBundleValue["redis"],
  logger: LogPort,
  failClosed: FailClosed,
): Promise<SupervisorTokenStores> => {
  const platformTenant = tenantId("platform");
  if (!platformTenant.ok) {
    return failClosed("[supervisor] unreachable: 'platform' failed tenant-id validation");
  }
  return openSupervisorTokenStores(tokenDigestPostureOf(config), redis, platformTenant.value, logger);
};

const readBootstrapFile = (p: string): Result<string, HostError> => {
  try {
    return ok(readFileSync(p, "utf8"));
  } catch (e) {
    const code =
      typeof e === "object" && e !== null && "code" in e && typeof (e as { code?: unknown }).code === "string"
        ? (e as { code: string }).code
        : "unknown";
    return err({ kind: "config-invalid", message: `bootstrap file '${p}' unreadable (${code})` });
  }
};

/** Declarative bootstrap (ADR-0064): idempotent every boot; a failure exits rather than serve half-seeded. */
const runBootstrapOrFailClosed = async (
  config: SupervisorConfig,
  registry: TenantRegistryHandle,
  tokenStores: SupervisorTokenStores,
  logger: LogPort,
  failClosed: FailClosed,
): Promise<void> => {
  const bootstrapResult = await runBootstrap(
    {
      registry,
      platformTokenStore: tokenStores.platform,
      tenantTokenStore: tokenStores.tenant,
      now: () => Date.now(),
      readFile: readBootstrapFile,
      logger,
    },
    {
      ...(config.TENANTS_BOOTSTRAP_PATH !== undefined ? { tenantsPath: config.TENANTS_BOOTSTRAP_PATH } : {}),
      ...(config.TENANTS_BOOTSTRAP !== undefined ? { tenantsInline: config.TENANTS_BOOTSTRAP } : {}),
      ...(config.TEAM_TOKENS_BOOTSTRAP_PATH !== undefined ? { teamTokensPath: config.TEAM_TOKENS_BOOTSTRAP_PATH } : {}),
      ...(config.TEAM_TOKENS_BOOTSTRAP !== undefined ? { teamTokensInline: config.TEAM_TOKENS_BOOTSTRAP } : {}),
    },
  );
  if (!bootstrapResult.ok) {
    return failClosed(`[supervisor] declarative bootstrap failed — exiting fail-closed: ${formatHostError(bootstrapResult.error)}`);
  }
  if (bootstrapResult.value.tenantsApplied > 0 || bootstrapResult.value.teamTokensApplied > 0) {
    logger.info("[supervisor] declarative bootstrap complete", {
      tenants: bootstrapResult.value.tenantsApplied,
      teamTokens: bootstrapResult.value.teamTokensApplied,
    });
  }
};

const buildAuthDeps = (config: SupervisorConfig, tokenStore: TokenStorePort, logger: LogPort): AuthDeps => {
  const realmJwt: RealmJwtDeps | undefined =
    config.REALM_JWT_ISSUER !== undefined
      ? {
          verify: createRealmJwtVerifier({ issuer: config.REALM_JWT_ISSUER }),
          expectedIss: config.REALM_JWT_ISSUER,
          expectedAud: config.REALM_JWT_AUDIENCE,
          authorizeUserRun: (user: AuthenticatedUser, dagTeam: Team): boolean => user.teams.includes(dagTeam),
        }
      : undefined;
  return {
    adminToken: config.ADMIN_TOKEN,
    tokenStore,
    ...(realmJwt !== undefined ? { realmJwt } : {}),
    logger,
  };
};

/**
 * The admin API (FR-025) shares the data plane's auth. Audit (FR-028, SC-008) is
 * a log floor plus a queryable Redis stream.
 */
const buildAdminTenantsDeps = (
  registry: TenantRegistryHandle,
  lifecycle: Lifecycle,
  auth: AuthDeps,
  tokenStore: TokenStorePort,
  auditStream: RedisBundleValue["auditStream"],
  logger: LogPort,
): AdminTenantsDeps => {
  const audit: AuditPort = createCompoundAuditSink(
    [createLogAuditSink(logger), createRedisStreamAuditSink(auditStream, logger)],
    logger,
  );
  return { auth, registry, lifecycle, tokenStore, audit, now: () => Date.now(), logger };
};

/** Grace-window purge ports (FR-030, SC-010) over the admin connection; every step is idempotent. */
const buildGracePurgeDeps = (
  redisBundle: RedisBundleValue,
  registry: TenantRegistryHandle,
  workerRegistry: LifecycleWiring["workerRegistry"],
  admissionCell: AdmissionCell,
): GracePurgeDeps => {
  const { redis, aclAdmin } = redisBundle;
  return {
    acl: { revokeAcl: (tenant) => revokeAclUser(aclAdmin, tenant) },
    workerRegistry: { remove: (tenant) => workerRegistry.remove(tenant) },
    keyspace: { purgeKeyspace: (tenant) => purgeTenantKeyspace(redis, tenant) },
    fs: { removeMount: removeTenantMount },
    // A completed hard delete also reclaims admission state (FR-032), so the
    // counters do not leak an entry per purged tenant.
    registry: {
      beginPurge: (tombstone) => registry.beginPurge(tombstone),
      hardDelete: async (lease) => {
        const r = await registry.hardDelete(lease);
        if (r.ok && r.value === "deleted") admissionCell.tenantConc = forgetTenant(admissionCell.tenantConc, lease.tenant);
        return r;
      },
      releasePurge: (lease) => registry.releasePurge(lease),
    },
  };
};

const removeTenantMount: GracePurgeDeps["fs"]["removeMount"] = async (fsRoot) => {
  try {
    if (fsRoot.length > 0) await rm(fsRoot, { recursive: true, force: true });
    return ok(undefined);
  } catch (e) {
    // Not a Redis outage: keeps `redis-unavailable` alerts honest.
    return err(fsPurgeFailed(e instanceof Error ? e.message : String(e)));
  }
};

/** Grace-window purge (FR-030, SC-010). Idempotent, so a missed tick only delays reclamation. */
const startGracePurgeSweep = (
  config: SupervisorConfig,
  gracePurgeDeps: GracePurgeDeps,
  registry: TenantRegistryHandle,
  logger: LogPort,
): ReturnType<typeof setInterval> =>
  startSweep(logger, "grace-window purge sweep", config.SUPERVISOR_GRACE_PURGE_INTERVAL_MS, async () => {
    const outcomes = await runGracePurgeSweep(
      gracePurgeDeps,
      registry.snapshot(),
      config.SUPERVISOR_GRACE_WINDOW_MS,
      Date.now(),
      logger,
    );
    if (outcomes.length === 0) return;
    const purged = outcomes.filter(purgeSucceeded).length;
    const superseded = outcomes.filter((o) => o.kind === "superseded").length;
    logger.info("[supervisor] grace-window purge sweep complete", {
      attempted: outcomes.length,
      purged,
      // Revived mid-purge: abandoned on purpose, not retried.
      superseded,
      partial: outcomes.length - purged - superseded,
    });
  });

const installTerminationSignals = (shutdown: () => Promise<void>, logger: LogPort): void => {
  const onSignal = createTerminationHandler({
    shutdown,
    logger,
    exit: (code) => process.exit(code),
  });
  process.on("SIGTERM", () => void onSignal());
  process.on("SIGINT", () => void onSignal());
};

interface SupervisorWiring {
  readonly config: SupervisorConfig;
  readonly redisBundle: RedisBundleValue;
  readonly registry: TenantRegistryHandle;
  readonly registryView: TenantRegistryView;
  readonly admission: AdmissionPort;
  readonly lifecycle: Lifecycle;
  readonly auth: AuthDeps;
  readonly adminTenants: AdminTenantsDeps;
  readonly sweepTimers: SweepTimers;
  readonly page: ServedReviewPage;
}

const startSupervisor = (wiring: SupervisorWiring, logger: LogPort) =>
  createSupervisor({
    config: wiring.config,
    redis: wiring.redisBundle.connectivity,
    auth: wiring.auth,
    registryView: wiring.registryView,
    admission: wiring.admission,
    lifecycle: wiring.lifecycle,
    adminTenants: wiring.adminTenants,
    ...wiring.page,
    // FR-022: the probe drives the registry's new-run gate.
    onRedisProbeEdge: (dead: boolean) => wiring.registry.markRedisDegraded(dead),
    logger,
    clock: () => Date.now(),
    // Deliberately no worker drain (AD-2): workers survive a supervisor bounce and
    // are re-adopted on restart. Per-tenant drain (FR-017) has its own triggers.
    onShutdown: async () => {
      for (const timer of wiring.sweepTimers) clearInterval(timer);
      await wiring.redisBundle.disconnect();
    },
  });

/**
 * No `subscribeTenantEvents` (ADR-0064): the sole supervisor mutates its own
 * snapshot and workers re-read config on spawn, so there is no peer to hear from.
 */
const hydrateRegistryOrFailClosed = async (
  redisBundle: RedisBundleValue,
  logger: LogPort,
  failClosed: FailClosed,
): Promise<TenantRegistryHandle> => {
  const registry = createRedisTenantRegistry(redisBundle.redis, redisBundle.pubsub, {}, logger);
  const hydrateResult = await registry.hydrate();
  if (!hydrateResult.ok) {
    return failClosed(`[supervisor] tenant registry hydrate failed: ${formatHostError(hydrateResult.error)}`);
  }
  return registry;
};

const warnIfHmacKeyUnset = (config: SupervisorConfig, logger: LogPort): void => {
  if (config.FUGUE_SUPERVISOR_HMAC_KEY === undefined) {
    logger.warn("[supervisor] FUGUE_SUPERVISOR_HMAC_KEY unset — relying on 0600 socket isolation; no X-Fugue-Tenant header will be signed");
  }
};

const main = async () => {
  const logger = createJsonConsoleLogger();
  const config = parseHostConfigOrExit(logger);
  warnIfRedisUnauthenticated(logger, config.REDIS_URL);
  const redisBundle = await connectRedisOrExit(config, logger);
  const { redis, disconnect } = redisBundle;
  const failClosed = createFailClosed(logger, disconnect);
  const page = await configuredReviewPage(config);
  if (!page.ok) return failClosed(`[supervisor] review page refused: ${formatHostError(page.error)}`);

  const registry = await hydrateRegistryOrFailClosed(redisBundle, logger, failClosed);
  const registryView = createRegistryView(registry);
  const admissionCell: AdmissionCell = { tenantConc: initTenantConcurrency() };
  const admission = createAdmissionPort(registry, admissionCell, logger);
  const { lifecycle, workerRegistry } = buildWorkerLifecycle(config, redisBundle, registry, logger);
  const lifecycleTimers = startLifecycleSweeps(config, lifecycle, logger);
  await readoptWorkersOrFailClosed(lifecycle, logger, failClosed);

  const tokenStores = await openTokenStores(config, redis, logger, failClosed);
  const tokenStore = tokenStores.platform;
  await runBootstrapOrFailClosed(config, registry, tokenStores, logger, failClosed);
  const auth = buildAuthDeps(config, tokenStore, logger);
  warnIfHmacKeyUnset(config, logger);

  const adminTenants = buildAdminTenantsDeps(registry, lifecycle, auth, tokenStore, redisBundle.auditStream, logger);

  const gracePurgeDeps = buildGracePurgeDeps(redisBundle, registry, workerRegistry, admissionCell);
  const gracePurgeTimer = startGracePurgeSweep(config, gracePurgeDeps, registry, logger);

  const supervisorResult = await startSupervisor(
    { config, redisBundle, registry, registryView, admission, lifecycle, auth, adminTenants, page: page.value, sweepTimers: [...lifecycleTimers, gracePurgeTimer] },
    logger,
  );
  if (!supervisorResult.ok) {
    return failClosed(`[supervisor] failed to start: ${formatHostError(supervisorResult.error)}`);
  }
  installTerminationSignals(() => supervisorResult.value.shutdown(), logger);

  logger.info("[supervisor] running");
};

main().catch((e) => {
  console.error("Fatal error during supervisor startup:", e);
  process.exit(1);
});

/**
 * @fuguejs/host — the worker binary (AD-1): `createHost` bound to exactly one
 * tenant (FR-007), serving on its 0600 socket `/run/fugue/<tenant>.sock`. The
 * supervisor spawns it with `TENANT_ID` + `FUGUE_SECRETS_REF` and is the only
 * public listener (FR-001).
 *
 * Every step fails closed, since a half-wired worker would hold the wrong
 * tenant's authority. Secrets are resolved inside this process, the only site
 * with dereference authority (FR-005/FR-006, SC-002), merged over the base env,
 * then parsed. A failure logs the step and reason, never a value, and exits 1.
 *
 * @satisfies FR-007 — one worker, one tenant; one tenant's config/secrets/state.
 * @satisfies FR-031 — the tenant's secrets are resolved only inside this worker.
 * @satisfies FR-035 — reuses `createHost`; does not replace the single-tenant path.
 */

import { createJsonAuditLog } from "./audit-channel.js";
import { buildRuntimeDeps } from "./adapters/runtime-capabilities.js";
import { parseHostConfig } from "./domain/config.js";
import { workerSocketPath } from "./domain/config.js";
import type { HostConfig } from "./domain/config.js";
import { tenantId, markSecretsRef } from "./domain/tenant.js";
import type { TenantId, SecretsRef } from "./domain/tenant.js";
import { formatHostError } from "./domain/host-error.js";
import type { HostError } from "./domain/host-error.js";
import { createHost } from "./host.js";
import { createEnvFileSecretsSource } from "./supervisor/secrets/env-file-secrets-source.js";
import type { SecretsSource, ResolvedSecrets } from "./supervisor/secrets/secrets-source.js";
import {
  WORKER_REDIS_ACL_USERNAME_ENV,
  WORKER_REDIS_ACL_PASSWORD_ENV,
  parseAclCredential,
} from "./supervisor/secrets/redis-acl.js";
import { createRedisConnectivity, disconnectRedisQuietly } from "./adapters/redis-connectivity.js";
import type { RedisAclCredential, RedisConnectivityBundle } from "./adapters/redis-connectivity.js";
import { createWorkerHitlQueueBackend } from "./hitl/queue-backend.js";
import { ok, err, setFrameworkLogger } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import {
  closeInfrastructure,
  createJsonConsoleLogger,
  envFileGuardFailure,
  frameworkLoggerOver,
  observabilityResource,
  realProcessSignalPort,
  withObservability,
} from "./entrypoint-wiring.js";
import type { ObservabilityRuntime } from "./adapters/observability.js";
import { bootOwningProcess } from "./lifecycle/signals.js";
import type { LogPort } from "./ports.js";

/** `config` carries the resolved secrets: never log it. */
interface WorkerBootstrap {
  readonly tenant: TenantId;
  readonly secretsRef: SecretsRef;
  readonly config: HostConfig;
  readonly socketPath: string;
}

/**
 * Spawn env a secrets file must not override (secrets win the merge):
 * `WORKER_UDS_DIR` would move the socket off the supervisor's target
 * (self-DoS), the ACL credential (ADR-0067) could connect the worker as a
 * different or unscoped user, and the supervisor's own settings (#229) are
 * never a tenant's: `ADMIN_TOKEN` would make a worker an admin endpoint, and the
 * header key and token-store keyring are the supervisor's, derived per tenant.
 */
const FORBIDDEN_SECRET_OVERRIDES = [
  "WORKER_UDS_DIR",
  WORKER_REDIS_ACL_USERNAME_ENV,
  WORKER_REDIS_ACL_PASSWORD_ENV,
  "ADMIN_TOKEN",
  "FUGUE_SUPERVISOR_HMAC_KEY",
  "FUGUE_TOKEN_STORE_KEYS",
  "TEAM_TOKENS_BOOTSTRAP",
  "TEAM_TOKENS_BOOTSTRAP_PATH",
] as const;

/** With a scoped ACL credential, REDIS_URL is the supervisor's address too: a tenant's secrets must not point it elsewhere. */
const forbiddenSecretOverrides = (env: Record<string, string | undefined>): readonly string[] =>
  env[WORKER_REDIS_ACL_USERNAME_ENV] !== undefined || env[WORKER_REDIS_ACL_PASSWORD_ENV] !== undefined
    ? [...FORBIDDEN_SECRET_OVERRIDES, "REDIS_URL"]
    : FORBIDDEN_SECRET_OVERRIDES;

const rejectForbiddenSecretOverrides = (
  resolved: ResolvedSecrets,
  env: Record<string, string | undefined>,
): Result<void, HostError> => {
  for (const forbidden of forbiddenSecretOverrides(env)) {
    if (Object.prototype.hasOwnProperty.call(resolved, forbidden)) {
      return err({
        kind: "config-invalid",
        message: `worker bootstrap: a secrets source must not set ${forbidden} (it is supervisor-owned spawn env and must not be overridden by a tenant's secrets)`,
      });
    }
  }
  return ok(undefined);
};

/**
 * env → tenant → secrets → config → socket path, each step fail-closed. Resolved
 * secrets win over the base env (so a tenant's secret can satisfy e.g.
 * `ANTHROPIC_API_KEY`); no error carries a secret value.
 */
export const buildWorkerBootstrap = (
  env: Record<string, string | undefined>,
  secrets: SecretsSource,
): Result<WorkerBootstrap, HostError> => {
  const rawTenant = env.TENANT_ID;
  if (rawTenant === undefined || rawTenant === "") {
    return err({ kind: "config-invalid", message: "worker bootstrap: TENANT_ID is required (worker mode binds exactly one tenant)" });
  }
  const tenantResult = tenantId(rawTenant);
  if (!tenantResult.ok) return tenantResult;
  const tenant = tenantResult.value;

  const rawRef = env.FUGUE_SECRETS_REF;
  if (rawRef === undefined || rawRef === "") {
    return err({ kind: "config-invalid", message: "worker bootstrap: FUGUE_SECRETS_REF is required (where to resolve this tenant's secrets)" });
  }
  const secretsRef = markSecretsRef(rawRef);

  const resolved = secrets(secretsRef);
  if (!resolved.ok) return resolved;

  const overrideCheck = rejectForbiddenSecretOverrides(resolved.value, env);
  if (!overrideCheck.ok) return overrideCheck;

  // `parseHostConfig` errors name the key, never the value.
  const merged: Record<string, string | undefined> = { ...env, ...resolved.value };
  const configResult = parseHostConfig(merged);
  if (!configResult.ok) return configResult;
  const config = configResult.value;

  // A secrets file must not rebind the worker to another tenant.
  if (config.TENANT_ID !== rawTenant) {
    return err({
      kind: "config-invalid",
      message: `worker bootstrap: resolved config TENANT_ID does not match the env-bound tenant (a secrets source must not rebind the worker)`,
    });
  }

  return ok({
    tenant,
    secretsRef,
    config,
    socketPath: workerSocketPath(config.WORKER_UDS_DIR, tenant),
  });
};

/**
 * Why the buttons on this worker's review cards would be refused, if they would
 * (ADR-0132): the supervisor forwards a click only for the bot the tenant is
 * registered with. A log line, not a refusal to boot: a run can still be decided over HTTP.
 */
export const deadTeamsButtons = (
  config: Pick<HostConfig, "BOT_APP_ID" | "FUGUE_TEAMS_BOT_APP_ID">,
): string | undefined => {
  if (config.BOT_APP_ID === undefined || config.BOT_APP_ID === config.FUGUE_TEAMS_BOT_APP_ID) return undefined;
  return config.FUGUE_TEAMS_BOT_APP_ID === undefined
    ? "the tenant is registered without a teamsBotAppId"
    : "the tenant is registered with another bot as its teamsBotAppId";
};

const bootstrapOrExit = (logger: LogPort): WorkerBootstrap => {
  // The only construction of a SecretsSource (FR-005, SC-002).
  logger.info("Worker bootstrap: resolving tenant + secrets...");
  const secretsSource = createEnvFileSecretsSource();
  const bootstrapResult = buildWorkerBootstrap(process.env as Record<string, string | undefined>, secretsSource);
  if (!bootstrapResult.ok) {
    // Safe to log: the adapter never puts a value in its error.
    logger.error(`Worker bootstrap failed: ${formatHostError(bootstrapResult.error)}`);
    process.exit(1);
  }
  const { tenant, socketPath, config } = bootstrapResult.value;
  logger.info("Worker bootstrap resolved", { tenant, socketPath });
  const dead = deadTeamsButtons(config);
  if (dead !== undefined) {
    logger.error(`Approve and Reject in Teams will be refused: ${dead}. Set it to this worker's BOT_APP_ID`, { tenant, botAppId: config.BOT_APP_ID });
  }
  return bootstrapResult.value;
};

const resolveAclCredentialOrExit = (
  config: HostConfig,
  tenant: TenantId,
  logger: LogPort,
): RedisAclCredential | undefined => {
  // ADR-0067: a half-injected credential fails closed in `parseAclCredential`.
  const aclResult = parseAclCredential(config.FUGUE_REDIS_ACL_USERNAME, config.FUGUE_REDIS_ACL_PASSWORD);
  if (!aclResult.ok) {
    logger.error(`Worker bootstrap failed: ${formatHostError(aclResult.error)}`, {
      tenant,
      hasAclUser: config.FUGUE_REDIS_ACL_USERNAME !== undefined,
      hasAclPass: config.FUGUE_REDIS_ACL_PASSWORD !== undefined,
    });
    process.exit(1);
  }
  const aclCredential = aclResult.value;
  if (aclCredential !== undefined) {
    logger.info("Worker connecting to Redis as per-tenant ACL user", { tenant, aclUser: aclCredential.username });
  }
  return aclCredential;
};

const connectWorkerRedisOrExit = async (
  config: HostConfig,
  aclCredential: RedisAclCredential | undefined,
  tenant: TenantId,
  logger: LogPort,
): Promise<RedisConnectivityBundle> => {
  const redisResult = await createRedisConnectivity(config.REDIS_URL, aclCredential);
  if (!redisResult.ok) {
    logger.error(`Redis connectivity failed: ${formatHostError(redisResult.error)}`, { tenant });
    process.exit(1);
  }
  return redisResult.value;
};

// Tracing and domain events first, the same as the single-tenant entry, with
// this worker's tenant on every span; drained on every exit path.
const bootWorkerHost = (
  bootstrap: WorkerBootstrap,
  redis: RedisConnectivityBundle,
  aclCredential: RedisAclCredential | undefined,
  logger: LogPort,
): Promise<void> =>
  withObservability(bootstrap.config, logger, observabilityResource(bootstrap.tenant), (observability) =>
    serveWorkerHost(bootstrap, redis, aclCredential, logger, observability));

const serveWorkerHost = async (
  bootstrap: WorkerBootstrap,
  redis: RedisConnectivityBundle,
  aclCredential: RedisAclCredential | undefined,
  logger: LogPort,
  observability: ObservabilityRuntime,
): Promise<void> => {
  const { tenant, config, socketPath } = bootstrap;
  // The same runtime wiring as `main.ts`, with the tenant on its log lines.
  const { sharedInfra, git, loader } = await buildRuntimeDeps(config, redis.redis, logger, observability, { tenant });

  const queueBackend = await createWorkerHitlQueueBackend(config, { tenant, aclCredential, logger });

  // Once booted this binary owns the process: SIGTERM/SIGINT (eviction, pod
  // shutdown) drain then exit (FR-060); an uncaught exception exits 1.
  const owned = await bootOwningProcess(
    () =>
      createHost({
        config,
        git,
        loader,
        redis: redis.port,
        sharedInfra,
        logger,
        auditLogger: createJsonAuditLog(),
        queueBackend,
        tenant,
        bind: { unix: socketPath },
        onShutdown: () => closeInfrastructure({ queueBackend, observability, redis }, logger),
      }),
    { logger, process: realProcessSignalPort },
  );

  if (!owned.ok) {
    logger.error(`Worker failed to start: ${formatHostError(owned.error)}`);
    await observability.shutdown();
    await redis.disconnect();
    process.exit(1);
  }

  logger.info("Fugue worker is running", { tenant, socketPath });
};

const main = async () => {
  const logger = createJsonConsoleLogger();
  setFrameworkLogger(frameworkLoggerOver(logger));
  const envGuard = envFileGuardFailure();
  if (envGuard !== undefined) {
    logger.error(envGuard);
    process.exit(1);
  }
  const bootstrap = bootstrapOrExit(logger);
  const aclCredential = resolveAclCredentialOrExit(bootstrap.config, bootstrap.tenant, logger);
  const redis = await connectWorkerRedisOrExit(bootstrap.config, aclCredential, bootstrap.tenant, logger);

  try {
    await bootWorkerHost(bootstrap, redis, aclCredential, logger);
  } catch (e) {
    await disconnectRedisQuietly(redis.disconnect);
    throw e;
  }
};

// Run only as the entrypoint, never when a test imports `buildWorkerBootstrap`.
// `import.meta.main` does not typecheck under CJS output.
const invokedScript = process.argv[1] ?? "";
if (invokedScript.endsWith("worker-main.ts") || invokedScript.endsWith("worker-main.js")) {
  main().catch((e) => {
    console.error("Fatal error during worker startup:", e);
    process.exit(1);
  });
}

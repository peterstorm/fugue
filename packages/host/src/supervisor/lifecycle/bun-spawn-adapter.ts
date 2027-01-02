/**
 * Bun.spawn worker adapter implementing `SpawnPort` + `ProcManagePort` (AD-9).
 * The argv/env construction is the pure `buildWorkerSpawn`.
 *
 * Heap cap (AD-9): Bun honours `--max-old-space-size=<MB>` through `NODE_OPTIONS`,
 * so a runaway tenant OOMs its own worker rather than the host. `--smol` is not
 * used: it trades throughput globally and is not a hard ceiling.
 */

import { dirname } from "node:path";
import { ok, err, safeErrorMessage, probeErrorCode } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { parseTokenStoreKeysEnv } from "../../domain/config.js";
import type { HostError } from "../../domain/host-error.js";
import { internalInvariantViolated } from "../../domain/host-error.js";
import { deriveWorkerHmacKey } from "../../domain/tenant-header.js";
import type { TenantId } from "../../domain/tenant.js";
import { tenantTokenStoreKeyringShape } from "../../domain/token-digest.js";
import type { LogPort } from "../../ports.js";
import { stripRedisUrlCredentials, WORKER_REDIS_ACL_PASSWORD_ENV, WORKER_REDIS_ACL_USERNAME_ENV } from "../secrets/redis-acl.js";
import type { SpawnPort, ProcManagePort, WorkerSpawnSpec, WorkerHandle } from "./spawn-port.js";
import { cleanEnvRecord } from "./spawn-port.js";

interface WorkerSpawnPlan {
  readonly cmd: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

/**
 * The supervisor's own settings, never inherited by a worker (#229): the admin
 * token, the bootstrap rosters and team tokens, and the supervisor's tuning. A
 * worker that is taken over finds none of them in its environment.
 */
const SUPERVISOR_ONLY_ENV_KEYS = [
  "ADMIN_TOKEN",
  "TENANTS_BOOTSTRAP",
  "TENANTS_BOOTSTRAP_PATH",
  "TEAM_TOKENS_BOOTSTRAP",
  "TEAM_TOKENS_BOOTSTRAP_PATH",
  "SUPERVISOR_MAX_LIVE_WORKERS",
  "SUPERVISOR_REDIS_ACL_ENABLED",
  "SUPERVISOR_MAX_WORKER_RESTARTS",
  "SUPERVISOR_WORKER_RESTART_WINDOW_MS",
  "SUPERVISOR_GRACE_WINDOW_MS",
  "SUPERVISOR_GRACE_PURGE_INTERVAL_MS",
  "SUPERVISOR_AUDIT_STREAM_MAXLEN",
  // A Teams webhook reaches one channel: each worker gets its tenant's from its secrets file, never the supervisor's (#232).
  "TEAMS_WEBHOOK_URL",
  "TEAMS_WEBHOOK_TEAM",
  // CLI LLM subprocesses are single-tenant only and must never leak into a tenant worker's environment.
  "CLI_LLM_DEFAULT_BACKEND",
  "CLI_LLM_FALLBACK",
  "CLI_LLM_TIMEOUT_MS",
  "WORKER_IDLE_EVICT_MS",
  "WORKER_LIVENESS_SWEEP_MS",
] as const;

/** Set `key` to `value`, or remove it when there is no value to give. */
const setOrRemove = (env: Record<string, string>, key: string, value: string | undefined): void => {
  if (value === undefined) delete env[key];
  else env[key] = value;
};

/**
 * With a scoped ACL credential the worker needs only Redis's address: the
 * supervisor's credential is taken out of REDIS_URL, and a URL that cannot be
 * read is dropped rather than forwarded with it.
 */
const unbindSupervisorRedisCredential = (env: Record<string, string>): void => {
  const aclInjected = env[WORKER_REDIS_ACL_USERNAME_ENV] !== undefined || env[WORKER_REDIS_ACL_PASSWORD_ENV] !== undefined;
  const redisUrl = env.REDIS_URL;
  if (aclInjected && redisUrl !== undefined) setOrRemove(env, "REDIS_URL", stripRedisUrlCredentials(redisUrl));
};

/** The worker's keyring: the master keys derived for its tenant, or none when they cannot be read. */
const tenantKeyringEnv = (raw: string, tenant: TenantId): string | undefined => {
  const master = parseTokenStoreKeysEnv(raw);
  // unread-failure: the supervisor's own boot refused a malformed keyring already
  const shape = master.ok ? tenantTokenStoreKeyringShape(master.value, tenant) : undefined;
  return shape === undefined ? undefined : JSON.stringify(shape);
};

/**
 * The supervisor's keys, derived for one tenant: the key its worker verifies
 * the tenant header with, and its token-store keyring. Neither opens another
 * tenant's worker or token store.
 */
const scopeSupervisorKeys = (env: Record<string, string>, tenant: TenantId): void => {
  const hmacKey = env.FUGUE_SUPERVISOR_HMAC_KEY;
  if (hmacKey !== undefined) env.FUGUE_SUPERVISOR_HMAC_KEY = deriveWorkerHmacKey(hmacKey, tenant);
  const keyring = env.FUGUE_TOKEN_STORE_KEYS;
  if (keyring !== undefined) setOrRemove(env, "FUGUE_TOKEN_STORE_KEYS", tenantKeyringEnv(keyring, tenant));
};

/**
 * Precedence: inherited env < `extraEnv` < the mandatory per-worker bindings, so
 * neither a stale inherited TENANT_ID nor `extraEnv` can rebind the tenant.
 */
export const buildWorkerSpawn = (
  spec: WorkerSpawnSpec,
  inheritedEnv: Readonly<Record<string, string | undefined>>,
): WorkerSpawnPlan => {
  // The worker parses the same host config schema and consumes platform config
  // (REDIS_URL, issuer), but none of the supervisor's own secrets (#229): tenant
  // isolation rests on the Redis ACL key scope, the signed tenant header, and a
  // worker holding only keys derived for its tenant.
  const env: Record<string, string> = cleanEnvRecord(inheritedEnv);
  for (const key of SUPERVISOR_ONLY_ENV_KEYS) delete env[key];
  // An ACL credential belongs to one tenant and is injected per spawn; never inherit another's.
  delete env[WORKER_REDIS_ACL_USERNAME_ENV];
  delete env[WORKER_REDIS_ACL_PASSWORD_ENV];

  if (spec.extraEnv) {
    for (const [k, v] of Object.entries(spec.extraEnv)) env[k] = v;
  }
  unbindSupervisorRedisCredential(env);
  scopeSupervisorKeys(env, spec.tenant);
  env.TENANT_ID = spec.tenant;
  env.FUGUE_SECRETS_REF = spec.secretsRef; // REFERENCE only — never resolved here.
  // C7: guarantees `workerSocketPath(WORKER_UDS_DIR, tenant) === spec.udsPath`, so
  // the worker binds the socket the supervisor targets.
  env.WORKER_UDS_DIR = dirname(spec.udsPath);

  // Append, not replace, so platform-wide NODE_OPTIONS survive.
  if (spec.heapCapMb !== undefined) {
    const flag = `--max-old-space-size=${spec.heapCapMb}`;
    const existing = env.NODE_OPTIONS;
    env.NODE_OPTIONS = existing && existing.length > 0 ? `${existing} ${flag}` : flag;
  }

  return {
    // A worker's cwd must not silently add a caller's .env: it got its env from the supervisor.
    cmd: ["bun", "--no-env-file", "run", spec.workerEntry],
    env,
  };
};

export const createBunSpawnAdapter = (
  inheritedEnv: Readonly<Record<string, string | undefined>> = process.env,
  logger?: LogPort,
): SpawnPort & ProcManagePort => ({
  spawn: async (spec: WorkerSpawnSpec): Promise<Result<WorkerHandle, HostError>> => {
    try {
      const plan = buildWorkerSpawn(spec, inheritedEnv);
      const proc = Bun.spawn([...plan.cmd], {
        env: plan.env,
        stdout: "inherit",
        stderr: "inherit",
        // No custom process group: workers re-parent to thin-init on a supervisor
        // restart (AD-2).
      });
      if (typeof proc.pid !== "number") {
        return err(internalInvariantViolated("Bun.spawn returned no pid for worker", { tenant: spec.tenant }));
      }
      return ok({
        pid: proc.pid,
        exited: proc.exited,
      });
    } catch (e) {
      // The lifecycle manager maps this to worker-unavailable(tenant) (AD-8).
      return err(internalInvariantViolated("worker spawn failed", {
        tenant: spec.tenant,
        error: e instanceof Error ? e.message : String(e),
      }));
    }
  },

  signal: async (pid: number, sig: "SIGTERM" | "SIGKILL"): Promise<Result<void, HostError>> => {
    try {
      process.kill(pid, sig);
      return ok(undefined);
    } catch (e) {
      // ESRCH: already exited, the desired end state.
      if (e instanceof Error && "code" in e && (e as { code?: string }).code === "ESRCH") {
        return ok(undefined);
      }
      return err(internalInvariantViolated("failed to signal worker process", {
        pid,
        sig,
        error: e instanceof Error ? e.message : String(e),
      }));
    }
  },

  isAlive: async (pid: number): Promise<boolean> => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      // Total probe: a throw here would read as neither alive nor dead.
      const probe = probeErrorCode(e);
      const code = probe.kind === "code" ? probe.code : undefined;
      // EPERM: the process exists but we cannot signal it (uid mismatch): alive.
      if (code === "EPERM") {
        logger?.warn("[bun-spawn] isAlive got EPERM — process exists but cannot be signalled (uid mismatch?)", { pid });
        return true;
      }
      // Anything but ESRCH is also reported dead (fail-closed), with a trail: a
      // silent misclassification gets a live worker SIGKILLed and respawned
      // against a socket it still holds.
      if (code !== "ESRCH") {
        logger?.warn(
          "[bun-spawn] isAlive got an unexpected signal-probe failure — treating the process as dead",
          { pid, code: code ?? "<unprobeable>", error: safeErrorMessage(e) },
        );
      }
      return false;
    }
  },
});

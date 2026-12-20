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
import type { HostError } from "../../domain/host-error.js";
import { internalInvariantViolated } from "../../domain/host-error.js";
import type { LogPort } from "../../ports.js";
import type { SpawnPort, ProcManagePort, WorkerSpawnSpec, WorkerHandle } from "./spawn-port.js";
import { cleanEnvRecord } from "./spawn-port.js";

interface WorkerSpawnPlan {
  readonly cmd: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

/**
 * Precedence: inherited env < `extraEnv` < the mandatory per-worker bindings, so
 * neither a stale inherited TENANT_ID nor `extraEnv` can rebind the tenant.
 */
export const buildWorkerSpawn = (
  spec: WorkerSpawnSpec,
  inheritedEnv: Readonly<Record<string, string | undefined>>,
): WorkerSpawnPlan => {
  // Whole-env inheritance is deliberate (A1): the worker parses the same host
  // config schema and consumes platform config (REDIS_URL, ADMIN_TOKEN, issuer).
  // Supervisor and workers share a trust domain (AD-2/AD-9); tenant isolation rests
  // on the Redis ACL key scope and the signed tenant header.
  const env: Record<string, string> = cleanEnvRecord(inheritedEnv);

  if (spec.extraEnv) {
    for (const [k, v] of Object.entries(spec.extraEnv)) env[k] = v;
  }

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
    cmd: ["bun", "run", spec.workerEntry],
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

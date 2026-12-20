/**
 * Grace-window retention and auto-purge of a deregistered tenant's footprint
 * (multi-tenant spec FR-030, SC-010). Deregistration revokes immediately
 * (FR-029) but retains the footprint (fs mount, secrets, keys) for a configurable
 * window. The predicates here take `now` as a parameter; the purge sequences
 * injected, idempotent ports.
 *
 * Fenced: the registry reserves the exact tombstone with a purge lease and
 * refuses revival while it is held. Partial failure retains the tombstone for the
 * next sweep; hard deletion happens only after every footprint step succeeds.
 */

import type { Result } from "@fuguejs/framework";
import type { HostError } from "../../domain/host-error.js";
import type { LogPort } from "../../ports.js";
import type { TenantId } from "../../domain/tenant.js";
import type { DeregisteredTenantConfig, TenantRegistry } from "../registry/tenant-registry.js";
import type {
  BeginPurgeOutcome,
  HardDeleteOutcome,
  TenantPurgeLease,
} from "../registry/redis-registry-adapter.js";

/** A non-positive window makes purge due immediately. */
export const isGraceWindowElapsed = (
  deregisteredAt: number,
  graceWindowMs: number,
  now: number,
): boolean => now >= deregisteredAt + graceWindowMs;


export const selectPurgeable = (
  registry: TenantRegistry,
  graceWindowMs: number,
  now: number,
): readonly DeregisteredTenantConfig[] =>
  Array.from(registry.entries.values()).filter(
    (c): c is DeregisteredTenantConfig =>
      c.status === "deregistered" && isGraceWindowElapsed(c.deregisteredAt, graceWindowMs, now),
  );

/** Deletes `fugue:<tenant>:*` over the admin connection; returns the count deleted. */
interface TenantKeyspacePurgePort {
  readonly purgeKeyspace: (tenant: TenantId) => Promise<Result<number, HostError>>;
}

interface TenantFsPurgePort {
  readonly removeMount: (fsRoot: string) => Promise<Result<void, HostError>>;
}

interface TenantAclRevokePort {
  readonly revokeAcl: (tenant: TenantId) => Promise<Result<void, HostError>>;
}

interface WorkerRegistryRemovePort {
  readonly remove: (tenant: TenantId) => Promise<Result<void, HostError>>;
}

/** Registry mutations for the tenant are fenced from `beginPurge` until release. */
interface RegistryPurgePort {
  readonly beginPurge: (tombstone: DeregisteredTenantConfig) => Promise<Result<BeginPurgeOutcome, HostError>>;
  readonly hardDelete: (lease: TenantPurgeLease) => Promise<Result<HardDeleteOutcome, HostError>>;
  readonly releasePurge: (lease: TenantPurgeLease) => Promise<void>;
}

export interface GracePurgeDeps {
  readonly acl: TenantAclRevokePort;
  readonly workerRegistry: WorkerRegistryRemovePort;
  readonly keyspace: TenantKeyspacePurgePort;
  readonly fs: TenantFsPurgePort;
  readonly registry: RegistryPurgePort;
}

/** In execution order. */
type PurgeStep =
  | "registry-purge-fence"
  | "acl-revoke"
  | "worker-registry-remove"
  | "keyspace-purge"
  | "fs-remove"
  | "registry-hard-delete";

/**
 * `completed` with non-empty `failedSteps`: retry next tick (steps are
 * idempotent). `superseded`: the tenant was revived or re-deregistered mid-purge;
 * neither success nor failure, and never retried, since that would attack a live
 * tenant. `abortedAt` names the step that was about to run.
 */
export type PurgeOutcome =
  | {
      readonly kind: "completed";
      readonly tenant: TenantId;
      readonly keysDeleted: number;
      readonly failedSteps: readonly PurgeStep[];
    }
  | {
      readonly kind: "superseded";
      readonly tenant: TenantId;
      readonly keysDeleted: number;
      readonly abortedAt: PurgeStep;
    };

/**
 * Order: the ACL user is revoked first, so a rogue worker loses access before its
 * keys go; the tombstone is hard-deleted last, so the tenant disappears only once
 * its footprint is gone. Footprint failures are collected, not short-circuited,
 * so one Redis blip does not leave the other steps undone. The caller has
 * already checked the window.
 */
export const purgeTenantFootprint = async (
  deps: GracePurgeDeps,
  cfg: DeregisteredTenantConfig,
): Promise<PurgeOutcome> => {
  const tenant = cfg.id;
  const failedSteps: PurgeStep[] = [];
  let keysDeleted = 0;
  const abandon = (abortedAt: PurgeStep): PurgeOutcome => ({
    kind: "superseded", tenant, keysDeleted, abortedAt,
  });

  // Fence before any destructive I/O, so there is no check-to-action window.
  const acquired = await deps.registry.beginPurge(cfg);
  if (!acquired.ok) {
    return {
      kind: "completed",
      tenant,
      keysDeleted,
      failedSteps: ["registry-purge-fence"],
    };
  }
  if (acquired.value.kind === "superseded") return abandon("registry-purge-fence");
  const lease = acquired.value.lease;

  try {
    const aclR = await deps.acl.revokeAcl(tenant);
    if (!aclR.ok) failedSteps.push("acl-revoke");

    const wrR = await deps.workerRegistry.remove(tenant);
    if (!wrR.ok) failedSteps.push("worker-registry-remove");

    const ksR = await deps.keyspace.purgeKeyspace(tenant);
    if (!ksR.ok) failedSteps.push("keyspace-purge");
    else keysDeleted = ksR.value;

    const fsR = await deps.fs.removeMount(cfg.fsRoot);
    if (!fsR.ok) failedSteps.push("fs-remove");

    // A partial footprint keeps its tombstone so the next sweep can retry.
    if (failedSteps.length > 0) {
      return { kind: "completed", tenant, keysDeleted, failedSteps };
    }

    const regR = await deps.registry.hardDelete(lease);
    if (!regR.ok) {
      return {
        kind: "completed",
        tenant,
        keysDeleted,
        failedSteps: ["registry-hard-delete"],
      };
    }
    if (regR.value === "superseded") return abandon("registry-hard-delete");
    return { kind: "completed", tenant, keysDeleted, failedSteps };
  } finally {
    await deps.registry.releasePurge(lease);
  }
};

/** A `superseded` purge is not a success: nothing was reclaimed. */
export const purgeSucceeded = (outcome: PurgeOutcome): boolean =>
  outcome.kind === "completed" && outcome.failedSteps.length === 0;

const warnWithoutThrowing = (
  logger: LogPort | undefined,
  message: string,
  data: Record<string, unknown>,
): void => {
  try {
    logger?.warn(message, data);
  } catch {
    // A warning transport cannot starve later due tenants in the same sweep.
  }
};

/** One stuck tenant never blocks purging the rest. The binary owns the timer. */
export const runGracePurgeSweep = async (
  deps: GracePurgeDeps,
  registry: TenantRegistry,
  graceWindowMs: number,
  now: number,
  logger?: LogPort,
): Promise<readonly PurgeOutcome[]> => {
  const due = selectPurgeable(registry, graceWindowMs, now);
  const outcomes: PurgeOutcome[] = [];
  for (const cfg of due) {
    const outcome = await purgeTenantFootprint(deps, cfg);
    outcomes.push(outcome);
    if (outcome.kind === "superseded") {
      // Logged distinctly so a revival racing a sweep does not read as a stuck purge.
      warnWithoutThrowing(logger, "[grace-purge] tenant revived mid-purge — abandoning purge", {
        tenant: outcome.tenant,
        abortedAt: outcome.abortedAt,
        keysDeleted: outcome.keysDeleted,
      });
    } else if (outcome.failedSteps.length > 0) {
      warnWithoutThrowing(logger, "[grace-purge] tenant footprint purge partially failed — will retry next sweep", {
        tenant: outcome.tenant,
        failedSteps: outcome.failedSteps,
        keysDeleted: outcome.keysDeleted,
      });
    }
  }
  return outcomes;
};

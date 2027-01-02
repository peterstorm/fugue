/**
 * Supervisor routing: the pure core that decides where an authenticated,
 * tenant-resolved request goes (multi-tenant spec FR-004, US3). No I/O; every
 * input is passed in and the output is a total, fail-closed `RouteDecision`.
 *
 * Security (multi-tenant spec FR-004, FR-008, FR-040/041): a `route` always
 * targets the resolved tenant's own socket, derived from the branded,
 * `:`/glob-free `TenantId`; there is no path to another tenant's socket and no
 * shared cross-tenant state. Every refusal is a non-leaking host error.
 */

import { match } from "ts-pattern";
import type { Tenant } from "../domain/tenant.js";
import type { HostError } from "../domain/host-error.js";
import { workerUnavailable, tenantOverQuota } from "../domain/host-error.js";
import { workerSocketPath } from "../domain/config.js";
import { TEAMS_MESSAGES_PATH } from "../hitl/adapters/bot/ports.js";

/**
 * The resolved tenant's worker, as the supervisor sees it. `unavailable`
 * (crashed, draining, could not be ensured) fails closed to 503 for this tenant
 * only (multi-tenant spec FR-041, AD-8).
 */
export type WorkerPresence =
  | { readonly kind: "live"; readonly socketPath: string }
  | { readonly kind: "unavailable" };

/**
 * The new-run admission gate's outcome for this tenant (registry
 * `resolveForNewRun` + per-tenant ceiling).
 *
 *   - `unknown`: unknown/deregistered tenant or degraded Redis (multi-tenant spec
 *     FR-022), rendered as a non-leaking `tenant-unknown` 404.
 *   - `unavailable`: reserved for a worker-scoped fault after admission passed.
 *     Invariant (multi-tenant spec FR-040): a degraded registry must map to
 *     `unknown`, never here; a 503 would confirm the tenant exists and let a
 *     caller probe other tenants during an outage.
 */
export type AdmissionDecision =
  | { readonly kind: "admitted" }
  | { readonly kind: "unknown" }
  | { readonly kind: "over-quota"; readonly retryAfterSeconds: number }
  | { readonly kind: "unavailable" };

/**
 * Whether a request can start a new run and must pass the fail-closed admission
 * gate (registry `resolveForNewRun` + the per-tenant ceiling). Reads, approvals,
 * delegation re-authorization, Teams callbacks and admin routes never consume a
 * run slot and keep working on the cached registry view while Redis is degraded
 * (multi-tenant spec FR-022/FR-023). Every other POST — including `/dags/:id/run`
 * and custom DAG routes — is treated as run-starting so a new route cannot
 * bypass admission by accident.
 */
export const isRunStartingRequest = (request: Pick<Request, "method" | "url">): boolean => {
  if (request.method !== "POST") return false;
  const pathname = new URL(request.url).pathname;
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  if (normalized === TEAMS_MESSAGES_PATH) return false;
  if (/^\/runs\/[^/]+\/(?:approve|delegation)$/.test(normalized)) return false;
  if (normalized === "/admin" || normalized.startsWith("/admin/")) return false;
  return true;
};

/**
 * The run id a `/runs/:runId…` request targets, decoded; `undefined` for every
 * other path or a malformed escape. A signed-in user's tenant is the run's
 * owner when the supervisor can look it up, so the target disambiguates a user
 * whose `teams` claim spans several tenants.
 */
export const runIdInPath = (pathname: string): string | undefined => {
  const segments = pathname.split("/");
  if (segments[1] !== "runs") return undefined;
  const raw = segments[2];
  if (raw === undefined || raw.length === 0) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch { // unread-failure: a malformed path escape names no run to route to
    return undefined;
  }
};

/** There is deliberately no fallback arm: a request that cannot reach its own tenant's worker is refused, never re-homed. */
export type RouteDecision =
  | { readonly kind: "route"; readonly tenant: Tenant; readonly socketPath: string }
  | { readonly kind: "refuse"; readonly error: HostError };

/** Admission is decided first, then worker presence (multi-tenant spec FR-004, FR-008). */
export const routeRequest = (
  tenant: Tenant,
  admission: AdmissionDecision,
  presence: WorkerPresence,
): RouteDecision =>
  match(admission)
    .with({ kind: "unknown" }, (): RouteDecision => ({
      kind: "refuse",
      // Carries no id, so no other tenant is probeable.
      error: { kind: "tenant-unknown" },
    }))
    .with({ kind: "over-quota" }, (a): RouteDecision => ({
      kind: "refuse",
      error: tenantOverQuota(tenant.id, a.retryAfterSeconds),
    }))
    .with({ kind: "unavailable" }, (): RouteDecision => ({
      kind: "refuse",
      // Reserved arm: see `AdmissionDecision`.
      error: workerUnavailable(tenant.id),
    }))
    .with({ kind: "admitted" }, (): RouteDecision =>
      match(presence)
        .with({ kind: "live" }, (p): RouteDecision => ({
          kind: "route",
          tenant,
          socketPath: p.socketPath,
        }))
        .with({ kind: "unavailable" }, (): RouteDecision => ({
          kind: "refuse",
          error: workerUnavailable(tenant.id),
        }))
        .exhaustive(),
    )
    .exhaustive();

/**
 * The owning-worker socket for a resolved tenant (multi-tenant spec FR-004). Takes
 * the branded `Tenant` so the path cannot escape `udsDir` or derive from caller input.
 */
export const workerSocketForTenant = (udsDir: string, tenant: Tenant): string =>
  workerSocketPath(udsDir, tenant.id);

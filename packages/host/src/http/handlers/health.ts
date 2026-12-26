/** Kubernetes probes: GET /health (liveness) and GET /readiness. */

import type { Context } from "hono";
import type { HostEnv } from "../env.js";
import { healthResponse, readinessResponse } from "../response.js";
import { canServeRequests, getRegistry } from "../../domain/host-state.js";

/**
 * Always 200 while the process is up; "degraded" lets monitoring alert without a
 * restart. A refused audit write (ADR-0129) degrades until the process restarts:
 * a record stays missing however well the log works afterwards.
 */
export const createHealthHandler = (failedAuditWrites: () => number) => (c: Context<HostEnv>): Response => {
  const failed = failedAuditWrites();
  return healthResponse(c, c.get("hostState").phase === "degraded" || failed > 0 ? "degraded" : "ok", failed);
};

export const readinessHandler = (c: Context<HostEnv>): Response => {
  const hostState = c.get("hostState");
  const registry = canServeRequests(hostState) ? getRegistry(hostState) : undefined;
  return registry
    ? readinessResponse(c, true, registry.dags.size, hostState.phase)
    : readinessResponse(c, false, 0, hostState.phase);
};

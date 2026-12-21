/**
 * FR-023: GET /dags lists the registered DAGs the caller can access, unhealthy
 * ones flagged. Team-filtered like run and manifest: unfiltered, a team token
 * could enumerate every other team's DAG topology at once.
 */

import { requireAuthIdentity } from "./dag-access.js";
import type { Context } from "hono";
import type { HostEnv } from "../env.js";
import { dagListResponse, hostUnavailableResponse } from "../response.js";
import type { DagListItem } from "../response.js";
import { getRegistry } from "../../domain/host-state.js";
import { canAccessDag } from "../../domain/auth.js";

export const listDagsHandler = (c: Context<HostEnv>): Response => {
  const hostState = c.get("hostState");

  const unavailable = hostUnavailableResponse(c, hostState);
  if (unavailable) return unavailable;

  const authed = requireAuthIdentity(c);
  if (!authed.ok) return authed.response;
  const { identity } = authed;

  const registry = getRegistry(hostState);
  if (!registry) {
    return dagListResponse(c, []);
  }

  const dags: DagListItem[] = [];
  for (const [, reg] of registry.dags) {
    if (!canAccessDag(identity, reg.team)) continue;
    dags.push({
      id: reg.id,
      route: reg.route,
      description: reg.meta.description,
      version: reg.meta.version,
      healthy: reg.status.kind === "healthy",
      team: reg.team,
      ...(reg.meta.owner !== undefined ? { owner: reg.meta.owner } : {}),
    });
  }

  return dagListResponse(c, dags);
};

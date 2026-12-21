/**
 * Admin capability-health diagnostics.
 *
 * Not a probe: every `healthCheck()` does real I/O, which on the liveness path
 * would get a slow-but-working pod restarted, and on readiness would fan out
 * dependency round-trips on every poll. So it runs on demand, under `/admin/*`,
 * because the report exposes infrastructure topology and failure reasons.
 */

import type { Context } from "hono";
import type { CapabilityHandle } from "@fuguejs/framework";
import type { HostEnv } from "../../env.js";
import { checkHealth } from "../../../domain/capability-manager.js";

export interface CapabilityHealthHandlerDeps {
  /** Read at request time: the host assigns the handles during boot, after the router is built. */
  readonly getHandles: () => readonly CapabilityHandle[];
}

/** `GET /admin/capabilities/health`: always 200; `overall` carries the verdict. */
export const createCapabilityHealthHandler =
  (deps: CapabilityHealthHandlerDeps) =>
  async (c: Context<HostEnv>): Promise<Response> => {
    const report = await checkHealth(deps.getHandles());
    return c.json(report, 200);
  };

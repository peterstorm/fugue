/**
 * The run-authority owner the HITL service suites share when no run is
 * brokered: establishForRecord binds the admitted plan with the real
 * bindAdmission and persists the bound authority, as the lifecycle does for a
 * decided plan, and maps a failed persist to `persist-failed`. A pending
 * (delegated) plan is a broken fixture here: reauthorize-run.test.ts wires the
 * real lifecycle for those. No run is re-authorized, every ending releases,
 * and a parked run's view names an unconfigured delegation leg.
 *
 * One fake, so the "persist the bound plan as the lifecycle does" contract is
 * stated once. Build the admission it binds with admittedOf
 * (domain/__tests__/fixtures/admitted-run.ts), whose default plan is the
 * unbrokered authority.
 */

import { err } from "@fuguejs/framework";
import { bindAdmission } from "../../../domain/run-authority.js";
import type { createHitlRunService } from "../../service.js";

/** The run-authority owner the HITL service is built over. */
export type HitlRunAuthority = Parameters<typeof createHitlRunService>[0]["runAuthority"];

const neverReauthorized = async (): Promise<never> => {
  throw new Error("no run here is re-authorized (reauthorize-run.test.ts drives re-authorization)");
};

export const BINDING_RUN_AUTHORITY: HitlRunAuthority = {
  lifecycle: {
    async establishForRecord(run, _window, persist) {
      const binding = bindAdmission(run);
      if (binding.kind !== "bound") throw new Error("the binding run-authority owner admits decided plans only");
      const persisted = await persist(binding.bound);
      return persisted.ok ? persisted : err({ kind: "persist-failed", error: persisted.error });
    },
    endRun: async () => ({ kind: "released" }),
    reauthorize: neverReauthorized,
  },
  verifyReauthorization: neverReauthorized,
  delegatedAudience: () => ({ kind: "delegation-unconfigured" }),
};

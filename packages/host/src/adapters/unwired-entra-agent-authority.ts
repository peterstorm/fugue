/**
 * The unwired EntraAgentAuthority: selected by the wiring together with the
 * unwired realm assertion mint when either mint leg (Keycloak or Entra) is dark
 * (AD-11). Every grant fails closed as `unconfigured{why: "absent"}` naming the
 * keys the dark legs miss, a fault in each grant's own subset
 * (AppAcquisitionFault and DelegatedGrantFault alike), so a delegated grant is
 * never answered with app authority (FR-010).
 *
 * It holds no transport, so a dark leg makes zero Entra egress by construction,
 * not by a check.
 */

import { err } from "@fuguejs/framework";
import type { EntraAgentAuthority, IdentityLegKey } from "../domain/capability-authority-contract.js";
import type { NonEmptyArray } from "../domain/run-authority-contract.js";

/** Build the unwired authority over the dark legs' missing keys (the wiring passes the dark-leg decision's `missing`). */
export const createUnwiredEntraAgentAuthority = (missing: NonEmptyArray<IdentityLegKey>): EntraAgentAuthority => {
  const absent = err({ kind: "unconfigured", why: "absent", keys: missing } as const);
  return {
    acquireApp: async () => absent,
    establishDelegation: async () => absent,
    redeemDelegation: async () => absent,
  };
};

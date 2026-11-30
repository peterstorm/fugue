/**
 * The unwired RealmAssertionMint: selected by the wiring when either mint leg
 * (Keycloak or Entra) is dark (AD-11). Every mint fails closed as
 * `unconfigured{why: "absent"}` naming the keys the dark legs miss, so the
 * capability authority surfaces `authority-unavailable{authority-unconfigured}`
 * with the keys an operator must set.
 *
 * It holds no transport, so a dark leg makes zero realm and Entra egress by
 * construction, not by a check.
 */

import { err } from "@fuguejs/framework";
import type { AppAcquisitionFault } from "../domain/capability-authority-contract.js";
import type { RealmAssertionMint } from "../domain/port/realm-assertion-mint.js";

/** The configuration keys an absent-configuration fault names: one or more identity-leg keys. */
type MissingKeys = Extract<AppAcquisitionFault, { readonly why: "absent" }>["keys"];

/** Build the unwired mint over the dark legs' missing keys (the wiring passes the dark-leg decision's `missing`). */
export const createUnwiredRealmAssertionMint = (missing: MissingKeys): RealmAssertionMint => ({
  mintFederationAssertion: async () => err({ kind: "unconfigured", why: "absent", keys: missing }),
});

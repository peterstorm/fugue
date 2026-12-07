/**
 * The one test-side builder of a realm user's AuthIdentity: the initiator's
 * realm subject and Entra principal, the client it authenticated through and
 * the teams whose DAGs it may run, as the realm JWT middleware builds one.
 *
 * It lives here, inside the host's type-checked project, rather than under
 * `src/__tests__/fixtures/` (which the project excludes), so the HITL suites
 * and the route and matrix suites under `src/__tests__/` build a user the
 * same way.
 */

import type { AuthIdentity, Team } from "../../auth.js";
import type { Initiator } from "../../run-authority-contract.js";

/** A realm user's authenticated identity. */
export type UserIdentity = Extract<AuthIdentity, { readonly kind: "user" }>;

/** `initiator` authenticated through `azp`, allowed to run the DAGs of the teams `canRunDag` admits (every team by default). */
export const userIdentityOf = (
  initiator: Initiator,
  options: { readonly azp?: string; readonly canRunDag?: (dagTeam: Team) => boolean } = {},
): UserIdentity => ({
  kind: "user",
  sub: initiator.realmSub,
  azp: options.azp ?? "fixture-frontend",
  entra: initiator.entra,
  canRunDag: options.canRunDag ?? (() => true),
});

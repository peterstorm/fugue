/**
 * The mint path, and its dark form: the realm assertion mint, the agent's
 * Entra authority and the resolver of its Entra identity, which the wiring
 * selects together from one mintLegsOf decision (AD-11).
 *
 * createUnwiredMintPath is the `dark` decision's one builder (either mint
 * leg, Keycloak or Entra, unset): all three answer every call with the same
 * `unconfigured{why: "absent"}` naming the keys the dark legs miss, a fault in
 * each operation's own subset (AppAcquisitionFault and DelegatedGrantFault
 * alike). The capability authority surfaces it as
 * `authority-unavailable{authority-unconfigured}` with the keys an operator
 * must set, and a delegated grant is never answered with app authority
 * (FR-010). Built from one value, the three cannot disagree about the keys.
 *
 * Nothing here holds a transport, so a dark leg makes zero realm and Entra
 * egress by construction, not by a check.
 */

import { err } from "@fuguejs/framework";
import type {
  AppAcquisitionFault,
  EntraAgentAuthority,
  EntraIdentityResolver,
  IdentityLegKey,
  RealmAssertionMint,
} from "../domain/capability-authority-contract.js";
import type { NonEmptyArray } from "../domain/run-authority-contract.js";

/** What one mintLegsOf decision selects: the realm mint, the Entra authority and the identity resolver, together. */
export type MintPath = {
  readonly mint: RealmAssertionMint;
  readonly entra: EntraAgentAuthority;
  readonly identityOf: EntraIdentityResolver;
};

/**
 * An unset identity-leg configuration: the one `unconfigured{why: "absent"}`
 * fault, the same variant in every acquisition fault subset (app, delegated,
 * establishment), so each caller's own fault type takes it unchanged.
 */
export type Absent = Extract<AppAcquisitionFault, { readonly kind: "unconfigured"; readonly why: "absent" }>;

/** The one builder of the absent fault, naming the keys an operator must set. */
export const absentOf = (keys: NonEmptyArray<IdentityLegKey>): Absent => ({ kind: "unconfigured", why: "absent", keys });

/** The dark mint path over the dark legs' missing keys (the wiring passes the dark decision's `missing`). */
export const createUnwiredMintPath = (missing: NonEmptyArray<IdentityLegKey>): MintPath => {
  const absent = err(absentOf(missing));
  return {
    mint: { mintFederationAssertion: async () => absent },
    entra: {
      acquireApp: async () => absent,
      establishDelegation: async () => absent,
      redeemDelegation: async () => absent,
    },
    identityOf: () => absent,
  };
};

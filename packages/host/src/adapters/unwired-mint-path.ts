/**
 * The mint path (realm mint, Entra authority, identity resolver), selected together
 * from one mintLegsOf decision (AD-11), and its dark form.
 *
 * createUnwiredMintPath builds the `dark` decision (either mint leg unset): all three
 * answer every call with one `unconfigured{why: "absent"}` naming the missing keys,
 * which the capability authority surfaces as `authority-unavailable`; a delegated
 * grant is never answered with app authority (FR-010). Nothing here holds a
 * transport, so a dark leg makes zero egress by construction.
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

export type MintPath = {
  readonly mint: RealmAssertionMint;
  readonly entra: EntraAgentAuthority;
  readonly identityOf: EntraIdentityResolver;
};

/** The same variant in every acquisition fault subset, so each caller's fault type takes it unchanged. */
export type Absent = Extract<AppAcquisitionFault, { readonly kind: "unconfigured"; readonly why: "absent" }>;

export const absentOf = (keys: NonEmptyArray<IdentityLegKey>): Absent => ({ kind: "unconfigured", why: "absent", keys });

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

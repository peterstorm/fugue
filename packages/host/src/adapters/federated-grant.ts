/**
 * The federated grant (AD-4, FR-010): the one ordering rule of every Entra
 * grant an agent identity asks for. The realm mints the agent's assertion for
 * exactly the capability being granted, the realm deciding per capability as
 * the policy decision point; only then is the Entra grant asked for, at that
 * capability's audience, presenting that assertion. A refused assertion ends
 * the grant with zero Entra egress, and the caller's signal bounds both hops.
 *
 * Each caller supplies only its Entra grant, over the identity it already
 * holds: the app path's acquireApp (capability-authority.ts),
 * establishment's on-behalf-of (delegation-establishment.ts) and the custody
 * cell's refresh redeem (run-custody-cell.ts).
 */

import type { Result } from "@fuguejs/framework";
import type { AgentClientId } from "../domain/auth.js";
import type { AppAcquisitionFault, FederatedAssertion, GatedCapability, ResourceAudience } from "../domain/capability-authority-contract.js";
import type { RealmAssertionMint } from "../domain/port/realm-assertion-mint.js";

/**
 * The signal of an acquisition no caller may abort. No caller holds one: the
 * capability authority's acquisitions (app and delegated alike) are single
 * flights shared by every caller that joins them, and an establishment is
 * bounded as a whole by the lifecycle's bracket. Each transport keeps its own
 * deadline (NFR-021: one call, no retry).
 */
export const NEVER_ABORTED: AbortSignal = new AbortController().signal;

/** The Entra grant a caller asks for once the realm has minted the assertion: at the gated audience, under the same signal. */
export type EntraGrant<T, F> = (assertion: FederatedAssertion, audience: ResourceAudience, signal: AbortSignal) => Promise<Result<T, F>>;

/** The realm assertion for exactly `gated`'s capability, then `grant` at its audience; a mint fault is the answer, with zero Entra egress. */
export const federatedGrant = async <T, F>(
  mint: RealmAssertionMint,
  agent: AgentClientId,
  gated: GatedCapability,
  signal: AbortSignal,
  grant: EntraGrant<T, F>,
): Promise<Result<T, F | AppAcquisitionFault>> => {
  const assertion = await mint.mintFederationAssertion(agent, gated.capability, signal);
  if (!assertion.ok) return assertion;
  return grant(assertion.value, gated.audience, signal);
};

/**
 * The federated grant (AD-4, FR-010): the realm mints the agent's assertion for
 * exactly the capability being granted (the realm decides per capability), and
 * only then is the Entra grant asked for at that capability's audience. A refused
 * assertion ends the grant with zero Entra egress; the caller's signal bounds both hops.
 */

import type { Result } from "@fuguejs/framework";
import type { AgentClientId } from "../domain/auth.js";
import type { AppAcquisitionFault, FederatedAssertion, GatedCapability, ResourceAudience } from "../domain/capability-authority-contract.js";
import type { RealmAssertionMint } from "../domain/port/realm-assertion-mint.js";

/**
 * For acquisitions no caller may abort: they are single flights shared by every
 * joiner, or bounded by the lifecycle's bracket. Each transport keeps its own
 * deadline (NFR-021).
 */
export const NEVER_ABORTED: AbortSignal = new AbortController().signal;

type EntraGrant<T, F> = (assertion: FederatedAssertion, audience: ResourceAudience, signal: AbortSignal) => Promise<Result<T, F>>;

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

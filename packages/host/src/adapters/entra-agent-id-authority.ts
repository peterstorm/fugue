/**
 * The Entra Agent ID model's EntraAgentAuthority (AD-3, AS-011): one blueprint
 * per host deployment, one agent identity per agent client.
 *
 * Every grant is two requests to the tenant's token endpoint, in order:
 *
 *   1. the blueprint exchange: client_credentials as the deployment's
 *      blueprint, presenting the agent's realm assertion for the agent identity
 *      (`fmi_path`) at the token-exchange scope, yielding T1;
 *   2. the grant itself as the agent identity, authenticating with T1:
 *      client_credentials to `<resource>/.default` (acquireApp), on-behalf-of
 *      the user with offline_access (establishDelegation) or the refresh
 *      (redeemDelegation).
 *
 * A failed blueprint exchange ends the grant with its fault, so neither the
 * user's token nor the refresh credential leaves unless T1 was issued. T1 is
 * per grant, never kept: it is bound to the one realm assertion it was
 * exchanged for. No request presents a client secret or a certificate (FR-012);
 * the bodies and every fault are entra-token-endpoint.ts's.
 *
 * The deployment's tenant and blueprint come from the agent-id directory this
 * adapter is built over, so the adapter is total over its own model; the
 * identity ref names only the agent identity the credential is issued to.
 */

import type { Result } from "@fuguejs/framework";
import type {
  AppAcquisitionFault,
  EntraAgentAuthority,
  EntraIdentityRef,
  FederatedAssertion,
} from "../domain/capability-authority-contract.js";
import type { EntraDirectory } from "../domain/run-authority-contract.js";
import {
  requestClientCredentials,
  requestOnBehalfOf,
  requestRefresh,
  type EntraClient,
  type EntraTokenEndpoint,
} from "./entra-token-endpoint.js";

export type AgentIdAuthorityDeps = {
  readonly directory: Extract<EntraDirectory, { readonly model: "agent-id" }>;
  readonly endpoint: EntraTokenEndpoint;
};

export const createAgentIdAuthority = ({ directory, endpoint }: AgentIdAuthorityDeps): EntraAgentAuthority => {
  /**
   * Step 1, the blueprint exchanging the realm assertion for the agent
   * identity's T1, then step 2, `grant` as the agent identity authenticating
   * with T1. A failed exchange is the grant's answer: step 2 is never sent.
   */
  const asAgentIdentity = async <T, E>(
    identity: EntraIdentityRef,
    assertion: FederatedAssertion,
    signal: AbortSignal,
    grant: (client: EntraClient) => Promise<Result<T, E>>,
  ): Promise<Result<T, E | AppAcquisitionFault>> => {
    const t1 = await requestClientCredentials(
      endpoint,
      {
        kind: "blueprint-exchange",
        tenant: directory.tenant,
        blueprint: directory.blueprint,
        agentIdentity: identity.identity,
        assertion,
      },
      signal,
    );
    return t1.ok ? grant({ tenant: directory.tenant, clientId: identity.identity, assertion: { kind: "t1", t1: t1.value } }) : t1;
  };

  return {
    acquireApp: (identity, assertion, resource, signal) =>
      asAgentIdentity(identity, assertion, signal, (client) =>
        requestClientCredentials(endpoint, { kind: "resource", client, resource }, signal),
      ),
    establishDelegation: (identity, assertion, user, resource, signal) =>
      asAgentIdentity(identity, assertion, signal, (client) => requestOnBehalfOf(endpoint, client, user, resource, signal)),
    redeemDelegation: (identity, assertion, refresh, resource, signal) =>
      asAgentIdentity(identity, assertion, signal, (client) => requestRefresh(endpoint, client, refresh, resource, signal)),
  };
};

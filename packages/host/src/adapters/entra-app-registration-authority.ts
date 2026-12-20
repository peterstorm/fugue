/**
 * The fallback model's EntraAgentAuthority (AD-3, AS-012): one Entra app
 * registration per agent client, trusting the realm through one federated credential.
 *
 * Every grant is one token-endpoint request as the agent's app, with the realm
 * assertion as jwt-bearer client_assertion: client_credentials (acquireApp),
 * on-behalf-of with offline_access (establishDelegation) or refresh
 * (redeemDelegation), each delegated grant for exactly its request's permissions
 * (ADR-0106). No blueprint, fmi_path, T1, client secret or certificate (FR-012).
 */

import type {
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

export type AppRegistrationAuthorityDeps = {
  readonly directory: Extract<EntraDirectory, { readonly model: "app-registration" }>;
  readonly endpoint: EntraTokenEndpoint;
};

export const createAppRegistrationAuthority = ({ directory, endpoint }: AppRegistrationAuthorityDeps): EntraAgentAuthority => {
  const asAgentApp = (identity: EntraIdentityRef, assertion: FederatedAssertion): EntraClient => ({
    tenant: directory.tenant,
    clientId: identity.identity,
    assertion: { kind: "realm-assertion", assertion },
  });

  return {
    acquireApp: (identity, assertion, resource, signal) =>
      requestClientCredentials(endpoint, { kind: "resource", client: asAgentApp(identity, assertion), resource }, signal),
    establishDelegation: (identity, assertion, user, request, signal) =>
      requestOnBehalfOf(endpoint, asAgentApp(identity, assertion), user, request, signal),
    redeemDelegation: (identity, assertion, refresh, request, signal) =>
      requestRefresh(endpoint, asAgentApp(identity, assertion), refresh, request, signal),
  };
};

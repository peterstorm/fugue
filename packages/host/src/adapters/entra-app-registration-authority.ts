/**
 * The fallback model's EntraAgentAuthority (AD-3, AS-012): one ordinary Entra
 * app registration per agent client, each trusting the realm through one
 * federated credential.
 *
 * Every grant is one request to the tenant's token endpoint as the agent's own
 * app, authenticating with the agent's realm assertion as its jwt-bearer
 * client_assertion: client_credentials to `<resource>/.default` (acquireApp),
 * on-behalf-of the user with offline_access (establishDelegation), whose token
 * is issued to that same app, or the refresh (redeemDelegation), each delegated
 * grant for exactly its request's permissions (ADR-0106). No blueprint,
 * no fmi_path, no T1, and no client secret or certificate (FR-012); the bodies
 * and every fault are entra-token-endpoint.ts's.
 *
 * The tenant comes from the app-registration directory this adapter is built
 * over; the identity ref names only the agent's app the credential is issued to.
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
  /** The agent's own app, authenticating with its realm assertion. */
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

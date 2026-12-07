/**
 * The shared Entra token endpoint's three grants as one dispatch table, for
 * the endpoint's tests (entra-token-endpoint.test.ts and its diagnostics
 * twin): one realm-assertion client of one tenant, one user grant and one
 * stored refresh credential, each grant taking the endpoint and the caller's
 * signal. The grant names are derived from the table, so adding a grant
 * cannot leave it out of a list.
 */

import { redactSecret } from "../../../domain/redacted-secret.js";
import type { EntraClientId, EntraTenantId, VerifiedDelegationGrant } from "../../../domain/run-authority-contract.js";
import { requestClientCredentials, requestOnBehalfOf, requestRefresh, type EntraClient, type EntraTokenEndpoint } from "../../entra-token-endpoint.js";
import { grantCarrying } from "./delegation-deployment.js";
import { DELEGATED_GRAPH, GRAPH, REALM_ASSERTION } from "./token-request.js";

// The configuration parser that mints these brands is not the endpoint's; the
// casts stand in for its already-validated output.
export const TENANT = "0f1e2d3c-4b5a-4968-8776-655443322110" as EntraTenantId;
export const AGENT_IDENTITY = "1a2b3c4d-0000-4000-8000-000000000002" as EntraClientId;

/** The agent's own app, authenticating with its realm assertion. */
export const APP_CLIENT: EntraClient = { tenant: TENANT, clientId: AGENT_IDENTITY, assertion: { kind: "realm-assertion", assertion: REALM_ASSERTION } };

export const USER_TOKEN = "user-token-sentinel-6f0c";
export const REFRESH_TOKEN = "refresh-token-sentinel-3b7e";

/** A grant built by both admission passes (fixtures/delegation-deployment.ts); the endpoint reads only its token. */
export const USER: VerifiedDelegationGrant = grantCarrying(USER_TOKEN);

/** The three grants as APP_CLIENT, each over an endpoint and the caller's signal. */
export const GRANTS = {
  client_credentials: (endpoint: EntraTokenEndpoint, signal: AbortSignal) =>
    requestClientCredentials(endpoint, { kind: "resource", client: APP_CLIENT, resource: GRAPH }, signal),
  "on-behalf-of": (endpoint: EntraTokenEndpoint, signal: AbortSignal) => requestOnBehalfOf(endpoint, APP_CLIENT, USER, DELEGATED_GRAPH, signal),
  refresh: (endpoint: EntraTokenEndpoint, signal: AbortSignal) => requestRefresh(endpoint, APP_CLIENT, redactSecret(REFRESH_TOKEN), DELEGATED_GRAPH, signal),
} as const;

export type GrantName = keyof typeof GRANTS;

// Object.keys widens to string[]; GRANTS's own keys are exactly GrantName.
export const GRANT_NAMES = Object.keys(GRANTS) as readonly GrantName[];

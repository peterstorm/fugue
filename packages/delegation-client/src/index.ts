/**
 * @fuguejs/delegation-client: start and re-authorize delegated Fugue runs from
 * a browser (ADR-0110). The MSAL adapter is the `@fuguejs/delegation-client/msal`
 * entry, so an app that brings its own token source never loads MSAL.
 */

export { createFugueDelegationClient } from "./client.js";
export type { DelegationClientFault, FugueDelegationClient, FugueDelegationClientDeps, RunStarted } from "./client.js";
export { entraScopeOf } from "./entra.js";
export type { DelegatedScopeName, EntraClientId, EntraObjectId, EntraScope, EntraTenantId, EntraUserToken } from "./entra.js";
export { accountFor, realmIdentityOf } from "./realm-identity.js";
export type { EntraAccount, RealmIdentity, RealmTokenFault } from "./realm-identity.js";
export { DELEGATED_AUTHORIZATION_HEADER, reauthorizationOf, runDelegationOf } from "./requirement.js";
export type { DelegatedPresentation, ManifestRefusal, Reauthorization, ReauthorizationEndpoint, RunDelegation, Unreadable } from "./requirement.js";
export type { EntraUserTokens, TokenFreshness, UserTokenFault, UserTokenRequest } from "./user-tokens.js";
export type { Result } from "./result.js";

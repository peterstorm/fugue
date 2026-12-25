/**
 * The identity deployment env the unit-level identity rows parse
 * (delegated-audience.matrix, handlers/manifest-authority).
 *
 * A deployment is spelled as host env by the acceptance suite's one builder,
 * `identityDeploymentEnv` (acceptance/support/identity-deployment.ts), so a new
 * required key or a renamed one reaches these rows from the same place it
 * reaches the acceptance worlds. The realm is never part of the env here: the
 * rows hand the issuer to `planAuthorityLegs` themselves, or set
 * REALM_JWT_ISSUER on a booted host.
 *
 * The helpers parse the env the way the host does (`parseHostConfig`, then
 * `planAuthorityLegs`) and fail the row on a refusal, so every row reads the
 * directory the host would boot with, never a hand-assembled one.
 */

import { parseHostConfig, type HostConfig } from "../../domain/config.js";
import { loadCapabilityCatalog } from "../../domain/capability-catalog.js";
import { planAuthorityLegs } from "../../domain/authority-legs.js";
import type { AuthorityLegs, CapabilityCatalog } from "../../domain/run-authority-contract.js";
import {
  generatedCustodyKeyring,
  identityDeploymentEnv,
  type IdentityDeployment,
} from "../acceptance/support/identity-deployment.js";

export const ADMIN_TOKEN = "0123456789abcdef-admin-token";

/** The one client app allowed to present a delegated token (DELEGATED_CLIENT_APPS). */
export const DELEGATED_CLIENT = "c0ffee00-1234-4abc-8def-0123456789ab";
export const DELEGATED_SCOPE = "access_agent";

/** A deployment as these rows vary it: its agent map, Keycloak credentials and Entra leg; nothing else is set. */
export type DeploymentShape = Partial<Pick<IdentityDeployment, "agentClientMap" | "agentClientCredentials" | "entra">>;

/** The host env of `shape`, then `extra` on top (an inconsistent or removed key a row adds on purpose). */
export const deploymentEnv = (shape: DeploymentShape = {}, extra: Readonly<Record<string, string>> = {}): Record<string, string> => ({
  ...identityDeploymentEnv({ adminToken: ADMIN_TOKEN, agentClientMap: {}, agentClientCredentials: {}, ...shape }),
  ...extra,
});

/** A host env with no identity key at all. */
export const BASE_ENV: Readonly<Record<string, string>> = deploymentEnv();

/** Every delegation-leg key set: a fresh custody keyring, the allowed client app and the delegated scope. */
export const DELEGATION_ENV: Readonly<Record<string, string>> = {
  DELEGATED_CUSTODY_KEYS: generatedCustodyKeyring(),
  DELEGATED_CLIENT_APPS: DELEGATED_CLIENT,
  DELEGATED_SCOPE,
};

/** `env` with each of the `unset` keys removed. */
export const withoutKeys = (env: Readonly<Record<string, string>>, unset: readonly string[]): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter(([key]) => !unset.includes(key)));

/** The parsed host config of `env`; a refused env fails the row. */
export const configOf = (env: Readonly<Record<string, string>>): HostConfig => {
  const config = parseHostConfig(env);
  if (!config.ok) throw new Error(`fixture config invalid: ${JSON.stringify(config.error)}`);
  return config.value;
};

/** The authority legs a host over `env` boots with under `realmIssuer`; a refused topology fails the row. */
export const legsOf = (env: Readonly<Record<string, string>>, realmIssuer: string | undefined): AuthorityLegs => {
  const legs = planAuthorityLegs(configOf(env), realmIssuer);
  if (!legs.ok) throw new Error(`fixture directory refused: ${JSON.stringify(legs.error)}`);
  return legs.value;
};

/** The parsed capability catalog of `raw`; a refused catalog fails the row. */
export const catalogOf = (raw: unknown): CapabilityCatalog => {
  const loaded = loadCapabilityCatalog(raw);
  if (!loaded.ok) throw new Error(`fixture catalog refused: ${JSON.stringify(loaded.error)}`);
  return loaded.value;
};

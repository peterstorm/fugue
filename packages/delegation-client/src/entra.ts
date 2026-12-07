/**
 * The Entra values a delegated run is presented under, each parsed once into
 * its brand: tenant, object and client ids as lowercased GUIDs (Entra compares
 * them case blind, the host lowercases them), the delegated scope as one OAuth
 * scope token, and the Entra scope a user token is requested for, built only
 * by `entraScopeOf` from a parsed presentation (it is not exported from the
 * package). Pure.
 */

import { z } from "zod";
import { err, ok, type Result } from "./result.js";

type Brand<T, B extends string> = T & { readonly __brand: B };

export type EntraTenantId = Brand<string, "EntraTenantId">;
export type EntraObjectId = Brand<string, "EntraObjectId">;
/** An agent's delegated audience: its own blueprint (Agent ID) or app (app registration). */
export type EntraClientId = Brand<string, "EntraClientId">;
/** DELEGATED_SCOPE as the host publishes it: one OAuth scope token (`access_agent`). */
export type DelegatedScopeName = Brand<string, "DelegatedScopeName">;
/** `api://<audience>/<scope>`: the one scope a delegated user token is requested for. */
export type EntraScope = Brand<string, "EntraScope">;
/** An Entra user access token, never confused with the realm token beside it. */
export type EntraUserToken = Brand<string, "EntraUserToken">;

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** RFC 6749 §3.3 scope-token, the grammar the host parses DELEGATED_SCOPE with. */
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;

const guid = <B extends string>() =>
  z
    .string()
    .toLowerCase()
    .regex(GUID, "not a GUID")
    .transform((id) => id as Brand<string, B>);

export const TenantIdWire = guid<"EntraTenantId">();
export const ObjectIdWire = guid<"EntraObjectId">();
export const ClientIdWire = guid<"EntraClientId">();
export const DelegatedScopeNameWire = z
  .string()
  .regex(SCOPE_TOKEN, "not one OAuth scope token")
  .transform((scope) => scope as DelegatedScopeName);

/**
 * The scope a user token for `audience` is requested for. Onboarding gives
 * every agent's audience the identifier URI `api://<audience>` and exposes
 * DELEGATED_SCOPE on it (ADR-0109), so this is the one form it takes.
 */
export const entraScopeOf = (audience: EntraClientId, scope: DelegatedScopeName): EntraScope => `api://${audience}/${scope}` as EntraScope;

/** Why a token an Entra library handed back is not one: it was empty or only whitespace. An EntraUserTokens fault as it stands. */
export type BlankToken = { readonly kind: "acquisition-failed"; readonly code: "blank-token" };

/**
 * A token an Entra library handed back, as the user token it is: what an
 * EntraUserTokens adapter returns. A blank one is refused, never sent as a
 * bearer token; its contents are the library's, and the host verifies them.
 */
export const entraUserToken = (raw: string): Result<EntraUserToken, BlankToken> =>
  raw.trim() === "" ? err({ kind: "acquisition-failed", code: "blank-token" }) : ok(raw as EntraUserToken);

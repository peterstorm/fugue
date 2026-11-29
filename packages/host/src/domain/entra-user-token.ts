/**
 * The Entra user token's claim policy (AD-7, FR-008, AS-023, AS-040): pure.
 *
 * The claims arrive from verifyEntraUserToken's `signature-verified` answer, so
 * their signature has been checked against the tenant's keys and nothing else.
 * Every value is wire data and is parsed here; the VerifiedEntraClaims brand is
 * minted only once every check has held.
 *
 * The checks run in AD-7's fixed order, the first failure deciding the refusal:
 * malformed, version, issuer, tenant, audience, client, expired, not-yet-valid,
 * not-delegated, scope. A refusal names the failed check, never a claim value.
 *
 * issuerFor and jwksUriFor are the one derivation of a tenant's Entra v2.0
 * issuer and signing-key URL, shared by this validator and the verifier.
 */

import { err, ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { addDuration, durationOfSeconds, epochMsOf } from "./duration.js";
import type {
  ClaimRefusal,
  EntraObjectId,
  EntraTenantId,
  EpochMs,
  IssuerForFn,
  ValidateEntraUserTokenClaimsFn,
  VerifiedEntraClaims,
} from "./run-authority-contract.js";

const ENTRA_AUTHORITY = "https://login.microsoftonline.com";

/** Only Entra's v2.0 tokens: their issuer is the one issuerFor derives. */
const TOKEN_VERSION = "2.0";

/** The clock skew tolerated on both `exp` and `nbf`. */
const CLOCK_SKEW = durationOfSeconds(60);

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MS_PER_SECOND = 1000;

export const issuerFor: IssuerForFn = (tenant) => `${ENTRA_AUTHORITY}/${tenant}/v2.0`;

/** The tenant's published signing keys (Entra's v2.0 discovery keys endpoint). */
export const jwksUriFor = (tenant: EntraTenantId): string => `${ENTRA_AUTHORITY}/${tenant}/discovery/v2.0/keys`;

type ClaimSet = Readonly<Record<string, unknown>>;

/** A JSON object; an array is a claim set no token carries. */
const isClaimSet = (claims: unknown): claims is ClaimSet =>
  typeof claims === "object" && claims !== null && !Array.isArray(claims);

const isGuid = (value: unknown): value is string => typeof value === "string" && GUID.test(value);

/** A JWT NumericDate (seconds) as an instant; undefined when it is not one a clock can hold. */
const instantOf = (seconds: unknown): EpochMs | undefined =>
  typeof seconds === "number" && seconds >= 0 && Number.isFinite(seconds * MS_PER_SECOND)
    ? epochMsOf(seconds * MS_PER_SECOND)
    : undefined;

const refuse = (reason: ClaimRefusal["reason"]): Result<never, ClaimRefusal> =>
  err({ kind: "delegated-token-invalid", reason });

export const validateEntraUserTokenClaims: ValidateEntraUserTokenClaimsFn = (claims, expect, nowMs) => {
  if (!isClaimSet(claims) || !isGuid(claims.oid) || !isGuid(claims.tid)) return refuse("malformed");
  const expiresAtMs = instantOf(claims.exp);
  const notBeforeMs = instantOf(claims.nbf);
  if (expiresAtMs === undefined || notBeforeMs === undefined) return refuse("malformed");

  if (claims.ver !== TOKEN_VERSION) return refuse("version");
  if (claims.iss !== issuerFor(expect.tenant)) return refuse("issuer");
  if (claims.tid !== expect.tenant) return refuse("tenant");
  if (claims.aud !== expect.audience) return refuse("audience");

  const client = [...expect.clients].find((allowed) => allowed === claims.azp);
  if (client === undefined) return refuse("client");

  if (nowMs >= addDuration(expiresAtMs, CLOCK_SKEW)) return refuse("expired");
  if (notBeforeMs > addDuration(nowMs, CLOCK_SKEW)) return refuse("not-yet-valid");

  const { scp } = claims;
  if (typeof scp !== "string") return refuse("not-delegated");
  if (!scp.split(" ").includes(expect.scope)) return refuse("scope");

  const principal = { oid: claims.oid as EntraObjectId, tid: expect.tenant };
  return ok({ principal, client, expiresAtMs } as VerifiedEntraClaims);
};

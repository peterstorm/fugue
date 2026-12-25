/**
 * The Entra user token's claim policy (AD-7, FR-008, AS-023, AS-040): pure.
 *
 * The claims arrive with only their signature checked; every value is wire
 * data parsed here. The checks run in AD-7's fixed order, the first failure
 * deciding the refusal, which names the check, never a claim value.
 */

import { err, ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { addDuration, durationOfSeconds, epochMsOf, MS_PER_SECOND } from "./duration.js";
import { parseEntraObjectId, parseEntraTenantId } from "./entra-guid.js";
import type {
  ClaimRefusal,
  EntraTenantId,
  IssuerForFn,
  ValidateEntraUserTokenClaimsFn,
  VerifiedEntraClaims,
} from "./run-authority-contract.js";
import type { EpochMs } from "./primitives.js";

const ENTRA_AUTHORITY = "https://login.microsoftonline.com";

/** Only Entra's v2.0 tokens: their issuer is the one issuerFor derives. */
const TOKEN_VERSION = "2.0";

/** Tolerated on both `exp` and `nbf`. */
const CLOCK_SKEW = durationOfSeconds(60);

export const issuerFor: IssuerForFn = (tenant) => `${ENTRA_AUTHORITY}/${tenant}/v2.0`;

export const jwksUriFor = (tenant: EntraTenantId): string => `${ENTRA_AUTHORITY}/${tenant}/discovery/v2.0/keys`;

type ClaimSet = Readonly<Record<string, unknown>>;

/** A JSON object; an array is a claim set no token carries. */
const isClaimSet = (claims: unknown): claims is ClaimSet =>
  typeof claims === "object" && claims !== null && !Array.isArray(claims);

/** A JWT NumericDate (seconds) as an instant; undefined when it is not one a clock can hold. */
const instantOf = (seconds: unknown): EpochMs | undefined =>
  typeof seconds === "number" && seconds >= 0 && Number.isFinite(seconds * MS_PER_SECOND)
    ? epochMsOf(seconds * MS_PER_SECOND)
    : undefined;

const refuse = (reason: ClaimRefusal["reason"]): Result<never, ClaimRefusal> =>
  err({ kind: "delegated-token-invalid", reason });

export const validateEntraUserTokenClaims: ValidateEntraUserTokenClaimsFn = (claims, expect, nowMs) => {
  if (!isClaimSet(claims)) return refuse("malformed");
  const oid = parseEntraObjectId(claims.oid);
  const tid = parseEntraTenantId(claims.tid);
  if (!oid.ok || !tid.ok) return refuse("malformed");
  const expiresAtMs = instantOf(claims.exp);
  const notBeforeMs = instantOf(claims.nbf);
  if (expiresAtMs === undefined || notBeforeMs === undefined) return refuse("malformed");

  if (claims.ver !== TOKEN_VERSION) return refuse("version");
  if (claims.iss !== issuerFor(expect.tenant)) return refuse("issuer");
  if (tid.value !== expect.tenant) return refuse("tenant");
  if (claims.aud !== expect.audience) return refuse("audience");

  const client = [...expect.clients].find((allowed) => allowed === claims.azp);
  if (client === undefined) return refuse("client");

  if (nowMs >= addDuration(expiresAtMs, CLOCK_SKEW)) return refuse("expired");
  if (notBeforeMs > addDuration(nowMs, CLOCK_SKEW)) return refuse("not-yet-valid");

  const { scp } = claims;
  if (typeof scp !== "string") return refuse("not-delegated");
  if (!scp.split(" ").includes(expect.scope)) return refuse("scope");

  const principal = { oid: oid.value, tid: expect.tenant };
  return ok({ principal, client, expiresAtMs } as VerifiedEntraClaims);
};

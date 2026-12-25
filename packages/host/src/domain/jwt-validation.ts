/**
 * Pure JWT claim validation for fugue-platform realm OIDC tokens.
 *
 * Security boundary: this validates claims only. The signature must already be
 * verified by the injected JWKS-backed verifier (the `SignatureVerifiedClaims`
 * brand); on unverified claims an attacker could forge `sub`/`azp` freely.
 *
 * @satisfies FR-306 — validates fugue-platform OIDC JWTs (iss=realm, aud=fugue-host).
 * @satisfies FR-307 — extracts user `sub` (and `azp`) from a valid token.
 */

import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import type {
  AuthIdentity,
  JwtAudience,
  SignatureVerifiedClaims,
  AuthenticatedUser,
  Team,
  VerifyRealmJwt,
} from "./auth.js";
import { markAuthenticatedUser, canonicalTeam } from "./auth.js";
import { parseEntraPrincipal, type EntraPrincipalField } from "./entra-guid.js";
import type { EntraPrincipal, RealmSubject } from "./run-authority-contract.js";
import type { NonEmptyArray } from "./primitives.js";

// ── Realm subject ──────────────────────────────────────────────────────────

/** The realm subject's one parser: the verified realm `sub`, or its persisted copy restored by the run store. */
export const parseRealmSubject = (raw: unknown): Result<RealmSubject, "realm-subject-invalid"> =>
  typeof raw === "string" && raw.length > 0 ? ok(raw as RealmSubject) : err("realm-subject-invalid");

// ── Entra principal ────────────────────────────────────────────────────────

type EntraPrincipalClaim = `entra_${EntraPrincipalField}`;

/** Names every claim that is absent or not a GUID, in claim order. */
const parseRealmEntraPrincipal = (
  c: Readonly<Record<string, unknown>>,
): Result<EntraPrincipal, NonEmptyArray<EntraPrincipalClaim>> => {
  const principal = parseEntraPrincipal({ oid: c.entra_oid, tid: c.entra_tid });
  if (principal.ok) return principal;
  const [first, ...rest] = principal.error;
  return err([`entra_${first}`, ...rest.map((field) => `entra_${field}` as const)]);
};

// ── AuthError ADT ──────────────────────────────────────────────────────────

/**
 * Why a realm JWT was rejected; every kind is a 401. Verifier/infra failures
 * are the shell's (503), not modelled here.
 */
export type AuthError =
  | { readonly kind: "malformed"; readonly reason: string }
  | { readonly kind: "wrong-issuer"; readonly expected: string; readonly actual: string }
  | { readonly kind: "wrong-audience"; readonly expected: string; readonly actual: JwtAudience }
  /** `exp` is at or before `now`. */
  | { readonly kind: "expired"; readonly exp: number; readonly now: number }
  /** `nbf` is strictly after `now`. */
  | { readonly kind: "not-yet-valid"; readonly nbf: number; readonly now: number }
  /**
   * An otherwise valid realm token without a well-formed Entra principal: the
   * named claims are absent or not GUIDs (FR-009, FR-020). Names, never values.
   */
  | { readonly kind: "entra-principal-invalid"; readonly claims: NonEmptyArray<EntraPrincipalClaim> };

const principalClaimsOf = (claims: NonEmptyArray<EntraPrincipalClaim>): string => claims.join(", ");

/** Safe to log: never the raw token. The operator's server-side reason behind a generic 401. */
export const describeAuthError = (e: AuthError): string =>
  match(e)
    .with({ kind: "malformed" }, (m) => `malformed token claims: ${m.reason}`)
    .with({ kind: "wrong-issuer" }, () => "token issuer not accepted")
    .with({ kind: "wrong-audience" }, () => "token audience not accepted")
    .with({ kind: "expired" }, () => "token expired")
    .with({ kind: "not-yet-valid" }, () => "token not yet valid (nbf)")
    .with({ kind: "entra-principal-invalid" }, (p) => `token lacks a valid Entra principal: ${principalClaimsOf(p.claims)}`)
    .exhaustive();

/**
 * Generic for every refusal but one: a token missing its Entra principal names
 * the claims the realm must map (names, never values), so a misconfigured realm
 * client is diagnosable from the response.
 */
export const unauthorizedMessageOf = (e: AuthError): string =>
  e.kind === "entra-principal-invalid"
    ? `Realm token lacks a valid Entra principal: ${principalClaimsOf(e.claims)}`
    : "Invalid bearer token";

// ── Validation options ─────────────────────────────────────────────────────

interface ValidateRealmJwtOptions {
  readonly expectedIss: string;
  readonly expectedAud: string;
  /** UNIX seconds, as `exp` is. */
  readonly now: number;
}

// ── Validator (pure) ───────────────────────────────────────────────────────

const isNonEmptyString = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0;

const audienceMatches = (aud: JwtAudience, expected: string): boolean =>
  typeof aud === "string" ? aud === expected : aud.includes(expected);

/**
 * Enforces, in order:
 *  1. `iss`, `aud`, `exp`, `sub`, `azp` present and typed; `teams` typed →
 *     `malformed`;
 *  2. `iss === expectedIss` → `wrong-issuer`;
 *  3. `aud` contains/equals `expectedAud` → `wrong-audience`;
 *  4. `nbf <= now` when present → `not-yet-valid`;
 *  5. `exp > now`, strictly → `expired`;
 *  6. `entra_oid` and `entra_tid` GUIDs → `entra-principal-invalid` (FR-009,
 *     FR-020).
 *
 * The only producer of the `AuthenticatedUser` brand. The brand on the input
 * attests the signature; claim values are still parsed as defense in depth.
 */
export const validateRealmJwtClaims = (
  claims: SignatureVerifiedClaims,
  opts: ValidateRealmJwtOptions,
): Result<AuthenticatedUser, AuthError> => {
  // A NaN `now` makes `exp <= now` always false, so an expired token would pass: fail closed.
  if (!Number.isFinite(opts.now)) {
    return err({ kind: "malformed", reason: "non-finite now" });
  }

  // A verifier bug returning a non-object must fail closed, never throw on `.iss`.
  const c = claims as unknown as Record<string, unknown>;
  if (typeof c !== "object" || c === null) {
    return err({ kind: "malformed", reason: "claims is not an object" });
  }

  const shaped = parseClaimShape(c);
  if (!shaped.ok) return shaped;
  const { sub, azp, teams } = shaped.value;

  const refusal = realmPolicyRefusal(shaped.value, c.nbf, opts);
  if (refusal !== undefined) return err(refusal);

  // Judged last: a foreign or expired token keeps its own refusal, never a hint at the claims.
  const entra = parseRealmEntraPrincipal(c);
  if (!entra.ok) {
    return err({ kind: "entra-principal-invalid", claims: entra.error });
  }

  return ok(markAuthenticatedUser({ sub, azp, entra: entra.value, teams }));
};

interface RealmClaimShape {
  readonly iss: string;
  readonly aud: JwtAudience;
  readonly exp: number;
  readonly sub: RealmSubject;
  readonly azp: string;
  readonly teams: readonly Team[];
}

const parseClaimShape = (c: Readonly<Record<string, unknown>>): Result<RealmClaimShape, AuthError> => {
  if (!isNonEmptyString(c.iss)) {
    return err({ kind: "malformed", reason: "missing or non-string 'iss'" });
  }
  const audValid =
    isNonEmptyString(c.aud) ||
    (Array.isArray(c.aud) && c.aud.length > 0 && c.aud.every(isNonEmptyString));
  if (!audValid) {
    return err({ kind: "malformed", reason: "missing or invalid 'aud'" });
  }
  if (typeof c.exp !== "number" || !Number.isFinite(c.exp)) {
    return err({ kind: "malformed", reason: "missing or non-numeric 'exp'" });
  }
  const sub = parseRealmSubject(c.sub);
  if (!sub.ok) {
    return err({ kind: "malformed", reason: "missing or non-string 'sub'" });
  }
  if (!isNonEmptyString(c.azp)) {
    return err({ kind: "malformed", reason: "missing or non-string 'azp'" });
  }
  const teams = parseTeamsClaim(c.teams);
  if (!teams.ok) return teams;
  return ok({ iss: c.iss, aud: c.aud as JwtAudience, exp: c.exp, sub: sub.value, azp: c.azp, teams: teams.value });
};

/**
 * `teams` (FR-020), tested by run authorization (FR-021). An absent claim is
 * the empty list: absence grants nothing. A present-but-malformed claim rejects
 * the token, never coerced to "no teams", which could mask a misconfigured
 * realm mapper.
 */
const parseTeamsClaim = (raw: unknown): Result<readonly Team[], AuthError> => {
  if (raw === undefined) return ok([]);
  if (Array.isArray(raw) && raw.every(isNonEmptyString)) {
    // Canonical so an issuer emitting "Team-A" matches the registered "team-a".
    return ok(raw.map(canonicalTeam));
  }
  return err({ kind: "malformed", reason: "non-array or non-string 'teams'" });
};

/** Steps 2–5, in order. */
const realmPolicyRefusal = (
  { iss, aud, exp }: RealmClaimShape,
  nbf: unknown,
  opts: ValidateRealmJwtOptions,
): AuthError | undefined => {
  if (iss !== opts.expectedIss) {
    return { kind: "wrong-issuer", expected: opts.expectedIss, actual: iss };
  }

  if (!audienceMatches(aud, opts.expectedAud)) {
    return { kind: "wrong-audience", expected: opts.expectedAud, actual: aud };
  }

  // `nbf` is optional; a present-but-non-numeric one fails closed.
  if (nbf !== undefined) {
    if (typeof nbf !== "number" || !Number.isFinite(nbf)) {
      return { kind: "malformed", reason: "non-numeric 'nbf'" };
    }
    if (opts.now < nbf) {
      return { kind: "not-yet-valid", nbf, now: opts.now };
    }
  }

  if (exp <= opts.now) {
    return { kind: "expired", exp, now: opts.now };
  }
  return undefined;
};

// ── Realm user identity ────────────────────────────────────────────────────

/** Everything the JWT inbound path needs, grouped so a verifier without a policy is unrepresentable. */
export interface RealmJwtDeps {
  /** The only producer of `SignatureVerifiedClaims`. */
  readonly verify: VerifyRealmJwt;
  /** FR-306. */
  readonly expectedIss: string;
  /** `fugue-host` (FR-306). */
  readonly expectedAud: string;
  /**
   * May `user` run/see DAGs owned by `dagTeam`? Required beside the verifier so
   * wiring one cannot silently grant any-user-runs-any-DAG (the broker's scope
   * gate protects downstream hops, not DAG execution).
   */
  readonly authorizeUserRun: (user: AuthenticatedUser, dagTeam: Team) => boolean;
}

/**
 * The one mapping from a signature-verified realm JWT to the `user`
 * `AuthIdentity`, shared by both inbound shells. `sub`, `azp` and the Entra
 * principal are attribution only; no user bearer token is carried (FR-004).
 */
export const realmUserIdentityOf = (
  claims: SignatureVerifiedClaims,
  realmJwt: RealmJwtDeps,
  nowSeconds: number,
): Result<AuthIdentity, AuthError> => {
  const authenticated = validateRealmJwtClaims(claims, {
    expectedIss: realmJwt.expectedIss,
    expectedAud: realmJwt.expectedAud,
    now: nowSeconds,
  });
  if (!authenticated.ok) return authenticated;
  const user = authenticated.value;
  return ok({
    kind: "user",
    sub: user.sub,
    azp: user.azp,
    entra: user.entra,
    canRunDag: (dagTeam: Team) => realmJwt.authorizeUserRun(user, dagTeam),
  });
};

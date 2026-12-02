/**
 * Pure JWT claim validation for fugue-platform realm OIDC tokens.
 *
 * SECURITY BOUNDARY — READ THIS:
 * This module validates *claims only*. It assumes the JWT SIGNATURE HAS ALREADY
 * BEEN VERIFIED by an injected verifier (a JWKS-backed port in the imperative
 * shell). It is NOT a full JWT verifier and MUST NOT be mistaken for one — never
 * feed it claims pulled from an unverified token. Calling it on unverified claims
 * would let an attacker forge `sub`/`azp` freely. The shell (auth middleware)
 * verifies the signature first, then hands the verified claims here for the
 * iss/aud/exp policy checks.
 *
 * Everything here is PURE: no I/O, no Date.now (the caller injects `now`), no
 * crypto. Errors are returned as a typed `AuthError` via `Result` — never thrown.
 *
 * @satisfies FR-306 — validates fugue-platform OIDC JWTs (iss=realm, aud=fugue-host).
 * @satisfies FR-307 — extracts user `sub` (and `azp`) from a valid token.
 *
 * The realm subject (`RealmSubject`) is minted only here, by `parseRealmSubject`;
 * the realm's Entra principal claims are parsed through the identity
 * subsystem's one Entra GUID parser (`entra-guid.ts`).
 */

import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import type {
  AuthIdentity,
  JwtAudience,
  RealmJwtClaims,
  SignatureVerifiedClaims,
  AuthenticatedUser,
  Team,
  VerifyRealmJwt,
} from "./auth.js";
import { markAuthenticatedUser, canonicalTeam } from "./auth.js";
import { parseEntraObjectId, parseEntraTenantId } from "./entra-guid.js";
import type { EntraPrincipal, NonEmptyArray, RealmSubject } from "./run-authority-contract.js";

// ── Realm subject ──────────────────────────────────────────────────────────

/**
 * The realm subject's one parser: a non-empty string is the verified realm
 * `sub` (or its persisted copy, restored by the run store). The only cast to
 * `RealmSubject` is here, behind that check.
 */
export const parseRealmSubject = (raw: unknown): Result<RealmSubject, "realm-subject-invalid"> =>
  typeof raw === "string" && raw.length > 0 ? ok(raw as RealmSubject) : err("realm-subject-invalid");

// ── Entra principal ────────────────────────────────────────────────────────

/** A field of the Entra principal (`oid`, `tid`). */
type EntraPrincipalField = keyof EntraPrincipal;

/**
 * The Entra principal's one parser, shared by the realm claims (below) and the
 * run store's persisted initiator: each field through the one Entra GUID
 * parser, or name every field that is absent or not a GUID (never its value).
 * A non-object `raw` has neither field.
 */
export const parseEntraPrincipal = (raw: unknown): Result<EntraPrincipal, NonEmptyArray<EntraPrincipalField>> => {
  const fields = typeof raw === "object" && raw !== null ? raw : {};
  const oid = parseEntraObjectId("oid" in fields ? fields.oid : undefined);
  const tid = parseEntraTenantId("tid" in fields ? fields.tid : undefined);
  if (oid.ok && tid.ok) return ok({ oid: oid.value, tid: tid.value });
  if (oid.ok) return err(["tid"]);
  return err(tid.ok ? ["oid"] : ["oid", "tid"]);
};

/** A realm claim naming one field of the user's Entra principal. */
type EntraPrincipalClaim = `entra_${EntraPrincipalField}`;

/**
 * Parse the realm's `entra_oid` / `entra_tid` claims into the user's Entra
 * principal, or name every claim that is absent or not a GUID, in claim order.
 */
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
 * Why a realm JWT was rejected. Discriminated union so the imperative shell can
 * map each kind to the right HTTP status without string matching. All kinds are
 * client-facing 401-worthy (bad/expired/mis-targeted token); infra/verifier
 * failures are a SEPARATE concern handled in the shell (503), not modelled here.
 */
export type AuthError =
  /** Claims object is missing required fields or has the wrong shape/types. */
  | { readonly kind: "malformed"; readonly reason: string }
  /** `iss` did not equal the expected fugue-platform realm issuer. */
  | { readonly kind: "wrong-issuer"; readonly expected: string; readonly actual: string }
  /** `aud` did not contain/equal the expected audience (`fugue-host`). */
  | { readonly kind: "wrong-audience"; readonly expected: string; readonly actual: JwtAudience }
  /** `exp` is at or before `now` (token expired or expiring exactly now). */
  | { readonly kind: "expired"; readonly exp: number; readonly now: number }
  /** `nbf` (not-before) is strictly after `now` — the token is not yet valid. */
  | { readonly kind: "not-yet-valid"; readonly nbf: number; readonly now: number }
  /**
   * An otherwise valid realm token without a well-formed Entra principal: the
   * named claims are absent or not GUIDs (FR-009, FR-020). Names, never values.
   */
  | { readonly kind: "entra-principal-invalid"; readonly claims: NonEmptyArray<EntraPrincipalClaim> };

/** The claim names a missing-principal refusal lists, in claim order. */
const principalClaimsOf = (claims: NonEmptyArray<EntraPrincipalClaim>): string => claims.join(", ");

/**
 * A human-readable, NON-SENSITIVE summary of an AuthError. Safe to log: it never
 * includes the raw token, only already-public claim values. Used to keep 401
 * responses generic while giving operators a discriminable reason server-side.
 */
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
 * The 401 text a client sees for a refused realm token. Generic for every
 * refusal but one: a token missing its Entra principal names the claims the
 * realm must map (claim NAMES, never a value), so a misconfigured realm client
 * is diagnosable from the response.
 */
export const unauthorizedMessageOf = (e: AuthError): string =>
  e.kind === "entra-principal-invalid"
    ? `Realm token lacks a valid Entra principal: ${principalClaimsOf(e.claims)}`
    : "Invalid bearer token";

// ── Validation options ─────────────────────────────────────────────────────

interface ValidateRealmJwtOptions {
  /** The fugue-platform realm issuer URL the token must declare in `iss`. */
  readonly expectedIss: string;
  /** The audience this host must appear in (`fugue-host`). */
  readonly expectedAud: string;
  /**
   * Current time, UNIX seconds, injected for purity/testability. Compared
   * against `exp` (also seconds per OIDC). `exp <= now` is rejected.
   */
  readonly now: number;
}

// ── Validator (pure) ───────────────────────────────────────────────────────

const isNonEmptyString = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0;

const audienceMatches = (aud: JwtAudience, expected: string): boolean =>
  typeof aud === "string" ? aud === expected : aud.includes(expected);

/**
 * Validate the (signature-verified) claims of a fugue-platform realm JWT.
 *
 * Enforces, in order:
 *  1. structural well-formedness of the claims used (`iss`, `aud`, `exp`,
 *     `sub`, `azp` present and correctly typed; `teams` correctly typed, an
 *     absent `teams` meaning the empty list) → `malformed`;
 *  2. `iss === expectedIss` → `wrong-issuer`;
 *  3. `aud` contains/equals `expectedAud` → `wrong-audience`;
 *  4. `nbf <= now` when `nbf` is present (a present-but-non-numeric `nbf` is
 *     `malformed`; an absent `nbf` skips the check) → `not-yet-valid`;
 *  5. `exp > now` (strictly; `exp === now` is expired) → `expired`;
 *  6. `entra_oid` and `entra_tid` present and GUIDs → `entra-principal-invalid`
 *     naming each claim that is not (FR-009, FR-020).
 *
 * On success returns a branded `AuthenticatedUser` carrying
 * `{ sub, azp, entra, teams }` — the claims the run path needs (`teams` drives
 * FR-021 run authorization; `entra` attributes the run and binds a delegated
 * Entra token), and the ONLY way to obtain that brand (so a bare object can
 * never masquerade as an authenticated principal). An absent `teams` claim becomes the
 * empty list (fail-closed: no team membership ⇒ no team's DAGs); a present-but-
 * malformed `teams` rejects the token. Never throws; all failures are
 * `err(AuthError)`.
 *
 * Input is `SignatureVerifiedClaims` (brand from the JWKS verifier) — the type
 * makes it impossible to call this on a decoded-but-unverified payload (review
 * C5). The brand attests SIGNATURE verification; the claim VALUES are still
 * parsed here defensively (a realm-signed token should be well-formed, but
 * value-level checks stay as defense in depth).
 */
export const validateRealmJwtClaims = (
  claims: SignatureVerifiedClaims,
  opts: ValidateRealmJwtOptions,
): Result<AuthenticatedUser, AuthError> => {
  // Reject a non-finite clock UP FRONT: a `NaN`/`Infinity` `now` would poison
  // the `exp <= now` comparison (`exp <= NaN` is always `false`), letting an
  // expired token read as valid — a fail-OPEN bug. Fail closed instead so no
  // bad clock can ever resurrect an expired token.
  if (!Number.isFinite(opts.now)) {
    return err({ kind: "malformed", reason: "non-finite now" });
  }

  // The brand attests signature verification; inspect the claim VALUES through a
  // widened view for the defensive parse below. The object/null guard stays as
  // defense in depth — a verifier bug returning a non-object must fail closed,
  // never throw on a `.iss` access.
  const c = claims as unknown as Record<string, unknown>;
  if (typeof c !== "object" || c === null) {
    return err({ kind: "malformed", reason: "claims is not an object" });
  }

  // ── 1. Structural validation (parse, don't trust) ────────────────────────
  const shaped = parseClaimShape(c);
  if (!shaped.ok) return shaped;
  const { sub, azp, teams } = shaped.value;

  // ── 2–5. Realm policy: issuer, audience, not-before, expiry ──────────────
  const refusal = realmPolicyRefusal(shaped.value, c.nbf, opts);
  if (refusal !== undefined) return err(refusal);

  // ── 6. Entra principal (required; judged last) ───────────────────────────
  // Only a token the realm policy accepts is told it lacks a principal: a
  // foreign or expired token keeps its own refusal, never a hint at the claims.
  const entra = parseRealmEntraPrincipal(c);
  if (!entra.ok) {
    return err({ kind: "entra-principal-invalid", claims: entra.error });
  }

  return ok(markAuthenticatedUser({ sub, azp, entra: entra.value, teams }));
};

/** The structurally well-formed claims the realm policy and the principal read. */
interface RealmClaimShape {
  readonly iss: string;
  readonly aud: JwtAudience;
  readonly exp: number;
  readonly sub: RealmSubject;
  readonly azp: string;
  readonly teams: readonly Team[];
}

/** Step 1: `iss`, `aud`, `exp`, `sub`, `azp` present and correctly typed, then `teams` (absent means empty), in that order. */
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
 * `teams` (FR-020): the user's team memberships, a multi-valued claim the
 * run-authorization policy (FR-021) tests against the DAG-owning team. Parsed
 * defensively, mirroring the `aud`-array branch (parse, don't trust).
 *
 * FAIL-CLOSED MISSING-CLAIM TREATMENT (deliberate): an ABSENT `teams` claim is
 * treated as the EMPTY list — a user in no team, who can therefore run no
 * team's DAGs (`authorizeUserRun` returns `[].includes(dagTeam) === false`).
 * This is fail-closed: absence grants nothing. A PRESENT-but-malformed claim
 * (not an array, or any element non-string/empty) is `malformed` and rejects
 * the whole token — a wrong-typed claim is never silently coerced to "no
 * teams", because that could mask a misconfigured realm mapper. (An empty
 * array `[]` is well-formed and means exactly "no teams".)
 */
const parseTeamsClaim = (raw: unknown): Result<readonly Team[], AuthError> => {
  if (raw === undefined) return ok([]);
  if (Array.isArray(raw) && raw.every(isNonEmptyString)) {
    // This is the JWT team-membership boundary: each verified, non-empty claim
    // string becomes a CANONICAL branded `Team` (trim + lowercase) so it
    // `===`-matches the registered, always-canonical team in `canAccessDag` — an
    // issuer emitting `"Team-A"` must not wrongly 403 a member of `"team-a"`.
    return ok(raw.map(canonicalTeam));
  }
  return err({ kind: "malformed", reason: "non-array or non-string 'teams'" });
};

/** Steps 2–5, in order: the first realm-policy refusal of well-formed claims, or none. */
const realmPolicyRefusal = (
  { iss, aud, exp }: RealmClaimShape,
  nbf: unknown,
  opts: ValidateRealmJwtOptions,
): AuthError | undefined => {
  // ── 2. Issuer ────────────────────────────────────────────────────────────
  if (iss !== opts.expectedIss) {
    return { kind: "wrong-issuer", expected: opts.expectedIss, actual: iss };
  }

  // ── 3. Audience ──────────────────────────────────────────────────────────
  if (!audienceMatches(aud, opts.expectedAud)) {
    return { kind: "wrong-audience", expected: opts.expectedAud, actual: aud };
  }

  // ── 4. Not-before (optional; reject a token whose validity hasn't begun) ──
  // `nbf` is optional in a JWT: ABSENT → no check. PRESENT → it must be a
  // finite number (the same strict parse `exp` gets) — a present-but-non-numeric
  // `nbf` is a malformed token and FAILS CLOSED, never a skippable hint. A valid
  // `nbf` strictly after `now` rejects the token (minted for future use / a
  // skewed issuer).
  if (nbf !== undefined) {
    if (typeof nbf !== "number" || !Number.isFinite(nbf)) {
      return { kind: "malformed", reason: "non-numeric 'nbf'" };
    }
    if (opts.now < nbf) {
      return { kind: "not-yet-valid", nbf, now: opts.now };
    }
  }

  // ── 5. Expiry (fail-closed: exp must be strictly in the future) ──────────
  if (exp <= opts.now) {
    return { kind: "expired", exp, now: opts.now };
  }
  return undefined;
};

// ── Realm user identity ────────────────────────────────────────────────────

/**
 * Everything the JWT inbound path needs, grouped as ONE optional unit so a
 * verifier-without-policy (or policy-without-verifier) is UNREPRESENTABLE —
 * the same pairing move as the framework's `MintingAuthority`. The previous
 * shape (three independent optionals) admitted a half-wired state that had to
 * be caught at request time with a 503; grouping deletes that branch.
 */
export interface RealmJwtDeps {
  /**
   * Realm JWT signature verifier (INJECTED — JWKS-backed in production, fake in
   * tests). The ONLY producer of `SignatureVerifiedClaims`.
   */
  readonly verify: VerifyRealmJwt;
  /** The fugue-platform realm issuer the JWT must declare (FR-306). */
  readonly expectedIss: string;
  /** The audience this host must appear in — `fugue-host` (FR-306). */
  readonly expectedAud: string;
  /**
   * AUTHORIZATION policy for user-initiated runs: may `user` run/see DAGs
   * owned by `dagTeam`? REQUIRED, not optional — wiring a verifier without
   * deciding this policy would silently activate a latent any-user-runs-any-DAG
   * grant (consuming the team's concurrency permits, LLM budget, and circuit
   * headroom; the broker's scope gate only protects downstream Graph/Dynamics
   * hops, not DAG execution). Making it a required member of the SAME group as
   * the verifier forces the decision at the wiring site, in types.
   * `realmUserIdentityOf` captures it onto the `user` identity's `canRunDag`,
   * which `canAccessDag` delegates to.
   */
  readonly authorizeUserRun: (user: AuthenticatedUser, dagTeam: Team) => boolean;
}

/**
 * THE one mapping from a signature-verified realm JWT to the `user`
 * `AuthIdentity`, shared by both inbound shells (the auth middleware and the
 * supervisor's `authenticateIdentity`). It runs the claim policy
 * (`validateRealmJwtClaims`, which parses the required Entra principal) and
 * builds the identity from the branded `AuthenticatedUser`: the user's `sub`,
 * `azp` and Entra principal as attribution only, and `canRunDag` capturing the
 * wiring site's policy over the very principal this token authenticated. No
 * user bearer token is carried (FR-004). A refused token returns the typed
 * `AuthError`, which each shell maps to its own 401.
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

/** Re-export for callers that want the claim shapes by name. */
export type { RealmJwtClaims, SignatureVerifiedClaims, AuthenticatedUser };

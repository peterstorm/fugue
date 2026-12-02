/**
 * Auth domain — pure types and functions for the host's inbound auth.
 *
 * The auth model has THREE inbound identities (see `AuthIdentity`):
 * - ADMIN_TOKEN (env var) = root of trust, full access, used to provision teams.
 * - Team tokens = generated per-team, stored hashed in Redis, scoped to team's DAGs.
 * - User (OIDC) = a human authenticated via a fugue-platform realm JWT, verified
 *   by the injected JWKS verifier then claim-validated here (`SignatureVerifiedClaims`
 *   → `AuthenticatedUser`). The user's `sub` is threaded into the run `origin` as
 *   attribution only: the broker mints every hop with the agent's own
 *   client_credentials assertion, and no user bearer is retained (FR-004).
 *
 * All functions here are pure — no I/O, no Redis, no crypto side effects (the
 * branding constructors only stamp a phantom type). The imperative shell
 * (middleware, handlers) calls these for decisions.
 */

import { base64url } from "./base64url.js";
import { match, P } from "ts-pattern";
import { err, ok, type Result } from "@fuguejs/framework";
import type { EntraObjectId, EntraPrincipal, RealmSubject } from "./run-authority-contract.js";

// ── Branded Types ──────────────────────────────────────────────────────────

/**
 * An inbound string matching the team-token SHAPE (`fug_` prefix + minimum
 * length). Shape is ALL this brand asserts — an attacker-supplied
 * `fug_aaaa…` inhabits it. Produced by the `isTeamTokenShape` guard; safe to
 * use only for routing + hash-lookup (resolution is hash-based, so a forged
 * shape resolves to nothing).
 */
export type TeamTokenShaped = string & { readonly __shapeBrand: "TeamTokenShaped" };

/**
 * A raw team token as returned to the admin (shown once, never stored raw).
 * Subtype of `TeamTokenShaped` that ADDITIONALLY encodes "carries full
 * entropy" — its only producer is `formatToken`, which enforces the 32-byte
 * input. Keeping the two brands distinct stops an inbound shape-checked string
 * from being passed where a generated, full-entropy token is required.
 */
export type TeamToken = TeamTokenShaped & { readonly __brand: "TeamToken" };

/** SHA-256 hash of a token — this is what's stored in Redis */
export type TokenHash = string & { readonly __brand: "TokenHash" };

declare const __teamBrand: unique symbol;

/**
 * A team identifier — the unit the host authorizes on (`canAccessDag` keys on
 * team equality; tokens, the JWT `teams` claim, DAG ownership, and a `Tenant`'s
 * owning team are all teams). Branded so a team can never be confused at a type
 * level with another identifier (a `clientId`, a `sub`, an `AgentClientId`): the
 * load-bearing `tenant.team === dagTeam` / `canAccessDag` comparisons are now
 * `Team === Team`, not bare-string equality a refactor could silently misalign.
 *
 * A PURE brand (like `AuthenticatedUser`): `markTeam` stamps the
 * phantom type without runtime validation — team values arrive already-trusted
 * from their own boundaries (a verified JWT claim, a stored token grant, the
 * registry config, a loaded DAG). The brand asserts PROVENANCE ("this string came
 * through a team boundary"), not a shape; it carries no self-protection beyond
 * that and erases at runtime, so it is behaviourally identical to the string.
 */
export type Team = string & { readonly [__teamBrand]: void };

/**
 * Brand a string as a `Team`. A pure cast — no validation — so it never changes
 * runtime behaviour; it only records that the value crossed a team boundary so
 * downstream authz compares like-typed values. Use this ONLY where the value is
 * already CANONICAL (a value persisted/stored in canonical form being restored).
 * For values entering from an ingestion boundary, use `canonicalTeam` so they
 * `===`-match their registered counterpart.
 */
export const markTeam = (s: string): Team => s as Team;

/**
 * The SINGLE canonicalization rule for a team identifier: trim surrounding
 * whitespace and lowercase. `canAccessDag` compares teams with strict `===`, and
 * every team WRITE path stores this canonical form, so the rule lives in ONE place
 * (here) rather than re-inlined as `.trim().toLowerCase()` at each boundary where
 * it could silently drift. String-level so callers that ALSO shape-validate the
 * name (e.g. `http/handlers/admin/teams.ts`, the bootstrap parser) can reuse it before their regex.
 */
export const canonicalizeTeamName = (s: string): string => s.trim().toLowerCase();

/**
 * Brand a team value arriving from an INGESTION boundary as a CANONICAL `Team`.
 *
 * Unlike `markTeam` (a pure provenance stamp), this canonicalizes first. Use it
 * where the value enters from outside in possibly-non-canonical form — a verified
 * JWT `teams` claim, a `fugue.yaml` `team:` field — so it `===`-matches its
 * registered (always-canonical) counterpart in `canAccessDag`. A non-canonical
 * value here (`"Team-A"` vs a registered `"team-a"`) would otherwise mismatch and
 * wrongly 403 a legitimate caller (fail-closed, but a confusing availability bug).
 */
export const canonicalTeam = (s: string): Team => markTeam(canonicalizeTeamName(s));

/**
 * The Keycloak client id an agent acts AS — the identity the capability gate's
 * assigned scopes (`gateAdmitted`), the token-cache identity, and the audit `azp` are
 * all keyed on. It is the REAL Keycloak agent-type client id (e.g.
 * `fugue-agent-mail`), resolved from a DAG id through the config-mapped
 * `AgentClientMap` by `agentClientIdForDag` (FR-040, ADR-0056). The DAG-id
 * placeholder is gone: a DAG with no mapping fails closed (no identity
 * passthrough), so a node can never mint as the wrong/absent client.
 *
 * The brand keeps an arbitrary string (e.g. the user's `sub`, or the frontend
 * `azp`) out of every agent-client-keyed lookup: the value is minted only by
 * `parseAgentClientId` below (through `agentClientIdForDag` at run admission)
 * and carried on the run's authority from there. It cannot be load-bearing at the FRAMEWORK seam
 * (`InvocationOrigin.agentClientId` is a framework type and stays plain
 * `string` — the framework port must not depend on this host-only
 * Keycloak-client brand), so host code reads the agent client from the run's
 * authority, never back off the framework origin. `AGENT_CLIENT_SCOPES` config
 * keys are REAL client ids (not dag ids).
 */
export type AgentClientId = string & { readonly __brand: "AgentClientId" };

/**
 * The config-mapped DAG-id → real-Keycloak-agent-client-id registry (FR-040,
 * ADR-0056 Variant A: one Keycloak service-account client per agent TYPE). Keys
 * are DAG ids; values are the real client ids (`fugue-agent-mail`, …) on which
 * `AGENT_CLIENT_SCOPES` and `KEYCLOAK_AGENT_CLIENT_CREDENTIALS` are keyed. A DAG
 * id absent from this map has NO agent client — its origin resolution fails
 * closed (see `agentClientIdForDag`).
 */
export type AgentClientMap = Readonly<Record<string, string>>;

/** Why a string is no agent client id: it is empty. */
export type AgentClientIdInvalid = { readonly kind: "agent-client-id-invalid" };

/**
 * THE one parser of `AgentClientId`: a non-empty Keycloak client id (the one
 * invariant an `AGENT_CLIENT_MAP` value carries). Every brand on the type is
 * minted here: `agentClientIdForDag` at admission, and the run store, the
 * HostError snapshot and the identity topology reading an id back, so the
 * brand means the same thing on every path.
 */
export const parseAgentClientId = (raw: string): Result<AgentClientId, AgentClientIdInvalid> =>
  raw.length > 0 ? ok(raw as AgentClientId) : err({ kind: "agent-client-id-invalid" });

/**
 * THE source producer of `AgentClientId` (the inbound boundary): resolves a DAG
 * id to its REAL Keycloak agent-type client id via the config-mapped
 * `AgentClientMap` (FR-040, ADR-0056). The map is INJECTED (it comes from host
 * config, `AGENT_CLIENT_MAP`), keeping this function pure.
 *
 * FAIL CLOSED (FR-040): a DAG id with no mapping returns `undefined` — first-
 * class ABSENCE, not the identity-function passthrough that would silently mint
 * as the dag-id-named (wrong/absent) client. The call site treats `undefined`
 * as "no agent identity for this run" and refuses rather than fabricate one.
 */
export const agentClientIdForDag = (
  map: AgentClientMap,
  dagId: string,
): AgentClientId | undefined => {
  // Own-property lookup only — never resolve an inherited Object.prototype key
  // (`__proto__`, `constructor`, `toString`, …) to a client id; an unmapped DAG
  // resolves to first-class ABSENCE (fail-closed), keeping the `AgentClientId`
  // brand honest. Matches the sibling guard in `parseApproverTeams` (hitl/identity.ts).
  const clientId = Object.hasOwn(map, dagId) ? map[dagId] : undefined;
  const parsed = clientId === undefined ? undefined : parseAgentClientId(clientId);
  return parsed?.ok === true ? parsed.value : undefined;
};

// ── Token Grant (stored in Redis) ──────────────────────────────────────────

/**
 * What a resolved team token grants access to.
 * Stored as JSON value in Redis keyed by the token's hash.
 */
export interface TokenGrant {
  readonly team: Team;
  readonly label: string;
  readonly createdAt: number;
}

// ── Auth Identity (resolved at request time) ───────────────────────────────

/**
 * The identity resolved from a bearer token during a request.
 * Set on Hono context for downstream handlers.
 *
 * Variants:
 * - `admin` — root of trust (ADMIN_TOKEN env var), full access.
 * - `team`  — opaque `fug_` team token, scoped to the team's DAGs.
 * - `user`  — a human authenticated via a fugue-platform realm OIDC JWT
 *   (FR-306/FR-307). `sub` is the user's subject; `azp` is the
 *   authorized party (the OIDC client that minted the token); `entra` is the
 *   realm's REQUIRED Entra principal (`entra_oid`, `entra_tid`), the person
 *   the run is attributed to and the binding target of a delegated Entra
 *   token (FR-009, FR-020). Its fields make `AuthIdentity` assignable to the
 *   planner's structural `RunAuthorityIdentity`. This identity
 *   is established at the inbound boundary so the user's subject attributes
 *   the run: the run's origin carries `sub` as attribution only, and the
 *   broker mints the agent's own client_credentials assertion for every hop.
 *   Inbound user JWT verification is LIVE (gated on `REALM_JWT_ISSUER`). The
 *   verified bearer itself is not carried: no user bearer token is retained,
 *   registered or bound for any run (FR-004).
 *
 *   `canRunDag` is the user-run AUTHORIZATION POLICY, captured at the single
 *   construction site (`realmUserIdentityOf`) from the REQUIRED
 *   `RealmJwtDeps.authorizeUserRun` member. Pairing the policy with the
 *   verifier (and carrying it on the identity) makes "verifier wired but
 *   user-run authorization undecided" UNREPRESENTABLE — the same move as
 *   `MintingAuthority`/`RealmJwtDeps` themselves. `canAccessDag` delegates its
 *   `user` branch here.
 */
export type AuthIdentity =
  | { readonly kind: "admin" }
  | { readonly kind: "team"; readonly team: Team; readonly label: string }
  | {
      readonly kind: "user";
      readonly sub: RealmSubject;
      readonly azp: string;
      readonly entra: EntraPrincipal;
      /** May this user run/see DAGs owned by `dagTeam`? Provided by `RealmJwtDeps.authorizeUserRun`. */
      readonly canRunDag: (dagTeam: Team) => boolean;
    };

/**
 * A Teams user who clicked a review card's button (FR-041). NOT an
 * `AuthIdentity`: a Bot Framework card click carries only the clicker's Entra
 * object id (`from.aadObjectId`, parsed by `parseEntraObjectId`), never a realm
 * token, so there is no realm subject, `azp` or tenant to attribute — and none
 * is fabricated. `canRunDag` tests a DAG-owning team against the approver's
 * config-mapped membership (`HITL_APPROVER_TEAMS`); `canAccessDag` delegates to
 * it exactly as it does for a realm user, so both approval paths share one
 * authorization predicate. Built only by `teamsApproverIn` (hitl/identity.ts).
 */
export type TeamsApprover = {
  readonly kind: "teams-approver";
  readonly aadObjectId: EntraObjectId;
  readonly canRunDag: (dagTeam: Team) => boolean;
};

// ── Realm JWT Claims (validated fugue-platform OIDC token) ─────────────────

/**
 * The audience claim of an OIDC token. Keycloak emits `aud` as either a single
 * string or an array of strings depending on how many audiences are mapped, so
 * both shapes are modelled and handled by the validator.
 */
export type JwtAudience = string | readonly string[];

/**
 * The subset of fugue-platform realm JWT claims this host validates.
 *
 * IMPORTANT: this type describes claims whose SIGNATURE HAS ALREADY BEEN
 * VERIFIED by the injected verifier. It is NOT a trust assertion on its own —
 * `validateRealmJwtClaims` still enforces iss/aud/exp before any claim is used.
 *
 * - `iss` — token issuer (must equal the fugue-platform realm issuer URL).
 * - `aud` — intended audience(s) (must contain `fugue-host`).
 * - `exp` — expiry as a UNIX timestamp in SECONDS (OIDC convention).
 * - `sub` — the authenticated user's subject (stable user id).
 * - `azp` — authorized party: the OIDC client id the token was minted for.
 * - `teams` — the user's team memberships, a realm-mapped multi-valued claim
 *   (FR-020). The host authorizes a user run by checking the run's DAG-owning
 *   team against this list (FR-021). The decision is STATELESS — derived purely
 *   from the verified token, never a per-request datastore lookup (FR-022). A
 *   user with no teams (empty list) can access no team's DAGs — fail-closed.
 * - `entra_oid` / `entra_tid` — the user's Entra object id and tenant (GUIDs),
 *   mapped by the realm from its Entra identity provider. REQUIRED: the realm
 *   sources every Fugue user through Entra, and the host binds a delegated
 *   Entra token to the realm user only on equal oid and tid (FR-009); a token
 *   without them is refused (`entra-principal-invalid`).
 */
export interface RealmJwtClaims {
  readonly iss: string;
  readonly aud: JwtAudience;
  readonly exp: number;
  readonly sub: string;
  readonly azp: string;
  readonly teams: readonly Team[];
  readonly entra_oid: string;
  readonly entra_tid: string;
}

// ── Signature-verified claims & authenticated user (branded) ──────────────

declare const __sigVerifiedBrand: unique symbol;
declare const __authUserBrand: unique symbol;

/**
 * `RealmJwtClaims` whose JWT SIGNATURE HAS BEEN VERIFIED by the JWKS-backed
 * verifier port. Hard-branded (a `unique symbol`, like `RunId`): a plain claims
 * object — e.g. `JSON.parse(atob(token.split(".")[1]))` from an UNVERIFIED token
 * — does NOT inhabit this type, so it cannot be passed where verified claims are
 * required. The brand encodes the fact the comment used to assert: that signature
 * verification happened FIRST. The ONLY producer is `markSignatureVerified`,
 * which the verifier port (and test fakes standing in for it) call — making every
 * "trust this token" decision a single, greppable, reviewable site rather than an
 * implicit convention spread across endpoint authors.
 */
export type SignatureVerifiedClaims = RealmJwtClaims & { readonly [__sigVerifiedBrand]: void };

/**
 * The result of fully authenticating a realm JWT: signature verified AND
 * iss/aud/exp policy satisfied. Hard-branded and produced ONLY by
 * `validateRealmJwtClaims`, so a bare `{ sub, azp }` (indistinguishable from
 * unvalidated strings) can never be mistaken for an authenticated principal. The
 * `sub`/`azp`/`entra` are read off it at the one trusted construction site
 * (`realmUserIdentityOf`, shared by both inbound shells) to build the `user`
 * `AuthIdentity`.
 */
export type AuthenticatedUser = {
  readonly sub: RealmSubject;
  readonly azp: string;
  /** The realm's Entra principal (`entra_oid`, `entra_tid`), parsed and required. */
  readonly entra: EntraPrincipal;
  /**
   * The verified user's team memberships (FR-020/FR-021). The user-run
   * authorization policy (`RealmJwtDeps.authorizeUserRun`) tests the run's
   * DAG-owning team against this list — STATELESS, no datastore lookup
   * (FR-022). An empty list means the user is in no team and so can run no
   * team's DAGs (fail-closed).
   */
  readonly teams: readonly Team[];
} & {
  readonly [__authUserBrand]: void;
};

/**
 * Brand raw claims as signature-verified. This is the trust boundary's single
 * entry point: ONLY the JWKS signature verifier (and the fakes that substitute
 * for it in tests) may call it, and only AFTER cryptographically verifying the
 * token's signature against the realm's keys. Calling it on unverified claims is
 * a deliberate forgery of the brand — visible in review, never accidental.
 */
export const markSignatureVerified = (claims: RealmJwtClaims): SignatureVerifiedClaims =>
  claims as SignatureVerifiedClaims;

/**
 * Brand a validated principal. @internal — only `validateRealmJwtClaims`
 * constructs an `AuthenticatedUser`, AFTER the iss/aud/exp checks pass.
 */
export const markAuthenticatedUser = (user: {
  readonly sub: RealmSubject;
  readonly azp: string;
  readonly entra: EntraPrincipal;
  readonly teams: readonly Team[];
}): AuthenticatedUser => user as AuthenticatedUser;

// ── Authorization (pure) ───────────────────────────────────────────────────

/**
 * Can the given identity access a DAG owned by `dagTeam`?
 *
 * Rules:
 * - Admin can access anything.
 * - Team identity can only access DAGs owned by that team.
 * - User identity (fugue-platform JWT) delegates to the `canRunDag` policy the
 *   identity carries — captured by `realmUserIdentityOf` from the REQUIRED
 *   `RealmJwtDeps.authorizeUserRun` member. A user identity cannot exist
 *   without a wired `realmJwt` group, and the group cannot be constructed
 *   without deciding the policy, so "verifier wired but user-run authorization
 *   undecided" is unrepresentable — wiring the future JWKS verifier FORCES the
 *   authorization decision at the same construction site, in types rather than
 *   mirrored SECURITY comments. The user's downstream authorization is
 *   additionally enforced per-hop by the capability authority
 *   (`adapters/capability-authority.ts`); this predicate gates DAG execution and
 *   static capabilities, which the broker's scope gate does not cover.
 * - A Teams card approver (`TeamsApprover`, FR-041) delegates the same way, to
 *   its config-mapped membership: the button path and the HTTP approve path
 *   share this one predicate.
 */
export const canAccessDag = (identity: AuthIdentity | TeamsApprover, dagTeam: Team): boolean =>
  match(identity)
    .with({ kind: "admin" }, () => true)
    .with({ kind: "team" }, (t) => t.team === dagTeam)
    .with({ kind: P.union("user", "teams-approver") }, (member) => member.canRunDag(dagTeam))
    .exhaustive();

// ── Token Generation (pure computation, randomness injected) ───────────────

/** Prefix for Fugue team tokens — makes them greppable in logs/configs */
export const TOKEN_PREFIX = "fug_";

/** Minimum token length (prefix + 43 chars of base64url from 32 bytes) */
export const TOKEN_MIN_LENGTH = TOKEN_PREFIX.length + 43;

/** Required entropy for a team token — 32 bytes → 43 base64url chars. */
const TOKEN_RANDOM_BYTES = 32;

/**
 * Construct a TeamToken from a prefix + random bytes (base64url encoded).
 * The randomness is injected — this function just formats.
 *
 * Enforces the 32-byte input: the `TeamToken` brand encodes "carries full
 * entropy", so producing one from short input would forge the brand at its
 * origin. A wrong length throws (a wiring bug, not a runtime input) rather than
 * silently minting a weak token.
 *
 * @param randomBytes - exactly 32 bytes of cryptographic randomness
 */
export const formatToken = (randomBytes: Uint8Array): TeamToken => {
  if (randomBytes.length !== TOKEN_RANDOM_BYTES) {
    throw new Error(
      `formatToken: expected ${TOKEN_RANDOM_BYTES} random bytes, got ${randomBytes.length} — ` +
        `the TeamToken brand requires full entropy`,
    );
  }
  const encoded = base64url(randomBytes);
  return `${TOKEN_PREFIX}${encoded}` as TeamToken;
};

/**
 * Type guard: validates that a string has the team token shape (prefix + minimum length).
 * Does NOT check if the token exists — that's the store's job — and does NOT
 * assert entropy: it narrows to `TeamTokenShaped`, never to `TeamToken` (whose
 * brand means "generated with full entropy" and is minted only by `formatToken`).
 */
export const isTeamTokenShape = (s: string): s is TeamTokenShaped =>
  s.startsWith(TOKEN_PREFIX) && s.length >= TOKEN_MIN_LENGTH;

// ── Hashing (pure — crypto.subtle is deterministic for same input) ─────────

/**
 * Hash a token using SHA-256 for storage.
 * Tokens are high-entropy (32 random bytes), so no salt is needed.
 *
 * NOTE: This is an async function because Web Crypto API is async.
 * It's still deterministic (same input → same output).
 */
export const hashToken = async (token: string): Promise<TokenHash> => {
  const encoder = new TextEncoder();
  const data = encoder.encode(token);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  const hashArray = new Uint8Array(hashBuffer);
  return hexEncode(hashArray) as TokenHash;
};

// ── Realm JWT verifier port (signature verification — injected, never hardcoded) ──

/**
 * Reason a signature verifier could not produce verified claims. `invalid` is a
 * client fault (bad signature / unparsable token) → 401; `unavailable` is an
 * infrastructure fault (JWKS fetch failed, key rotation in flight) → 503,
 * mirroring the Redis-unavailable branch. The verifier MUST fail closed.
 *
 * A DOMAIN type (not a middleware detail): the pure claim validator and every
 * adapter implement against it, so it belongs where the auth model lives.
 */
export type JwtVerifyError =
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "unavailable"; readonly reason: string };

/**
 * Port for verifying a JWT's SIGNATURE and returning its (now branded) claims.
 * The real implementation is JWKS-backed (keys fetched from the realm, never
 * hardcoded); tests inject a fake. This port is the ONLY producer of
 * `SignatureVerifiedClaims` (it calls `markSignatureVerified` AFTER checking the
 * signature) — and `validateRealmJwtClaims` accepts only that brand, so the
 * "signature first" ordering is enforced by the type system, not convention.
 */
export type VerifyRealmJwt = (token: string) => Promise<Result<SignatureVerifiedClaims, JwtVerifyError>>;

// ── Helpers ────────────────────────────────────────────────────────────────

/** Encode bytes as lowercase hex string */
const hexEncode = (bytes: Uint8Array): string =>
  Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

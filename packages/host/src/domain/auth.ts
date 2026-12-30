/**
 * Auth domain — pure types and functions for the host's inbound auth.
 *
 * Three inbound identities (see `AuthIdentity`):
 * - ADMIN_TOKEN (env var) = root of trust, full access, used to provision teams.
 * - Team tokens = generated per-team, stored as a digest in Redis (domain/token-digest.ts), scoped to team's DAGs.
 * - User (OIDC) = a human authenticated via a fugue-platform realm JWT. The user's
 *   `sub` is attribution only: the broker mints every hop with the agent's own
 *   client_credentials assertion, and no user bearer is retained (FR-004).
 */

import { base64url } from "./base64url.js";
import { match, P } from "ts-pattern";
import { err, ok, type Result } from "@fuguejs/framework";
import type { EntraObjectId, EntraPrincipal, RealmSubject } from "./run-authority-contract.js";
import type { TelegramUserId } from "./telegram-id.js";

// ── Branded Types ──────────────────────────────────────────────────────────

/**
 * An inbound string matching the team-token shape (`fug_` prefix + minimum
 * length). Shape is all this brand asserts — an attacker-supplied `fug_aaaa…`
 * inhabits it. Safe only for routing and the store's digest lookup (a forged
 * shape resolves to nothing).
 */
export type TeamTokenShaped = string & { readonly __shapeBrand: "TeamTokenShaped" };

/**
 * A raw team token as returned to the admin (shown once, never stored raw).
 * Additionally encodes "carries full entropy" — its only producer is
 * `formatToken` — so an inbound shape-checked string cannot stand in for it.
 */
export type TeamToken = TeamTokenShaped & { readonly __brand: "TeamToken" };

declare const __teamBrand: unique symbol;

/**
 * A team identifier — the unit the host authorizes on (`canAccessDag` keys on
 * team equality). A pure provenance brand: no runtime validation, it records that
 * the value crossed a team boundary so authz compares `Team === Team`.
 */
export type Team = string & { readonly [__teamBrand]: void };

/**
 * Brand a string as a `Team` without canonicalizing. Use only for values already
 * in canonical form (restored from storage); ingestion boundaries use `canonicalTeam`.
 */
export const markTeam = (s: string): Team => s as Team;

/**
 * The single canonicalization rule for a team identifier: trim and lowercase.
 * `canAccessDag` compares with strict `===` and every team write stores this form.
 */
export const canonicalizeTeamName = (s: string): string => s.trim().toLowerCase();

/**
 * Brand a team value from an ingestion boundary (a JWT `teams` claim, a
 * `fugue.yaml` `team:`) as canonical, so `"Team-A"` matches a registered
 * `"team-a"` instead of wrongly 403ing.
 */
export const canonicalTeam = (s: string): Team => markTeam(canonicalizeTeamName(s));

/**
 * The real Keycloak agent-type client id an agent acts as (e.g.
 * `fugue-agent-mail`), resolved from a DAG id by `agentClientIdForDag` (FR-040,
 * ADR-0056). The brand keeps arbitrary strings (a user's `sub`, a frontend `azp`)
 * out of agent-client-keyed lookups. The framework's
 * `InvocationOrigin.agentClientId` stays plain `string`, so host code reads the
 * agent client from the run's authority, never back off the framework origin.
 */
export type AgentClientId = string & { readonly __brand: "AgentClientId" };

/**
 * DAG id → real Keycloak agent client id (FR-040, ADR-0056 Variant A: one
 * service-account client per agent type). An absent DAG id has no agent client.
 */
export type AgentClientMap = Readonly<Record<string, string>>;

export type AgentClientIdInvalid = { readonly kind: "agent-client-id-invalid" };

/** The one parser of `AgentClientId`: a non-empty Keycloak client id. */
export const parseAgentClientId = (raw: string): Result<AgentClientId, AgentClientIdInvalid> =>
  raw.length > 0 ? ok(raw as AgentClientId) : err({ kind: "agent-client-id-invalid" });

/**
 * Resolve a DAG id to its agent client id via the injected map (FR-040). Fails
 * closed: an unmapped DAG returns `undefined`, never a dag-id-named passthrough.
 */
export const agentClientIdForDag = (
  map: AgentClientMap,
  dagId: string,
): AgentClientId | undefined => {
  // Own-property lookup only — never resolve an inherited Object.prototype key
  // (`__proto__`, `constructor`, …) to a client id.
  const clientId = Object.hasOwn(map, dagId) ? map[dagId] : undefined;
  const parsed = clientId === undefined ? undefined : parseAgentClientId(clientId);
  return parsed?.ok === true ? parsed.value : undefined;
};

// ── Token Grant (stored in Redis) ──────────────────────────────────────────

/** What a resolved team token grants; stored as JSON keyed by the token's digest. */
export interface TokenGrant {
  readonly team: Team;
  readonly label: string;
  readonly createdAt: number;
}

// ── Auth Identity (resolved at request time) ───────────────────────────────

/**
 * The identity resolved from a bearer token during a request.
 *
 * - `admin` — root of trust (ADMIN_TOKEN env var), full access.
 * - `team`  — opaque `fug_` team token, scoped to the team's DAGs.
 * - `user`  — a realm OIDC user (FR-306/FR-307). `entra` is the realm's required
 *   Entra principal, the binding target of a delegated Entra token (FR-009,
 *   FR-020). No user bearer is retained (FR-004). `canRunDag` is the user-run
 *   authorization policy captured at `realmUserIdentityOf` from the required
 *   `RealmJwtDeps.authorizeUserRun`, so "verifier wired but authorization
 *   undecided" is unrepresentable.
 */
export type AuthIdentity =
  | { readonly kind: "admin" }
  | { readonly kind: "team"; readonly team: Team; readonly label: string }
  | {
      readonly kind: "user";
      readonly sub: RealmSubject;
      readonly azp: string;
      readonly entra: EntraPrincipal;
      readonly canRunDag: (dagTeam: Team) => boolean;
    };

/**
 * A Teams user who clicked a review card's button (FR-041). Not an
 * `AuthIdentity`: a card click carries only the clicker's Entra object id, so no
 * realm subject, `azp` or tenant is fabricated. `canRunDag` tests the teams the
 * approver was found to approve for (`HITL_APPROVER_TEAMS` or
 * `HITL_APPROVER_GROUPS`). Built only by `teamsApproverFor` (hitl/identity.ts).
 */
export type TeamsApprover = {
  readonly kind: "teams-approver";
  readonly aadObjectId: EntraObjectId;
  readonly canRunDag: (dagTeam: Team) => boolean;
};

/**
 * A listed Telegram user who pressed a review message's button (ADR-0138).
 * Built only by `telegramPresserIn` (hitl/identity.ts), from `HITL_TELEGRAM_APPROVERS`.
 */
export type TelegramApprover = {
  readonly kind: "telegram-approver";
  readonly telegramUserId: TelegramUserId;
  readonly canRunDag: (dagTeam: Team) => boolean;
};

// ── Realm JWT Claims (validated fugue-platform OIDC token) ─────────────────

/** Keycloak emits `aud` as a single string or an array depending on how many audiences are mapped. */
export type JwtAudience = string | readonly string[];

/**
 * The realm JWT claims this host validates. Describes claims whose signature
 * was already verified; `validateRealmJwtClaims` still enforces iss/aud/exp.
 *
 * - `exp` — UNIX seconds (OIDC convention).
 * - `teams` — realm-mapped memberships (FR-020); user-run authorization is
 *   stateless, derived from this list (FR-021, FR-022). Empty = no access.
 * - `entra_oid` / `entra_tid` — required: a delegated Entra token binds to the
 *   realm user only on equal oid and tid (FR-009); a token without them is
 *   refused (`entra-principal-invalid`).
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
 * `RealmJwtClaims` whose signature has been verified. Hard-branded: claims
 * decoded from an unverified token do not inhabit it. The only producer is
 * `markSignatureVerified`.
 */
export type SignatureVerifiedClaims = RealmJwtClaims & { readonly [__sigVerifiedBrand]: void };

/**
 * A fully authenticated realm JWT: signature verified and iss/aud/exp satisfied.
 * Produced only by `validateRealmJwtClaims`.
 */
export type AuthenticatedUser = {
  readonly sub: RealmSubject;
  readonly azp: string;
  readonly entra: EntraPrincipal;
  readonly teams: readonly Team[];
} & {
  readonly [__authUserBrand]: void;
};

/**
 * Brand raw claims as signature-verified — the trust boundary's single entry
 * point. Only the JWKS verifier (and its test fakes) may call it, after verifying
 * the signature.
 */
export const markSignatureVerified = (claims: RealmJwtClaims): SignatureVerifiedClaims =>
  claims as SignatureVerifiedClaims;

/** @internal — only `validateRealmJwtClaims` calls this, after the iss/aud/exp checks pass. */
export const markAuthenticatedUser = (user: {
  readonly sub: RealmSubject;
  readonly azp: string;
  readonly entra: EntraPrincipal;
  readonly teams: readonly Team[];
}): AuthenticatedUser => user as AuthenticatedUser;

// ── Authorization (pure) ───────────────────────────────────────────────────

/**
 * Can the identity access a DAG owned by `dagTeam`? Admin: always. Team: own
 * team only. User, Teams and Telegram approver: their carried `canRunDag` policy. Per-hop
 * downstream authorization is additionally enforced by the capability authority;
 * this predicate gates DAG execution and static capabilities.
 */
export const canAccessDag = (identity: AuthIdentity | TeamsApprover | TelegramApprover, dagTeam: Team): boolean =>
  match(identity)
    .with({ kind: "admin" }, () => true)
    .with({ kind: "team" }, (t) => t.team === dagTeam)
    .with({ kind: P.union("user", "teams-approver", "telegram-approver") }, (member) => member.canRunDag(dagTeam))
    .exhaustive();

// ── Token Generation (pure computation, randomness injected) ───────────────

/** Makes team tokens greppable in logs/configs. */
export const TOKEN_PREFIX = "fug_";

/** Prefix + 43 base64url chars from 32 bytes. */
export const TOKEN_MIN_LENGTH = TOKEN_PREFIX.length + 43;

const TOKEN_RANDOM_BYTES = 32;

/**
 * Format injected randomness as a `TeamToken`. A wrong length throws (a wiring
 * bug) rather than minting a weak token under the full-entropy brand.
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
 * Shape check only: does not check existence (the store's job) and narrows to
 * `TeamTokenShaped`, never `TeamToken`.
 */
export const isTeamTokenShape = (s: string): s is TeamTokenShaped =>
  s.startsWith(TOKEN_PREFIX) && s.length >= TOKEN_MIN_LENGTH;

// ── Realm JWT verifier port ────────────────────────────────────────────────

/**
 * `invalid` is a client fault (bad signature / unparsable) → 401; `unavailable`
 * is infrastructure (JWKS fetch failed) → 503. The verifier must fail closed.
 */
export type JwtVerifyError =
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "unavailable"; readonly reason: string };

/**
 * Verifies a JWT's signature (JWKS-backed; keys fetched from the realm, never
 * hardcoded) and returns branded claims. `validateRealmJwtClaims` accepts only
 * that brand, so "signature first" is enforced by the type system.
 */
export type VerifyRealmJwt = (token: string) => Promise<Result<SignatureVerifiedClaims, JwtVerifyError>>;

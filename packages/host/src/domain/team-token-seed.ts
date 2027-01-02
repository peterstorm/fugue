/**
 * Declarative team-token seeds (ADR-0064, #238). A bootstrap file maps each
 * team to either a pre-provided raw token (hashed by the store as a minted one
 * would be) or a digest object that restores a token record after a Redis loss
 * without putting the raw token in the host's configuration.
 *
 * Fail-closed: a malformed file aborts boot rather than half-seeding. Token
 * values and digests are never echoed in an error; only team names and field
 * names may appear.
 */

import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostError } from "./host-error.js";
import { markTeam, canonicalizeTeamName, isTeamTokenShape, TOKEN_MIN_LENGTH } from "./auth.js";
import type { Team, TeamTokenShaped } from "./auth.js";
import { digestKeySuffix, parseDigestKeySuffix } from "./token-digest.js";
import type { TokenDigest } from "./token-digest.js";

const fileError = (source: string, reason: string): Result<never, HostError> =>
  err({ kind: "config-invalid", message: `bootstrap '${source}': ${reason}` });

/** Same DNS-label shape the admin team-token path enforces. */
const TEAM_NAME_REGEX = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

const DIGEST_SEED_FIELDS = new Set(["digest", "label", "createdAt"]);
const LABEL_MAX_CHARS = 256;

/**
 * One bootstrap entry: a raw team token the store will digest, or a digest
 * already computed from a token whose raw value stays only with the client.
 */
export type TeamTokenSeed =
  | {
      readonly kind: "token";
      readonly team: Team;
      readonly token: TeamTokenShaped;
    }
  | {
      readonly kind: "digest";
      readonly team: Team;
      readonly digest: TokenDigest;
      readonly label?: string;
      readonly createdAt?: number;
    };

const parseDigestSeed = (
  source: string,
  team: string,
  value: unknown,
): Result<Extract<TeamTokenSeed, { readonly kind: "digest" }>, HostError> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return fileError(source, `team '${team}': must be a team-token string or an object { digest, label?, createdAt? }`);
  }
  const record = value as Record<string, unknown>;
  const unknown = Object.keys(record).find((key) => !DIGEST_SEED_FIELDS.has(key));
  if (unknown !== undefined) {
    return fileError(source, `team '${team}': unknown field '${unknown}' (only digest, label and createdAt are read)`);
  }
  if (typeof record.digest !== "string") {
    return fileError(source, `team '${team}': digest must be a string`);
  }
  const digest = parseDigestKeySuffix(record.digest);
  if (digest === undefined) {
    return fileError(
      source,
      `team '${team}': digest must be 64 lowercase hex characters or hmac-sha256:<kid>:<64 lowercase hex>`,
    );
  }
  let label: string | undefined;
  if (record.label !== undefined) {
    if (typeof record.label !== "string" || record.label.trim().length === 0 || record.label.length > LABEL_MAX_CHARS) {
      return fileError(source, `team '${team}': label must be a non-empty string of at most ${LABEL_MAX_CHARS} characters`);
    }
    label = record.label.trim();
  }
  if (record.createdAt !== undefined) {
    if (typeof record.createdAt !== "number" || !Number.isSafeInteger(record.createdAt) || record.createdAt < 0) {
      return fileError(source, `team '${team}': createdAt must be a non-negative safe integer`);
    }
  }
  return ok({
    kind: "digest",
    team: markTeam(team),
    digest,
    ...(label === undefined ? {} : { label }),
    ...(record.createdAt === undefined ? {} : { createdAt: record.createdAt as number }),
  });
};

/**
 * Parse a JSON object mapping `team` to a `fug_` raw token or a digest object.
 * Each token must have the `fug_` shape the inbound auth path pre-filters on;
 * each digest must be a key suffix this store can read. Team names are
 * canonicalized like the admin path; duplicate teams or digests are rejected.
 */
export const parseTeamTokensBootstrap = (
  source: string,
  raw: string,
): Result<readonly TeamTokenSeed[], HostError> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Never interpolate the parser error: a SyntaxError can quote part of a secret
    // token. The char length still tells an empty file from a malformed one
    // (keycloak-entra spec NFR-014).
    return fileError(source, `not valid JSON (${raw.length} chars)`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return fileError(source, "must be a JSON object mapping team → token or digest");
  }
  const seeds: TeamTokenSeed[] = [];
  const seenTeams = new Set<string>();
  const seenDigests = new Set<string>();
  for (const [rawTeam, value] of Object.entries(parsed as Record<string, unknown>)) {
    const team = canonicalizeTeamName(rawTeam);
    if (!TEAM_NAME_REGEX.test(team)) {
      return fileError(
        source,
        `team '${rawTeam}' is not a valid name (lowercase alphanumeric + hyphens, starting/ending alphanumeric)`,
      );
    }
    if (seenTeams.has(team)) {
      return fileError(source, `duplicate team '${team}'`);
    }
    seenTeams.add(team);

    if (typeof value === "string") {
      // Never interpolate the token value; name only the team.
      if (!isTeamTokenShape(value)) {
        return fileError(
          source,
          `team '${team}': token must have the team-token shape ('fug_' prefix + ≥${TOKEN_MIN_LENGTH} chars) so it resolves via the team-token auth path`,
        );
      }
      seeds.push({ kind: "token", team: markTeam(team), token: value });
      continue;
    }

    const seed = parseDigestSeed(source, team, value);
    if (!seed.ok) return seed;
    const digestKey = digestKeySuffix(seed.value.digest);
    if (seenDigests.has(digestKey)) {
      return fileError(source, `team '${team}': digest is already assigned to another team`);
    }
    seenDigests.add(digestKey);
    seeds.push(seed.value);
  }
  return ok(seeds);
};

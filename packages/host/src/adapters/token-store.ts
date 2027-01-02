/**
 * Token Store adapters — in-memory (tests) and Redis (production).
 *
 * The store owns its digest scheme (ADR-0113): the raw token is digested under
 * the host's TokenDigestPosture, bound to the store's tenant, and never stored.
 *
 * Security invariant (AD-4 / US2 / SC-001): every key is tenant-prefixed
 *   `fugue:<tenant>:…`. The per-tenant Redis ACL is scoped to `~fugue:<tenant>:*`,
 *   which is only sound if no key escapes the prefix. A store is bound to one
 *   `TenantId`, so a worker holding tenant A's store cannot name tenant B's keys.
 *
 * Redis key layout (per tenant):
 *   fugue:<tenant>:tokens:<digest>  →  JSON TokenGrant  (lookup by digest — hot path)
 *   fugue:<tenant>:teams:<team>     →  JSON { hash, retired?, grant }  (reverse index)
 *   fugue:<tenant>:teams-index      →  SET of team names   (enumeration index)
 *
 *   `<digest>` is `digestKeySuffix`: the SHA-256 hex of the token, or
 *   `hmac-sha256:<kid>:<hex>` under a keyring kid. A team record's `hash`
 *   names the digest its token is under, and `retired` every older digest a
 *   copy of the token's record may still sit under, so revocation deletes them
 *   all.
 *
 * Dual read and migrate on use (ADR-0113):
 *   `resolve` reads every digest the posture reads, in parallel (a known and an
 *   unknown token cost the same reads), and takes the first hit in lookup
 *   order. A hit under an older digest is moved to the active one: one guarded
 *   transaction (`setAllIfValues`, no Lua: the tenant ACL denies EVAL) checks
 *   that the team record and the old token record are unchanged, then writes
 *   both under the active digest; the old copies are deleted after. Two
 *   concurrent first uses commit once. A move never fails a request: its
 *   failures are logged and the token still authenticates.
 *
 * Revocation under a concurrent move:
 *   `revoke` deletes the token records a team record names, then deletes the
 *   team record only if it still holds the bytes it read (`compareAndDelete`).
 *   A move that committed in between changed it, so revoke reads it again and
 *   repeats; a revoke that deleted the old token record first makes the move's
 *   guard fail. Either way no token record outlives its team.
 *
 * Why a team-index set and not `SCAN fugue:<tenant>:teams:*`:
 *   the per-tenant ACL denies `scan`/`randomkey`/`dbsize`/`keys`, because key-pattern
 *   ACLs do not reliably scope keyspace enumeration across Redis/Valkey versions
 *   (see `supervisor/secrets/redis-acl.ts`). `listTeams` reads one ACL-scoped key,
 *   `fugue:<tenant>:teams-index`, via `SMEMBERS`: `SADD` on store, `SREM` on revoke.
 */

import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import { redisUnavailable, teamAlreadyExists } from "../domain/host-error.js";
import type { HostError } from "../domain/host-error.js";
import { canonicalizeTeamName, markTeam } from "../domain/auth.js";
import type { TeamTokenShaped, TokenGrant } from "../domain/auth.js";
import type { TenantId } from "../domain/cache-keys.js";
import {
  digestCensusOf,
  digestCensusReportsOf,
  digestKeySuffix,
  digestLabel,
  digestMigrationOf,
  digestStandingOf,
  parseDigestKeySuffix,
  retiredDigestsBesides,
  retiredDigestsOf,
  sameDigest,
  tokenDigestPostureReportOf,
  tokenDigestsOf,
} from "../domain/token-digest.js";
import type { DigestCensus, TokenDigest, TokenDigestPosture, TokenStoreReport } from "../domain/token-digest.js";
import type { TokenStorePort, TokenDigestCensusPort, RedisPort, RedisPersistent, LogPort } from "../ports.js";

/**
 * The Redis the token store needs: its plain commands, and the guarded
 * transaction a migration commits through. `tokenStoreRedisOf` proves the
 * transaction is present once, at wiring.
 */
export type TokenStoreRedis = Pick<
  RedisPort,
  "get" | "set" | "del" | "setNx" | "sAdd" | "sRem" | "sMembers" | "compareAndDelete"
> & {
  readonly setAllIfValues: NonNullable<RedisPort["setAllIfValues"]>;
};

/**
 * Narrow a Redis port to the token store's, at wiring. A port without the
 * guarded transaction is a wiring fault (every production adapter has it), so
 * it throws here, before the host serves, as `requireHitlRedisPort` does.
 */
export const tokenStoreRedisOf = (redis: RedisPort): TokenStoreRedis => {
  if (redis.setAllIfValues === undefined) {
    throw new Error("token store: the Redis port has no guarded transaction (setAllIfValues)");
  }
  return redis as TokenStoreRedis;
};

const tokenKeyPrefix = (tenant: TenantId): string => `fugue:${tenant}:tokens:`;
const teamKeyPrefix = (tenant: TenantId): string => `fugue:${tenant}:teams:`;

const tokenKey = (tenant: TenantId, digest: TokenDigest): string => `${tokenKeyPrefix(tenant)}${digestKeySuffix(digest)}`;
const teamKey = (tenant: TenantId, team: string): string => `${teamKeyPrefix(tenant)}${team}`;

const teamsIndexKey = (tenant: TenantId): string => `fugue:${tenant}:teams-index`;

/** Token and team records never expire: they live until revoked. */
const PERSISTENT: RedisPersistent = Object.freeze({ persist: true });

/** How many times revoke re-reads a team record a concurrent move changed. */
const REVOKE_ATTEMPTS = 3;

declare const __teamRecordBrand: unique symbol;

/**
 * A team's record: the digest its token is under, every older digest a copy of
 * the token's record may still sit under (until revoke deletes them), and the
 * team's grant. Built only by `teamRecordOf`, so `retired` never names the
 * live digest (a `finish` deletes the retired list, and must never delete the
 * live record) and never names one digest twice.
 */
type StoredTeamRecord = {
  readonly digest: TokenDigest;
  readonly retired: readonly TokenDigest[];
  readonly grant: TokenGrant;
} & { readonly [__teamRecordBrand]: "StoredTeamRecord" };

/** The only StoredTeamRecord builder: `retired` is every given list's digests, once each, without the live one. */
const teamRecordOf = (
  digest: TokenDigest,
  grant: TokenGrant,
  ...retired: readonly (readonly TokenDigest[])[]
): StoredTeamRecord =>
  ({ digest, retired: retiredDigestsBesides(digest, ...retired), grant }) as StoredTeamRecord;

const serializeTeamRecord = (record: StoredTeamRecord): string =>
  JSON.stringify({
    hash: digestKeySuffix(record.digest),
    ...(record.retired.length > 0 ? { retired: record.retired.map(digestKeySuffix) } : {}),
    grant: record.grant,
  });

/** Diagnostics can never replace the token store's typed Result contract. */
const reportTokenStore = (
  logger: LogPort | undefined,
  level: "info" | "warn" | "error",
  message: string,
  context: Record<string, unknown>,
): void => {
  try {
    logger?.[level](message, context);
  } catch {
    // unread-failure: logging must never replace the Result contract
  }
};

const parseJson = (json: string): Result<unknown, string> => {
  try {
    return ok(JSON.parse(json));
  } catch {
    return err("malformed JSON");
  }
};

/** A persisted JSON object's fields, or why the value is not an object. */
const objectFieldsOf = (value: unknown, what: string): Result<Record<string, unknown>, string> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? ok(value as Record<string, unknown>)
    : err(`${what} must be an object`);

/** Parse untrusted persisted bytes into the complete authorization grant. */
const parseTokenGrant = (value: unknown): Result<TokenGrant, string> => {
  const fields = objectFieldsOf(value, "grant");
  if (!fields.ok) return fields;
  const record = fields.value;
  if (
    typeof record.team !== "string" ||
    record.team.length === 0 ||
    canonicalizeTeamName(record.team) !== record.team ||
    typeof record.label !== "string" ||
    typeof record.createdAt !== "number" ||
    !Number.isFinite(record.createdAt)
  ) {
    return err("grant fields are invalid or the team is not canonical");
  }
  return ok({
    team: markTeam(record.team),
    label: record.label,
    createdAt: record.createdAt,
  });
};

const parseStoredTokenGrant = (json: string): Result<TokenGrant, string> => {
  const parsed = parseJson(json);
  return parsed.ok ? parseTokenGrant(parsed.value) : parsed;
};

/** A persisted digest key suffix, or why it is not one. */
const parseRecordedDigest = (value: unknown, field: string): Result<TokenDigest, string> => {
  const digest = typeof value === "string" ? parseDigestKeySuffix(value) : undefined;
  return digest === undefined ? err(`record ${field} is not a token digest`) : ok(digest);
};

const parseRetiredDigests = (value: unknown): Result<readonly TokenDigest[], string> => {
  if (value === undefined) return ok([]);
  if (!Array.isArray(value)) return err("record retired must be a list");
  const digests: TokenDigest[] = [];
  for (const entry of value as readonly unknown[]) {
    const digest = parseRecordedDigest(entry, "retired");
    if (!digest.ok) return digest;
    digests.push(digest.value);
  }
  return ok(digests);
};

const parseStoredTeamRecord = (json: string): Result<StoredTeamRecord, string> => {
  const parsed = parseJson(json);
  if (!parsed.ok) return parsed;
  const fields = objectFieldsOf(parsed.value, "record");
  if (!fields.ok) return fields;
  const record = fields.value;
  const digest = parseRecordedDigest(record.hash, "hash");
  if (!digest.ok) return digest;
  const retired = parseRetiredDigests(record.retired);
  if (!retired.ok) return retired;
  const grant = parseTokenGrant(record.grant);
  return grant.ok ? ok(teamRecordOf(digest.value, grant.value, retired.value)) : grant;
};

/** A read's value when it holds one: an absent key and an empty string are both "no record". */
const presentValue = (value: string | null): string | undefined => (value === null || value === "" ? undefined : value);

/** A team record as read: absent, present (with the exact bytes, for a guard), or unparsable. */
type TeamRecordRead =
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly json: string; readonly record: StoredTeamRecord }
  | { readonly kind: "corrupt"; readonly reason: string };

/** A team record a migration is decided over, with the exact bytes the move guards on. */
type OwningTeamRecord = StoredTeamRecord & { readonly json: string };

/** A token record found by `resolve`: the digest it is under and its exact bytes. */
type FoundTokenRecord = { readonly digest: TokenDigest; readonly json: string };

/** One revoke pass: done, or the team record changed under it and the pass must be repeated. */
type RevokePass = "revoked" | "changed";

// ── In-Memory Adapter (tests) ──────────────────────────────────────────────

/** In-memory token store for tests. Keys grants by the raw token: digests are the Redis adapter's concern. */
export const createInMemoryTokenStore = (
  seed: ReadonlyArray<{ team: string; token: TeamTokenShaped; grant: TokenGrant }> = [],
): TokenStorePort & { readonly _grants: ReadonlyMap<string, { token: TeamTokenShaped; grant: TokenGrant }> } => {
  const byToken = new Map<string, TokenGrant>();
  const byTeam = new Map<string, { token: TeamTokenShaped; grant: TokenGrant }>();

  for (const entry of seed) {
    byToken.set(entry.token, entry.grant);
    byTeam.set(entry.team, { token: entry.token, grant: entry.grant });
  }

  return {
    get _grants() {
      return byTeam as ReadonlyMap<string, { token: TeamTokenShaped; grant: TokenGrant }>;
    },

    resolve: async (token) => ok(byToken.get(token) ?? null),

    store: async (team, token, grant) => {
      if (byTeam.has(team)) {
        return err(teamAlreadyExists(team));
      }
      byToken.set(token, grant);
      byTeam.set(team, { token, grant });
      return ok(undefined);
    },

    listTeams: async () => ok(Array.from(byTeam.values()).map((v) => v.grant)),

    revoke: async (team) => {
      const entry = byTeam.get(team);
      if (entry) {
        byToken.delete(entry.token);
        byTeam.delete(team);
      }
      return ok(undefined);
    },
  };
};

// ── Redis Adapter (production) ─────────────────────────────────────────────

/** Redis-backed token store, bound to one tenant and one digest posture. */
export const createRedisTokenStore = (
  redis: TokenStoreRedis,
  tenant: TenantId,
  posture: TokenDigestPosture,
  logger?: LogPort,
): TokenStorePort & TokenDigestCensusPort => {
  const readTeamRecord = async (team: string): Promise<Result<TeamRecordRead, HostError>> => {
    const read = await redis.get(teamKey(tenant, team));
    if (!read.ok) return err(read.error);
    const json = presentValue(read.value);
    if (json === undefined) return ok({ kind: "absent" });
    const parsed = parseStoredTeamRecord(json);
    if (!parsed.ok) return ok({ kind: "corrupt", reason: parsed.error });
    if (parsed.value.grant.team !== team) return ok({ kind: "corrupt", reason: "grant team does not match the team" });
    return ok({ kind: "present", json, record: parsed.value });
  };

  /**
   * Every indexed team's record, or the first reason the set is incomplete: a
   * failed read, an index member without its record, a corrupt record. A
   * partial set is never answered as complete (the admin listing and the
   * census both depend on it).
   */
  const readIndexedTeamRecords = async (operation: string): Promise<Result<readonly StoredTeamRecord[], HostError>> => {
    const indexResult = await redis.sMembers(teamsIndexKey(tenant));
    if (!indexResult.ok) {
      return err(redisUnavailable(operation));
    }
    const records: StoredTeamRecord[] = [];
    for (const team of indexResult.value) {
      const read = await readTeamRecord(team);
      if (!read.ok) {
        return err(redisUnavailable(`${operation}: failed reading team '${team}'`));
      }
      if (read.value.kind === "absent") {
        reportTokenStore(logger, "warn", "[token-store] Team index points at missing team record — refusing partial listing", {
          team,
        });
        return err(redisUnavailable(`${operation}: missing team record for '${team}'`));
      }
      if (read.value.kind === "corrupt") {
        reportTokenStore(logger, "warn", "[token-store] Corrupt team index entry — refusing partial listing", {
          team,
          reason: read.value.reason,
        });
        return err(redisUnavailable(`${operation}: corrupt team record for '${team}'`));
      }
      records.push(read.value.record);
    }
    return ok(records);
  };

  /** Delete every older copy of a moved token's record. Best effort: revoke deletes them all anyway. */
  const dropRetired = async (team: string, retired: readonly TokenDigest[]): Promise<void> => {
    const [first, ...rest] = retired.map((digest) => tokenKey(tenant, digest));
    if (first === undefined) return;
    const dropped = await redis.del(first, ...rest);
    if (!dropped.ok) {
      // unread-failure: best effort only, revoke deletes these older records
      reportTokenStore(logger, "warn", "[token-store] Could not delete a migrated token's older records; revoke deletes them", { team });
    }
  };

  /**
   * Move a token record found under an older digest to the active one
   * (`digestMigrationOf` decides). Never fails the lookup: every failure is
   * logged, and the token keeps authenticating under its older digest.
   */
  const moveToActive = async (
    found: FoundTokenRecord,
    active: TokenDigest,
    retired: readonly TokenDigest[],
    grant: TokenGrant,
  ): Promise<void> => {
    const context = { team: grant.team, from: digestLabel(found.digest), to: digestLabel(active) };
    const read = await readTeamRecord(grant.team);
    if (!read.ok || read.value.kind === "corrupt") { // unread-failure: the migration is best effort and logs its failure
      reportTokenStore(logger, "warn", "[token-store] Could not read the team record to migrate a token record; it stays under its older digest", context);
      return;
    }
    const owner: OwningTeamRecord | undefined =
      read.value.kind === "present" ? { ...read.value.record, json: read.value.json } : undefined;
    await match(digestMigrationOf(found.digest, active, owner))
      // Unreachable from `resolve`, which moves only a non-active hit; the decision stays total.
      .with({ kind: "none" }, async () => {})
      .with({ kind: "unowned" }, async () => {
        reportTokenStore(logger, "warn", "[token-store] Found a token record its team record does not name; left in place", context);
      })
      .with({ kind: "finish" }, ({ teamRecord }) =>
        dropRetired(grant.team, retiredDigestsBesides(active, teamRecord.retired, retired)),
      )
      .with({ kind: "move" }, ({ teamRecord }) => commitMove(found, active, retired, teamRecord, context))
      .exhaustive();
  };

  /**
   * The `move`: both records under the active digest in one guarded
   * transaction, then the older copies deleted. The record's retired list is
   * the union of the one it held and the posture's: a copy under a kid since
   * dropped from the keyring stays named, so revoke still deletes it.
   */
  const commitMove = async (
    found: FoundTokenRecord,
    active: TokenDigest,
    postureRetired: readonly TokenDigest[],
    teamRecord: OwningTeamRecord,
    context: Record<string, unknown>,
  ): Promise<void> => {
    const { grant } = teamRecord;
    const moved = teamRecordOf(active, grant, teamRecord.retired, postureRetired);
    const teamK = teamKey(tenant, grant.team);
    const committed = await redis.setAllIfValues(
      [
        { key: teamK, expectedValue: teamRecord.json },
        { key: tokenKey(tenant, found.digest), expectedValue: found.json },
      ],
      [
        { key: teamK, value: serializeTeamRecord(moved), opts: PERSISTENT },
        { key: tokenKey(tenant, active), value: found.json, opts: PERSISTENT },
      ],
    );
    if (!committed.ok) {
      // unread-failure: the migration is best effort and logs its failure
      reportTokenStore(logger, "warn", "[token-store] Migrating a token record failed; it stays under its older digest", context);
      return;
    }
    // Not committed: a concurrent use moved it first, or a revoke removed it.
    if (!committed.value) return;
    reportTokenStore(logger, "info", "[token-store] Migrated a team-token record to the active digest", context);
    await dropRetired(grant.team, moved.retired);
  };

  /**
   * One revoke pass over a present team record: unlist the team, delete every
   * token record the record names, then delete the record only if it still
   * holds the bytes read. `changed` means a concurrent move rewrote it to name
   * a token record this pass did not delete, so the caller reads it again.
   */
  const revokePresent = async (team: string, json: string, record: StoredTeamRecord): Promise<Result<RevokePass, HostError>> => {
    // Unlist first, so a later failed delete fails toward "not listed".
    const indexResult = await redis.sRem(teamsIndexKey(tenant), team);
    if (!indexResult.ok) {
      return err(redisUnavailable("token-revoke-index"));
    }
    const tokenDelResult = await redis.del(
      tokenKey(tenant, record.digest),
      ...record.retired.map((digest) => tokenKey(tenant, digest)),
    );
    if (!tokenDelResult.ok) {
      return err(redisUnavailable("token-revoke-hash-delete"));
    }
    const teamDelResult = await redis.compareAndDelete(teamKey(tenant, team), json);
    if (!teamDelResult.ok) {
      return err(redisUnavailable("token-revoke-team-delete"));
    }
    return ok(teamDelResult.value ? "revoked" : "changed");
  };

  /** One revoke pass over whatever the team record is now. */
  const revokePass = async (team: string): Promise<Result<RevokePass, HostError>> => {
    const read = await readTeamRecord(team);
    if (!read.ok) {
      return err(redisUnavailable("token-revoke-lookup"));
    }
    return match(read.value)
      .with({ kind: "absent" }, async (): Promise<Result<RevokePass, HostError>> => {
        // Idempotent. Still SREM so a stale index member self-heals.
        const indexResult = await redis.sRem(teamsIndexKey(tenant), team);
        return indexResult.ok ? ok("revoked") : err(redisUnavailable("token-revoke-index"));
      })
      .with({ kind: "corrupt" }, async ({ reason }): Promise<Result<RevokePass, HostError>> => {
        reportTokenStore(logger, "error", "[token-store] Corrupt team index data in Redis — revocation failed", { team, reason });
        return err(redisUnavailable(`token-revoke: corrupt team index for '${team}' — manual cleanup required`));
      })
      .with({ kind: "present" }, ({ json, record }) => revokePresent(team, json, record))
      .exhaustive();
  };

  /** A complete revoke, retrying while a concurrent move rewrites the record under it. */
  const revokeTeam = async (team: string): Promise<Result<void, HostError>> => {
    for (let attempt = 0; attempt < REVOKE_ATTEMPTS; attempt++) {
      const pass = await revokePass(team);
      if (!pass.ok) return pass;
      if (pass.value === "revoked") return ok(undefined);
    }
    return err(redisUnavailable(`token-revoke: the record of team '${team}' kept changing`));
  };

  /** Who holds a token record under `digest`: nobody, this team, or another team. */
  const digestOwnerOf = async (
    team: string,
    digest: TokenDigest,
  ): Promise<Result<{ readonly kind: "none" } | { readonly kind: "same" } | { readonly kind: "other"; readonly team: string }, HostError>> => {
    const read = await redis.get(tokenKey(tenant, digest));
    if (!read.ok) return err(redisUnavailable("token-seed-record-lookup"));
    const json = presentValue(read.value);
    if (json === undefined) return ok({ kind: "none" });
    const parsed = parseStoredTokenGrant(json);
    if (!parsed.ok) return err(redisUnavailable("token-seed: corrupt token record"));
    return parsed.value.team === team ? ok({ kind: "same" }) : ok({ kind: "other", team: parsed.value.team });
  };

  const digestCollision = (team: string, ownerTeam: string): Result<never, HostError> =>
    err({ kind: "config-invalid", message: `token-seed: team '${team}' cannot take a digest already held by team '${ownerTeam}'` });

  /** Write a team record, its token record and its index entry, rolling back on failure. */
  const writeDigestRecord = async (team: string, digest: TokenDigest, grant: TokenGrant): Promise<Result<void, HostError>> => {
    const teamJson = serializeTeamRecord(teamRecordOf(digest, grant));
    const claim = await redis.setNx(teamKey(tenant, team), teamJson);
    if (!claim.ok) return err(redisUnavailable("token-seed-claim"));
    if (!claim.value) return err(teamAlreadyExists(team));
    const tokenSet = await redis.set(tokenKey(tenant, digest), JSON.stringify(grant));
    if (!tokenSet.ok) {
      const rollback = await redis.del(teamKey(tenant, team));
      if (!rollback.ok) {
        // unread-failure: the primary write error is the one reported
        reportTokenStore(logger, "error", "[token-store] CRITICAL: Failed to rollback team claim after a digest seed", { team });
      }
      return err(redisUnavailable("token-seed-record"));
    }
    const index = await redis.sAdd(teamsIndexKey(tenant), team);
    if (!index.ok) {
      const tokenRollback = await redis.del(tokenKey(tenant, digest));
      const teamRollback = await redis.del(teamKey(tenant, team));
      if (!tokenRollback.ok || !teamRollback.ok) { // unread-failure: the primary index error is the one reported
        reportTokenStore(logger, "error", "[token-store] CRITICAL: Failed to rollback after a digest seed index failure", { team });
      }
      return err(redisUnavailable("token-seed-index"));
    }
    return ok(undefined);
  };

  return {
    posture,

    resolve: async (token) => {
      const digests = tokenDigestsOf(posture, tenant, token);
      const reads = await Promise.all(
        digests.map(async (digest) => ({ digest, read: await redis.get(tokenKey(tenant, digest)) })),
      );
      // Every read must have succeeded; the hit is the first present record in lookup order.
      let hit: FoundTokenRecord | undefined;
      for (const { digest, read } of reads) {
        if (!read.ok) return err(redisUnavailable("token-resolve"));
        const json = presentValue(read.value);
        if (json !== undefined) hit ??= { digest, json };
      }
      if (hit === undefined) return ok(null);
      const parsed = parseStoredTokenGrant(hit.json);
      if (!parsed.ok) {
        reportTokenStore(logger, "error", "[token-store] Corrupt grant data in Redis", {
          digest: digestLabel(hit.digest),
          reason: parsed.error,
        });
        return err(redisUnavailable(`token-resolve: corrupt grant data under a ${digestLabel(hit.digest)} digest`));
      }
      const [active] = digests;
      if (!sameDigest(hit.digest, active)) {
        await moveToActive(hit, active, retiredDigestsOf(posture, tenant, token), parsed.value).catch((rejection: unknown) => {
          reportTokenStore(logger, "warn", "[token-store] Migrating a token record threw; it stays under its older digest", {
            team: parsed.value.team,
            error: rejection instanceof Error ? rejection.message : String(rejection),
          });
        });
      }
      return ok(parsed.value);
    },

    seedDigest: async (team, digest, grant) => {
      if (digestStandingOf(posture, digest) === "unreadable") {
        return err({ kind: "config-invalid", message: `token-seed: team '${team}' digest is not readable under this store's posture` });
      }
      if (grant.team !== team) {
        return err({ kind: "config-invalid", message: `token-seed: team '${team}' grant names another team` });
      }
      const existing = await readTeamRecord(team);
      if (!existing.ok) return err(redisUnavailable("token-seed-lookup"));
      if (existing.value.kind === "corrupt") return err(redisUnavailable(`token-seed: corrupt team record for '${team}'`));
      if (existing.value.kind === "present" && sameDigest(existing.value.record.digest, digest)) {
        const owner = await digestOwnerOf(team, digest);
        if (!owner.ok) return owner;
        if (owner.value.kind === "other") return digestCollision(team, owner.value.team);
        if (owner.value.kind === "none") {
          const written = await redis.set(tokenKey(tenant, digest), JSON.stringify(existing.value.record.grant));
          if (!written.ok) return err(redisUnavailable("token-seed-record"));
        }
        const indexed = await redis.sAdd(teamsIndexKey(tenant), team);
        return indexed.ok ? ok(undefined) : err(redisUnavailable("token-seed-index"));
      }
      const owner = await digestOwnerOf(team, digest);
      if (!owner.ok) return owner;
      if (owner.value.kind === "other") return digestCollision(team, owner.value.team);
      if (existing.value.kind === "present") {
        const revoked = await revokeTeam(team);
        if (!revoked.ok) return revoked;
      }
      return writeDigestRecord(team, digest, grant);
    },

    store: async (team, token, grant) => {
      const [digest] = tokenDigestsOf(posture, tenant, token);
      // SETNX claims the team: of two concurrent stores exactly one wins.
      const teamJson = serializeTeamRecord(teamRecordOf(digest, grant));
      const claimResult = await redis.setNx(teamKey(tenant, team), teamJson);
      if (!claimResult.ok) {
        return err(redisUnavailable("token-store-claim"));
      }
      if (!claimResult.value) {
        return err(teamAlreadyExists(team));
      }

      const grantJson = JSON.stringify(grant);
      const tokenSetResult = await redis.set(tokenKey(tenant, digest), grantJson);
      if (!tokenSetResult.ok) {
        const rollbackResult = await redis.del(teamKey(tenant, team));
        if (!rollbackResult.ok) {
          // unread-failure: the primary write error is the one reported
          reportTokenStore(logger, "error", "[token-store] CRITICAL: Failed to rollback team claim — team slot is occupied but token is not stored", {
            team,
            digest: digestLabel(digest),
          });
        }
        return err(redisUnavailable("token-store-set"));
      }

      // Indexed after the durable writes, so the index never names a team whose
      // keys do not exist; a failure rolls both keys back (fail-closed).
      const indexResult = await redis.sAdd(teamsIndexKey(tenant), team);
      if (!indexResult.ok) {
        const tokenRollback = await redis.del(tokenKey(tenant, digest));
        const teamRollback = await redis.del(teamKey(tenant, team));
        if (!tokenRollback.ok || !teamRollback.ok) { // unread-failure: the primary index error is the one reported
          reportTokenStore(logger, "error", "[token-store] CRITICAL: Failed to rollback after team-index SADD failure — token/team keys may be orphaned", {
            team,
            digest: digestLabel(digest),
          });
        }
        return err(redisUnavailable("token-store-index"));
      }

      return ok(undefined);
    },

    listTeams: async () => {
      const records = await readIndexedTeamRecords("token-list-teams");
      return records.ok ? ok(records.value.map((record) => record.grant)) : records;
    },

    digestCensus: async (): Promise<Result<DigestCensus, HostError>> => {
      const records = await readIndexedTeamRecords("token-digest-census");
      return records.ok ? ok(digestCensusOf(posture, records.value.map((record) => record.digest))) : records;
    },

    revoke: revokeTeam,
  };
};

// ── Boot report ───────────────────────────────────────────────────────────

/**
 * Log a token store's digest posture and the census of its team records, at
 * boot (ADR-0113). The posture is always logged; a census that cannot be read
 * is a warning, never a boot failure: the store still serves, and the next
 * boot counts again.
 */
export const reportTokenStoreAtBoot = async (
  store: TokenDigestCensusPort,
  logger: LogPort,
  unkeyedLevel: TokenStoreReport["level"],
): Promise<void> => {
  const postureReport = tokenDigestPostureReportOf(store.posture, unkeyedLevel);
  logger[postureReport.level](postureReport.message);
  const census = await store.digestCensus();
  if (!census.ok) {
    logger.warn("[token-store] Could not count the team-token records at boot", { errorKind: census.error.kind });
    return;
  }
  for (const report of digestCensusReportsOf(census.value)) {
    logger[report.level](report.message, { byDigest: census.value.byLabel });
  }
};

/**
 * Team-token digests (ADR-0113): what the token store keys a team token's
 * grant under, which digests it reads a token under, how a record found under
 * an older digest moves to the active one, and how a store's records stand
 * against the host's keyring. Pure: hashing is deterministic, and nothing here
 * reads Redis or the clock.
 *
 * A digest is either the unkeyed SHA-256 of the token (every record written
 * before a keyring was configured, and every record a host without one
 * writes) or an HMAC-SHA256 under one keyring kid's key, derived per tenant:
 *
 *   tenantKey = HKDF-SHA256(ikm = the kid's key, salt = empty,
 *                           info = "fugue-token-store|<tenant>", 32 bytes)
 *   hex       = hex( HMAC-SHA256(tenantKey, token) )
 *
 * The derivation means two tenants' stores (and the supervisor's platform
 * store) give one token different digests, so a Redis dump cannot match
 * records across them.
 *
 * Each digest has one Redis key suffix (`digestKeySuffix`), and
 * `parseDigestKeySuffix` is its inverse:
 *
 *   sha256        <64 lowercase hex>
 *   hmac-sha256   hmac-sha256:<kid>:<64 lowercase hex>
 *
 * The spellings are disjoint (an unkeyed suffix has no `:`), so a record's key
 * says which digest it is under.
 */

import { createHash, createHmac, hkdfSync } from "node:crypto";
import type { TeamTokenShaped } from "./auth.js";
import type { TenantId } from "./tenant.js";
import { parseTokenStoreKid } from "./token-store-keyring.js";
import type { TokenStoreKeyring, TokenStoreKid } from "./token-store-keyring.js";

declare const __digestHexBrand: unique symbol;

/** 64 lowercase hex characters: a SHA-256-sized digest as it appears in a Redis key. */
export type DigestHex = string & { readonly [__digestHexBrand]: "DigestHex" };

const DIGEST_HEX_PATTERN = /^[0-9a-f]{64}$/;

const asDigestHex = (raw: string): DigestHex | undefined => (DIGEST_HEX_PATTERN.test(raw) ? (raw as DigestHex) : undefined);

/** A team token's digest: the unkeyed SHA-256, or an HMAC under one keyring kid (per tenant). */
export type TokenDigest =
  | { readonly scheme: "sha256"; readonly hex: DigestHex }
  | { readonly scheme: "hmac-sha256"; readonly kid: TokenStoreKid; readonly hex: DigestHex };

/**
 * How a host digests team tokens. `unkeyed`: no keyring is configured, so the
 * store reads and writes SHA-256 only, as before ADR-0113. `keyed`: the store
 * writes under the keyring's active kid, reads under every kid, and reads
 * SHA-256 records too while `legacyRead` holds.
 */
export type TokenDigestPosture =
  | { readonly kind: "unkeyed" }
  | { readonly kind: "keyed"; readonly keyring: TokenStoreKeyring; readonly legacyRead: boolean };

export const UNKEYED_POSTURE: TokenDigestPosture = Object.freeze({ kind: "unkeyed" });

/** Every digest a store reads a token under, in lookup order. The first is the one it writes. */
export type TokenDigests = readonly [active: TokenDigest, ...older: TokenDigest[]];

const sha256Digest = (token: string): TokenDigest => ({
  scheme: "sha256",
  hex: createHash("sha256").update(token, "utf8").digest("hex") as DigestHex,
});

/** The kid's key, derived for one tenant (HKDF-SHA256, info `fugue-token-store|<tenant>`). */
const tenantKeyOf = (key: Uint8Array, tenant: TenantId): Uint8Array =>
  new Uint8Array(hkdfSync("sha256", key, new Uint8Array(0), `fugue-token-store|${tenant}`, 32));

const hmacDigest = (kid: TokenStoreKid, key: Uint8Array, tenant: TenantId, token: string): TokenDigest => ({
  scheme: "hmac-sha256",
  kid,
  hex: createHmac("sha256", tenantKeyOf(key, tenant)).update(token, "utf8").digest("hex") as DigestHex,
});

/**
 * Every digest a store bound to `tenant` reads `token` under, active first.
 * Unkeyed: the SHA-256 digest alone. Keyed: the active kid's digest, every
 * other kid's, then SHA-256 while legacy records are read.
 */
export const tokenDigestsOf = (posture: TokenDigestPosture, tenant: TenantId, token: TeamTokenShaped): TokenDigests => {
  if (posture.kind === "unkeyed") return [sha256Digest(token)];
  const { keyring, legacyRead } = posture;
  const others = [...keyring.keys]
    .filter(([kid]) => kid !== keyring.active)
    .map(([kid, key]) => hmacDigest(kid, key, tenant, token));
  return [hmacDigest(keyring.active, keyring.activeKey, tenant, token), ...others, ...(legacyRead ? [sha256Digest(token)] : [])];
};

/**
 * Every digest but the active one that a record of `token` can sit under on
 * this host: each other kid's, and SHA-256 whether or not legacy records are
 * read. A record moved to the active digest names these, so revoking it
 * deletes every older copy, including one a later change of legacy read would
 * make readable again.
 */
export const retiredDigestsOf = (posture: TokenDigestPosture, tenant: TenantId, token: TeamTokenShaped): readonly TokenDigest[] =>
  posture.kind === "unkeyed" ? [] : tokenDigestsOf({ ...posture, legacyRead: true }, tenant, token).slice(1);

/**
 * The retired digests a team record names once its token is under `active`:
 * every digest in `lists`, once each, without `active`. A move writes the
 * union of the record's own list and the posture's (`retiredDigestsOf`), so a
 * copy under a kid since dropped from the keyring stays named and revoke still
 * deletes it; parsing a record normalises its list the same way, so a record
 * never names its live digest as retired.
 */
export const retiredDigestsBesides = (
  active: TokenDigest,
  ...lists: readonly (readonly TokenDigest[])[]
): readonly TokenDigest[] => {
  const bySuffix = new Map<string, TokenDigest>();
  for (const digest of lists.flat()) {
    if (!sameDigest(digest, active)) bySuffix.set(digestKeySuffix(digest), digest);
  }
  return [...bySuffix.values()];
};

/** A digest's Redis key suffix: `<hex>` or `hmac-sha256:<kid>:<hex>`. */
export const digestKeySuffix = (digest: TokenDigest): string =>
  digest.scheme === "sha256" ? digest.hex : `hmac-sha256:${digest.kid}:${digest.hex}`;

/** The digest a Redis key suffix names, or undefined for anything `digestKeySuffix` never writes. */
export const parseDigestKeySuffix = (suffix: string): TokenDigest | undefined => {
  const parts = suffix.split(":");
  if (parts.length === 1) {
    const hex = asDigestHex(suffix);
    return hex === undefined ? undefined : { scheme: "sha256", hex };
  }
  if (parts.length !== 3 || parts[0] !== "hmac-sha256") return undefined;
  const kid = parseTokenStoreKid(parts[1]!);
  const hex = asDigestHex(parts[2]!);
  return kid.ok && hex !== undefined ? { scheme: "hmac-sha256", kid: kid.value, hex } : undefined;
};

/** Whether two digests are the same record key. */
export const sameDigest = (a: TokenDigest, b: TokenDigest): boolean => digestKeySuffix(a) === digestKeySuffix(b);

/** A digest's scheme and kid without its hex: safe to log, and what the census groups by. */
export const digestLabel = (digest: TokenDigest): string =>
  digest.scheme === "sha256" ? "sha256" : `hmac-sha256:${digest.kid}`;

/**
 * What a lookup that found a token under `hit` does to move it to `active`,
 * given the team's record (undefined when the team has no readable record):
 *
 *   - `none`: the hit is the active digest; nothing to move. (`resolve` checks
 *     this first, to spare the active path a team-record read; the decision
 *     stays total.)
 *   - `move`: the team record names the hit; move both records to `active`.
 *     Carries the record, which the move guards on and whose retired list it
 *     keeps.
 *   - `finish`: the team record already names `active` (a concurrent move
 *     committed, or an earlier move whose delete of the old token record did
 *     not land); delete the retired copies. Carries the record, whose retired
 *     list names copies the posture may no longer derive.
 *   - `unowned`: the team record names neither, or is gone; leave the record
 *     alone rather than write under a team that does not claim it.
 */
export type DigestMigration<R> =
  | { readonly kind: "none" }
  | { readonly kind: "move"; readonly teamRecord: R }
  | { readonly kind: "finish"; readonly teamRecord: R }
  | { readonly kind: "unowned" };

export const digestMigrationOf = <R extends { readonly digest: TokenDigest }>(
  hit: TokenDigest,
  active: TokenDigest,
  teamRecord: R | undefined,
): DigestMigration<R> => {
  if (sameDigest(hit, active)) return { kind: "none" };
  if (teamRecord === undefined) return { kind: "unowned" };
  if (sameDigest(teamRecord.digest, hit)) return { kind: "move", teamRecord };
  if (sameDigest(teamRecord.digest, active)) return { kind: "finish", teamRecord };
  return { kind: "unowned" };
};

/**
 * Where a record under `digest` stands with a host of this posture:
 * `active` (where the store writes), `awaiting` (read, and moved to the active
 * digest on its token's next use), or `unreadable` (never read: a kid no
 * longer in the keyring, SHA-256 with legacy read off, or an HMAC record on a
 * host with no keyring). An unreadable record's token no longer authenticates.
 */
export type DigestStanding = "active" | "awaiting" | "unreadable";

export const digestStandingOf = (posture: TokenDigestPosture, digest: TokenDigest): DigestStanding => {
  if (posture.kind === "unkeyed") return digest.scheme === "sha256" ? "active" : "unreadable";
  if (digest.scheme === "sha256") return posture.legacyRead ? "awaiting" : "unreadable";
  if (digest.kid === posture.keyring.active) return "active";
  return posture.keyring.keys.has(digest.kid) ? "awaiting" : "unreadable";
};

/** How a store's team records stand: counts per standing, and per digest label for the operator. */
export type DigestCensus = {
  readonly active: number;
  readonly awaiting: number;
  readonly unreadable: number;
  readonly byLabel: Readonly<Record<string, number>>;
};

export const digestCensusOf = (posture: TokenDigestPosture, recorded: readonly TokenDigest[]): DigestCensus => {
  const counts: Record<DigestStanding, number> = { active: 0, awaiting: 0, unreadable: 0 };
  const byLabel: Record<string, number> = {};
  for (const digest of recorded) {
    counts[digestStandingOf(posture, digest)] += 1;
    const label = digestLabel(digest);
    byLabel[label] = (byLabel[label] ?? 0) + 1;
  }
  return Object.freeze({ ...counts, byLabel: Object.freeze(byLabel) });
};

/** One boot log line about a token store. */
export type TokenStoreReport = { readonly level: "info" | "warn"; readonly message: string };

/**
 * What the boot says about a host's digest posture. An unkeyed posture is
 * reported at `unkeyedLevel`, the caller's choice: a warning where Redis is
 * shared by tenants.
 */
export const tokenDigestPostureReportOf = (
  posture: TokenDigestPosture,
  unkeyedLevel: TokenStoreReport["level"],
): TokenStoreReport =>
  posture.kind === "unkeyed"
    ? {
        level: unkeyedLevel,
        message:
          "[token-store] team-token digests are unkeyed SHA-256 (FUGUE_TOKEN_STORE_KEYS unset): anyone who can read Redis can match a token they hold against the store",
      }
    : {
        level: "info",
        message: `[token-store] team-token digests are HMAC-SHA256 under kid '${posture.keyring.active}', per tenant; legacy SHA-256 records are ${posture.legacyRead ? "read and migrated on use" : "not read"}`,
      };

/**
 * What the boot says about a store's census. An unreadable record is always a
 * warning: its token stopped authenticating and nothing else says so.
 */
export const digestCensusReportsOf = (census: DigestCensus): readonly TokenStoreReport[] => {
  const total = census.active + census.awaiting + census.unreadable;
  const reports: TokenStoreReport[] = [];
  if (census.unreadable > 0) {
    reports.push({
      level: "warn",
      message: `[token-store] ${census.unreadable} of ${total} team-token records are under a digest this host does not read (a kid removed from FUGUE_TOKEN_STORE_KEYS, or legacy read off): their tokens no longer authenticate; re-issue them or restore the key`,
    });
  }
  if (census.awaiting > 0) {
    reports.push({
      level: "info",
      message: `[token-store] ${census.awaiting} of ${total} team-token records await migration to the active digest; each moves when its token is next used`,
    });
  }
  if (census.unreadable === 0 && census.awaiting === 0) {
    reports.push({ level: "info", message: `[token-store] all ${total} team-token records are under the active digest` });
  }
  return reports;
};

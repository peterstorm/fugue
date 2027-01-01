/**
 * Redis ACL spec: the pure description of a per-tenant ACL user (AD-4), applied
 * by `redis-acl-provisioner.ts`. The heart of cross-tenant isolation
 * (multi-tenant spec FR-009, FR-010, SC-001, US2): each worker's credential is
 * scoped to `~fugue:<tenant>:*`, so Redis itself refuses cross-tenant access.
 *
 * Exactly one key pattern. Sound because `TenantId` forbids `:` and glob
 * metacharacters and `tenantId()` rejects the reserved control-plane segments
 * (`tenants`/`supervisor`); both are re-asserted in `buildAclSpec`.
 *
 * Commands are `+@all` minus dangerous categories and commands; least privilege
 * is carried by the key scope. Keyspace enumeration (`scan`, `randomkey`,
 * `dbsize`, `keys`) is denied outright: key patterns do not reliably scope
 * enumeration across Redis/Valkey versions, and key names here encode sensitive
 * data (team names, token hashes, the tenant roster). Workers list their own keys
 * via tenant-scoped index sets read with `SMEMBERS`; the supervisor's `SCAN`s run
 * on the admin connection.
 *
 * The password is not part of the spec; the provisioner mints it at apply time.
 */

import { internalInvariantViolated } from "../../domain/host-error.js";
import type { HostError } from "../../domain/host-error.js";
import { TENANT_ID_REGEX, isReservedTenantId, type TenantId } from "../../domain/tenant.js";
import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";

/** One `ACL SETUSER` argument (`on`, `~fugue:t1:*`, `+@all`, `-keys`, `resetkeys`). */
export type AclRuleToken = string;

/** Contains no credential, so it is safe to log. */
export type RedisAclSpec = {
  readonly username: string;
  readonly tenant: TenantId;
  readonly keyPattern: string;
  /** Ordered `ACL SETUSER` tokens, excluding username and password. */
  readonly rules: readonly AclRuleToken[];
};

const ACL_USERNAME_PREFIX = "fugue-tenant-";

/** A single ACL-safe token, since `TenantId` has no whitespace, glob or `:`. */
export const aclUsername = (tenant: TenantId): string => `${ACL_USERNAME_PREFIX}${tenant}`;

/**
 * The spawn-env names carrying the per-tenant ACL credential from supervisor to
 * worker (ADR-0067 / AD-6); both sides read them from here. Unset means ACL is
 * disabled and the worker uses the shared `REDIS_URL` credential.
 */
export const WORKER_REDIS_ACL_USERNAME_ENV = "FUGUE_REDIS_ACL_USERNAME" as const;
export const WORKER_REDIS_ACL_PASSWORD_ENV = "FUGUE_REDIS_ACL_PASSWORD" as const;

export interface AclCredential {
  readonly username: string;
  readonly password: string;
}

/** Query parameters a Redis driver may read a credential from; compared without case. */
const CREDENTIAL_QUERY_PARAMS: ReadonlySet<string> = new Set(["username", "password"]);

/**
 * `redisUrl` without the supervisor's own credential: userinfo and any
 * credential query parameter removed, the rest kept. A worker given a scoped
 * ACL credential gets this, so the admin credential never reaches its env
 * (#229). `undefined` for anything but a `redis:` or `rediss:` URL: a value this
 * cannot read must not be forwarded as it is.
 */
export const stripRedisUrlCredentials = (redisUrl: string): string | undefined => {
  if (!URL.canParse(redisUrl)) return undefined;
  const url = new URL(redisUrl);
  if (url.protocol !== "redis:" && url.protocol !== "rediss:") return undefined;
  url.username = "";
  url.password = "";
  for (const name of [...url.searchParams.keys()]) {
    if (CREDENTIAL_QUERY_PARAMS.has(name.toLowerCase())) url.searchParams.delete(name);
  }
  return url.toString();
};

/**
 * The supervisor injects both env vars or neither. Both non-blank → the scoped
 * credential; neither → ACL disabled. Anything else (one set, or a blank value)
 * fails closed: booting would connect the worker unscoped, and a blank username
 * can authenticate as `default`.
 */
export const parseAclCredential = (
  username: string | undefined,
  password: string | undefined,
): Result<AclCredential | undefined, HostError> => {
  if (username === undefined && password === undefined) {
    return ok(undefined);
  }
  if (
    username !== undefined &&
    password !== undefined &&
    username.trim() !== "" &&
    password.trim() !== ""
  ) {
    // A padded username could mismatch `aclUsername(tenant)` and authenticate as
    // `default`. The password is forwarded byte-exact: its whitespace may matter.
    return ok({ username: username.trim(), password });
  }
  return err({
    kind: "config-invalid",
    message:
      `worker bootstrap: ${WORKER_REDIS_ACL_USERNAME_ENV}/${WORKER_REDIS_ACL_PASSWORD_ENV} must be set together and both non-blank, ` +
      `or both absent — a partial/blank per-tenant ACL credential injection was observed. Refusing to boot unscoped ` +
      `(fail-closed): falling back to the shared REDIS_URL credential would silently connect the worker across the ` +
      `tenant-isolation boundary.`,
  });
};

/**
 * Subtracting categories is fail-closed: a future command added to `@admin` or
 * `@dangerous` is denied by default. `@scripting` is denied because Lua can
 * escape key ACL checks in some configs.
 */
const DENIED_CATEGORIES: readonly string[] = ["@admin", "@dangerous", "@scripting"];

/**
 * Named explicitly (though the categories cover them today) so the intent survives
 * category re-classification across versions. Enumeration is denied for the
 * reason in the module header.
 */
const DENIED_COMMANDS: readonly string[] = [
  "config",
  "acl",
  "flushall",
  "flushdb",
  "debug",
  "shutdown",
  // Keyspace enumeration: not reliably scoped by the key ACL.
  "keys",
  "scan",
  "randomkey",
  "dbsize",
  "script",
  "eval",
  "evalsha",
  "function",
  "module",
  "cluster",
  "slaveof",
  "replicaof",
  "failover",
  "swapdb",
  "migrate",
  "restore",
];

/** Order matters: `+@all` then the denials. Assumes the `reset` that `buildAclSpec` prepends. */
const commandRules = (): readonly AclRuleToken[] => [
  "+@all",
  ...DENIED_CATEGORIES.map((c) => `-${c}`),
  ...DENIED_COMMANDS.map((c) => `-${c}`),
];

/**
 * @throws internal-invariant-violated if `tenant` violates `TENANT_ID_REGEX` or is
 *   reserved (a producer bypassed `tenantId` with a cast); either could widen the
 *   key pattern. Mirrors `markTenant`'s re-assertion.
 */
export const buildAclSpec = (tenant: TenantId): RedisAclSpec => {
  if (!TENANT_ID_REGEX.test(tenant) || isReservedTenantId(tenant)) {
    throw internalInvariantViolated(
      "buildAclSpec called with an invalid TenantId (regex-violating or a reserved control-plane namespace) — a producer bypassed the tenantId() smart constructor with a cast; refusing to build an ACL pattern that could widen the tenant keyspace",
      { tenant },
    );
  }

  // Mirrors `tenantPrefix` in domain/cache-keys.ts.
  const keyPattern = `~fugue:${tenant}:*`;

  const rules: readonly AclRuleToken[] = [
    // Clean slate, so re-provisioning never inherits stale grants.
    "reset",
    // A `reset` user is `off`.
    "on",
    // Restated for audit; `reset` already cleared channels.
    "resetchannels",
    // Exactly one key pattern: no `~*`, no `allkeys`.
    keyPattern,
    ...commandRules(),
  ];

  return {
    username: aclUsername(tenant),
    tenant,
    keyPattern,
    rules,
  };
};

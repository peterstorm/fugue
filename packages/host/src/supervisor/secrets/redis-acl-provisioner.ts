/**
 * Redis ACL provisioner: applies and revokes the pure `RedisAclSpec` over the
 * supervisor's admin connection (AD-4, AD-6). The worker only ever gets its own
 * scoped credential, handed over through spawn env (see `AppliedAclCredential`).
 *
 * Fail-closed (multi-tenant spec FR-009, FR-010, SC-001): any non-ok admin
 * response is an `err`; no credential is returned for a user that may not exist.
 * The ACL scope itself is decided in `redis-acl.ts`.
 */

import { base64url } from "../../domain/base64url.js";
import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { redisUnavailable } from "../../domain/host-error.js";
import type { HostError } from "../../domain/host-error.js";
import type { TenantId } from "../../domain/tenant.js";
import { aclUsername, buildAclSpec } from "./redis-acl.js";
import type { AclRuleToken } from "./redis-acl.js";

/**
 * A dedicated privileged port, distinct from the data-plane `RedisPort`.
 * `setUser`'s rules include the minted `>password`, so an implementation must
 * never log them verbatim.
 */
export type RedisAclAdminPort = {
  /** `ACL SETUSER <username> <…rules>`. Creates or fully redefines the user. */
  readonly setUser: (
    username: string,
    rules: readonly AclRuleToken[],
  ) => Promise<Result<void, HostError>>;
  /** `ACL DELUSER <username>`. Idempotent. */
  readonly delUser: (username: string) => Promise<Result<void, HostError>>;
};

/**
 * CREDENTIAL HANDOFF CONTRACT (AD-6, multi-tenant spec FR-005/FR-006, SC-002):
 * the only place the minted password materializes. The caller hands it to the
 * owning worker's spawn env (separate from the `SecretsSource` port) and drops
 * it; it is never persisted, retained or logged, here or by the caller.
 */
export type AppliedAclCredential = {
  /** Deterministic per tenant. */
  readonly username: string;
  /** Secret. */
  readonly password: string;
  readonly tenant: TenantId;
};

export type AclProvisionerDeps = {
  /** CSPRNG; must return at least `ACL_PASSWORD_RANDOM_BYTES`. */
  readonly generateRandomBytes: () => Uint8Array;
};

export const ACL_PASSWORD_RANDOM_BYTES = 32;

/** A wiring bug that supplies short randomness fails loudly rather than mint a weak secret. */
const formatAclPassword = (randomBytes: Uint8Array): string => {
  if (randomBytes.length < ACL_PASSWORD_RANDOM_BYTES) {
    throw new Error(
      `formatAclPassword: expected at least ${ACL_PASSWORD_RANDOM_BYTES} random bytes, got ${randomBytes.length} — refusing to mint a low-entropy ACL credential`,
    );
  }
  return base64url(randomBytes);
};

/**
 * Create or redefine the tenant's ACL user with a fresh password and return the
 * credential for handoff. `buildAclSpec` re-asserts `TENANT_ID_REGEX`, so a forged
 * id never reaches an ACL pattern. On a failed `setUser` no credential is returned.
 */
export const apply = async (
  admin: RedisAclAdminPort,
  tenant: TenantId,
  deps: AclProvisionerDeps,
): Promise<Result<AppliedAclCredential, HostError>> => {
  const spec = buildAclSpec(tenant);

  const password = formatAclPassword(deps.generateRandomBytes());

  // `reset` (head of spec.rules) clears prior passwords, so the user ends with
  // exactly this one.
  const rulesWithPassword: readonly AclRuleToken[] = [...spec.rules, `>${password}`];

  const setResult = await admin.setUser(spec.username, rulesWithPassword);
  if (!setResult.ok) {
    // Propagate the port's diagnostic (already credential-redacted by
    // `redisOperationFailure`): without it a malformed rule token and a Redis
    // outage read as the same log line.
    return err(setResult.error);
  }

  return ok({ username: spec.username, password, tenant });
};

/**
 * Idempotent. A rejected `ACL DELUSER` is an `err`, since the credential may still
 * be live. The username is derived from the tenant, so no state is retained.
 */
export const revoke = async (
  admin: RedisAclAdminPort,
  tenant: TenantId,
): Promise<Result<void, HostError>> => {
  const username = aclUsername(tenant);
  const delResult = await admin.delUser(username);
  if (!delResult.ok) {
    return err(delResult.error);
  }
  return ok(undefined);
};

/** In-memory fake that records every command; `{ fail: true }` fails every command. */
type FakeAclAdmin = RedisAclAdminPort & {
  readonly setUserCalls: ReadonlyArray<{ username: string; rules: readonly AclRuleToken[] }>;
  readonly delUserCalls: ReadonlyArray<{ username: string }>;
};

export const createFakeAclAdmin = (opts: { fail?: boolean } = {}): FakeAclAdmin => {
  const setUserCalls: Array<{ username: string; rules: readonly AclRuleToken[] }> = [];
  const delUserCalls: Array<{ username: string }> = [];
  const fail = opts.fail === true;

  return {
    get setUserCalls() {
      return setUserCalls as ReadonlyArray<{ username: string; rules: readonly AclRuleToken[] }>;
    },
    get delUserCalls() {
      return delUserCalls as ReadonlyArray<{ username: string }>;
    },
    setUser: async (username, rules) => {
      setUserCalls.push({ username, rules });
      return fail ? err(redisUnavailable("fake-acl-setuser")) : ok(undefined);
    },
    delUser: async (username) => {
      delUserCalls.push({ username });
      return fail ? err(redisUnavailable("fake-acl-deluser")) : ok(undefined);
    },
  };
};

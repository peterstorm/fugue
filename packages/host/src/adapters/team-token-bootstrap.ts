/**
 * Idempotent team-token seeding (#238): applies one declarative seed to a
 * token store, whether the seed is a raw token to digest or a pre-hashed
 * digest that restores a record after Redis loss.
 *
 * Used by both the multi-tenant supervisor bootstrap (platform and tenant
 * stores) and the single-tenant host, so the reconciliation rules cannot drift
 * between topologies. A raw token value never reaches a log or error.
 */

import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import type { TokenGrant } from "../domain/auth.js";
import type { TeamTokenSeed } from "../domain/team-token-seed.js";
import type { LogPort, TokenStorePort } from "../ports.js";

const seedDigestInto = async (
  store: TokenStorePort,
  seed: Extract<TeamTokenSeed, { readonly kind: "digest" }>,
  now: () => number,
): Promise<Result<void, HostError>> => {
  if (store.seedDigest === undefined) {
    return err({
      kind: "config-invalid",
      message: `bootstrap team-token: this token store cannot seed a pre-hashed digest for team '${seed.team}'`,
    });
  }
  const grant: TokenGrant = {
    team: seed.team,
    label: seed.label ?? `${seed.team} token (bootstrap)`,
    createdAt: seed.createdAt ?? now(),
  };
  return store.seedDigest(seed.team, seed.digest, grant);
};

/**
 * One seed into one store:
 * - raw token resolves to the same team → no-op (an older-digest record moves
 *   to the active one on this lookup, ADR-0113);
 * - raw token resolves to a different team → reused across teams: fail closed;
 * - raw token unknown, team taken (rotation) → revoke the stale token, then store;
 * - digest seed → restore the digest record under the store's posture.
 */
export const seedTeamTokenIntoStore = async (
  store: TokenStorePort,
  seed: TeamTokenSeed,
  now: () => number,
  logger?: LogPort,
): Promise<Result<void, HostError>> => {
  if (seed.kind === "digest") return seedDigestInto(store, seed, now);

  const existing = await store.resolve(seed.token);
  if (!existing.ok) return err(existing.error);
  if (existing.value !== null) {
    if (existing.value.team === seed.team) return ok(undefined);
    return err({
      kind: "config-invalid",
      message: `bootstrap team-token: the token provided for team '${seed.team}' is already in use by team '${existing.value.team}' (a token must be unique per team)`,
    });
  }
  const grant: TokenGrant = {
    team: seed.team,
    label: `${seed.team} token (bootstrap)`,
    createdAt: now(),
  };
  const stored = await store.store(seed.team, seed.token, grant);
  if (stored.ok) return ok(undefined);
  if (stored.error.kind === "team-already-exists") {
    // Boot is single-threaded, so revoke→store has no concurrent writer to race.
    logger?.info("[bootstrap] rotating team token (team already had a different token)", { team: seed.team });
    const revoked = await store.revoke(seed.team);
    if (!revoked.ok) return err(revoked.error);
    return store.store(seed.team, seed.token, grant);
  }
  return err(stored.error);
};

/** Apply every seed in order, stopping at the first refusal; answers how many applied. */
export const seedTeamTokensIntoStore = async (
  store: TokenStorePort,
  seeds: readonly TeamTokenSeed[],
  now: () => number,
  logger?: LogPort,
): Promise<Result<number, HostError>> => {
  let applied = 0;
  for (const seed of seeds) {
    const seeded = await seedTeamTokenIntoStore(store, seed, now, logger);
    if (!seeded.ok) return err(seeded.error);
    applied++;
  }
  return ok(applied);
};

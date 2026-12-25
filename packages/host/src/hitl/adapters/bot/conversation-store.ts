/**
 * ConversationStore adapters (ADR-0060): in-memory and Redis. Persists the
 * Teams conversation references proactive review cards are posted to, per team
 * (FR-041) and a default.
 *
 * Security invariant (AD-4 / FR-013 / SC-001): the Redis store is bound to one
 * `TenantId`, so every key is under `fugue:<tenant>:hitl:bot:`; under the
 * per-tenant Redis ACL a store for tenant A can never name tenant B's references.
 */

import { z } from "zod";
import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostError } from "../../../domain/host-error.js";
import type { TenantId } from "../../../domain/tenant.js";
import { requireHitlRedisPort } from "../../../adapters/redis-connectivity.js";
import type { HitlRedisPort, LogPort, RedisPort } from "../../../ports.js";
import type { BotRemoval, ConversationReference, ConversationStorePort, TeamReferenceClaim } from "./ports.js";

/** A stored reference is parsed, so a malformed one never reaches the outbound transport. */
const ConversationReferenceSchema = z.object({
  serviceUrl: z.string().min(1),
  conversationId: z.string().min(1),
  channelId: z.string().optional(),
  botId: z.string().optional(),
});

/** What `ref`'s claim comes to against the team's reference as stored. */
const claimAgainst = (held: ConversationReference | null, ref: ConversationReference): TeamReferenceClaim => {
  if (held === null) return "claimed";
  return held.conversationId === ref.conversationId ? "renewed" : "held-elsewhere";
};

const takesAway = (removal: BotRemoval, held: ConversationReference): boolean =>
  removal.kind === "team" || removal.conversationId === held.conversationId;

export const createInMemoryConversationStore = (): ConversationStorePort => {
  let ref: ConversationReference | null = null;
  const teamRefs = new Map<string, ConversationReference>();
  return {
    async saveDefaultReference(r) { ref = r; return ok(undefined); },
    async getDefaultReference() { return ok(ref); },
    async claimTeamReference(team, r) {
      const claim = claimAgainst(teamRefs.get(team) ?? null, r);
      if (claim !== "held-elsewhere") teamRefs.set(team, r);
      return ok(claim);
    },
    async releaseTeamReference(team, removal) {
      const held = teamRefs.get(team);
      return ok(held !== undefined && takesAway(removal, held) && teamRefs.delete(team));
    },
    async getTeamReference(team) { return ok(teamRefs.get(team) ?? null); },
  };
};

const refKey = (tenant: TenantId): string => `fugue:${tenant}:hitl:bot:convref:default`;
// Routing only (FR-041); the click path's `canAccessDag` is the authz gate.
const teamRefKey = (tenant: TenantId, team: string): string => `fugue:${tenant}:hitl:bot:convref:team:${team}`;

/** A stored reference with the exact bytes it was read as: what a guarded write or delete compares. */
type StoredReference = { readonly raw: string; readonly ref: ConversationReference };

type ReadStored = (key: string) => Promise<Result<StoredReference | null, HostError>>;

const parseStored = (raw: string, logger: LogPort | undefined): Result<StoredReference, HostError> => {
  const corrupt = (detail: string, error: string): Result<never, HostError> => {
    logger?.error?.(`hitl/bot: corrupt conversation reference (${detail})`, { error });
    return err({ kind: "internal-invariant-violated", message: "corrupt conversation reference", context: {} });
  };
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    return corrupt("malformed JSON", e instanceof Error ? e.message : String(e));
  }
  const parsed = ConversationReferenceSchema.safeParse(json);
  return parsed.success ? ok({ raw, ref: parsed.data }) : corrupt("invalid shape", parsed.error.message);
};

/** Enough for a claim to outlast the few membership events one team can have in flight. */
const CLAIM_ATTEMPTS = 3;

/** Every write is conditional, so a claim never undoes a removal or another channel's claim made meanwhile: it starts over. */
const claimKey = async (
  redis: Pick<HitlRedisPort, "setNx" | "setAllIfValues">,
  read: ReadStored,
  key: string,
  ref: ConversationReference,
): Promise<Result<TeamReferenceClaim, HostError>> => {
  const value = JSON.stringify(ref);
  for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
    const created = await redis.setNx(key, value);
    if (!created.ok) return err(created.error);
    if (created.value) return ok("claimed");
    const stored = await read(key);
    if (!stored.ok) return stored;
    if (stored.value === null) continue;
    if (claimAgainst(stored.value.ref, ref) === "held-elsewhere") return ok("held-elsewhere");
    const renewed = await redis.setAllIfValues([{ key, expectedValue: stored.value.raw }], [{ key, value, opts: { persist: true } }]);
    if (!renewed.ok) return err(renewed.error);
    if (renewed.value) return ok("renewed");
  }
  return err({ kind: "redis-unavailable", operation: `claim ${key}: it kept changing` });
};

const releaseKey = async (
  redis: Pick<HitlRedisPort, "del" | "compareAndDelete">,
  read: ReadStored,
  key: string,
  removal: BotRemoval,
): Promise<Result<boolean, HostError>> => {
  if (removal.kind === "team") {
    // Unread, so reinstalling the app also replaces a corrupt reference.
    const deleted = await redis.del(key);
    return deleted.ok ? ok(deleted.value > 0) : err(deleted.error);
  }
  const stored = await read(key);
  if (!stored.ok) return stored;
  return stored.value !== null && takesAway(removal, stored.value.ref) ? redis.compareAndDelete(key, stored.value.raw) : ok(false);
};

export const createRedisConversationStore = (
  redis: RedisPort,
  tenant: TenantId,
  logger?: LogPort,
): ConversationStorePort => {
  // A team reference is written only conditionally; the default is a plain last write.
  const guarded = requireHitlRedisPort(redis);
  const read: ReadStored = async (key) => {
    const stored = await redis.get(key);
    if (!stored.ok) return err(stored.error);
    return stored.value === null ? ok(null) : parseStored(stored.value, logger);
  };
  const refAt = async (key: string): Promise<Result<ConversationReference | null, HostError>> => {
    const stored = await read(key);
    return stored.ok ? ok(stored.value?.ref ?? null) : stored;
  };
  return {
    // No expiry on any reference: it is captured once when the bot is added, and a TTL
    // would silently disable proactive review cards. One key per team, so bounded.
    async saveDefaultReference(ref) {
      const saved = await redis.set(refKey(tenant), JSON.stringify(ref));
      return saved.ok ? ok(undefined) : err(saved.error);
    },
    getDefaultReference: () => refAt(refKey(tenant)),
    claimTeamReference: (team, ref) => claimKey(guarded, read, teamRefKey(tenant, team), ref),
    releaseTeamReference: (team, removal) => releaseKey(guarded, read, teamRefKey(tenant, team), removal),
    getTeamReference: (team) => refAt(teamRefKey(tenant, team)),
  };
};

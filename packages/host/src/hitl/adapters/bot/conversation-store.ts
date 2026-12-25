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
import type { RedisPort, LogPort } from "../../../ports.js";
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

export const createRedisConversationStore = (
  redis: RedisPort,
  tenant: TenantId,
  logger?: LogPort,
): ConversationStorePort => {
  // No expiry: the reference is captured once when the bot is added, and a TTL
  // would silently disable proactive review cards. One key per team, so bounded.
  const saveRef = async (key: string, ref: ConversationReference): Promise<Result<void, HostError>> => {
    const res = await redis.set(key, JSON.stringify(ref));
    if (!res.ok) return err(res.error);
    return ok(undefined);
  };
  const corrupt = (detail: string, error: string): Result<never, HostError> => {
    logger?.error?.(`hitl/bot: corrupt conversation reference (${detail})`, { error });
    return err({ kind: "internal-invariant-violated", message: "corrupt conversation reference", context: {} });
  };
  const parseRef = (stored: string): Result<ConversationReference, HostError> => {
    let raw: unknown;
    try {
      raw = JSON.parse(stored);
    } catch (e) {
      return corrupt("malformed JSON", e instanceof Error ? e.message : String(e));
    }
    const parsed = ConversationReferenceSchema.safeParse(raw);
    return parsed.success ? ok(parsed.data) : corrupt("invalid shape", parsed.error.message);
  };
  const getRef = async (key: string): Promise<Result<ConversationReference | null, HostError>> => {
    const res = await redis.get(key);
    if (!res.ok) return err(res.error);
    return res.value === null ? ok(null) : parseRef(res.value);
  };
  const claimRef = async (key: string, ref: ConversationReference): Promise<Result<TeamReferenceClaim, HostError>> => {
    // The conditional create decides between two channels added at once.
    const created = await redis.setNx(key, JSON.stringify(ref));
    if (!created.ok) return err(created.error);
    if (created.value) return ok("claimed");
    const held = await getRef(key);
    if (!held.ok) return held;
    const claim = claimAgainst(held.value, ref);
    if (claim === "held-elsewhere") return ok(claim);
    const saved = await saveRef(key, ref);
    return saved.ok ? ok(claim) : saved;
  };
  const releaseRef = async (key: string, removal: BotRemoval): Promise<Result<boolean, HostError>> => {
    if (removal.kind === "team") {
      // Unread, so reinstalling the app also replaces a corrupt reference.
      const deleted = await redis.del(key);
      return deleted.ok ? ok(deleted.value > 0) : err(deleted.error);
    }
    const stored = await redis.get(key);
    if (!stored.ok) return err(stored.error);
    if (stored.value === null) return ok(false);
    const held = parseRef(stored.value);
    if (!held.ok) return held;
    return takesAway(removal, held.value) ? redis.compareAndDelete(key, stored.value) : ok(false);
  };
  return {
    saveDefaultReference: (ref) => saveRef(refKey(tenant), ref),
    getDefaultReference: () => getRef(refKey(tenant)),
    claimTeamReference: (team, ref) => claimRef(teamRefKey(tenant, team), ref),
    releaseTeamReference: (team, removal) => releaseRef(teamRefKey(tenant, team), removal),
    getTeamReference: (team) => getRef(teamRefKey(tenant, team)),
  };
};

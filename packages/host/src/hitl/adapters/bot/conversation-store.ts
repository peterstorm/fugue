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
import type { ConversationStorePort, ConversationReference } from "./ports.js";

/** A stored reference is parsed, so a malformed one never reaches the outbound transport. */
const ConversationReferenceSchema = z.object({
  serviceUrl: z.string().min(1),
  conversationId: z.string().min(1),
  channelId: z.string().optional(),
  botId: z.string().optional(),
});

export const createInMemoryConversationStore = (): ConversationStorePort => {
  let ref: ConversationReference | null = null;
  const teamRefs = new Map<string, ConversationReference>();
  return {
    async saveDefaultReference(r) { ref = r; return ok(undefined); },
    async getDefaultReference() { return ok(ref); },
    async saveTeamReference(team, r) { teamRefs.set(team, r); return ok(undefined); },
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
  // would silently disable proactive review cards. One key per channel, so bounded.
  const saveRef = async (key: string, ref: ConversationReference): Promise<Result<void, HostError>> => {
    const res = await redis.set(key, JSON.stringify(ref));
    if (!res.ok) return err(res.error);
    return ok(undefined);
  };
  const corrupt = (detail: string, error: string): Result<never, HostError> => {
    logger?.error?.(`hitl/bot: corrupt conversation reference (${detail})`, { error });
    return err({ kind: "internal-invariant-violated", message: "corrupt conversation reference", context: {} });
  };
  const getRef = async (key: string): Promise<Result<ConversationReference | null, HostError>> => {
    const res = await redis.get(key);
    if (!res.ok) return err(res.error);
    if (res.value === null) return ok(null);
    let raw: unknown;
    try {
      raw = JSON.parse(res.value);
    } catch (e) {
      return corrupt("malformed JSON", e instanceof Error ? e.message : String(e));
    }
    const parsed = ConversationReferenceSchema.safeParse(raw);
    return parsed.success ? ok(parsed.data) : corrupt("invalid shape", parsed.error.message);
  };
  return {
    saveDefaultReference: (ref) => saveRef(refKey(tenant), ref),
    getDefaultReference: () => getRef(refKey(tenant)),
    saveTeamReference: (team, ref) => saveRef(teamRefKey(tenant, team), ref),
    getTeamReference: (team) => getRef(teamRefKey(tenant, team)),
  };
};

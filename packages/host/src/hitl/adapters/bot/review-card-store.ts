/**
 * Which posted messages show a gate's open review, in Redis, so a decision made
 * outside Teams can name them:
 *
 *   fugue:<tenant>:hitl:bot:cards:<runId>␟<nodeId>  →  JSON PostedMessage[]
 *
 * More than one when a notification was sent again. The keys expire with the
 * run. Bound to one `TenantId`, as every HITL store is (FR-013 / SC-001).
 */

import { z } from "zod";
import { err, ok, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { internalInvariantViolated } from "../../../domain/host-error.js";
import type { HostError } from "../../../domain/host-error.js";
import type { TenantId } from "../../../domain/tenant.js";
import type { RedisPort } from "../../../ports.js";
import { parseTeamsMessageId } from "./ports.js";
import type { PostedMessage, ReviewCardStorePort, ReviewGate } from "./ports.js";

const PostedMessageSchema = z.strictObject({
  serviceUrl: z.string().min(1),
  conversationId: z.string().min(1),
  messageId: z.unknown().transform((raw, ctx) => {
    const parsed = parseTeamsMessageId(raw);
    if (parsed.ok) return parsed.value;
    ctx.addIssue({ code: "custom", message: parsed.error });
    return z.NEVER;
  }),
});

const PostedMessagesSchema: z.ZodType<readonly PostedMessage[]> = z.array(PostedMessageSchema);

const decode = (raw: string): Result<readonly PostedMessage[], HostError> => {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    return err(internalInvariantViolated("corrupt review card messages", { error: safeErrorMessage(e) }));
  }
  const parsed = PostedMessagesSchema.safeParse(json);
  return parsed.success ? ok(parsed.data) : err(internalInvariantViolated("corrupt review card messages", { error: parsed.error.message }));
};

export const createRedisReviewCardStore = (
  redis: Pick<RedisPort, "get" | "set" | "compareAndDelete">,
  tenant: TenantId,
  { ttlSec }: { readonly ttlSec: number },
): ReviewCardStorePort => {
  // U+001F is outside the id alphabet, as in the decision store's keys.
  const keyOf = ({ runId, nodeId }: ReviewGate): string => `fugue:${tenant}:hitl:bot:cards:${runId}\x1f${nodeId}`;
  return {
    // Read then written: only the slice holding the run's lease adds.
    add: async (gate, message) => {
      const stored = await redis.get(keyOf(gate));
      if (!stored.ok) return err(stored.error);
      const kept = stored.value === null ? ok([]) : decode(stored.value);
      if (!kept.ok) return kept;
      const saved = await redis.set(keyOf(gate), JSON.stringify([...kept.value, message]), { expiresInSec: ttlSec });
      return saved.ok ? ok(undefined) : err(saved.error);
    },
    take: async (gate) => {
      const stored = await redis.get(keyOf(gate));
      if (!stored.ok) return err(stored.error);
      if (stored.value === null) return ok([]);
      // Whoever changed it since the read keeps the change; these messages are shown either way.
      const taken = await redis.compareAndDelete(keyOf(gate), stored.value);
      return taken.ok ? decode(stored.value) : err(taken.error);
    },
  };
};

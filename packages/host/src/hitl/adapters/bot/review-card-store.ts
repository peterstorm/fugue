/**
 * Which posted messages show a gate's open review, in Redis, so a decision made
 * outside Teams can name them:
 *
 *   fugue:<tenant>:hitl:bot:cards:<runId>␟<nodeId>  →  JSON PostedMessage[]
 *
 * More than one when a notification was sent again. The keys expire with the
 * run. Every write is conditional on what was read, because a click takes a
 * gate's messages without holding the run's lease. Bound to one `TenantId`, as every HITL store is (FR-013 / SC-001).
 */

import { z } from "zod";
import { err, ok, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { requireHitlRedisPort } from "../../../adapters/redis-connectivity.js";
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

/** Enough to outlast the add and the takes one gate can have in flight. */
const WRITE_ATTEMPTS = 3;

/** `write` is given the stored bytes and says whether they still stood; when they did not, it starts over from the new ones. */
const replacing = async (
  redis: Pick<RedisPort, "get">,
  key: string,
  write: (raw: string | null, kept: readonly PostedMessage[]) => Promise<Result<boolean, HostError>>,
): Promise<Result<readonly PostedMessage[], HostError>> => {
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
    const stored = await redis.get(key);
    if (!stored.ok) return err(stored.error);
    const kept = stored.value === null ? ok([]) : decode(stored.value);
    if (!kept.ok) return kept;
    const written = await write(stored.value, kept.value);
    if (!written.ok) return err(written.error);
    if (written.value) return kept;
  }
  return err({ kind: "redis-unavailable", operation: `write ${key}: it kept changing` });
};

export const createRedisReviewCardStore = (
  redis: RedisPort,
  tenant: TenantId,
  { ttlSec }: { readonly ttlSec: number },
): ReviewCardStorePort => {
  const guarded = requireHitlRedisPort(redis);
  // U+001F is outside the id alphabet, as in the decision store's keys.
  const keyOf = ({ runId, nodeId }: ReviewGate): string => `fugue:${tenant}:hitl:bot:cards:${runId}\x1f${nodeId}`;
  return {
    add: async (gate, message) => {
      const key = keyOf(gate);
      const added = await replacing(guarded, key, (raw, kept) => {
        const next = JSON.stringify([...kept, message]);
        return raw === null ? guarded.setNx(key, next, { expiresInSec: ttlSec }) : guarded.setIfValue(key, raw, key, next, { expiresInSec: ttlSec });
      });
      return added.ok ? ok(undefined) : added;
    },
    take: (gate) => {
      const key = keyOf(gate);
      return replacing(guarded, key, async (raw) => (raw === null ? ok(true) : guarded.compareAndDelete(key, raw)));
    },
  };
};

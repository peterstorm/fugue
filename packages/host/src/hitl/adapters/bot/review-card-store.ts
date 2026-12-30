/** The review cards' store: `review-message-store.ts` over messages as Teams names them. */

import { z } from "zod";
import type { TenantId } from "../../../domain/tenant.js";
import type { RedisPort } from "../../../ports.js";
import { createRedisReviewMessageStore } from "../review-message-store.js";
import { parseTeamsMessageId } from "./ports.js";
import type { PostedMessage, ReviewCardStorePort } from "./ports.js";

const PostedMessageSchema: z.ZodType<PostedMessage> = z.strictObject({
  serviceUrl: z.string().min(1),
  conversationId: z.string().min(1),
  messageId: z.unknown().transform((raw, ctx) => {
    const parsed = parseTeamsMessageId(raw);
    if (parsed.ok) return parsed.value;
    ctx.addIssue({ code: "custom", message: parsed.error });
    return z.NEVER;
  }),
});

export const createRedisReviewCardStore = (redis: RedisPort, tenant: TenantId, { ttlSec }: { readonly ttlSec: number }): ReviewCardStorePort =>
  createRedisReviewMessageStore(redis, tenant, { messages: "bot:cards", message: PostedMessageSchema, ttlSec });

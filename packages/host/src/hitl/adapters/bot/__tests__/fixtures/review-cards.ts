/** The review cards over an in-memory Redis and a recording message editor. */

import { ok } from "@fuguejs/framework";
import { unwrap } from "../../../../__tests__/fixtures/identity-generators.js";
import { createMemoryRedis } from "../../../../../adapters/__tests__/fixtures/memory-redis.js";
import type { MemoryRedis } from "../../../../../adapters/__tests__/fixtures/memory-redis.js";
import { tenantId } from "../../../../../domain/tenant.js";
import type { TenantId } from "../../../../../domain/tenant.js";
import type { LogPort } from "../../../../../ports.js";
import { parseTeamsMessageId } from "../../ports.js";
import type { MessageEditPort, PostedMessage } from "../../ports.js";
import { createRedisReviewCardStore } from "../../review-card-store.js";
import { createReviewCards } from "../../review-cards.js";
import type { ReviewCards } from "../../review-cards.js";

export const tenantOf = (raw: string): TenantId => unwrap(tenantId(raw));

/** A message posted to a trusted Teams channel. */
export const postedMessage = (messageId: string, conversationId = "19:sales"): PostedMessage => ({
  serviceUrl: "https://smba.trafficmanager.net/amer/",
  conversationId,
  messageId: unwrap(parseTeamsMessageId(messageId)),
});

/** A logger that keeps every warning, in order. */
export const warningLogger = () => {
  const warnings: { readonly message: string; readonly data?: Readonly<Record<string, unknown>> | undefined }[] = [];
  const logger: LogPort = { info: () => {}, warn: (message, data) => { warnings.push({ message, data }); }, error: () => {} };
  return { logger, warnings };
};

/** Records every message edit; each comes to `result`. */
export const recordingEdits = (result: Awaited<ReturnType<MessageEditPort["editMessage"]>> = ok(undefined)) => {
  const edits: { readonly message: PostedMessage; readonly activity: unknown }[] = [];
  const messages: MessageEditPort = { editMessage: async (message, activity) => { edits.push({ message, activity }); return result; } };
  return { edits, messages };
};

export const reviewCardsOver = (
  messages: MessageEditPort = recordingEdits().messages,
  { logger, redis = createMemoryRedis() }: { readonly logger?: LogPort; readonly redis?: MemoryRedis } = {},
): ReviewCards =>
  createReviewCards({ store: createRedisReviewCardStore(redis.port, tenantOf("tenant-a"), { ttlSec: 600 }), messages, logger });

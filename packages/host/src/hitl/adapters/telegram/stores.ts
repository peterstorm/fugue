/**
 * What reviews in Telegram keep in Redis, all of it bound to one `TenantId`
 * (FR-013 / SC-001) and none of it a secret:
 *
 *   fugue:<tenant>:hitl:telegram:messages:<runId>␟<nodeId>  →  JSON PostedReview[]
 *   fugue:<tenant>:hitl:telegram:press:<token>              →  JSON ReviewGate
 *   fugue:<tenant>:hitl:telegram:poller                     →  the polling host's own random id
 */

import { z } from "zod";
import { err, fromJson, ok, toJson } from "@fuguejs/framework";
import { requireHitlRedisPort } from "../../../adapters/redis-connectivity.js";
import { base64url } from "../../../domain/base64url.js";
import { internalInvariantViolated } from "../../../domain/host-error.js";
import { parseTelegramChatId, parseTelegramMessageId } from "../../../domain/telegram-id.js";
import type { TenantId } from "../../../domain/tenant.js";
import type { RedisPort } from "../../../ports.js";
import { NodeIdSchema, RunIdSchema, parsedBy } from "../persisted-approval.js";
import { createRedisReviewMessageStore } from "../review-message-store.js";
import type { ReviewGate } from "../review-outcome.js";
import type { PollLeasePort, PostedReview, PostedReviewStorePort, PressStorePort } from "./ports.js";
import { PRESS_TOKEN_BYTES, parsePressToken } from "./press.js";

const PostedReviewSchema: z.ZodType<PostedReview> = z.strictObject({
  chat: parsedBy(parseTelegramChatId, "Telegram chat id"),
  message: parsedBy(parseTelegramMessageId, "Telegram message id"),
  token: parsedBy(parsePressToken, "press token"),
});

const ReviewGateSchema: z.ZodType<ReviewGate> = z.strictObject({ runId: RunIdSchema, nodeId: NodeIdSchema });

interface Kept {
  /** As long as the run itself (`runRetentionSecOf`). */
  readonly ttlSec: number;
}

export const createRedisPostedReviewStore = (redis: RedisPort, tenant: TenantId, { ttlSec }: Kept): PostedReviewStorePort =>
  createRedisReviewMessageStore(redis, tenant, { messages: "telegram:messages", message: PostedReviewSchema, ttlSec });

export const createRedisPressStore = (redis: RedisPort, tenant: TenantId, { ttlSec }: Kept): PressStorePort => {
  const guarded = requireHitlRedisPort(redis);
  const keyOf = (token: string): string => `fugue:${tenant}:hitl:telegram:press:${token}`;
  return {
    issue: async ({ runId, nodeId }) => {
      const token = parsePressToken(base64url(crypto.getRandomValues(new Uint8Array(PRESS_TOKEN_BYTES))));
      if (!token.ok) return err(internalInvariantViolated("a minted press token does not parse", {}));
      const issued = await guarded.setNx(keyOf(token.value), toJson({ runId, nodeId }), { expiresInSec: ttlSec });
      if (!issued.ok) return err(issued.error);
      return issued.value ? token : err(internalInvariantViolated("a press token was minted twice", {}));
    },
    gateOf: async (token) => {
      const stored = await guarded.get(keyOf(token));
      if (!stored.ok) return err(stored.error);
      if (stored.value === null) return ok(undefined);
      const gate = ReviewGateSchema.safeParse(readJson(stored.value));
      return gate.success ? ok(gate.data) : err(internalInvariantViolated("corrupt press token", { error: gate.error.message }));
    },
    revoke: async (token) => {
      const revoked = await guarded.del(keyOf(token));
      return revoked.ok ? ok(undefined) : err(revoked.error);
    },
  };
};

const readJson = (raw: string): unknown => {
  try {
    return fromJson(raw);
  } catch { // unread-failure: the schema then refuses it as corrupt
    return undefined;
  }
};

/** Longer than one poll and one press take together, so a host at work never loses it. A killed host's turn ends with it. */
export const POLL_LEASE_SEC = 90;

export const createRedisPollLease = (redis: RedisPort, tenant: TenantId, holder: string = crypto.randomUUID()): PollLeasePort => {
  const guarded = requireHitlRedisPort(redis);
  const key = `fugue:${tenant}:hitl:telegram:poller`;
  return {
    hold: async () => {
      const renewed = await guarded.compareAndExpire(key, holder, POLL_LEASE_SEC);
      return !renewed.ok || renewed.value ? renewed : guarded.setNx(key, holder, { expiresInSec: POLL_LEASE_SEC });
    },
    release: async () => {
      const released = await guarded.compareAndDelete(key, holder);
      return released.ok ? ok(undefined) : err(released.error);
    },
  };
};

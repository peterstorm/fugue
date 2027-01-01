/**
 * Which posted messages show a gate's open review, in Redis, so a decision made
 * elsewhere can name them:
 *
 *   fugue:<tenant>:hitl:<messages>:<runId>␟<nodeId>  →  JSON M[]
 *
 * More than one when a notification was sent again. The keys expire with the
 * run. Every write is conditional on what was read, because a click removes a
 * gate's message without holding the run's lease. A message stays until its
 * edit succeeded, so a transient failure retries on the next pass. Bound to one
 * `TenantId`, as every HITL store is (FR-013 / SC-001).
 */

import { z } from "zod";
import { err, ok, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { requireHitlRedisPort } from "../../adapters/redis-connectivity.js";
import { internalInvariantViolated } from "../../domain/host-error.js";
import type { HostError } from "../../domain/host-error.js";
import type { TenantId } from "../../domain/tenant.js";
import type { RedisPort } from "../../ports.js";
import type { ReviewMessageStorePort } from "./review-messages.js";
import type { ReviewGate } from "./review-outcome.js";

const decode = <M>(schema: z.ZodType<readonly M[]>, raw: string): Result<readonly M[], HostError> => {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    return err(internalInvariantViolated("corrupt review messages", { error: safeErrorMessage(e) }));
  }
  const parsed = schema.safeParse(json);
  return parsed.success ? ok(parsed.data) : err(internalInvariantViolated("corrupt review messages", { error: parsed.error.message }));
};

/** Enough to outlast the adds and removals one gate can have in flight. */
const WRITE_ATTEMPTS = 3;

/** `write` is given the stored bytes and says whether they still stood; when they did not, it starts over from the new ones. */
const replacing = async <M>(
  redis: Pick<RedisPort, "get">,
  schema: z.ZodType<readonly M[]>,
  key: string,
  write: (raw: string | null, kept: readonly M[]) => Promise<Result<boolean, HostError>>,
): Promise<Result<readonly M[], HostError>> => {
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
    const stored = await redis.get(key);
    if (!stored.ok) return err(stored.error);
    const kept = stored.value === null ? ok([]) : decode(schema, stored.value);
    if (!kept.ok) return kept;
    const written = await write(stored.value, kept.value);
    if (!written.ok) return err(written.error);
    if (written.value) return kept;
  }
  return err({ kind: "redis-unavailable", operation: `write ${key}: it kept changing` });
};

interface ReviewMessageKeyspace<M> {
  /** The transport's own part of the key. */
  readonly messages: "bot:cards" | "telegram:messages";
  readonly message: z.ZodType<M>;
  readonly ttlSec: number;
}

export const createRedisReviewMessageStore = <M>(
  redis: RedisPort,
  tenant: TenantId,
  { messages, message: messageSchema, ttlSec }: ReviewMessageKeyspace<M>,
): ReviewMessageStorePort<M> => {
  const guarded = requireHitlRedisPort(redis);
  const schema: z.ZodType<readonly M[]> = z.array(messageSchema);
  // U+001F is outside the id alphabet, as in the decision store's keys.
  const keyOf = ({ runId, nodeId }: ReviewGate): string => `fugue:${tenant}:hitl:${messages}:${runId}\x1f${nodeId}`;
  return {
    add: async (gate, message) => {
      const key = keyOf(gate);
      const added = await replacing(guarded, schema, key, (raw, kept) => {
        const next = JSON.stringify([...kept, message]);
        return raw === null ? guarded.setNx(key, next, { expiresInSec: ttlSec }) : guarded.setIfValue(key, raw, key, next, { expiresInSec: ttlSec });
      });
      return added.ok ? ok(undefined) : added;
    },
    list: async (gate) => {
      const stored = await guarded.get(keyOf(gate));
      if (!stored.ok) return stored;
      return stored.value === null ? ok([]) : decode(schema, stored.value);
    },
    remove: async (gate, matches) => {
      const key = keyOf(gate);
      const removed = await replacing(guarded, schema, key, async (raw, kept) => {
        if (raw === null) return ok(true);
        const next = kept.filter((message) => !matches(message));
        if (next.length === kept.length) return ok(true);
        return next.length === 0
          ? guarded.compareAndDelete(key, raw)
          : guarded.setIfValue(key, raw, key, JSON.stringify(next), { expiresInSec: ttlSec });
      });
      if (!removed.ok) return err(removed.error);
      return ok(undefined);
    },
  };
};

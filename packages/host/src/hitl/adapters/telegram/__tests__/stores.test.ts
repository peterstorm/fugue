/** What reviews in Telegram keep in Redis: under the tenant's own prefix, for the run's own time, and refused when corrupt. */

import { expect, it } from "bun:test";
import { ok } from "@fuguejs/framework";
import type { NodeId, RunId } from "@fuguejs/framework";
import { createMemoryRedis } from "../../../../adapters/__tests__/fixtures/memory-redis.js";
import { parseTelegramChatId, parseTelegramMessageId } from "../../../../domain/telegram-id.js";
import { unwrap } from "../../../__tests__/fixtures/identity-generators.js";
import { parseReviewOpening } from "../../../types.js";
import { tenantOf } from "../../bot/__tests__/fixtures/review-cards.js";
import { createRedisPostedReviewStore, createRedisPressStore } from "../stores.js";

const GATE = { runId: "run-1" as RunId, nodeId: "review" as NodeId };
const REVIEW = { ...GATE, opening: unwrap(parseReviewOpening("opening-1")) };

it("a button token stands for one opening of its gate, for as long as the run is kept", async () => {
  const redis = createMemoryRedis({ now: () => 0 });
  const store = createRedisPressStore(redis.port, tenantOf("tenant-a"), { ttlSec: 600 });
  const token = unwrap(await store.issue(REVIEW));
  const other = unwrap(await store.issue({ ...REVIEW, nodeId: "later" as NodeId }));
  expect(other).not.toBe(token);
  expect(redis.ttlSecOf(`fugue:tenant-a:hitl:telegram:press:${token}`)).toBe(600);
  expect(await store.reviewOf(token)).toEqual(ok(REVIEW));
  expect(await createRedisPressStore(redis.port, tenantOf("tenant-b"), { ttlSec: 600 }).reviewOf(token)).toEqual(ok(undefined));
  expect(await store.reviewOf(other)).toMatchObject({ value: { nodeId: "later" } });
});

it.each(["{", '{"runId":"run-1"}', '{"runId":"run-1","nodeId":"review"}', '{"runId":"","nodeId":"review","opening":"o"}'])("a token kept as %p is corrupt, not absent", async (raw) => {
  const redis = createMemoryRedis();
  const store = createRedisPressStore(redis.port, tenantOf("tenant-a"), { ttlSec: 600 });
  const token = unwrap(await store.issue(REVIEW));
  redis.seed(`fugue:tenant-a:hitl:telegram:press:${token}`, raw);
  expect(await store.reviewOf(token)).toMatchObject({ ok: false, error: { kind: "internal-invariant-violated" } });
});

it("a posted review reads back as it was kept, and is removed only when its edit succeeds", async () => {
  const redis = createMemoryRedis({ now: () => 0 });
  const store = createRedisPostedReviewStore(redis.port, tenantOf("tenant-a"), { ttlSec: 600 });
  const posted = { chat: unwrap(parseTelegramChatId(-100)), message: unwrap(parseTelegramMessageId(7)) };
  await store.add(GATE, posted);
  expect(redis.ttlSecOf("fugue:tenant-a:hitl:telegram:messages:run-1\x1freview")).toBe(600);
  expect(await store.list(GATE)).toEqual(ok([posted]));
  expect(await store.remove(GATE, (kept) => kept.chat === posted.chat && kept.message === posted.message)).toEqual(ok(undefined));
  expect(await store.list(GATE)).toEqual(ok([]));
});

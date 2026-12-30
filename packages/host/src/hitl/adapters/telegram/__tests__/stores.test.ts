/** What reviews in Telegram keep in Redis: under the tenant's own prefix, for the run's own time, and refused when corrupt. */

import { expect, it } from "bun:test";
import { ok } from "@fuguejs/framework";
import type { NodeId, RunId } from "@fuguejs/framework";
import { createMemoryRedis } from "../../../../adapters/__tests__/fixtures/memory-redis.js";
import { parseTelegramChatId, parseTelegramMessageId } from "../../../../domain/telegram-id.js";
import { unwrap } from "../../../__tests__/fixtures/identity-generators.js";
import { tenantOf } from "../../bot/__tests__/fixtures/review-cards.js";
import { createRedisPostedReviewStore, createRedisPressStore } from "../stores.js";

const GATE = { runId: "run-1" as RunId, nodeId: "review" as NodeId };

it("a button token stands for its gate alone, for as long as the run is kept, until it is revoked", async () => {
  const redis = createMemoryRedis({ now: () => 0 });
  const store = createRedisPressStore(redis.port, tenantOf("tenant-a"), { ttlSec: 600 });
  const token = unwrap(await store.issue(GATE));
  const other = unwrap(await store.issue({ ...GATE, nodeId: "later" as NodeId }));
  expect(other).not.toBe(token);
  expect(redis.ttlSecOf(`fugue:tenant-a:hitl:telegram:press:${token}`)).toBe(600);
  expect(await store.gateOf(token)).toEqual(ok(GATE));
  expect(await createRedisPressStore(redis.port, tenantOf("tenant-b"), { ttlSec: 600 }).gateOf(token)).toEqual(ok(undefined));
  await store.revoke(token);
  expect(await store.gateOf(token)).toEqual(ok(undefined));
  expect(await store.gateOf(other)).toMatchObject({ value: { nodeId: "later" } });
});

it.each(["{", '{"runId":"run-1"}', '{"runId":"","nodeId":"review"}'])("a token kept as %p is corrupt, not absent", async (raw) => {
  const redis = createMemoryRedis();
  const store = createRedisPressStore(redis.port, tenantOf("tenant-a"), { ttlSec: 600 });
  const token = unwrap(await store.issue(GATE));
  redis.seed(`fugue:tenant-a:hitl:telegram:press:${token}`, raw);
  expect(await store.gateOf(token)).toMatchObject({ ok: false, error: { kind: "internal-invariant-violated" } });
});

it("a posted review reads back as it was kept, once", async () => {
  const redis = createMemoryRedis({ now: () => 0 });
  const token = unwrap(await createRedisPressStore(redis.port, tenantOf("tenant-a"), { ttlSec: 600 }).issue(GATE));
  const store = createRedisPostedReviewStore(redis.port, tenantOf("tenant-a"), { ttlSec: 600 });
  const posted = { chat: unwrap(parseTelegramChatId(-100)), message: unwrap(parseTelegramMessageId(7)), token };
  await store.add(GATE, posted);
  expect(redis.ttlSecOf("fugue:tenant-a:hitl:telegram:messages:run-1\x1freview")).toBe(600);
  expect(await store.take(GATE)).toEqual(ok([posted]));
  expect(await store.take(GATE)).toEqual(ok([]));
});

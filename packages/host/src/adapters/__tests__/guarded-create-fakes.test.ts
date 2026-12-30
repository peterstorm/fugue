/** The in-memory fakes create under a guard's value exactly as the Redis adapter does (`redis-connectivity.test.ts`). */

import { expect, it } from "bun:test";
import { ok } from "@fuguejs/framework";
import { createInMemoryHitlRedis } from "../../hitl/adapters/__tests__/fixtures/in-memory-hitl-redis.js";
import type { HitlRedisPort } from "../../ports.js";
import { createMemoryRedis } from "./fixtures/memory-redis.js";

it.each<[string, () => HitlRedisPort]>([
  ["createMemoryRedis", () => createMemoryRedis().port],
  ["createInMemoryHitlRedis", () => createInMemoryHitlRedis().redis],
])("%s: only while the guard is present, and holds one of the values it may", async (_fake, create) => {
  const redis = create();
  const under = (guardIn?: readonly string[]) => redis.setNxIfPresent("gate", "decision", "approve", { expiresInSec: 60, guardIn });
  expect(await under()).toEqual(ok("not-present"));
  await redis.setNx("gate", "second", { expiresInSec: 60 });
  expect(await under(["first"])).toEqual(ok("not-present"));
  expect(await redis.get("decision")).toEqual(ok(null));
  expect(await under(["first", "second"])).toEqual(ok("created"));
  expect(await under()).toEqual(ok("exists"));
});

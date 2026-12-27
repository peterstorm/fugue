/**
 * `readRedisTarget` against the real driver: what ioredis would dial for a
 * `REDIS_URL`, without opening a connection.
 */

import { describe, expect, it } from "bun:test";
import { defaultIoredisFactory, readRedisTarget } from "../../adapters/redis-connectivity.js";

const network = (host: string, presentsPassword: boolean) => ({ kind: "network" as const, host, presentsPassword });

/** Connections a local server receives while `run` uses its port, and for a moment after. */
const connectionsDuring = async (run: (port: number) => unknown): Promise<number> => {
  let connections = 0;
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open: () => { connections += 1; }, data: () => {} } });
  try {
    await run(server.port);
    await Bun.sleep(100);
    return connections;
  } finally {
    server.stop(true);
  }
};

describe("defaultIoredisFactory", () => {
  it("answers in the legacy shapes", async () => {
    const dial = await defaultIoredisFactory();
    for (const url of ["redis://redis.internal", "redis://redis.internal?replyMapping=legacy"]) {
      expect([url, dial(url, { lazyConnect: true }).options.replyMapping]).toEqual([url, "legacy"]);
    }
  });

  it("refuses a URL that asks for other shapes, without dialling it or repeating it", async () => {
    const dial = await defaultIoredisFactory();
    expect(await connectionsDuring((port) => {
      expect(() => dial(`redis://user:secret@127.0.0.1:${port}?replyMapping=resp3`, {})).toThrow(/^the Redis URL must not set replyMapping$/);
    })).toBe(0);
  });
});

describe("readRedisTarget", () => {
  it("reads the host and whether a password is presented", async () => {
    for (const [url, host, presentsPassword] of [
      ["redis://redis.internal:6379/0", "redis.internal", false],
      ["rediss://user:secret@redis.internal", "redis.internal", true],
      ["redis://:secret@redis.internal", "redis.internal", true],
      ["redis://user@redis.internal", "redis.internal", false],
      ["redis://redis.internal?password=secret", "redis.internal", true],
      // A username without a password shadows the query's.
      ["redis://user@redis.internal?password=secret", "redis.internal", false],
      ["redis.internal:6379", "redis.internal", false],
      ["//redis.internal:6379", "redis.internal", false],
      ["user:secret@redis.internal:6379", "redis.internal", true],
      ["[fd00::1]:6379", "fd00::1", false],
      ["redis://[::1]:6379", "::1", false],
      ["6379", "localhost", false],
    ] as const) {
      expect([url, await readRedisTarget(url)]).toEqual([url, network(host, presentsPassword)]);
    }
  });

  it("reads the last of a repeated password parameter", async () => {
    expect(await readRedisTarget("redis://redis.internal?password=secret&password=")).toEqual(network("redis.internal", false));
    expect(await readRedisTarget("redis://redis.internal?password=&password=secret")).toEqual(network("redis.internal", true));
  });

  it("reads a socket path, and another scheme, which the driver takes for one", async () => {
    for (const url of ["/run/redis/redis.sock", "unix:///run/redis/redis.sock", "tcp://redis.internal:6379"]) {
      expect([url, await readRedisTarget(url)]).toEqual([url, { kind: "socket" }]);
    }
  });

  it("opens no connection", async () => {
    expect(await connectionsDuring((port) => readRedisTarget(`redis://127.0.0.1:${port}`))).toBe(0);
  });

  it("has no target for a string the driver rejects", async () => {
    expect(await readRedisTarget("redis://[not-an-address:6379")).toBeUndefined();
  });
});

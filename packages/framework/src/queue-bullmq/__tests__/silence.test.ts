import { EventEmitter } from "node:events";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "bun:test";
import Redis from "ioredis";
import type { RedisOptions } from "ioredis";
import { __resetFrameworkLogger, setFrameworkLogger } from "../../logger.js";
import { createBullMQBackend } from "../adapter.js";
import { dropWhenSilent, SILENCE_CHECKS, silenceDetecting } from "../silence.js";
import { redisBehindProxy } from "./fixtures/redis-proxy.js";

const REDIS_URL = process.env.REDIS_URL;
const redisIt = REDIS_URL ? it : it.skip;
const CHECKS = { everyMs: 10, maxUnanswered: 3 };

class FakeSocket extends EventEmitter {
  bytesWritten = 0;
  readonly destroyed: string[] = [];
  destroy(error?: Error): this { this.destroyed.push(String(error?.message)); return this; }
}

const watched = (): FakeSocket => {
  const socket = new FakeSocket();
  dropWhenSilent(socket as never, CHECKS);
  return socket;
};

describe("dropWhenSilent", () => {
  it("leaves an idle connection alone, before and after an answer", async () => {
    const socket = watched();
    await Bun.sleep(60);
    socket.bytesWritten = 10;
    socket.emit("data", "+OK");
    await Bun.sleep(60);
    expect(socket.destroyed).toEqual([]);
  });

  it("drops the connection once when a write stays unanswered", async () => {
    const socket = watched();
    socket.bytesWritten = 10;
    await Bun.sleep(100);
    expect(socket.destroyed).toEqual(["Redis did not answer for 20 ms or more; reconnecting"]);
  });

  it("starts counting again after every answer", async () => {
    const socket = watched();
    for (let i = 1; i <= 8; i += 1) {
      socket.bytesWritten += 10;
      await Bun.sleep(12);
      socket.emit("data", "+OK");
    }
    expect(socket.destroyed).toEqual([]);
  });

  it("leaves a BullMQ blocking read its ten seconds, whenever it was written", () => {
    // The first check can come right after the write, so it gives no time.
    expect(SILENCE_CHECKS.everyMs * (SILENCE_CHECKS.maxUnanswered - 1)).toBeGreaterThan(10_000);
  });

  it("stops checking a closed connection", async () => {
    const socket = watched();
    socket.bytesWritten = 10;
    socket.emit("close");
    await Bun.sleep(60);
    expect(socket.destroyed).toEqual([]);
  });
});

describe("silenceDetecting", () => {
  /** The first byte of each connection to a server that never answers. */
  const firstBytes = async (options: RedisOptions, dials: number): Promise<readonly (number | undefined)[]> => {
    const bytes: (number | undefined)[] = [];
    const enough = Promise.withResolvers<void>();
    const server = createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", (data) => { bytes.push(Buffer.from(data as Buffer)[0]); if (bytes.length === dials) enough.resolve(); });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const redis = new Redis({ host: "127.0.0.1", port, ...options, replyMapping: "legacy", Connector: silenceDetecting(CHECKS) });
    redis.on("error", () => {});
    await enough.promise;
    redis.disconnect();
    server.close();
    return bytes;
  };

  it("dials again when a connection goes unanswered", async () => {
    const array = "*".charCodeAt(0);
    expect(await firstBytes({}, 2)).toEqual([array, array]);
  });

  it("dials with TLS when asked", async () => {
    expect(await firstBytes({ tls: {} }, 1)).toEqual([0x16]);
  });
});

describe("after a failover that leaves the old connections open", () => {
  redisIt("a waiting command is answered over a new connection, which is then kept", async () => {
    const proxy = await redisBehindProxy(REDIS_URL!);
    const redis = new Redis(proxy.url, { Connector: silenceDetecting(CHECKS), maxRetriesPerRequest: null });
    const errors: string[] = [];
    redis.on("error", (error) => { errors.push(error.message); });
    await redis.ping();
    proxy.failOver();
    expect(await redis.ping()).toBe("PONG");
    await Bun.sleep(CHECKS.everyMs * CHECKS.maxUnanswered * 5);
    expect(await redis.ping()).toBe("PONG");
    expect(errors).toEqual([expect.stringContaining("did not answer")]);
    await redis.quit();
  }, 10_000);

  it("a refused connection is reported as usual", async () => {
    const redis = new Redis({ host: "127.0.0.1", port: 1, Connector: silenceDetecting(CHECKS), retryStrategy: () => null });
    const failed = Promise.withResolvers<Error>();
    redis.on("error", failed.resolve);
    expect(String(await failed.promise)).toContain("ECONNREFUSED");
  });

  redisIt("the queue and its worker carry on", async () => {
    setFrameworkLogger({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} });
    const proxy = await redisBehindProxy(REDIS_URL!);
    const backend = createBullMQBackend(proxy.url);
    try {
      const name = `failover-${crypto.randomUUID()}`;
      let done = 0;
      backend.createWorker(name, async () => { done += 1; });
      const queue = backend.createQueue(name);
      await queue.enqueue("before", { state: {}, context: {} });
      while (done < 1) await Bun.sleep(10);
      proxy.failOver();
      await queue.enqueue("after", { state: {}, context: {} });
      while (done < 2) await Bun.sleep(20);
      expect(done).toBe(2);
    } finally {
      // Nothing used the shared connection since the failover, so it is not yet known to be dead.
      await expect(backend.close()).rejects.toThrow("1 partial failure");
      __resetFrameworkLogger();
    }
  }, SILENCE_CHECKS.everyMs * SILENCE_CHECKS.maxUnanswered * 3);
});

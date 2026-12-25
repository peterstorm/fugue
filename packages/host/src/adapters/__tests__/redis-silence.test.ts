/**
 * The real ioredis driver against a Redis that stops answering or goes away.
 * The server is a stand-in, so a test can hold back one reply; no Redis is needed.
 */
import { createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { describe, expect, it } from "bun:test";
import { isErr, isOk } from "@fuguejs/framework";
import { createRedisConnectivity, defaultIoredisFactory, REDIS_COMMAND_TIMEOUT_MS } from "../redis-connectivity.js";

const REPLIES: Readonly<Record<string, string>> = { ping: "+PONG\r\n", info: "$0\r\n\r\n", get: "$5\r\nowner\r\n", multi: "+OK\r\n", del: "+QUEUED\r\n", exec: "*1\r\n:1\r\n" };

const startServer = async () => {
  const sockets = new Set<Socket>();
  const dead = new Set<Socket>();
  const received: string[] = [];
  const held: (() => void)[] = [];
  let holding: string | undefined;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => { sockets.delete(socket); });
    socket.on("data", (bytes) => {
      if (dead.has(socket)) return;
      for (const [, name] of String(bytes).matchAll(/\*\d+\r\n\$\d+\r\n(\w+)/g)) {
        const command = name!.toLowerCase();
        received.push(command);
        const reply = () => { socket.write(REPLIES[command] ?? "+OK\r\n"); };
        if (command === holding) held.push(reply);
        else reply();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `redis://127.0.0.1:${(server.address() as AddressInfo).port}`,
    received,
    connections: () => sockets.size,
    /** The open connections stay open and are never answered again; new ones work. */
    failOver: () => { for (const socket of sockets) dead.add(socket); },
    cut: () => { for (const socket of sockets) socket.destroy(); },
    hold: (command: string) => { holding = command; },
    release: () => { holding = undefined; for (const reply of held.splice(0)) reply(); },
    close: () => { server.close(); for (const socket of sockets) socket.destroy(); },
  };
};

const connected = async () => {
  const server = await startServer();
  const dial = await defaultIoredisFactory();
  let driver: ReturnType<typeof dial> | undefined;
  const bundle = await createRedisConnectivity(server.url, undefined, (url, options) => (driver = dial(url, options)), { info: () => {}, warn: () => {}, error: () => {} });
  if (!bundle.ok) throw new Error("no client");
  expect(isOk(await bundle.value.port.ping())).toBe(true);
  /** Cuts the connection and waits until the driver knows: before that, it sends commands into the dead socket. */
  const loseConnection = async () => {
    const noticed = new Promise<void>((resolve) => { driver!.once("close", resolve); });
    server.cut();
    await noticed;
  };
  const end = async () => { await bundle.value.disconnect().catch(() => {}); server.close(); };
  return { server, ...bundle.value, loseConnection, end };
};

describe.concurrent("commands left unanswered", () => {
  it("guarded writes work again after one lost its connection", async () => {
    const { server, redis, end } = await connected();
    server.hold("watch");
    const lost = redis.compareAndDelete("lease", "owner");
    while (!server.received.includes("watch")) await Bun.sleep(5);
    // The driver never settles a command the lost connection left unanswered; the time limit does.
    server.cut();
    expect(isErr(await lost)).toBe(true);
    server.hold("nothing");
    expect(await redis.compareAndDelete("lease", "owner")).toEqual({ ok: true, value: true });
    await end();
  }, 15_000);

  it("fails the liveness ping in time and replaces the connection", async () => {
    const { server, port, end } = await connected();
    server.failOver();
    const before = performance.now();
    expect(isErr(await port.ping())).toBe(true);
    expect(performance.now() - before).toBeLessThan(REDIS_COMMAND_TIMEOUT_MS + 1_000);
    // Until the old socket has closed, commands fail at once.
    while (isErr(await port.ping())) await Bun.sleep(20);
    expect(server.connections()).toBe(1);
    await end();
  }, 15_000);

  it("reports a QUIT that gets no answer, and drops the connection", async () => {
    const { server, disconnect, end } = await connected();
    server.failOver();
    await expect(disconnect()).rejects.toThrow("Command timed out");
    while (server.connections() > 0) await Bun.sleep(20);
    await end();
  }, 15_000);
});

describe("a Redis that goes away", () => {
  it("never receives a command that was reported as failed while reconnecting", async () => {
    const { server, port, redis, loseConnection, end } = await connected();
    // The new connection opens but cannot become ready.
    server.hold("info");
    await loseConnection();
    const result = await redis.setNx("lock", "me", { expiresInSec: 30 });
    expect(isErr(result) && JSON.stringify(result.error)).toContain("Redis is not connected");
    server.release();
    expect(isOk(await port.ping())).toBe(true);
    expect(server.received).not.toContain("set");
    await end();
  }, 15_000);

  it("a command issued during an ordinary reconnect waits for it and succeeds", async () => {
    const { redis, loseConnection, end } = await connected();
    await loseConnection();
    expect(await redis.get("k")).toEqual({ ok: true, value: "owner" });
    await end();
  });

  it("disconnecting is then not a failure, and does not reconnect", async () => {
    const { server, disconnect, loseConnection } = await connected();
    await loseConnection();
    await disconnect();
    await Bun.sleep(150);
    expect(server.connections()).toBe(0);
    server.close();
  });
});

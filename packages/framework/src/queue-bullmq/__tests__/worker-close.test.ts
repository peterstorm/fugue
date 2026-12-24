import { connect, createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { __resetFrameworkLogger, setFrameworkLogger } from "../../logger.js";
import { createBullMQBackend } from "../adapter.js";
import { closeWorker } from "../worker-close.js";
import type { WorkerCloseOpts } from "../worker-close.js";

const REDIS_URL = process.env.REDIS_URL;
const never = new Promise<void>(() => {});

let warnings: string[] = [];
beforeEach(() => {
  warnings = [];
  setFrameworkLogger({ debug: () => {}, info: () => {}, warn: (m) => { warnings.push(String(m)); }, error: () => {} });
});
afterEach(() => __resetFrameworkLogger());

const opts = (over: Partial<WorkerCloseOpts> = {}): WorkerCloseOpts => ({
  queueName: "q",
  isRedisConnected: () => true,
  runningJobs: () => 0,
  checkEveryMs: 1,
  maxIdleChecks: 5,
  ...over,
});

const fakeWorker = (closing: Promise<void>) => {
  const forced: (boolean | undefined)[] = [];
  return { forced, close: (force?: boolean) => { forced.push(force); return closing; } };
};

describe("closeWorker", () => {
  it("lets running jobs finish when Redis is connected", async () => {
    const worker = fakeWorker(Promise.resolve());
    await closeWorker(worker, opts());
    expect(worker.forced).toEqual([undefined]);
    expect(warnings).toEqual([]);
  });

  it("forces the close when Redis is gone, and says how many jobs run again", async () => {
    const worker = fakeWorker(Promise.resolve());
    await closeWorker(worker, opts({ isRedisConnected: () => false, runningJobs: () => 2 }));
    expect(worker.forced).toEqual([true]);
    expect(warnings).toEqual([expect.stringMatching(/queue "q" without Redis.*: 2$/)]);
  });

  it("rejects when the close stalls with no job running", async () => {
    await expect(closeWorker(fakeWorker(never), opts())).rejects.toThrow(/queue "q" did not finish closing/);
  });

  it("rejects when Redis goes away while a job runs", async () => {
    let asked = 0;
    const isRedisConnected = () => asked++ === 0;
    await expect(closeWorker(fakeWorker(never), opts({ isRedisConnected, runningJobs: () => 1 })))
      .rejects.toThrow(/did not finish closing/);
    expect(asked).toBe(6);
  });

  it("waits for a running job however long it takes", async () => {
    const job = Promise.withResolvers<void>();
    let checks = 0;
    const runningJobs = () => { if (++checks === 40) job.resolve(); return 1; };
    await closeWorker(fakeWorker(job.promise), opts({ runningJobs }));
    expect(checks).toBeGreaterThanOrEqual(40);
  });

  it("starts counting again after a short loss of Redis", async () => {
    const job = Promise.withResolvers<void>();
    let checks = 0;
    // Down for four checks of every five; five in a row would give up.
    const isRedisConnected = () => { if (++checks === 60) job.resolve(); return checks % 5 === 1; };
    await closeWorker(fakeWorker(job.promise), opts({ isRedisConnected, runningJobs: () => 1 }));
    expect(checks).toBeGreaterThanOrEqual(60);
  });

  it("passes on a failed close and stops checking", async () => {
    let checks = 0;
    const runningJobs = () => { checks += 1; return 1; };
    await expect(closeWorker(fakeWorker(Promise.reject(new Error("boom"))), opts({ runningJobs }))).rejects.toThrow("boom");
    const after = checks;
    await Bun.sleep(10);
    expect(checks).toBe(after);
  });
});

/** Redis behind a proxy, so a test can take it away without stopping the server. */
const redisBehindProxy = async (redisUrl: string) => {
  const target = new URL(redisUrl);
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    const upstream = connect(Number(target.port || "6379"), target.hostname);
    for (const [from, to] of [[client, upstream], [upstream, client]] as const) {
      sockets.add(from);
      from.on("error", () => {});
      from.on("close", () => { sockets.delete(from); to.destroy(); });
      from.pipe(to);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = new URL(redisUrl);
  url.hostname = "127.0.0.1";
  url.port = String((server.address() as AddressInfo).port);
  const cut = (): void => {
    server.close();
    for (const socket of sockets) socket.destroy();
  };
  return { url: url.href, cut };
};

describe("closing a real worker after Redis is lost", () => {
  const redisIt = REDIS_URL ? it : it.skip;

  redisIt("closes the backend at once, with a job still running", async () => {
    const proxy = await redisBehindProxy(REDIS_URL!);
    const backend = createBullMQBackend(proxy.url);
    const name = `close-${crypto.randomUUID()}`;
    const started = Promise.withResolvers<void>();
    const worker = backend.createWorker(name, async () => { started.resolve(); await never; });
    await backend.createQueue(name).enqueue("j", { state: {}, context: {} });
    await started.promise;

    proxy.cut();
    await Bun.sleep(200);
    const before = performance.now();
    await worker.close();
    await backend.close();

    expect(performance.now() - before).toBeLessThan(2_000);
    expect(warnings).toEqual([expect.stringMatching(/without Redis.*: 1$/)]);
  }, 10_000);

  redisIt("still lets a running job finish while Redis is there", async () => {
    const backend = createBullMQBackend(REDIS_URL!);
    const name = `close-${crypto.randomUUID()}`;
    const started = Promise.withResolvers<void>();
    let finished = false;
    backend.createWorker(name, async () => { started.resolve(); await Bun.sleep(300); finished = true; });
    await backend.createQueue(name).enqueue("j", { state: {}, context: {} });
    await started.promise;
    await backend.close();
    expect(finished).toBe(true);
    expect(warnings).toEqual([]);
  }, 10_000);
});

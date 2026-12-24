import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { __resetFrameworkLogger, setFrameworkLogger } from "../../logger.js";
import { createBullMQBackend } from "../adapter.js";
import { answeringRedis, CLOSE_CHECKS, closeOrDrop, closeWorker } from "../worker-close.js";
import type { WorkerCloseOpts } from "../worker-close.js";
import { redisBehindProxy } from "./fixtures/redis-proxy.js";

const REDIS_URL = process.env.REDIS_URL;
const redisIt = REDIS_URL ? it : it.skip;
const never = new Promise<void>(() => {});
const CHECKS = { everyMs: 1, maxIdle: 5, maxReconnect: 3 };

let warnings: string[] = [];
beforeEach(() => {
  warnings = [];
  setFrameworkLogger({ debug: () => {}, info: () => {}, warn: (m) => { warnings.push(String(m)); }, error: () => {} });
});
afterEach(() => __resetFrameworkLogger());

const fakeTarget = (closing: Promise<void>) => {
  const target = { drops: 0, describe: () => "Thing", close: () => closing, drop: () => { target.drops += 1; } };
  return target;
};

describe("closeOrDrop", () => {
  it("keeps the connections when the close finishes", async () => {
    const target = fakeTarget(Promise.resolve());
    await closeOrDrop(target, () => false, CHECKS);
    expect(target.drops).toBe(0);
  });

  it("drops the connections once and rejects after `maxIdle` checks with nothing to wait for", async () => {
    const target = fakeTarget(never);
    let checks = 0;
    const isBusy = () => { checks += 1; return false; };
    await expect(closeOrDrop(target, isBusy, CHECKS)).rejects.toThrow("[BullMQ] Thing did not finish closing");
    await Bun.sleep(10);
    expect({ checks, drops: target.drops }).toEqual({ checks: 5, drops: 1 });
  });

  it("waits while busy, and counts from zero after each busy check", async () => {
    const done = Promise.withResolvers<void>();
    const target = fakeTarget(done.promise);
    let checks = 0;
    // Idle for four checks of every five; five in a row would give up.
    const isBusy = () => { if (++checks === 60) done.resolve(); return checks % 5 === 0; };
    await closeOrDrop(target, isBusy, CHECKS);
    expect(checks).toBeGreaterThanOrEqual(60);
    expect(target.drops).toBe(0);
  });

  it("passes on a failed close and stops checking", async () => {
    let checks = 0;
    const isBusy = () => { checks += 1; return true; };
    await expect(closeOrDrop(fakeTarget(Promise.reject(new Error("boom"))), isBusy, CHECKS)).rejects.toThrow("boom");
    const after = checks;
    await Bun.sleep(10);
    expect(checks).toBe(after);
  });
});

describe("answeringRedis", () => {
  const fakeRedis = (status: string) => {
    const replies: ReturnType<typeof Promise.withResolvers<unknown>>[] = [];
    const ping = () => { const reply = Promise.withResolvers<unknown>(); replies.push(reply); return reply.promise; };
    return { status, replies, ping };
  };

  it("is false without a ping when the connection is not ready", () => {
    const redis = fakeRedis("reconnecting");
    expect(answeringRedis(redis)()).toBe(false);
    expect(redis.replies).toHaveLength(0);
  });

  it.each(["resolve", "reject"] as const)("is false until the last ping settles, and one ping is out at a time (%s)", async (settle) => {
    const redis = fakeRedis("ready");
    const isAnswering = answeringRedis(redis);
    expect([isAnswering(), isAnswering(), isAnswering()]).toEqual([true, false, false]);
    expect(redis.replies).toHaveLength(1);
    redis.replies[0]![settle](new Error("NOPERM"));
    await Bun.sleep(0);
    expect(isAnswering()).toBe(true);
    expect(redis.replies).toHaveLength(2);
  });
});

const fakeWorker = (closing: Promise<void>) => {
  const worker = {
    forced: [] as (boolean | undefined)[],
    disconnects: 0,
    close: (force?: boolean) => { worker.forced.push(force); return closing; },
    disconnect: () => { worker.disconnects += 1; return Promise.reject(new Error("already gone")); },
  };
  return worker;
};

const opts = (over: Partial<WorkerCloseOpts> = {}): WorkerCloseOpts => ({
  queueName: "q",
  probeRedis: () => true,
  runningJobs: () => 0,
  checks: CHECKS,
  ...over,
});

describe("closeWorker", () => {
  it("lets running jobs finish when Redis is connected", async () => {
    const worker = fakeWorker(Promise.resolve());
    await closeWorker(worker, opts());
    expect(worker.forced).toEqual([undefined]);
    expect(warnings).toEqual([]);
  });

  it("does the same when Redis reconnects in time", async () => {
    const worker = fakeWorker(Promise.resolve());
    const start = performance.now();
    await closeWorker(worker, opts({
      probeRedis: () => performance.now() - start > 10,
      checks: { ...CHECKS, everyMs: 10 },
    }));
    expect(worker.forced).toEqual([undefined]);
  });

  it("asks once whether Redis is there before letting jobs finish", async () => {
    const worker = fakeWorker(Promise.resolve());
    let looks = 0;
    await closeWorker(worker, opts({ probeRedis: () => ++looks === 1 }));
    expect({ looks, forced: worker.forced }).toEqual({ looks: 1, forced: [undefined] });
  });

  it("forces the close when Redis stays away, and says how many jobs were running", async () => {
    const worker = fakeWorker(Promise.resolve());
    await closeWorker(worker, opts({ probeRedis: () => false, runningJobs: () => 2 }));
    expect(worker.forced).toEqual([true]);
    expect(warnings).toEqual([expect.stringMatching(/queue "q" without Redis.*: 2$/)]);
  });

  it.each([
    { when: "no job is running", jobs: 0, connectedLooks: Infinity },
    { when: "Redis goes away while a job runs", jobs: 1, connectedLooks: 2 },
  ])("disconnects and rejects a stalled close when $when", async ({ jobs, connectedLooks }) => {
    const worker = fakeWorker(never);
    let looks = 0;
    const stalled = closeWorker(worker, opts({ probeRedis: () => ++looks <= connectedLooks, runningJobs: () => jobs }));
    await expect(stalled).rejects.toThrow(`(running jobs: ${jobs}) did not finish closing`);
    expect(worker.disconnects).toBe(1);
  });

  it("waits for a running job however long it takes", async () => {
    const job = Promise.withResolvers<void>();
    let checks = 0;
    const runningJobs = () => { if (++checks === 40) job.resolve(); return 1; };
    await closeWorker(fakeWorker(job.promise), opts({ runningJobs }));
    expect(checks).toBeGreaterThanOrEqual(40);
  });
});

const startJob = async (url: string, run: () => Promise<void>) => {
  const backend = createBullMQBackend(url);
  const name = `close-${crypto.randomUUID()}`;
  const started = Promise.withResolvers<void>();
  const worker = backend.createWorker(name, async () => { started.resolve(); await run(); });
  const queue = backend.createQueue(name);
  await queue.enqueue("j", { state: {}, context: {} });
  await started.promise;
  return { backend, worker, queue, name };
};

const elapsed = async (run: () => Promise<unknown>): Promise<number> => {
  const before = performance.now();
  await run();
  return performance.now() - before;
};

const GIVE_UP_MS = CLOSE_CHECKS.everyMs * CLOSE_CHECKS.maxIdle;

describe("closing a real backend", () => {
  redisIt("lets a running job finish while Redis is there", async () => {
    let finished = false;
    const { backend } = await startJob(REDIS_URL!, async () => { await Bun.sleep(300); finished = true; });
    await backend.close();
    expect(finished).toBe(true);
  }, 10_000);

  redisIt("does not wait for a running job when Redis is gone", async () => {
    const proxy = await redisBehindProxy(REDIS_URL!);
    const { backend, name } = await startJob(proxy.url, () => never);
    proxy.cut();
    await Bun.sleep(200);
    expect(await elapsed(() => backend.close())).toBeLessThan(GIVE_UP_MS);
    expect(warnings.filter((w) => w.includes(name))).toEqual([expect.stringMatching(/without Redis.*: 1$/)]);
  }, 10_000);

  redisIt("does not count jobs that returned or threw as running", async () => {
    const proxy = await redisBehindProxy(REDIS_URL!);
    let runs = 0;
    const { backend, queue, name } = await startJob(proxy.url, async () => {
      runs += 1;
      if (runs === 2) throw new Error("second job fails");
    });
    await queue.enqueue("k", { state: {}, context: {} });
    while (runs < 2) await Bun.sleep(10);
    await Bun.sleep(100);
    proxy.cut();
    await Bun.sleep(200);
    await backend.close();
    expect(warnings.filter((w) => w.includes(name))).toEqual([expect.stringMatching(/: 0$/)]);
  }, 10_000);
});

// Each waits out the give-up time. Concurrent, so neither may read `warnings`.
describe.concurrent("giving up on a real backend", () => {
  redisIt("gives up when Redis goes away during the close", async () => {
    const proxy = await redisBehindProxy(REDIS_URL!);
    const { backend, worker } = await startJob(proxy.url, () => never);
    const closing = backend.close().then(() => undefined, (error: unknown) => error);
    await Bun.sleep(200);
    proxy.cut();
    const error = await closing;
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors.map(String)).toEqual([expect.stringContaining("(running jobs: 1) did not finish closing")]);
    await expect(worker.close()).rejects.toThrow("did not finish closing");
  }, 15_000);

  redisIt("gives up on a running job when Redis stops answering", async () => {
    const proxy = await redisBehindProxy(REDIS_URL!);
    const { backend, worker } = await startJob(proxy.url, () => never);
    proxy.silence();
    await expect(worker.close()).rejects.toThrow("(running jobs: 1) did not finish closing");
    // The queue and the shared connection are given up on together.
    expect(await elapsed(() => backend.close().catch(() => {}))).toBeLessThan(GIVE_UP_MS * 1.5);
  }, 20_000);

  redisIt("does not report a shared connection that closes while it is quitting", async () => {
    const proxy = await redisBehindProxy(REDIS_URL!);
    const backend = createBullMQBackend(proxy.url);
    const queue = backend.createQueue(`close-${crypto.randomUUID()}`);
    await queue.enqueue("j", { state: {}, context: {} });
    await queue.close();
    proxy.silence();
    const closing = backend.close();
    await Bun.sleep(100);
    proxy.cut();
    await expect(closing).resolves.toBeUndefined();
  }, 10_000);

  redisIt("gives up on every connection when Redis stops answering", async () => {
    const proxy = await redisBehindProxy(REDIS_URL!);
    const backend = createBullMQBackend(proxy.url);
    const queue = backend.createQueue(`close-${crypto.randomUUID()}`);
    await queue.enqueue("j", { state: {}, context: {} });
    proxy.silence();
    await expect(queue.close()).rejects.toThrow("Queue");
    const error = await backend.close().then(() => undefined, (e: unknown) => e);
    expect((error as AggregateError).errors.map(String)).toEqual([
      expect.stringMatching(/^Error: Queue close failed/),
      expect.stringMatching(/Redis quit failed.*Shared Redis connection/),
    ]);
    await Bun.sleep(100);
    expect(proxy.openConnections()).toBe(0);
  }, 20_000);
});

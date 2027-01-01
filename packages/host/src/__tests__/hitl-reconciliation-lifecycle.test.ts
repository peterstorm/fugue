import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { DAG_INPUT, createFetchNode, createTransformNode, dagId, defineDag, err, ok, withHumanReview } from "@fuguejs/framework";
import type { DagDef, QueueBackend, Result, WorkerHandle } from "@fuguejs/framework";
import { createHost, type HostInstance } from "../host.js";
import type { LoadResult } from "../ports.js";
import {
  fakeGit,
  fakeInfra,
  fakeLoader,
  fakeRedis,
  makeConfig,
  mkTenant,
  testLogger,
} from "./fixtures/host-boot-fakes.js";
import { markTeam } from "../domain/auth.js";
import { hostErrorMessage } from "./fixtures/host-error-message.js";
import { fakeCapabilityHandle } from "./fixtures/capability-handle-fake.js";

const unwrapOk = <T, E>(result: Result<T, E>): T => {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
};

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const lifecycleQueue = (
  events: string[],
  options: { readonly failWorkerClose?: boolean } = {},
): QueueBackend => ({
  createQueue() {
    return {
      async enqueue() {},
      async drain() {},
      async close() {},
    } as never;
  },
  createWorker() {
    events.push("worker-started");
    return {
      onFailed() {},
      onExhausted() {},
      onError() {},
      async close() {
        events.push("worker-closed");
        if (options.failWorkerClose === true) {
          throw new Error("HITL worker refused to close");
        }
      },
    } as WorkerHandle;
  },
  async close() {},
});

describe("createHost — HITL reconciliation lifecycle", () => {
  let host: HostInstance | undefined;
  let socketPath: string | undefined;

  afterEach(async () => {
    if (host !== undefined) await host.shutdown();
    host = undefined;
    if (socketPath !== undefined && existsSync(socketPath)) rmSync(socketPath, { force: true });
    socketPath = undefined;
  });

  /**
   * A Redis whose `SMEMBERS <tenant>:hitl:active` fails — the one condition both
   * reconciliation-failure tests need. Everything else behaves normally.
   */
  const redisWithFailingActiveSet = () => {
    const base = fakeRedis();
    const redis = {
      ...base.redis,
      async sMembers(key: string) {
        if (key.endsWith(":hitl:active")) {
          return err({ kind: "redis-unavailable" as const, operation: "SMEMBERS active" });
        }
        return base.redis.sMembers(key);
      },
    };
    return { base, redis };
  };

  it("logs a typed reconciliation error without aborting host startup", async () => {
    socketPath = join(tmpdir(), `fugue-hitl-reconcile-error-${crypto.randomUUID()}.sock`);
    const { base, redis } = redisWithFailingActiveSet();
    const logger = testLogger();
    const booted = await createHost({
      config: makeConfig({ TEAMS_WEBHOOK_URL: "https://teams.example.test/hook", TEAMS_WEBHOOK_TEAM: "acme" }),
      git: fakeGit(),
      loader: fakeLoader(),
      redis: base.port,
      sharedInfra: fakeInfra(redis),
      logger,
      tenant: mkTenant("acme"),
      bind: { unix: socketPath },
      queueBackend: lifecycleQueue([]),
    });

    expect(booted.ok).toBe(true);
    if (!booted.ok) return;
    host = booted.value;
    expect(logger.logs.some((entry) => entry.msg === "HITL active-run reconciliation failed")).toBe(true);
  });

  it("a throwing reconciliation logger cannot reject host startup", async () => {
    socketPath = join(tmpdir(), `fugue-hitl-reconcile-logger-${crypto.randomUUID()}.sock`);
    const { base, redis } = redisWithFailingActiveSet();
    const logger = testLogger();
    const booted = await createHost({
      config: makeConfig({ TEAMS_WEBHOOK_URL: "https://teams.example.test/hook", TEAMS_WEBHOOK_TEAM: "acme" }),
      git: fakeGit(),
      loader: fakeLoader(),
      redis: base.port,
      sharedInfra: fakeInfra(redis),
      logger: {
        ...logger,
        error: () => { throw new Error("diagnostic sink failed"); },
      },
      tenant: mkTenant("acme"),
      bind: { unix: socketPath },
      queueBackend: lifecycleQueue([]),
    });

    expect(booted.ok).toBe(true);
    if (!booted.ok) return;
    host = booted.value;
  });

  it("never overlaps sweeps — a tick during an in-flight sweep joins it instead of starting a second", async () => {
    // `reconcileHitlRuns` declares "Never overlap sweeps" as an invariant and
    // enforces it with an `inFlight` promise. Sequential ticks cannot tell a
    // working guard from a missing one — only a tick arriving WHILE a sweep is
    // still running can. So the active-set read is held open across at least
    // one interval tick and the reads are counted.
    socketPath = join(tmpdir(), `fugue-hitl-reconcile-overlap-${crypto.randomUUID()}.sock`);
    const base = fakeRedis();

    let activeReads = 0;
    let releaseSweep: (() => void) | undefined;
    const redis = {
      ...base.redis,
      async sMembers(key: string) {
        if (!key.endsWith(":hitl:active")) return base.redis.sMembers(key);
        activeReads += 1;
        // The boot-time sweep must complete or `createHost` never returns; only
        // the timer-driven sweeps are held open.
        if (activeReads > 1) {
          await new Promise<void>((resolve) => { releaseSweep = resolve; });
        }
        return base.redis.sMembers(key);
      },
    };

    const logger = testLogger();
    const booted = await createHost({
      config: makeConfig({
        TEAMS_WEBHOOK_URL: "https://teams.example.test/hook",
        TEAMS_WEBHOOK_TEAM: "acme",
        HITL_RECONCILE_INTERVAL_MS: "1000",
      }),
      git: fakeGit(),
      loader: fakeLoader(),
      redis: base.port,
      sharedInfra: fakeInfra(redis),
      logger,
      tenant: mkTenant("acme"),
      bind: { unix: socketPath },
      queueBackend: lifecycleQueue([]),
    });

    expect(booted.ok).toBe(true);
    if (!booted.ok) return;
    host = booted.value;

    // Boot's own sweep has run and finished.
    expect(activeReads).toBe(1);

    // Long enough for at least two interval ticks (t≈1s, t≈2s). The first
    // enters the sweep and blocks; every later tick must find `inFlight` set
    // and return it rather than starting a second walk of the active index.
    await wait(2_500);
    expect(activeReads).toBe(2);

    releaseSweep?.();
    await wait(50);
  });

  /** A booted host whose second sweep is held open until `release`. */
  const hostInSweep = async (events: string[]) => {
    socketPath = join(tmpdir(), `fugue-hitl-reconcile-stuck-${crypto.randomUUID()}.sock`);
    const base = fakeRedis();
    let activeReads = 0;
    const stuck = Promise.withResolvers<void>();
    const redis = {
      ...base.redis,
      async sMembers(key: string) {
        if (key.endsWith(":hitl:active") && ++activeReads > 1) await stuck.promise;
        return base.redis.sMembers(key);
      },
    };
    const booted = await createHost({
      config: makeConfig({ TEAMS_WEBHOOK_URL: "https://teams.example.test/hook", TEAMS_WEBHOOK_TEAM: "acme", HITL_RECONCILE_INTERVAL_MS: "1000" }),
      git: fakeGit(),
      loader: fakeLoader(),
      redis: base.port,
      sharedInfra: fakeInfra(redis),
      logger: testLogger(),
      tenant: mkTenant("acme"),
      bind: { unix: socketPath },
      queueBackend: lifecycleQueue(events),
    });
    if (!booted.ok) throw new Error(hostErrorMessage(booted.error));
    while (activeReads < 2) await wait(20);
    return { shutdown: () => booted.value.shutdown(), release: () => { stuck.resolve(); } };
  };

  it("waits for a sweep that finishes in time before closing the worker", async () => {
    const events: string[] = [];
    const { shutdown, release } = await hostInSweep(events);
    const stopping = shutdown();
    await wait(1_500);
    expect(events).not.toContain("worker-closed");
    release();
    await expect(stopping).resolves.toBeUndefined();
    expect(events).toContain("worker-closed");
  }, 15_000);

  it("shuts down when a sweep never finishes, and reports it", async () => {
    const events: string[] = [];
    const { shutdown, release } = await hostInSweep(events);
    const failure = await shutdown().then(() => undefined, (error: unknown) => error);
    expect((failure as AggregateError).errors.map(String)).toEqual([
      expect.stringContaining("Failed to settle HITL reconciliation during shutdown: the sweep did not finish"),
    ]);
    expect(events).toContain("worker-closed");
    release();
  }, 15_000);

  let webhook: ReturnType<typeof Bun.serve> | undefined;
  afterEach(() => {
    webhook?.stop(true);
    webhook = undefined;
  });

  /**
   * A booted host with a run in `slow`, the first step of a reviewed DAG, over a
   * queue that delivers at once. `openRequest` leaves a synchronous request open.
   */
  const hostRunning = async (drainTimeoutMs: number, slow: (signal: AbortSignal) => Promise<void>) => {
    const socket = join(tmpdir(), `fugue-hitl-handover-${crypto.randomUUID()}.sock`);
    socketPath = socket;
    const base = fakeRedis();
    const started = Promise.withResolvers<void>();
    const dag = defineDag({
      id: "slow-review",
      nodes: {
        slow: createFetchNode({
          id: "slow", inputSchema: z.unknown(), outputSchema: z.string(),
          fetch: async (_input, ctx) => {
            started.resolve();
            await slow(ctx.signal!);
            return ok("done");
          },
        }),
        review: withHumanReview(
          createTransformNode({ id: "review", inputSchema: z.string(), outputSchema: z.string(), transform: (x) => ok(x) }),
          { prompt: "Good?" },
        ),
      },
      edges: [{ from: DAG_INPUT, to: "slow" }, { from: "slow", to: "review" }],
      outputNodeId: "review",
    });
    const answered = Promise.withResolvers<void>();
    const openDag = defineDag({
      id: "open-request",
      nodes: {
        only: createFetchNode({
          id: "only", inputSchema: z.unknown(), outputSchema: z.string(),
          fetch: async () => { await answered.promise; return ok("late"); },
        }),
      },
      edges: [{ from: DAG_INPUT, to: "only" }],
      outputNodeId: "only",
    });
    const loadedOf = (loaded: DagDef): LoadResult => ({
      id: dagId(loaded.id),
      registration: { dag: loaded, inputSchema: z.unknown(), config: { timeoutMs: 60_000 }, meta: { description: "handover", version: "1.0.0" } },
      modulePath: `/tmp/test-dags/dags/acme/${loaded.id}/dag.ts`,
      prompts: new Map(),
      team: "acme",
    });
    const cards = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    webhook = cards;
    let deliver: ((job: { readonly data: unknown }) => Promise<void>) | undefined;
    const deliveries: Promise<void>[] = [];
    let closing = false;
    /** Wakeups put into the queue once the worker had begun to close. */
    const putBack: unknown[] = [];
    const queue = lifecycleQueue([]);
    const booted = await createHost({
      // Set after parsing, which takes https only.
      config: { ...makeConfig({ DRAIN_TIMEOUT_MS: String(drainTimeoutMs) }), TEAMS_WEBHOOK_URL: cards.url.href, TEAMS_WEBHOOK_TEAM: markTeam("acme") },
      git: fakeGit(),
      loader: { ...fakeLoader(), loadAll: async () => ({ loaded: [loadedOf(dag), loadedOf(openDag)], errors: [] }) },
      redis: base.port,
      sharedInfra: fakeInfra(base.redis),
      logger: testLogger(),
      tenant: mkTenant("acme"),
      bind: { unix: socket },
      queueBackend: {
        ...queue,
        createQueue: () => ({
          enqueue: async (_id: string, data: unknown) => {
            if (closing) putBack.push(data);
            else deliveries.push(deliver!({ data }));
          },
          drain: async () => {},
          close: async () => {},
        }) as never,
        createWorker: (name, process, opts) => {
          deliver = process as unknown as typeof deliver;
          return { ...queue.createWorker(name, process, opts), close: async () => { closing = true; await Promise.all(deliveries); } };
        },
      },
    });
    if (!booted.ok) throw new Error(hostErrorMessage(booted.error));
    const requestRun = (id: string): Promise<Response> => fetch(`http://uds.fugue.internal/dags/${id}/run`, {
      method: "POST", body: "{}", unix: socket,
      headers: { authorization: "Bearer test-admin-token-long-enough", "content-type": "application/json" },
    } as RequestInit & { unix: string });
    const openRequest = async (): Promise<() => Promise<void>> => {
      const response = requestRun("open-request").then(() => undefined, () => undefined);
      while (booted.value.getConcurrency().global.current === 0) await wait(5);
      return async () => { answered.resolve(); await response; };
    };
    const response = await requestRun("slow-review");
    expect(response.status).toBe(202);
    const { runId } = z.object({ runId: z.string() }).parse(await response.json());
    await started.promise;
    const statusOf = async (): Promise<unknown> => {
      const record = unwrapOk(await base.redis.get(`fugue:acme:hitl:run:${runId}`));
      return record === null ? undefined : JSON.parse(record).status.kind;
    };
    return { host: booted.value, putBack, statusOf, openRequest };
  };

  it("hands a running slice over when DRAIN_TIMEOUT_MS is up, not before, also with a request still open", async () => {
    let stoppedAt = 0;
    const running = await hostRunning(1_000, async (signal) => {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => { stoppedAt = Date.now(); resolve(); }, { once: true }));
      throw new Error("stopped");
    });
    const answerRequest = await running.openRequest();
    const shutdownAt = Date.now();

    await running.host.shutdown();

    await answerRequest();
    expect(stoppedAt - shutdownAt).toBeGreaterThanOrEqual(950);
    expect(stoppedAt - shutdownAt).toBeLessThan(1_900);
    expect(await running.statusOf()).toBe("running");
    expect(running.putBack).toHaveLength(1);
  }, 15_000);

  it("lets a slice finish that needs less than DRAIN_TIMEOUT_MS", async () => {
    let aborted: boolean | undefined;
    const running = await hostRunning(10_000, async (signal) => {
      await wait(300);
      aborted = signal.aborted;
    });

    await running.host.shutdown();

    expect(aborted).toBe(false);
    expect(await running.statusOf()).toBe("suspended");
    expect(running.putBack).toEqual([]);
  }, 15_000);

  it("continues all teardown when the HTTP listener stop throws", async () => {
    socketPath = join(tmpdir(), `fugue-stop-throws-${crypto.randomUUID()}.sock`);
    const base = fakeRedis();
    const logger = testLogger();
    let infrastructureClosed = 0;
    const booted = await createHost({
      config: makeConfig(),
      git: fakeGit(),
      loader: fakeLoader(),
      redis: base.port,
      sharedInfra: fakeInfra(base.redis),
      logger,
      tenant: mkTenant("acme"),
      bind: { unix: socketPath },
      onShutdown: async () => { infrastructureClosed += 1; },
    });

    expect(booted.ok).toBe(true);
    if (!booted.ok) return;
    host = booted.value;
    const listener = host.server;
    if (listener === null) throw new Error("expected a bound listener");
    const realStop = listener.stop;
    Object.defineProperty(listener, "stop", {
      value: () => {
        realStop();
        throw new Error("listener stop acknowledgement failed");
      },
    });

    await expect(host.shutdown()).rejects.toThrow("Host shutdown completed with failures");

    expect(host.getState().phase).toBe("stopped");
    expect(host.server).toBeNull();
    expect(infrastructureClosed).toBe(1);
    expect(logger.logs.some(
      (entry) => entry.level === "error" && entry.msg.includes("stop HTTP server"),
    )).toBe(true);
    host = undefined;
  });

  it("continues teardown and rejects when the HITL worker refuses to close", async () => {
    socketPath = join(tmpdir(), `fugue-hitl-close-fails-${crypto.randomUUID()}.sock`);
    const base = fakeRedis();
    const events: string[] = [];
    let infrastructureClosed = 0;
    const booted = await createHost({
      config: makeConfig({ TEAMS_WEBHOOK_URL: "https://teams.example.test/hook", TEAMS_WEBHOOK_TEAM: "acme" }),
      git: fakeGit(),
      loader: fakeLoader(),
      redis: base.port,
      sharedInfra: fakeInfra(base.redis),
      logger: testLogger(),
      tenant: mkTenant("acme"),
      bind: { unix: socketPath },
      queueBackend: lifecycleQueue(events, { failWorkerClose: true }),
      onShutdown: async () => { infrastructureClosed += 1; },
    });

    expect(booted.ok).toBe(true);
    if (!booted.ok) return;
    host = booted.value;
    let failure: unknown;
    try {
      await host.shutdown();
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(AggregateError);
    const aggregate = failure as AggregateError;
    expect(aggregate.errors).toHaveLength(1);
    expect((aggregate.errors[0] as Error).message).toContain("HITL worker");
    expect((aggregate.errors[0] as Error).message).toContain("refused to close");
    expect(events).toContain("worker-closed");
    expect(infrastructureClosed).toBe(1);
    expect(host.getState().phase).toBe("stopped");
    host = undefined;
  });

  it("boot-abort teardown records a throwing HITL worker close and still closes capabilities and infrastructure", async () => {
    // The HITL engine is wired BEFORE the HTTP bind, so a bind failure must tear
    // it down. A worker whose close() throws must be recorded in the boot-abort
    // error, and must not stop the later capability close or onShutdown.
    socketPath = join(tmpdir(), `fugue-hitl-abort-close-fails-${crypto.randomUUID()}.sock`);
    // Occupy the socket path so the host's own bind fails.
    const squatter = Bun.serve({ unix: socketPath, fetch: () => new Response("squatter") });
    const base = fakeRedis();
    const events: string[] = [];
    let capabilityCloses = 0;
    let infrastructureClosed = 0;
    const capability = fakeCapabilityHandle("abort-probe", {
      connect: async () => {},
      close: async () => { capabilityCloses += 1; },
    });

    try {
      const booted = await createHost({
        config: makeConfig({ TEAMS_WEBHOOK_URL: "https://teams.example.test/hook", TEAMS_WEBHOOK_TEAM: "acme" }),
        git: fakeGit(),
        loader: fakeLoader(),
        redis: base.port,
        sharedInfra: { ...fakeInfra(base.redis), capabilities: [capability] },
        logger: testLogger(),
        tenant: mkTenant("acme"),
        bind: { unix: socketPath },
        queueBackend: lifecycleQueue(events, { failWorkerClose: true }),
        onShutdown: async () => { infrastructureClosed += 1; },
      });

      expect(booted.ok).toBe(false);
      if (booted.ok) return;
      expect(booted.error.kind).toBe("internal-invariant-violated");
      expect(hostErrorMessage(booted.error)).toContain(
        "Failed to close HITL worker during boot abort after server bind failure: HITL worker refused to close",
      );
      expect(events).toContain("worker-closed");
      expect(capabilityCloses).toBe(1);
      expect(infrastructureClosed).toBe(1);
    } finally {
      squatter.stop(true);
    }
  });

  it("reconciles after worker startup, repeats, and clears the interval on shutdown", async () => {
    socketPath = join(tmpdir(), `fugue-hitl-reconcile-${crypto.randomUUID()}.sock`);
    const base = fakeRedis();
    const events: string[] = [];
    let reconciliations = 0;
    const redis = {
      ...base.redis,
      async sMembers(key: string) {
        if (key.endsWith(":hitl:active")) {
          events.push("reconciled");
          reconciliations++;
        }
        return base.redis.sMembers(key);
      },
    };

    const booted = await createHost({
      config: makeConfig({
        TEAMS_WEBHOOK_URL: "https://teams.example.test/hook",
        TEAMS_WEBHOOK_TEAM: "acme",
        HITL_RECONCILE_INTERVAL_MS: "1000",
      }),
      git: fakeGit(),
      loader: fakeLoader(),
      redis: base.port,
      sharedInfra: fakeInfra(redis),
      logger: testLogger(),
      tenant: mkTenant("acme"),
      bind: { unix: socketPath },
      queueBackend: lifecycleQueue(events),
    });

    expect(booted.ok).toBe(true);
    if (!booted.ok) return;
    host = booted.value;
    expect(events.slice(0, 2)).toEqual(["worker-started", "reconciled"]);

    await wait(1_100);
    expect(reconciliations).toBeGreaterThanOrEqual(2);

    await host.shutdown();
    host = undefined;
    const afterShutdown = reconciliations;
    expect(events).toContain("worker-closed");
    await wait(1_100);
    expect(reconciliations).toBe(afterShutdown);
  });
});

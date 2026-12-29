/**
 * Tests for createWorkerLifecycle (worker-lifecycle-manager.ts) — the
 * orchestrator that composes the pure ADT + spawn/proc ports + Redis registry +
 * UDS probe + tenant registry into a WorkerLifecyclePort (FR-014/015/019/020,
 * SC-006, AD-7/AD-8).
 *
 * Drives everything with in-memory fakes + an injected clock (NO Date.now, NO
 * real process). Covers: lazy spawn → live + touch reuse, FR-004 socket derived
 * from TenantId, spawn-failure containment, probe-timeout fail-closed,
 * SUPERVISOR_MAX_LIVE_WORKERS admission, onCrash restart contained to one tenant,
 * reconcileReadopt, eagerPin read from the tenant registry (C3), and an
 * eager-pinned re-adopted worker NOT being idle-evictable (AD-7).
 */

import { describe, test, expect } from "bun:test";
import * as lifecycleAdt from "../../../supervisor/lifecycle/worker-lifecycle.js";
import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { markSecretsRef } from "../../../domain/tenant.js";
import type { TenantId } from "../../../domain/tenant.js";
import type { HostError } from "../../../domain/host-error.js";
import type { LogPort } from "../../../ports.js";
import { workerSocketPath } from "../../../domain/config.js";
import {
  createWorkerLifecycle,
  type TenantSpawnConfigView,
  type WorkerLifecycleConfig,
} from "../../../supervisor/lifecycle/worker-lifecycle-manager.js";
import { redisUnavailable } from "../../../domain/host-error.js";
import {
  createWorkerRegistry,
  createInMemoryWorkerRedisFake,
  WORKER_KEY_PREFIX,
  type WorkerRecord,
  type WorkerRegistry,
} from "../../../supervisor/lifecycle/worker-registry-redis.js";
import type { AppliedAclCredential } from "../../../supervisor/secrets/redis-acl-provisioner.js";
import type { SpawnPort, ProcManagePort, WorkerSpawnSpec, WorkerHandle } from "../../../supervisor/lifecycle/spawn-port.js";
import { tid } from "../../fixtures/tenant-id.js";
import { noRunWork, quietWorkers } from "../../fixtures/worker-lifecycle-fake.js";

const silentLog: LogPort = { info: () => {}, warn: () => {}, error: () => {} };

interface LogLine {
  readonly msg: string;
  readonly ctx: Record<string, unknown> | undefined;
}

/** A LogPort that records every line so tests can assert on warn/error output. */
const recordingLog = (): LogPort & { infos: LogLine[]; warns: LogLine[]; errors: LogLine[] } => {
  const infos: LogLine[] = [];
  const warns: LogLine[] = [];
  const errors: LogLine[] = [];
  return {
    infos,
    warns,
    errors,
    info: (msg, ctx) => { infos.push({ msg, ctx }); },
    warn: (msg, ctx) => { warns.push({ msg, ctx }); },
    error: (msg, ctx) => { errors.push({ msg, ctx }); },
  };
};

const signalErr: HostError = { kind: "internal-invariant-violated", message: "EPERM: kill denied", context: {} };

// ── Fakes ────────────────────────────────────────────────────────────────────

interface SpawnRecord {
  readonly spec: WorkerSpawnSpec;
  /** Resolve this incarnation's `handle.exited` (simulate the worker exiting). */
  readonly exit: (code: number | null) => void;
  readonly pid: number;
}

const makeSpawn = (opts: { fail?: boolean; pid?: number; signalFails?: boolean } = {}) => {
  const spawned: SpawnRecord[] = [];
  let nextPid = opts.pid ?? 100;
  const signalled: Array<{ pid: number; sig: string }> = [];
  const spawn: SpawnPort = {
    spawn: async (spec): Promise<Result<WorkerHandle, HostError>> => {
      if (opts.fail) {
        spawned.push({ spec, exit: () => {}, pid: -1 });
        return { ok: false, error: { kind: "internal-invariant-violated", message: "spawn failed", context: {} } };
      }
      const pid = nextPid++;
      // A controllable `exited` promise: tests resolve it to simulate a crash/exit.
      let resolveExit!: (code: number | null) => void;
      const exited = new Promise<number | null>((res) => { resolveExit = res; });
      spawned.push({ spec, exit: resolveExit, pid });
      return ok({ pid, exited });
    },
  };
  const proc: ProcManagePort = {
    signal: async (pid, sig) => {
      signalled.push({ pid, sig });
      // The Bun adapter returns ok for ESRCH (already-dead); a !ok models a GENUINE
      // kill failure (EPERM / invalid signal / unexpected throw).
      return opts.signalFails ? { ok: false as const, error: signalErr } : ok(undefined);
    },
    isAlive: async () => true,
  };
  return { spawn, proc, spawned, signalled };
};

/** Let pending `.then()` callbacks on a resolved promise flush (microtask drain). */
const flushMicrotasks = async (): Promise<void> => {
  // Two awaits: one to let the exited-promise `.then` run, one to let onCrash's
  // own awaited I/O settle.
  await Promise.resolve();
  await Promise.resolve();
  await new Promise<void>((r) => setTimeout(r, 0));
};

const tenantsView = (
  entries: Record<string, { eagerPin: boolean; maxQueuedRuns?: number; dagsRoot?: string }>,
): TenantSpawnConfigView => ({
  activeTenantIds: () => Object.keys(entries).map(tid),
  spawnConfigFor: (tenant) => {
    const e = entries[tenant as unknown as string];
    if (!e) return undefined;
    return {
      secretsRef: markSecretsRef(`vault://${tenant}/env`),
      eagerPin: e.eagerPin,
      ...(e.maxQueuedRuns !== undefined ? { maxQueuedRuns: e.maxQueuedRuns } : {}),
      ...(e.dagsRoot !== undefined ? { dagsRoot: e.dagsRoot } : {}),
    };
  },
});

const baseConfig = (over: Partial<WorkerLifecycleConfig> = {}): WorkerLifecycleConfig => ({
  udsDir: "/run/fugue",
  workerEntry: "/app/worker-main.ts",
  idleEvictMs: 900_000,
  spawnReadyTimeoutMs: 1000,
  spawnReadyPollMs: 10,
  maxRestartsPerWindow: 5,
  restartWindowMs: 60_000,
  drainKillAfterMs: 45_000,
  ...over,
});

const fixedClock = (start = 0) => {
  let t = start;
  const clock = () => t;
  return { clock, advance: (ms: number) => { t += ms; } };
};

/** Persist a worker record as a prior supervisor would have, for `reconcileReadopt` to find. */
const seedRecord = (fake: ReturnType<typeof createInMemoryWorkerRedisFake>, rec: WorkerRecord): void => {
  fake.store.set(`${WORKER_KEY_PREFIX}${rec.tenant}`, JSON.stringify({
    pid: rec.pid, udsPath: rec.udsPath, startedAt: rec.startedAt, health: rec.health,
  }));
};

/** One unpinned tenant `acme` over an in-memory registry, a fixed clock and a silent log, unless overridden. */
const acmeLifecycle = (over: Partial<Pick<Parameters<typeof createWorkerLifecycle>[0], "logger" | "probe" | "provisionRedisAcl" | "tenants" | "hasRunWork" | "clock" | "config">> = {}, spawnOptions: Parameters<typeof makeSpawn>[0] = {}) => {
  const fake = createInMemoryWorkerRedisFake();
  const registry = createWorkerRegistry(fake.redis, async () => true);
  const { spawn, proc, spawned, signalled } = makeSpawn(spawnOptions);
  const lc = createWorkerLifecycle({
    spawn, proc, registry, ...quietWorkers,
    tenants: tenantsView({ acme: { eagerPin: false } }),
    clock: fixedClock().clock, config: baseConfig(), logger: silentLog,
    ...over,
  });
  return { fake, lc, spawned, signalled };
};

const acmeAndGlobexLive = async () => {
  const world = acmeLifecycle({ tenants: tenantsView({ acme: { eagerPin: false }, globex: { eagerPin: false } }) });
  await world.lc.ensureWorker(tid("acme"));
  await world.lc.ensureWorker(tid("globex"));
  expect(world.spawned.length).toBe(2);
  return world;
};

// ── ensureWorker: lazy spawn + reuse ───────────────────────────────────────────

describe("createWorkerLifecycle: ensureWorker (FR-014, AD-7, FR-004)", () => {
  test("lazy-spawns to live and returns the tenant's OWN socket (FR-004)", async () => {
    const { lc, fake, spawned } = acmeLifecycle();

    const r = await lc.ensureWorker(tid("acme"));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.udsPath).toBe(workerSocketPath("/run/fugue", tid("acme")));
    expect(spawned.length).toBe(1);
    // The spawn spec carries the tenant's secrets REFERENCE (FR-005) + derived socket.
    expect(spawned[0]!.spec.secretsRef as unknown as string).toBe("vault://acme/env");
    expect(spawned[0]!.spec.udsPath).toBe("/run/fugue/acme.sock");
    // Persisted as live in the registry (SC-006 readopt source).
    expect(fake.store.has(`${WORKER_KEY_PREFIX}acme`)).toBe(true);
    expect(lc.liveWorkerCount()).toBe(1);
  });

  test("reuses an existing live worker (no second spawn) and touches it", async () => {
    const { lc, spawned } = acmeLifecycle();
    await lc.ensureWorker(tid("acme"));
    await lc.ensureWorker(tid("acme"));
    expect(spawned.length).toBe(1); // reused, not respawned
  });

  test("concurrent cold ensureWorker for the SAME tenant coalesces to ONE spawn (single-flight)", async () => {
    const { lc, spawned } = acmeLifecycle();

    // Two requests race for a cold tenant before either spawn completes. The
    // spawn-seam single-flight (`spawnSingleFlight`) must collapse them onto ONE
    // `lazySpawn` — else both bind the same UDS (contention, double-charged slot,
    // an orphan). Both callers still get the SAME live socket.
    const [r1, r2] = await Promise.all([lc.ensureWorker(tid("acme")), lc.ensureWorker(tid("acme"))]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(spawned.length).toBe(1); // coalesced — exactly one process
    const sock = workerSocketPath("/run/fugue", tid("acme"));
    if (r1.ok) expect(r1.value.udsPath).toBe(sock);
    if (r2.ok) expect(r2.value.udsPath).toBe(sock);
    expect(lc.liveWorkerCount()).toBe(1); // slot charged once
  });

  test("spawn failure is contained → worker-unavailable for THIS tenant", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => true);
    const { spawn, proc } = makeSpawn({ fail: true });
    const lc = createWorkerLifecycle({
      spawn, proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: false } }),
      clock: fixedClock().clock, config: baseConfig(), logger: silentLog,
    });
    const r = await lc.ensureWorker(tid("acme"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("worker-unavailable");
    expect(lc.liveWorkerCount()).toBe(0); // no stale entry left
  });

  test("UDS never becomes ready → kill + worker-unavailable (fail-closed)", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => false);
    const { spawn, proc, signalled } = makeSpawn();
    const clk = fixedClock();
    const lc = createWorkerLifecycle({
      spawn, proc, registry: reg, probe: async () => false,
      hasRunWork: noRunWork,
      tenants: tenantsView({ acme: { eagerPin: false } }),
      clock: clk.clock, config: baseConfig({ spawnReadyTimeoutMs: 0 }), logger: silentLog,
    });
    const r = await lc.ensureWorker(tid("acme"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("worker-unavailable");
    // The spawned-but-unready process was SIGKILLed.
    expect(signalled.some((s) => s.sig === "SIGKILL")).toBe(true);
  });

  test("unknown tenant (no spawn config) → worker-unavailable, never spawned", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => true);
    const { spawn, proc, spawned } = makeSpawn();
    const lc = createWorkerLifecycle({
      spawn, proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({}), // no config for anyone
      clock: fixedClock().clock, config: baseConfig(), logger: silentLog,
    });
    const r = await lc.ensureWorker(tid("ghost"));
    expect(r.ok).toBe(false);
    expect(spawned.length).toBe(0);
  });

  test("SUPERVISOR_MAX_LIVE_WORKERS refuses a new worker at the cap", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => true);
    const { spawn, proc } = makeSpawn();
    const lc = createWorkerLifecycle({
      spawn, proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({ a: { eagerPin: false }, b: { eagerPin: false } }),
      clock: fixedClock().clock, config: baseConfig({ maxLiveWorkers: 1 }), logger: silentLog,
    });
    expect((await lc.ensureWorker(tid("a"))).ok).toBe(true);
    const second = await lc.ensureWorker(tid("b"));
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error.kind).toBe("worker-unavailable");
  });
});

// ── onCrash: contained restart (FR-015, AD-8) ──────────────────────────────────

describe("createWorkerLifecycle: onCrash (FR-015, AD-8 containment)", () => {
  test("crashing one tenant restarts ONLY that tenant; another stays live", async () => {
    const { lc, spawned } = await acmeAndGlobexLive();

    const r = await lc.onCrash(tid("acme"), 137); // OOM-ish exit
    expect(r.ok).toBe(true);
    // acme respawned (3rd spawn), globex untouched (still 1 live each).
    expect(spawned.filter((s) => (s.spec.tenant as unknown as string) === "acme").length).toBe(2);
    expect(spawned.filter((s) => (s.spec.tenant as unknown as string) === "globex").length).toBe(1);
    expect(lc.liveWorkerCount()).toBe(2);
  });

  test("onCrash for an unknown tenant is an idempotent no-op success", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => true);
    const { spawn, proc } = makeSpawn();
    const lc = createWorkerLifecycle({
      spawn, proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({}), clock: fixedClock().clock, config: baseConfig(), logger: silentLog,
    });
    expect((await lc.onCrash(tid("nobody"), null)).ok).toBe(true);
  });

  test("crash-loop budget: auto-restart GIVES UP after maxRestartsPerWindow within the window", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => true);
    const { spawn, proc, spawned } = makeSpawn();
    const log = recordingLog();
    // Fixed clock → the window never slides, so the budget is purely count-based.
    const lc = createWorkerLifecycle({
      spawn, proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: false } }),
      clock: fixedClock().clock,
      config: baseConfig({ maxRestartsPerWindow: 2, restartWindowMs: 60_000 }),
      logger: log,
    });
    await lc.ensureWorker(tid("acme")); // spawn #1 (live)
    await lc.onCrash(tid("acme"), 1); // restart #1 → spawn #2
    await lc.onCrash(tid("acme"), 1); // restart #2 → spawn #3
    await lc.onCrash(tid("acme"), 1); // budget exhausted → GIVE UP, no spawn
    expect(spawned.length).toBe(3); // 1 initial + exactly 2 auto-restarts
    expect(lc.liveWorkerCount()).toBe(0); // gave up — tenant is unavailable
    expect(log.errors.some((l) => l.msg.includes("crash-loop budget exhausted"))).toBe(true);

    // Recovery: a REQUEST-driven spawn is NOT budgeted (rate-limited by arrival),
    // so the tenant can still come back on the next request.
    const back = await lc.ensureWorker(tid("acme"));
    expect(back.ok).toBe(true);
    expect(spawned.length).toBe(4);
    expect(lc.liveWorkerCount()).toBe(1);
  });

  test("crash-loop budget: a slid window resets the count (sustained low-rate restarts never give up)", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => true);
    const { spawn, proc, spawned } = makeSpawn();
    const clk = fixedClock();
    const lc = createWorkerLifecycle({
      spawn, proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: false } }),
      clock: clk.clock,
      config: baseConfig({ maxRestartsPerWindow: 2, restartWindowMs: 1000 }),
      logger: silentLog,
    });
    await lc.ensureWorker(tid("acme")); // spawn #1
    await lc.onCrash(tid("acme"), 1); // restart #1
    clk.advance(2000); // window slides past
    await lc.onCrash(tid("acme"), 1); // window reset → restart, not give-up
    clk.advance(2000);
    await lc.onCrash(tid("acme"), 1); // window reset again → restart
    expect(spawned.length).toBe(4); // every crash restarted; budget never exhausted
    expect(lc.liveWorkerCount()).toBe(1);
  });
});

// ── Spawn env handoff + per-tenant Redis ACL provisioning (ADR-0061/0067/0074) ──
//
// Which keys the env carries, their precedence and their absence are pinned at
// the pure seam (`composeSpawnEnv`, worker-lifecycle-decisions.test.ts). Here:
// the manager hands the registry's spawn config and the minted credential to it
// and the result reaches the spawn spec; a provisioning failure fails closed.

describe("createWorkerLifecycle: spawn env handoff and Redis ACL provisioning", () => {
  test("the registry's dagsRoot + maxQueuedRuns and the minted ACL credential reach the worker spawn env", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => true);
    const { spawn, proc, spawned } = makeSpawn();
    const provisioned: TenantId[] = [];
    const lc = createWorkerLifecycle({
      spawn, proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: false, maxQueuedRuns: 7, dagsRoot: "/dags/acme" } }),
      clock: fixedClock().clock, config: baseConfig(), logger: silentLog,
      provisionRedisAcl: async (tenant) => {
        provisioned.push(tenant);
        return ok({ username: `fugue-tenant-${tenant}`, password: "minted-secret-256", tenant });
      },
    });
    const r = await lc.ensureWorker(tid("acme"));
    expect(r.ok).toBe(true);
    expect(provisioned).toEqual([tid("acme")]);
    // A regression dropping any of these is silent elsewhere: no dagsRoot means the
    // worker globs the whole multi-team tree; no ceiling means "unlimited" HITL
    // admission; no credential means the shared default Redis user.
    expect(spawned[0]!.spec.extraEnv).toEqual({
      DAGS_LOCAL_PATH: "/dags/acme",
      FUGUE_MAX_QUEUED_RUNS: "7",
      FUGUE_REDIS_ACL_USERNAME: "fugue-tenant-acme",
      FUGUE_REDIS_ACL_PASSWORD: "minted-secret-256",
    });
  });

  test("nothing to forward and no provisioner wired: the spawn carries no extraEnv", async () => {
    const { lc, spawned } = acmeLifecycle();
    await lc.ensureWorker(tid("acme"));
    expect(spawned[0]!.spec.extraEnv).toBeUndefined();
  });

  test("fails closed (worker-unavailable, NEVER spawns) when ACL provisioning errors", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => true);
    const { spawn, proc, spawned } = makeSpawn();
    const lc = createWorkerLifecycle({
      spawn, proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: false } }),
      clock: fixedClock().clock, config: baseConfig(), logger: silentLog,
      provisionRedisAcl: async () => err({ kind: "redis-unavailable", operation: "acl-apply" }),
    });
    const r = await lc.ensureWorker(tid("acme"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("worker-unavailable");
    expect(spawned.length).toBe(0); // never spawned — no worker started without its scoped credential
    expect(lc.liveWorkerCount()).toBe(0);
  });

  // ── FR-033 TOCTOU: the cap holds across the ACL-provisioning await window ──────
  //
  // The fix RESERVES the `spawning` slot SYNCHRONOUSLY (via `requestWorker`, counted
  // by `occupiesSlot`) right after the admission check and BEFORE `await
  // provisionRedisAcl`. Distinct cold tenants each run their OWN `lazySpawn` (the
  // single-flight only dedupes the SAME tenant), so under the OLD order — claim the
  // slot only AFTER the awaited provisioning — every concurrent caller would read the
  // same pre-commit `liveWorkerCount()`, all pass the cap, and all overshoot it
  // (`liveWorkerCount()` is the SOLE FR-033 enforcer). This test makes provisioning
  // GENUINELY yield the event loop so the await window is real, fires N = K + 2
  // concurrent DISTINCT-tenant cold spawns, and asserts the cap is never exceeded.
  test("FR-033 TOCTOU: concurrent DISTINCT-tenant cold spawns never overshoot maxLiveWorkers across the ACL await", async () => {
    const K = 2;
    const tenantNames = ["a", "b", "c", "d"]; // N = K + 2 = 4 distinct cold tenants
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => true);
    const { spawn, proc, spawned } = makeSpawn();
    const lc = createWorkerLifecycle({
      spawn, proc, registry: reg, ...quietWorkers,
      tenants: tenantsView(Object.fromEntries(tenantNames.map((n) => [n, { eagerPin: false }]))),
      clock: fixedClock().clock, config: baseConfig({ maxLiveWorkers: K }), logger: silentLog,
      // GENUINELY yields the event loop before resolving ok: under the OLD order
      // (slot claimed after this await) every caller would clear the cap check during
      // these microtasks before any committed a slot.
      provisionRedisAcl: async (tenant) => {
        await Promise.resolve();
        await Promise.resolve();
        return ok({ username: `fugue-tenant-${tenant}`, password: "minted-secret-256", tenant });
      },
    });

    const results = await Promise.all(tenantNames.map((n) => lc.ensureWorker(tid(n))));
    const okCount = results.filter((r) => r.ok).length;
    const refused = results.filter((r) => !r.ok);

    // At most K admitted; the rest fail closed as worker-unavailable.
    expect(okCount).toBeLessThanOrEqual(K);
    expect(refused.length).toBe(tenantNames.length - okCount);
    for (const r of refused) {
      if (!r.ok) expect(r.error.kind).toBe("worker-unavailable");
    }
    // The live/spawning count never exceeds the cap after settling, and exactly the
    // admitted callers actually spawned a process (the synchronous slot reservation
    // closed the TOCTOU — no overshoot).
    expect(lc.liveWorkerCount()).toBeLessThanOrEqual(K);
    expect(lc.liveWorkerCount()).toBe(okCount);
    expect(spawned.length).toBe(okCount);
  });
});

// ── reconcileReadopt (SC-006) and the registry's eagerPin (C3, AD-7) ────────────

describe("createWorkerLifecycle: reconcileReadopt (SC-006, C3 eager-pin)", () => {

  test("re-adopts a live worker", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => true);
    seedRecord(fake, { tenant: tid("acme"), pid: 5, udsPath: "/run/fugue/acme.sock", startedAt: 1000, health: "live" });
    const lc = createWorkerLifecycle({
      spawn: makeSpawn().spawn, proc: makeSpawn().proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: true } }),
      clock: fixedClock().clock, config: baseConfig(), logger: silentLog,
    });
    const r = await lc.reconcileReadopt();
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.adopted).toEqual([tid("acme")]);
    expect(lc.liveWorkerCount()).toBe(1);
  });

  test("a re-adopted eager-pinned worker is NOT idle-evictable (AD-7)", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => true);
    seedRecord(fake, { tenant: tid("acme"), pid: 5, udsPath: "/run/fugue/acme.sock", startedAt: 0, health: "live" });
    const clk = fixedClock();
    const lc = createWorkerLifecycle({
      spawn: makeSpawn().spawn, proc: makeSpawn().proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: true } }),
      clock: clk.clock, config: baseConfig({ idleEvictMs: 1000 }), logger: silentLog,
    });
    await lc.reconcileReadopt();
    // Advance well past the idle TTL.
    clk.advance(10_000);
    const evicted = await lc.idleEvictSweep();
    expect(evicted).toEqual([]); // pinned → never idle-evicted
    expect(lc.liveWorkerCount()).toBe(1);
  });

  test("idle-evict sweep DOES evict an unpinned idle worker", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => true);
    seedRecord(fake, { tenant: tid("acme"), pid: 5, udsPath: "/run/fugue/acme.sock", startedAt: 0, health: "live" });
    const clk = fixedClock();
    const lc = createWorkerLifecycle({
      spawn: makeSpawn().spawn, proc: makeSpawn().proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: false } }),
      clock: clk.clock, config: baseConfig({ idleEvictMs: 1000 }), logger: silentLog,
    });
    await lc.reconcileReadopt();
    clk.advance(10_000);
    const evicted = await lc.idleEvictSweep();
    expect(evicted).toEqual([tid("acme")]);
    expect(lc.liveWorkerCount()).toBe(1); // it drains, and holds its slot until it has exited
  });

  test("re-adopts a DRAINING record as draining (NOT live) so it is not served new traffic (FR-017)", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => true);
    const base = makeSpawn();
    // Persisted as DRAINING (SIGTERM'd to drain before the supervisor restart) and
    // still answering its UDS (probe true) → it is re-adopted.
    seedRecord(fake, { tenant: tid("acme"), pid: 5, udsPath: "/run/fugue/acme.sock", startedAt: 0, health: "draining" });
    const lc = createWorkerLifecycle({
      spawn: base.spawn, proc: base.proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: false } }),
      clock: fixedClock().clock, config: baseConfig(), logger: silentLog,
    });
    const r = await lc.reconcileReadopt();
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.adopted).toEqual([tid("acme")]);
    expect(lc.liveWorkerCount()).toBe(1); // a draining worker still occupies a slot
    expect(base.spawned.length).toBe(0); // adopted — never spawned by THIS process

    // A re-adopted draining worker is NOT `live`, so `ensureWorker` must NOT
    // route NEW traffic to it. Nor may it spawn a replacement: the draining
    // worker still holds the tenant's socket (FR-004) until it exits.
    const routed = await lc.ensureWorker(tid("acme"));
    expect(routed.ok).toBe(false);
    if (!routed.ok) expect(routed.error.kind).toBe("worker-unavailable");
    expect(base.spawned.length).toBe(0);
    expect(lc.liveWorkerCount()).toBe(1); // still tracked, still counted
  });
});

// ── crash-exit watcher: handle.exited drives onCrash (FR-014/FR-015, AD-8) ──────

describe("createWorkerLifecycle: crash-exit watcher (FR-014/FR-015, AD-8)", () => {
  test("a worker whose handle.exited resolves is respawned; another tenant is untouched (containment)", async () => {
    const { lc, spawned } = await acmeAndGlobexLive();

    // Simulate ONLY acme's worker crashing (its `handle.exited` resolves).
    const acmeRec = spawned.find((s) => (s.spec.tenant as unknown as string) === "acme")!;
    acmeRec.exit(137); // OOM-ish
    await flushMicrotasks();

    // The crash-exit watcher drove onCrash → acme respawned (2 acme spawns total).
    expect(spawned.filter((s) => (s.spec.tenant as unknown as string) === "acme").length).toBe(2);
    // globex was never touched (containment): still exactly one spawn.
    expect(spawned.filter((s) => (s.spec.tenant as unknown as string) === "globex").length).toBe(1);
    expect(lc.liveWorkerCount()).toBe(2);
  });

  test("a deliberate evict that resolves handle.exited does NOT trigger a respawn (pid/phase guard)", async () => {
    const { lc, spawned } = acmeLifecycle();
    await lc.ensureWorker(tid("acme"));
    expect(spawned.length).toBe(1);

    // Deliberately evict (removes the entry BEFORE signalling), THEN the worker's
    // process exits in response to the SIGKILL — resolving handle.exited.
    await lc.evict(tid("acme"));
    spawned[0]!.exit(null); // signal-kill → null exit code
    await flushMicrotasks();

    // No respawn: the guard saw the entry was no longer this live incarnation.
    expect(spawned.length).toBe(1);
    expect(lc.liveWorkerCount()).toBe(0);
  });

  test("a deliberate idle-evict that resolves handle.exited does NOT trigger a respawn", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => true);
    const { spawn, proc, spawned } = makeSpawn();
    const clk = fixedClock();
    const lc = createWorkerLifecycle({
      spawn, proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: false } }),
      clock: clk.clock, config: baseConfig({ idleEvictMs: 1000 }), logger: silentLog,
    });
    await lc.ensureWorker(tid("acme"));
    clk.advance(10_000);
    const evicted = await lc.idleEvictSweep();
    expect(evicted).toEqual([tid("acme")]);
    spawned[0]!.exit(null); // worker exits after the idle-evict SIGTERM
    await flushMicrotasks();
    expect(spawned.length).toBe(1); // no respawn
    expect(lc.liveWorkerCount()).toBe(0);
  });

  // ── FR-017: a DRAINING worker's exit is a completed drain, NOT a crash ─────────
  //
  // After `drain` moves a live worker to `draining` + SIGTERM, the entry STAYS
  // tracked (so the slot keeps counting until the worker truly exits — unlike evict,
  // which deletes the entry up front). When that draining worker's `handle.exited`
  // resolves, the exit watcher must route through `drainComplete` (terminal evicted)
  // and DROP the entry — the expected end of a graceful drain — and must NOT misread
  // it as a `live` crash and respawn it. Mirrors the "deliberate evict … does NOT
  // trigger a respawn" assertions: no new spawn, entry gone (not live/spawning).
  test("a draining worker's exit completes the drain and is NOT respawned (FR-017)", async () => {
    const { lc, spawned } = acmeLifecycle();
    // Bring acme to live (spawned → its handle.exited watcher is attached).
    await lc.ensureWorker(tid("acme"));
    expect(spawned.length).toBe(1);
    expect(lc.liveWorkerCount()).toBe(1);

    // Drain → draining + SIGTERM. The entry stays tracked (slot still counted).
    const d = await lc.drain(tid("acme"));
    expect(d.ok).toBe(true);
    expect(lc.liveWorkerCount()).toBe(1); // still slotted while draining

    // The worker stops in response to the SIGTERM — resolving handle.exited.
    spawned[0]!.exit(0); // clean drain exit
    await flushMicrotasks();

    // Routed through drainComplete → terminal evicted → entry dropped, slot freed.
    // NOT respawned (the draining exit is the expected end of a drain, not a crash).
    expect(spawned.length).toBe(1); // no respawn — still exactly one spawn
    expect(lc.liveWorkerCount()).toBe(0); // slot released; entry is no longer live/spawning
    // A subsequent request lazy-spawns a FRESH worker (proves the entry was dropped,
    // not left as a stale draining/live entry the router would reuse).
    const back = await lc.ensureWorker(tid("acme"));
    expect(back.ok).toBe(true);
    expect(spawned.length).toBe(2); // the only respawn is request-driven, not exit-driven
    expect(lc.liveWorkerCount()).toBe(1);
  });

  // REGRESSION: a request arriving while the tenant's worker drains used to
  // `reserve` a `spawning` entry over the `draining` one. The draining process
  // still holds the tenant's one socket (multi-tenant spec FR-004), so the
  // replacement could never bind it — and the overwrite dropped the draining
  // worker from the table: its slot stopped counting (FR-033) and its exit was
  // ignored. The tenant is unavailable until the drain finishes instead.
  test("a request during a drain is refused and the draining worker stays tracked (FR-004/FR-017/FR-033)", async () => {
    const { fake, lc, spawned } = acmeLifecycle();
    await lc.ensureWorker(tid("acme"));
    await lc.drain(tid("acme"));

    const during = await lc.ensureWorker(tid("acme"));
    expect(during.ok).toBe(false);
    if (!during.ok) expect(during.error.kind).toBe("worker-unavailable");
    expect(spawned.length).toBe(1); // no replacement contends for the socket
    expect(lc.liveWorkerCount()).toBe(1); // the draining worker still counts
    expect(fake.store.has(`${WORKER_KEY_PREFIX}acme`)).toBe(true); // its draining record stands

    // Its exit is still seen as the end of the drain, and the tenant recovers.
    spawned[0]!.exit(0);
    await flushMicrotasks();
    expect(lc.liveWorkerCount()).toBe(0);
    expect(fake.store.has(`${WORKER_KEY_PREFIX}acme`)).toBe(false);
    const after = await lc.ensureWorker(tid("acme"));
    expect(after.ok).toBe(true);
    expect(spawned.length).toBe(2);
  });

  test("a graceful-drain registry rejection is caught and logged with tenant context", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const baseRegistry = createWorkerRegistry(fake.redis, async () => true);
    const registry: WorkerRegistry = {
      ...baseRegistry,
      remove: async () => { throw new Error("registry transport rejected"); },
    };
    const { spawn, proc, spawned } = makeSpawn();
    const log = recordingLog();
    const lc = createWorkerLifecycle({
      spawn, proc, registry, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: false } }),
      clock: fixedClock().clock, config: baseConfig(), logger: log,
    });
    await lc.ensureWorker(tid("acme"));
    await lc.drain(tid("acme"));

    spawned[0]!.exit(0);
    await flushMicrotasks();

    const watcherFailure = log.errors.find((line) => line.msg.includes("exit watcher threw"));
    expect(watcherFailure?.ctx).toMatchObject({
      tenant: tid("acme"),
      error: "registry transport rejected",
    });
    expect(lc.liveWorkerCount()).toBe(0);
  });
});

// ── liveness sweep: crash-detection SAFETY NET for RE-ADOPTED workers ────────────
//
// A worker SPAWNED by this process carries a `handle.exited` crash watcher. A
// worker RE-ADOPTED across a supervisor restart (`adoptLive`) does NOT — its
// process was re-parented, so this process never owns its handle and has no
// `exited` promise to await. `livenessSweep` is its ONLY crash signal: it polls
// `proc.isAlive` for non-watcher-covered workers and drives `onCrash` for any that
// died, so a re-adopted worker that crashes is RESTARTED rather than wedging its
// tenant at 503 forever (an eager-pinned one is never idle-evicted either).

describe("createWorkerLifecycle: liveness sweep for re-adopted workers (SC-006, FR-014/FR-015)", () => {

  /** Wrap a base proc so liveness is controllable per-pid (default: alive). */
  const controllableProc = (base: ProcManagePort) => {
    const dead = new Set<number>();
    const proc: ProcManagePort = {
      signal: base.signal,
      isAlive: async (pid) => !dead.has(pid),
    };
    return { proc, kill: (pid: number) => dead.add(pid) };
  };

  test("a re-adopted worker whose pid died is DETECTED and restarted (no permanent 503)", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => true);
    const base = makeSpawn();
    const { proc, kill } = controllableProc(base.proc);
    // Eager-pinned: also proves the never-idle-evicted wedge case recovers.
    seedRecord(fake, { tenant: tid("acme"), pid: 5, udsPath: "/run/fugue/acme.sock", startedAt: 0, health: "live" });
    const lc = createWorkerLifecycle({
      spawn: base.spawn, proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: true } }),
      clock: fixedClock().clock, config: baseConfig(), logger: silentLog,
    });
    await lc.reconcileReadopt();
    expect(lc.liveWorkerCount()).toBe(1);
    expect(base.spawned.length).toBe(0); // adopted — never spawned by THIS process

    // The re-parented worker dies. There is NO exited watcher for it.
    kill(5);
    const dead = await lc.livenessSweep();
    expect(dead).toEqual([tid("acme")]);
    // Detected → onCrash → respawned via the normal spawn path (now watcher-covered).
    expect(base.spawned.filter((s) => (s.spec.tenant as unknown as string) === "acme").length).toBe(1);
    expect(lc.liveWorkerCount()).toBe(1); // restored, not wedged at 503
  });

  test("a re-adopted worker that is still ALIVE is left untouched", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => true);
    const base = makeSpawn();
    const { proc } = controllableProc(base.proc); // nothing killed → all alive
    seedRecord(fake, { tenant: tid("acme"), pid: 5, udsPath: "/run/fugue/acme.sock", startedAt: 0, health: "live" });
    const lc = createWorkerLifecycle({
      spawn: base.spawn, proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: false } }),
      clock: fixedClock().clock, config: baseConfig(), logger: silentLog,
    });
    await lc.reconcileReadopt();
    const dead = await lc.livenessSweep();
    expect(dead).toEqual([]);
    expect(base.spawned.length).toBe(0); // no respawn
    expect(lc.liveWorkerCount()).toBe(1);
  });

  test("a SPAWNED (watcher-covered) worker is NOT swept even if its pid reads dead (no double-fire)", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => true);
    const base = makeSpawn();
    const { proc, kill } = controllableProc(base.proc);
    const lc = createWorkerLifecycle({
      spawn: base.spawn, proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: false } }),
      clock: fixedClock().clock, config: baseConfig(), logger: silentLog,
    });
    await lc.ensureWorker(tid("acme")); // spawned → watcher-covered
    const pid = base.spawned[0]!.pid;
    kill(pid); // even if a poll WOULD read it dead...
    const dead = await lc.livenessSweep();
    expect(dead).toEqual([]); // ...the sweep skips watched tenants (the exited watcher owns crash detection)
    expect(base.spawned.length).toBe(1); // no sweep-driven respawn
    expect(lc.liveWorkerCount()).toBe(1);
  });

  test("overlapping sweep ticks do not double-fire onCrash (re-entrancy guard)", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => true);
    const base = makeSpawn();
    // A liveness probe that BLOCKS on its first call until released, so a second
    // tick can start while the first is mid-flight (and still holds the guard).
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((r) => { releaseProbe = r; });
    let isAliveCalls = 0;
    const proc: ProcManagePort = {
      signal: base.proc.signal,
      isAlive: async (_pid) => {
        isAliveCalls += 1;
        await probeGate;
        return false; // the re-parented pid is dead
      },
    };
    seedRecord(fake, { tenant: tid("acme"), pid: 5, udsPath: "/run/fugue/acme.sock", startedAt: 0, health: "live" });
    const lc = createWorkerLifecycle({
      spawn: base.spawn, proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: true } }),
      clock: fixedClock().clock, config: baseConfig(), logger: silentLog,
    });
    await lc.reconcileReadopt();

    // Tick 1 starts and parks on the probe gate while holding the `livenessSweeps` guard.
    // Tick 2 starts WHILE tick 1 is in-flight: the guard must early-return [] WITHOUT
    // probing or driving a second onCrash for the same dead worker.
    const tick1 = lc.livenessSweep();
    const tick2 = lc.livenessSweep();
    expect(await tick2).toEqual([]); // re-entrancy guard: skipped
    expect(isAliveCalls).toBe(1); // tick 2 never reached the probe

    releaseProbe();
    expect(await tick1).toEqual([tid("acme")]);
    // onCrash fired exactly ONCE → exactly one respawn, the slot restored once.
    expect(base.spawned.filter((s) => (s.spec.tenant as unknown as string) === "acme").length).toBe(1);
    expect(lc.liveWorkerCount()).toBe(1);
  });

  test("a re-adopted DRAINING worker that exits is finalised via drainComplete — NOT restarted (FR-017)", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => true);
    const base = makeSpawn();
    const { proc, kill } = controllableProc(base.proc);
    // Re-adopted as DRAINING (a worker SIGTERM'd to drain that survived the restart).
    seedRecord(fake, { tenant: tid("acme"), pid: 7, udsPath: "/run/fugue/acme.sock", startedAt: 0, health: "draining" });
    const lc = createWorkerLifecycle({
      spawn: base.spawn, proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: false } }),
      clock: fixedClock().clock, config: baseConfig(), logger: silentLog,
    });
    await lc.reconcileReadopt();
    expect(lc.liveWorkerCount()).toBe(1); // draining slot counted

    // The drained, re-parented worker finishes its in-flight work and exits.
    kill(7);
    const finalised = await lc.livenessSweep();
    expect(finalised).toEqual([tid("acme")]);
    // drainComplete path (mirrors the spawned-worker exit watcher): slot freed,
    // record removed, and NOT respawned — a worker SIGTERM'd to drain must not be
    // resurrected, UNLIKE a LIVE re-adopted crash (which the prior test restarts).
    expect(base.spawned.length).toBe(0); // NO restart
    expect(lc.liveWorkerCount()).toBe(0); // slot released
    expect(fake.store.has(`${WORKER_KEY_PREFIX}acme`)).toBe(false); // record removed
  });
});

// ── stopSpawning: the supervisor outlives its workers while it answers open requests ─

describe("createWorkerLifecycle: stopSpawning (pod shutdown)", () => {
  test.each([
    [0, "infos", "worker drained and exited during pod shutdown"],
    [137, "warns", "its runs may be cut off"],
    [null, "warns", "its runs may be cut off"],
  ] as const)("a live worker that exits with %p is forgotten, not restarted; until then it is still served", async (code, level, message) => {
    const log = recordingLog();
    const { fake, lc, spawned } = acmeLifecycle({ logger: log });
    await lc.ensureWorker(tid("acme"));
    lc.stopSpawning();
    expect((await lc.ensureWorker(tid("acme"))).ok).toBe(true);
    spawned[0]!.exit(code);
    await flushMicrotasks();
    expect(spawned).toHaveLength(1);
    expect(lc.liveWorkerCount()).toBe(0);
    expect(fake.store.has(`${WORKER_KEY_PREFIX}acme`)).toBe(false);
    expect(log[level].map((l) => l.msg).join()).toContain(message);
    expect([...log.warns, ...log.errors]).toHaveLength(level === "warns" ? 1 : 0);
  });

  test("a cold tenant is refused before a credential is minted or a slot is taken", async () => {
    let minted = 0;
    const { lc, spawned } = acmeLifecycle({ provisionRedisAcl: async () => { minted++; return err(signalErr); } });
    lc.stopSpawning();
    const r = await lc.ensureWorker(tid("acme"));
    expect(!r.ok && r.error.kind).toBe("worker-unavailable");
    expect(minted).toBe(0);
    expect(spawned).toHaveLength(0);
    expect(lc.liveWorkerCount()).toBe(0);
  });

  /** A tenant whose spawn is held open at `pause` until the test releases it. */
  const heldSpawn = (pause: "acl" | "boot") => {
    const held = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const hold = async (): Promise<void> => { reached.resolve(); await held.promise; };
    const log = recordingLog();
    const seams = acmeLifecycle({
      logger: log,
      probe: async () => { if (pause === "boot") await hold(); return true; },
      provisionRedisAcl: async (tenant) => {
        if (pause === "acl") await hold();
        return ok({ username: `fugue-tenant-${tenant}`, password: "minted-secret-256", tenant });
      },
    });
    return { ...seams, log, reached: reached.promise, release: held.resolve };
  };

  test("a spawn still waiting for its credential when the shutdown begins starts no process", async () => {
    const { lc, spawned, reached, release } = heldSpawn("acl");
    const ensured = lc.ensureWorker(tid("acme"));
    await reached;
    lc.stopSpawning();
    release();
    expect((await ensured).ok).toBe(false);
    expect(spawned).toHaveLength(0);
    expect(lc.liveWorkerCount()).toBe(0);
  });

  test("a worker still booting when the shutdown begins is killed: it may have missed the drain signal", async () => {
    const { lc, spawned, signalled, log, reached, release } = heldSpawn("boot");
    const ensured = lc.ensureWorker(tid("acme"));
    await reached;
    lc.stopSpawning();
    release();
    expect((await ensured).ok).toBe(false);
    expect(signalled).toContainEqual({ pid: spawned[0]!.pid, sig: "SIGKILL" });
    expect(log.infos.map((l) => l.msg).join()).toContain("killing a worker that is still booting");
    expect(log.warns).toEqual([]); // not reported as a slow boot
    expect(lc.liveWorkerCount()).toBe(0);
  });
});

// ── drain kill deadline: a drain that never ends is hard-stopped ─────────────────
//
// A draining worker holds its tenant's one socket, so no replacement may be
// reserved until it exits. A worker that ignores its SIGTERM (or never got it)
// would keep the tenant unavailable forever; the liveness sweep hard-stops it
// once `drainKillAfterMs` has passed since the drain began.

describe("createWorkerLifecycle: drain kill deadline (FR-017, FR-004)", () => {
  /** acme live and draining (SIGTERM sent) under a controllable clock. */
  const drainingAcme = async () => {
    const fake = createInMemoryWorkerRedisFake();
    const registry = createWorkerRegistry(fake.redis, async () => true);
    const { spawn, proc, spawned, signalled } = makeSpawn();
    const clk = fixedClock();
    const log = recordingLog();
    const lc = createWorkerLifecycle({
      spawn, proc, registry, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: false } }),
      clock: clk.clock, config: baseConfig({ drainKillAfterMs: 1_000 }), logger: log,
    });
    await lc.ensureWorker(tid("acme"));
    await lc.drain(tid("acme"));
    return { fake, lc, spawned, signalled, clk, log };
  };

  test("a drain still inside its deadline is left alone", async () => {
    const { lc, signalled, clk } = await drainingAcme();
    clk.advance(999);
    expect(await lc.livenessSweep()).toEqual([]);
    expect(signalled.map((s) => s.sig)).toEqual(["SIGTERM"]); // only the drain's own SIGTERM
    expect(lc.liveWorkerCount()).toBe(1);
  });

  // A RE-ADOPTED draining worker has no exit watcher: its overdue drain is
  // caught by the same sweep, before the dead-pid probe ever runs.
  test("a re-adopted draining worker past its deadline is hard-stopped by the sweep", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const registry = createWorkerRegistry(fake.redis, async () => true);
    const { spawn, proc, spawned, signalled } = makeSpawn();
    const clk = fixedClock(500);
    seedRecord(fake, { tenant: tid("acme"), pid: 7, udsPath: "/run/fugue/acme.sock", startedAt: 500, health: "draining" });
    const lc = createWorkerLifecycle({
      spawn, proc, registry, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: false } }),
      clock: clk.clock, config: baseConfig({ drainKillAfterMs: 1_000 }), logger: silentLog,
    });
    await lc.reconcileReadopt();
    expect(lc.liveWorkerCount()).toBe(1);

    clk.advance(1_000);
    expect(await lc.livenessSweep()).toEqual([tid("acme")]);
    expect(signalled).toEqual([{ pid: 7, sig: "SIGTERM" }, { pid: 7, sig: "SIGKILL" }]);
    expect(fake.store.has(`${WORKER_KEY_PREFIX}acme`)).toBe(false);
    expect(lc.liveWorkerCount()).toBe(0);
    expect(spawned.length).toBe(0); // hard-stopped, never restarted
  });

  test("a drain past its deadline is hard-stopped, and the tenant can spawn again", async () => {
    const { fake, lc, spawned, signalled, clk, log } = await drainingAcme();
    clk.advance(1_000);

    expect(await lc.livenessSweep()).toEqual([tid("acme")]);
    // SIGTERM + SIGKILL after the drain's SIGTERM; entry and record are gone.
    expect(signalled.map((s) => s.sig)).toEqual(["SIGTERM", "SIGTERM", "SIGKILL"]);
    expect(lc.liveWorkerCount()).toBe(0);
    expect(fake.store.has(`${WORKER_KEY_PREFIX}acme`)).toBe(false);
    expect(log.errors.find((l) => l.msg.includes("outlived its drain"))?.ctx).toMatchObject({
      tenant: tid("acme"), drainAgeMs: 1_000,
    });

    // The killed worker's exit is a deliberate stop, never a crash: no respawn.
    spawned[0]!.exit(null);
    await flushMicrotasks();
    expect(spawned.length).toBe(1);

    // The tenant is no longer blocked: the next request spawns a fresh worker.
    expect((await lc.ensureWorker(tid("acme"))).ok).toBe(true);
    expect(spawned.length).toBe(2);
  });
});

// ── restart-at-cap: a crashing tenant at the cap must respawn (FR-015) ───────────

describe("createWorkerLifecycle: restart at SUPERVISOR_MAX_LIVE_WORKERS (FR-015)", () => {
  test("at maxLiveWorkers=1 and AT the cap, crashing the sole tenant respawns it (no self-block)", async () => {
    const { lc, spawned } = acmeLifecycle({ config: baseConfig({ maxLiveWorkers: 1 }) });
    await lc.ensureWorker(tid("acme"));
    expect(lc.liveWorkerCount()).toBe(1); // at the cap

    // Crash the one tenant. onCrash must NOT count the crashing tenant's own
    // restarting slot against the cap → it respawns rather than refusing.
    const r = await lc.onCrash(tid("acme"), 137);
    expect(r.ok).toBe(true);
    expect(spawned.filter((s) => (s.spec.tenant as unknown as string) === "acme").length).toBe(2);
    expect(lc.liveWorkerCount()).toBe(1); // respawned, still exactly one live
  });

  test("crash-exit watcher path also respawns the sole tenant at the cap", async () => {
    const { lc, spawned } = acmeLifecycle({ config: baseConfig({ maxLiveWorkers: 1 }) });
    await lc.ensureWorker(tid("acme"));
    spawned[0]!.exit(137);
    await flushMicrotasks();
    expect(spawned.filter((s) => (s.spec.tenant as unknown as string) === "acme").length).toBe(2);
    expect(lc.liveWorkerCount()).toBe(1);
  });
});

// ── T9: failed kills SURFACE (Fix 1) — discarded proc.signal Results ─────────────
//
// proc.signal returns Result<void, HostError>; the Bun adapter maps ESRCH
// (already-dead) to ok, so a !ok is a GENUINE failure (EPERM / invalid signal /
// throw). In the evict / idle-evict paths the entry + registry record are removed
// BEFORE signalling, so a silently-failed kill leaves an orphan still bound to the
// UDS while the slot reads reclaimed — corrupting the FR-033 live-worker count.
// These tests prove the failure now SURFACES via the logger.

describe("createWorkerLifecycle: failed kills surface via the logger (T9 Fix 1)", () => {
  test("evict: a failed SIGKILL after slot reclaim is logged at ERROR (orphan risk)", async () => {
    const log = recordingLog();
    const { lc } = acmeLifecycle({ logger: log }, { signalFails: true });
    await lc.ensureWorker(tid("acme"));
    await lc.evict(tid("acme"));
    // The SIGKILL (the slot-reclaiming kill) failed → ERROR with full context.
    const orphanLine = log.errors.find((l) => l.msg.includes("may be orphaned"));
    expect(orphanLine).toBeDefined();
    expect(orphanLine!.ctx).toMatchObject({ tenant: tid("acme"), sig: "SIGKILL" });
    expect((orphanLine!.ctx as { error: string }).error).toContain("EPERM");
  });

  test("drain: a failed SIGTERM (no slot reclaim) is logged at WARN", async () => {
    const log = recordingLog();
    const { lc } = acmeLifecycle({ logger: log }, { signalFails: true });
    await lc.ensureWorker(tid("acme"));
    const r = await lc.drain(tid("acme"));
    expect(r.ok).toBe(true); // best-effort: drain reports success
    const warnLine = log.warns.find((l) => l.msg.includes("signal failed (best-effort)"));
    expect(warnLine).toBeDefined();
    expect(warnLine!.ctx).toMatchObject({ tenant: tid("acme"), sig: "SIGTERM" });
    // NOT escalated to error (the entry is still tracked as draining — no orphan).
    expect(log.errors.some((l) => l.msg.includes("may be orphaned"))).toBe(false);
  });

  test("spawn-readiness timeout: a failed cleanup SIGKILL is logged (warn, no orphan)", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => false);
    const { spawn, proc } = makeSpawn({ signalFails: true });
    const log = recordingLog();
    const lc = createWorkerLifecycle({
      spawn, proc, registry: reg, probe: async () => false,
      hasRunWork: noRunWork,
      tenants: tenantsView({ acme: { eagerPin: false } }),
      clock: fixedClock().clock, config: baseConfig({ spawnReadyTimeoutMs: 0 }), logger: log,
    });
    const r = await lc.ensureWorker(tid("acme"));
    expect(r.ok).toBe(false);
    const warnLine = log.warns.find((l) => l.msg.includes("signal failed (best-effort)"));
    expect(warnLine).toBeDefined();
    expect(warnLine!.ctx).toMatchObject({ tenant: tid("acme"), sig: "SIGKILL" });
    // No registry record was ever written for this spawn, so no orphan alarm.
    expect(log.errors.some((l) => l.msg.includes("may be orphaned"))).toBe(false);
  });
});

// ── T9: beginDrain invariant rejection is no longer swallowed (Fix 2) ────────────
//
// `drain` confirms phase === "live" before calling beginDrain. With the real ADT,
// beginDrain on a live state is total-success, so the rejection branch is defensive
// — but if it EVER rejects (a true ADT invariant violation) it must surface loudly
// and distinguishably, not collapse into the legitimate "nothing live" ok(undefined)
// no-op. We force the rejection by INJECTING an ADT whose beginDrain rejects — NOT
// by `mock.module`: bun 1.3.x module mocks are not reliably restorable and leak
// into other test files sharing the worker process (the pure-ADT suite
// worker-lifecycle.test.ts would intermittently import the mocked beginDrain and
// fail its deterministic tests with this fixture's "EPERM: kill denied").

describe("createWorkerLifecycle: beginDrain invariant rejection surfaces (T9 Fix 2)", () => {
  test("a beginDrain rejection AFTER confirming the worker live is logged at ERROR and returns the error", async () => {
    // Inject an ADT whose ONLY beginDrain rejects; everything else stays the real
    // ADT. The real `beginDrain` can never reject a live state, so the injected
    // rejection is a forced contract violation — the cast is the test saying
    // "this error type is impossible-by-construction", which is exactly the
    // invariant violation this branch exists to surface.
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => true);
    const { spawn, proc } = makeSpawn();
    const log = recordingLog();
    const lc = createWorkerLifecycle({
      spawn, proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: false } }),
      clock: fixedClock().clock, config: baseConfig(), logger: log,
      lifecycle: { ...lifecycleAdt, beginDrain: () => err(signalErr) as never },
    });
    await lc.ensureWorker(tid("acme"));

    const r = await lc.drain(tid("acme"));
    // No longer silent success: the invariant violation propagates as an error...
    expect(r.ok).toBe(false);
    // ...and is logged LOUDLY + distinguishably from the no-op.
    const invariantLine = log.errors.find((l) => l.msg.includes("beginDrain rejected for a confirmed-live worker"));
    expect(invariantLine).toBeDefined();
    expect(invariantLine!.ctx).toMatchObject({ tenant: tid("acme") });
    // No module mock was ever registered — nothing to restore; every other test
    // file always binds the real ADT.
  });

  test("the legitimate 'nothing live to drain' path stays a quiet ok(undefined) no-op", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => true);
    const { spawn, proc } = makeSpawn();
    const log = recordingLog();
    const lc = createWorkerLifecycle({
      spawn, proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: false } }),
      clock: fixedClock().clock, config: baseConfig(), logger: log,
    });
    // Never spawned → nothing live.
    const r = await lc.drain(tid("acme"));
    expect(r.ok).toBe(true);
    expect(log.errors.length).toBe(0);
  });
});

// ── drainComplete invariant rejection: the drain still finishes ──────────────

describe("createWorkerLifecycle: drainComplete invariant rejection still frees the tenant", () => {
  // The real `drainComplete` cannot reject a draining state, so the injected
  // rejection is a forced contract violation (as in the beginDrain block above).
  // Logging it must not skip the slot release or the record removal, or the
  // tenant would stay wedged behind a worker that has already exited.
  const rejectingDrainComplete = { ...lifecycleAdt, drainComplete: () => err(signalErr) as never };

  test("a draining spawned worker's exit logs the rejection, releases the slot and removes the record", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => true);
    const { spawn, proc, spawned } = makeSpawn();
    const log = recordingLog();
    const lc = createWorkerLifecycle({
      spawn, proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: false } }),
      clock: fixedClock().clock, config: baseConfig(), logger: log,
      lifecycle: rejectingDrainComplete,
    });
    await lc.ensureWorker(tid("acme"));
    expect((await lc.drain(tid("acme"))).ok).toBe(true);
    expect(fake.store.has(`${WORKER_KEY_PREFIX}acme`)).toBe(true);

    spawned[0]!.exit(0);
    await flushMicrotasks();

    const invariantLines = log.errors.filter((l) => l.msg === "[worker-lifecycle] drainComplete rejected on draining exit (invariant)");
    expect(invariantLines).toHaveLength(1);
    expect(invariantLines[0]!.ctx).toEqual({ tenant: tid("acme") });
    expect(lc.liveWorkerCount()).toBe(0);
    expect(fake.store.has(`${WORKER_KEY_PREFIX}acme`)).toBe(false);
    expect(spawned.length).toBe(1);
  });

  test("a re-adopted draining worker's death logs the rejection, releases the slot and removes the record", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = createWorkerRegistry(fake.redis, async () => true);
    const base = makeSpawn();
    const proc: ProcManagePort = { signal: base.proc.signal, isAlive: async () => false };
    seedRecord(fake, { tenant: tid("acme"), pid: 7, udsPath: "/run/fugue/acme.sock", startedAt: 0, health: "draining" });
    const log = recordingLog();
    const lc = createWorkerLifecycle({
      spawn: base.spawn, proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: false } }),
      clock: fixedClock().clock, config: baseConfig(), logger: log,
      lifecycle: rejectingDrainComplete,
    });
    await lc.reconcileReadopt();
    expect(lc.liveWorkerCount()).toBe(1);

    expect(await lc.livenessSweep()).toEqual([tid("acme")]);

    const invariantLines = log.errors.filter(
      (l) => l.msg === "[worker-lifecycle] drainComplete rejected on draining liveness-death (invariant)",
    );
    expect(invariantLines).toHaveLength(1);
    expect(invariantLines[0]!.ctx).toEqual({ tenant: tid("acme") });
    expect(lc.liveWorkerCount()).toBe(0);
    expect(fake.store.has(`${WORKER_KEY_PREFIX}acme`)).toBe(false);
    expect(base.spawned.length).toBe(0);
  });
});

// ── persistRecord failure paths (registry write vs. worker lifetime) ──────────

describe("createWorkerLifecycle: registry-write failures", () => {
  /**
   * A registry whose `put` fails only for records in the given health phase.
   * The two phases are deliberately separable: a failed `live` put is
   * FAIL-CLOSED (the worker is killed rather than left unreadoptable), while a
   * failed `draining` put is BEST-EFFORT (the drain must not discard in-flight
   * work). Nothing exercised either branch before.
   */
  const registryFailingPutFor = (
    inner: WorkerRegistry,
    health: "live" | "draining",
  ): WorkerRegistry => ({
    ...inner,
    put: async (record) =>
      record.health === health
        ? { ok: false as const, error: redisUnavailable("worker-put") }
        : inner.put(record),
  });

  test("a live-record put failure KILLS the just-spawned healthy worker rather than orphaning it", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = registryFailingPutFor(createWorkerRegistry(fake.redis, async () => true), "live");
    const { spawn, proc, spawned, signalled } = makeSpawn();
    const log = recordingLog();
    const lc = createWorkerLifecycle({
      spawn, proc, registry: reg,
      // The health probe SUCCEEDS: the worker reached `live` and is answering.
      // This is the post-live branch — distinct from the pre-live aborts
      // (UDS-not-ready, health-check timeout) the existing tests cover.
      ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: false } }),
      clock: fixedClock().clock, config: baseConfig(), logger: log,
    });

    const r = await lc.ensureWorker(tid("acme"));

    // The caller gets a failure — never a socket pointing at an unreadoptable worker.
    expect(r.ok).toBe(false);
    // It WAS spawned and it WAS killed: leaving it alive is the orphan this
    // branch exists to prevent.
    expect(spawned.length).toBe(1);
    expect(signalled.map((s) => s.pid)).toContain(spawned[0]!.pid);
    // No live worker is tracked, so the next request retries a clean spawn.
    expect(lc.liveWorkerCount()).toBe(0);
    expect(log.errors.some((e) => e.msg.includes("registry put failed for a live worker"))).toBe(true);
  });

  test("a live-record put failure whose kill also fails is reported as an orphan risk (announced spawn)", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const reg = registryFailingPutFor(createWorkerRegistry(fake.redis, async () => true), "live");
    const { spawn, proc } = makeSpawn({ signalFails: true });
    const log = recordingLog();
    const lc = createWorkerLifecycle({
      spawn, proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: false } }),
      clock: fixedClock().clock, config: baseConfig(), logger: log,
    });

    expect((await lc.ensureWorker(tid("acme"))).ok).toBe(false);
    // A registry record may exist for this spawn, so the failed SIGKILL is the
    // orphan-risk ERROR — not the unannounced spawn's best-effort warn.
    const orphanLine = log.errors.find((l) => l.msg.includes("may be orphaned"));
    expect(orphanLine?.ctx).toMatchObject({ tenant: tid("acme"), sig: "SIGKILL" });
    expect(log.warns.some((l) => l.msg.includes("signal failed (best-effort)"))).toBe(false);
  });

  test("a draining-record put failure is BEST-EFFORT: the worker is still SIGTERM'd and in-flight work survives", async () => {
    const fake = createInMemoryWorkerRedisFake();
    const inner = createWorkerRegistry(fake.redis, async () => true);
    const { spawn, proc, spawned, signalled } = makeSpawn();
    const log = recordingLog();
    // Spawn succeeds (live put lands), then the DRAINING put fails.
    const reg = registryFailingPutFor(inner, "draining");
    const lc = createWorkerLifecycle({
      spawn, proc, registry: reg, ...quietWorkers,
      tenants: tenantsView({ acme: { eagerPin: false } }),
      clock: fixedClock().clock, config: baseConfig(), logger: log,
    });

    expect((await lc.ensureWorker(tid("acme"))).ok).toBe(true);
    const r = await lc.drain(tid("acme"));

    // The drain still SUCCEEDS — unlike the spawn path, a stale record is
    // self-healing (restart re-adopts it; the liveness probe prunes it).
    expect(r.ok).toBe(true);
    // The worker was signalled, so in-flight work gets its chance to finish.
    expect(signalled.some((sg) => sg.pid === spawned[0]!.pid && sg.sig === "SIGTERM")).toBe(true);
    // Warned, not errored: this is a tolerated inconsistency, not a fail-closed.
    expect(log.warns.some((w) => w.msg.includes("registry put failed for a draining worker"))).toBe(true);
    expect(log.errors.length).toBe(0);
  });
});

// ── a worker is judged by its tenant's runs, not only by requests (ADR-0135) ────

describe("createWorkerLifecycle: idle eviction asks for the tenant's runs (ADR-0135)", () => {
  /** acme's worker, live and past the idle limit; `work` answers for its runs. */
  const idleAcme = async (work: () => Promise<Result<boolean, HostError>>) => {
    const clk = fixedClock();
    const log = recordingLog();
    const world = acmeLifecycle({ clock: clk.clock, config: baseConfig({ idleEvictMs: 1_000, drainKillAfterMs: 5_000 }), logger: log, hasRunWork: work });
    await world.lc.ensureWorker(tid("acme"));
    clk.advance(1_000);
    return { ...world, clk, log };
  };

  test("a worker with a run to do is kept, and stopped by the first sweep after the run", async () => {
    let work = true;
    const { lc, signalled } = await idleAcme(async () => ok(work));
    expect(await lc.idleEvictSweep()).toEqual([]);
    expect(signalled).toEqual([]);

    work = false;
    expect(await lc.idleEvictSweep()).toEqual([tid("acme")]);
    expect(signalled.map((s) => s.sig)).toEqual(["SIGTERM"]);
  });

  test("the stop is a drain: no SIGKILL unless the worker outlives it", async () => {
    const { lc, signalled, clk } = await idleAcme(noRunWork);
    await lc.idleEvictSweep();
    clk.advance(4_999);
    await lc.livenessSweep();
    expect(signalled.map((s) => s.sig)).toEqual(["SIGTERM"]);

    clk.advance(1);
    expect(await lc.livenessSweep()).toEqual([tid("acme")]);
    expect(signalled.map((s) => s.sig)).toEqual(["SIGTERM", "SIGTERM", "SIGKILL"]);
  });

  test("a worker is kept, with a warning, while its runs cannot be read", async () => {
    const { lc, signalled, log } = await idleAcme(async () => err(redisUnavailable("SMEMBERS")));
    expect(await lc.idleEvictSweep()).toEqual([]);
    expect(signalled).toEqual([]);
    expect(log.warns.map((l) => l.ctx)).toEqual([{ tenant: tid("acme"), error: expect.stringContaining("SMEMBERS") }]);
  });

  test("a tenant pinned or unpinned while its worker runs is treated as its config says now", async () => {
    const entries = { acme: { eagerPin: false } };
    const clk = fixedClock();
    const { lc } = acmeLifecycle({ clock: clk.clock, config: baseConfig({ idleEvictMs: 1_000 }), tenants: tenantsView(entries) });
    await lc.ensureWorker(tid("acme"));
    clk.advance(1_000);

    entries.acme.eagerPin = true;
    expect(await lc.idleEvictSweep()).toEqual([]);
    entries.acme.eagerPin = false;
    expect(await lc.idleEvictSweep()).toEqual([tid("acme")]);
  });

  test("a request that arrives while the runs are read keeps the worker", async () => {
    const answer = Promise.withResolvers<Result<boolean, HostError>>();
    const { lc, signalled } = await idleAcme(() => answer.promise);
    const sweep = lc.idleEvictSweep();
    await lc.ensureWorker(tid("acme"));
    answer.resolve(ok(false));
    expect(await sweep).toEqual([]);
    expect(signalled).toEqual([]);
  });

  test("two overlapping sweeps stop the worker once", async () => {
    const { lc, signalled } = await idleAcme(noRunWork);
    const swept = await Promise.all([lc.idleEvictSweep(), lc.idleEvictSweep()]);
    expect(swept.flat()).toEqual([tid("acme")]);
    expect(signalled.map((s) => s.sig)).toEqual(["SIGTERM"]);
  });
});

describe("createWorkerLifecycle: startNeededWorkers (ADR-0135)", () => {
  const spawnedTenants = (spawned: readonly SpawnRecord[]): string[] => spawned.map((s) => s.spec.tenant);

  /** A lifecycle that has looked for surviving workers and found none. */
  const readopted = async (over: Parameters<typeof acmeLifecycle>[0]) => {
    const world = acmeLifecycle(over);
    expect((await world.lc.reconcileReadopt()).ok).toBe(true);
    return world;
  };

  test("starts nothing before the surviving workers are re-adopted, and none beside one of them", async () => {
    const log = recordingLog();
    const { fake, lc, spawned } = acmeLifecycle({ logger: log, tenants: tenantsView({ acme: { eagerPin: true }, globex: { eagerPin: true } }) });
    seedRecord(fake, { tenant: tid("acme"), pid: 5, udsPath: "/run/fugue/acme.sock", startedAt: 0, health: "live" });

    fake.setFail(true);
    expect((await lc.reconcileReadopt()).ok).toBe(false);
    fake.setFail(false);
    expect(await lc.startNeededWorkers()).toEqual([]);
    expect(log.warns.map((l) => l.msg)).toEqual([expect.stringContaining("not re-adopted yet")]);

    await lc.reconcileReadopt();
    expect(await lc.startNeededWorkers()).toEqual([tid("globex")]);
    expect(spawnedTenants(spawned)).toEqual(["globex"]);
  });

  test("starts them one at a time", async () => {
    const booted = Promise.withResolvers<boolean>();
    const { lc, spawned } = await readopted({
      tenants: tenantsView({ acme: { eagerPin: true }, globex: { eagerPin: true } }),
      probe: () => booted.promise,
    });
    const sweep = lc.startNeededWorkers();
    await flushMicrotasks();
    expect(spawnedTenants(spawned)).toEqual(["acme"]);

    booted.resolve(true);
    expect(await sweep).toEqual([tid("acme"), tid("globex")]);
  });

  test("starts a worker for the tenants with a run to do, and no other", async () => {
    const { lc, spawned } = await readopted({
      tenants: tenantsView({ idle: { eagerPin: false }, busy: { eagerPin: false }, unread: { eagerPin: false } }),
      hasRunWork: async (tenant) => (tenant === tid("unread") ? err(redisUnavailable("GET")) : ok(tenant === tid("busy"))),
    });
    expect(await lc.startNeededWorkers()).toEqual([tid("busy")]);
    expect(spawnedTenants(spawned)).toEqual(["busy"]);
    // It now has one.
    expect(await lc.startNeededWorkers()).toEqual([]);
    expect(spawned.length).toBe(1);
  });

  test("starts a pinned tenant's worker without asking for its runs", async () => {
    const { lc, spawned } = await readopted({
      tenants: tenantsView({ pinned: { eagerPin: true } }),
      hasRunWork: async () => { throw new Error("asked"); },
    });
    expect(await lc.startNeededWorkers()).toEqual([tid("pinned")]);
    expect(spawned.length).toBe(1);
  });

  test("a tenant whose worker does not start does not hold up the next", async () => {
    const { lc } = await readopted({
      tenants: tenantsView({ broken: { eagerPin: true }, fine: { eagerPin: true } }),
      provisionRedisAcl: async (tenant) =>
        tenant === tid("broken") ? err(redisUnavailable("ACL SETUSER")) : ok({ username: "u", password: "p" } as AppliedAclCredential),
    });
    expect(await lc.startNeededWorkers()).toEqual([tid("fine")]);
    expect(lc.liveWorkerCount()).toBe(1);
  });

  test("a request that starts the worker while the runs are read wins", async () => {
    const answer = Promise.withResolvers<Result<boolean, HostError>>();
    const log = recordingLog();
    const { lc, spawned } = await readopted({ logger: log, hasRunWork: () => answer.promise });
    const sweep = lc.startNeededWorkers();
    await lc.ensureWorker(tid("acme"));
    answer.resolve(ok(true));
    expect(await sweep).toEqual([]);
    expect([...log.infos, ...log.warns]).toEqual([]); // neither announced nor refused
    expect(spawned.length).toBe(1);
  });

  test("a tick during a running sweep is skipped", async () => {
    const answer = Promise.withResolvers<Result<boolean, HostError>>();
    const { lc, spawned } = await readopted({ hasRunWork: () => answer.promise });
    const sweep = lc.startNeededWorkers();
    expect(await lc.startNeededWorkers()).toEqual([]);
    answer.resolve(ok(true));
    expect(await sweep).toEqual([tid("acme")]);
    expect(spawned.length).toBe(1);
  });

  test("starts nothing once the pod is stopping", async () => {
    const log = recordingLog();
    const { lc, spawned } = await readopted({ logger: log, hasRunWork: async () => ok(true) });
    lc.stopSpawning();
    expect(await lc.startNeededWorkers()).toEqual([]);
    expect(spawned).toEqual([]);
    expect(log.infos).toEqual([]);
  });

  test("a draining worker is not replaced before it has exited", async () => {
    const { lc, spawned } = await readopted({ hasRunWork: async () => ok(true) });
    await lc.ensureWorker(tid("acme"));
    await lc.drain(tid("acme"));
    expect(await lc.startNeededWorkers()).toEqual([]);

    spawned[0]!.exit(0);
    await flushMicrotasks();
    expect(await lc.startNeededWorkers()).toEqual([tid("acme")]);
  });
});

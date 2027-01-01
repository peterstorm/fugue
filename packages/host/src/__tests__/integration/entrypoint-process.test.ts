/**
 * The two host binaries as real processes over a real Redis (REDIS_URL): each
 * boots, answers its health check, and on SIGTERM drains and exits 0. A binary
 * that booted its host without owning the process, or through a port that is
 * not the process's, would die of the signal instead.
 *
 * The supervisor binary is run for the one thing only it wires: starting workers
 * for runs a stopped pod left behind.
 *
 * The two are also run with a stdout that refuses every write, as on a full disk:
 * the audit records it loses must reach `/health` and stderr (ADR-0129). Only
 * the real binary shows that, because its ordinary log drops such lines in silence.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { closeSync, existsSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dagId, runId } from "@fuguejs/framework";
import Redis from "ioredis";
import { createRedisConnectivity, requireHitlRedisPort } from "../../adapters/redis-connectivity.js";
import { UNBROKERED_AUTHORITY } from "../../domain/__tests__/fixtures/admitted-run.js";
import { markTeam } from "../../domain/auth.js";
import type { TenantId } from "../../domain/tenant.js";
import { createRedisRunStore } from "../../hitl/adapters/run-store.js";
import { createRunLeaseAuthority } from "../../hitl/ports.js";
import { tryRunTimestampMs } from "../../hitl/types.js";
import { required } from "../fixtures/delegation-fixtures.js";
import { validTenantBody } from "../fixtures/tenant-body.js";
import { tid } from "../fixtures/tenant-id.js";

const redisUrl = process.env.REDIS_URL;
const BOOT_TIMEOUT_MS = 30_000;
const ADMIN_TOKEN = "entrypoint-process-test-admin-token";
/** Linux's device that answers every write with "no space left". */
const FULL_DEVICE = "/dev/full";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "fugue-entry-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const freePort = (): number => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = probe;
  probe.stop(true);
  if (port === undefined) throw new Error("no port");
  return port;
};

/** Every line the piped streams print until they close, and the wait for one of them. */
const linesOf = (child: Bun.Subprocess, streams: readonly ReadableStream<Uint8Array>[]) => {
  const lines: string[] = [];
  const drain = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of stream) {
      const parts = (rest + decoder.decode(chunk, { stream: true })).split("\n");
      rest = parts.pop() ?? "";
      lines.push(...parts);
    }
  };
  const closed = Promise.all(streams.map(drain));
  const seen = async (text: string): Promise<void> => {
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    while (!lines.some((line) => line.includes(text))) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`never printed "${text}":\n${lines.join("\n")}`);
      await Promise.race([child.exited, Bun.sleep(50)]);
    }
  };
  return { lines, closed, seen };
};

/** Only what the binary needs, so no setting of the machine running the test reaches it. */
const baseEnv = (dags: string): Record<string, string> => ({
  PATH: process.env.PATH ?? "",
  HOME: dags,
  REDIS_URL: redisUrl ?? "",
  ADMIN_TOKEN,
  LLM_PROVIDER: "anthropic",
  ANTHROPIC_API_KEY: "sk-ant-placeholder",
  DAGS_REPO_URL: "local-test",
  DAGS_LOCAL_PATH: dags,
});

type Started = { readonly env: Record<string, string>; readonly request: (path: string, init?: RequestInit) => Promise<Response> };

const mainOnAPort = (): Started => {
  const port = freePort();
  return { env: { ...baseEnv(scratch()), PORT: String(port) }, request: (path, init) => fetch(`http://127.0.0.1:${port}${path}`, init) };
};

const workerOnASocket = (): Started => {
  const dir = scratch();
  const secrets = join(dir, "secrets.env");
  writeFileSync(secrets, "ANTHROPIC_API_KEY=sk-ant-placeholder\n", { mode: 0o600 });
  return {
    env: { ...baseEnv(dir), TENANT_ID: "entrytest", FUGUE_SECRETS_REF: secrets, WORKER_UDS_DIR: dir },
    request: (path, init) => fetch(`http://worker${path}`, { ...init, unix: join(dir, "entrytest.sock") }),
  };
};

const BINARIES: [string, () => Started][] = [
  ["main.ts", mainOnAPort],
  ["worker-main.ts", workerOnASocket],
];

/** Leave a queued run of `tenant` behind, as a pod that has stopped would. */
const queueRun = async (url: string, tenant: TenantId): Promise<void> => {
  const connected = await createRedisConnectivity(url);
  if (!connected.ok) throw new Error("no Redis");
  const store = createRedisRunStore(requireHitlRedisPort(connected.value.redis), tenant, { ttlSec: 60 }, createRunLeaseAuthority().verifier);
  const at = required(tryRunTimestampMs(1), "timestamp");
  const created = await store.create({
    runId: runId(crypto.randomUUID()), dagId: dagId("left-behind"), ownerTeam: markTeam("t"), input: null, authority: UNBROKERED_AUTHORITY,
    status: { kind: "queued" }, checkpoint: "{}", createdAtMs: at, updatedAtMs: at,
  });
  await connected.value.disconnect();
  required(created, "queued run");
};

const CLAIM_KEY = "fugue:entrytest-claim";

/**
 * A logical database for one test: a supervisor serves every tenant registered in
 * the one it is given. A killed run leaves its keys behind, and a claim that
 * expires; a database with anyone else's keys is never touched.
 */
const claimDatabase = async (): Promise<string> => {
  for (let db = 15; db > 0; db--) {
    const url = new URL(redisUrl!);
    url.pathname = `/${db}`;
    const redis = new Redis(url.href);
    const clearLeftovers = async () => {
      const own = (await redis.keys("*entrytest-*")).filter((key) => key !== CLAIM_KEY);
      if (own.length > 0) await redis.del(...own);
    };
    if ((await redis.set(CLAIM_KEY, "1", "EX", 120, "NX")) === "OK") {
      if ((await redis.keys("*")).every((key) => key.includes("entrytest-"))) {
        await clearLeftovers();
        cleanups.push(async () => {
          await clearLeftovers();
          await redis.del(CLAIM_KEY);
          await redis.quit();
        });
        return url.href;
      }
      await redis.del(CLAIM_KEY);
    }
    await redis.quit();
  }
  throw new Error("every logical database of the test Redis is in use");
};

/** A supervisor with three tenants on a Redis database of its own. */
const supervisorOver = async () => {
  const dir = scratch();
  const url = await claimDatabase();
  const [busy, pinned, quiet] = [tid("entrytest-busy"), tid("entrytest-pinned"), tid("entrytest-quiet")];
  // `quiet` first: the sweep has passed it by when it starts a worker for the next.
  const tenants = [quiet, busy, pinned].map((id) => ({ id, ...validTenantBody(id), eagerPin: id === pinned }));
  const env = {
    ...baseEnv(dir), REDIS_URL: url, PORT: String(freePort()), WORKER_UDS_DIR: dir,
    TENANTS_BOOTSTRAP: JSON.stringify(tenants), HITL_RECONCILE_INTERVAL_MS: "1000",
  };
  return { env, url, busy, pinned, quiet };
};

const childrenOf = (pid: number): readonly number[] =>
  Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid="]).stdout.toString().split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number))
    .flatMap(([child, parent]) => (child !== undefined && parent === pid ? [child] : []));

/** Start `entrypoint`; the after-each hook kills whatever is still running, with the workers a supervisor leaves behind (AD-2). */
const spawnBinary = <Out extends "pipe" | number>(entrypoint: string, env: Record<string, string>, stdout: Out) => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "..", "..", entrypoint)], { env, stdin: "ignore", stdout, stderr: "pipe" });
  cleanups.push(async () => {
    child.kill("SIGSTOP"); // so that it starts none after they are listed
    const workers = childrenOf(child.pid);
    child.kill("SIGKILL");
    for (const pid of workers) process.kill(pid, "SIGKILL");
    await child.exited;
  });
  return child;
};

/** Ask until the binary answers. */
const answered = async (child: Bun.Subprocess, request: () => Promise<Response>): Promise<Response> => {
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  for (;;) {
    try {
      return await request();
    } catch (refused) {
      if (child.exitCode !== null || Date.now() > deadline) throw refused;
      await Bun.sleep(50);
    }
  }
};

describe.skipIf(redisUrl === undefined)("the host binaries as processes", () => {
  it.each(BINARIES)("%s boots, answers /health, and drains and exits 0 on SIGTERM", async (entrypoint, start) => {
    const { env, request } = start();
    const child = spawnBinary(entrypoint, env, "pipe");
    const { lines, closed, seen } = linesOf(child, [child.stdout, child.stderr]);

    // Printed after the signal handlers are registered.
    await seen(" is running");
    expect(await (await request("/health")).json()).toMatchObject({ status: "ok", failedAuditWrites: 0 });

    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
    await closed;
    const said = lines.join("\n");
    expect(said).toContain("Received SIGTERM — beginning graceful shutdown");
    expect(said).toContain("Host stopped");
    expect(said).toContain("Graceful shutdown complete");
  }, 60_000);

  it("main.ts answers on BIND_ADDRESS alone, and on every address without it", async () => {
    // All of 127.0.0.0/8 is this machine on Linux, so the second address needs no network.
    const answerOnSecondAddress = async (env: Record<string, string>) => {
      const child = spawnBinary("main.ts", env, "pipe");
      const { lines } = linesOf(child, [child.stdout]);
      await answered(child, () => fetch(`http://127.0.0.1:${env.PORT}/health`));
      const other = await fetch(`http://127.0.0.2:${env.PORT}/health`).then(({ status }) => status, () => "refused");
      child.kill("SIGTERM");
      await child.exited;
      return { other, named: lines.some((line) => line.includes(`HTTP server listening on address 127.0.0.1, port ${env.PORT}`)) };
    };
    expect(await answerOnSecondAddress({ ...mainOnAPort().env, BIND_ADDRESS: "127.0.0.1" })).toEqual({ other: "refused", named: true });
    if (process.platform === "linux") expect(await answerOnSecondAddress(mainOnAPort().env)).toEqual({ other: 200, named: false });
  }, 60_000);

  it("worker-main.ts starts again on the socket of a worker that was killed (ADR-0066)", async () => {
    const { env, request } = workerOnASocket();
    const killed = spawnBinary("worker-main.ts", env, "pipe");
    await answered(killed, () => request("/health"));
    killed.kill("SIGKILL");
    await killed.exited;

    const next = spawnBinary("worker-main.ts", env, "pipe");
    expect(await (await answered(next, () => request("/health"))).json()).toMatchObject({ status: "ok" });
  }, 60_000);

  it("main-supervisor.ts starts a worker without a request for a pinned tenant and for an unfinished run, at boot and later (ADR-0135)", async () => {
    const { env, url, busy, pinned, quiet } = await supervisorOver();
    await queueRun(url, busy);
    const child = spawnBinary("main-supervisor.ts", env, "pipe");
    const { lines, seen } = linesOf(child, [child.stdout, child.stderr]);

    await seen(`"tenant":"${busy}","need":"unfinished-runs"`);
    await seen(`"tenant":"${pinned}","need":"eager-pin"`);
    await seen("[supervisor] running");
    expect(lines.filter((line) => line.includes("without a request") && line.includes(quiet))).toEqual([]);

    await queueRun(url, quiet);
    await seen(`"tenant":"${quiet}","need":"unfinished-runs"`);
  }, 60_000);

  it.skipIf(!existsSync(FULL_DEVICE)).each(BINARIES)("%s counts and announces an audit record its full stdout refuses", async (entrypoint, start) => {
    const { env, request } = start();
    const full = openSync(FULL_DEVICE, "w");
    cleanups.push(() => closeSync(full));
    const child = spawnBinary(entrypoint, { ...env, TEAMS_WEBHOOK_URL: "https://teams.example.test/hook", TEAMS_WEBHOOK_TEAM: "entrytest" }, full);
    const { seen } = linesOf(child, [child.stderr]);
    expect(await (await answered(child, () => request("/health"))).json()).toMatchObject({ status: "ok", failedAuditWrites: 0 });

    const approval = await request("/runs/no-such-run/approve", {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approve" }),
    });
    expect(approval.status).toBe(404);
    expect(await (await request("/health")).json()).toMatchObject({ status: "degraded", failedAuditWrites: 1 });
    await seen('"event":"audit-write-failed","record":"hitl-decision"');
    // The record itself, by its writer's own fallback.
    await seen("[host diagnostic fallback] info hitl-decision; runId=no-such-run");
  }, 60_000);
});

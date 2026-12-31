/** What the live checks share: a host process with the demo DAGs, calls to it, and waiting. */

import { z } from "zod";

export const ADMIN_TOKEN = "smoke-admin-token-0123456789";
const REDIS_URL = process.env["REDIS_URL"] ?? "redis://127.0.0.1:6379/15";
const ROOT = `${import.meta.dir}/../..`;

const RunSchema = z.object({ data: z.object({ runId: z.string(), status: z.string(), error: z.object({ kind: z.string(), message: z.string().optional() }).optional() }) });
type Run = z.output<typeof RunSchema>["data"];

export const until = async <T>(what: string, seconds: number, look: () => T | undefined | Promise<T | undefined>): Promise<T> => {
  for (const end = Date.now() + seconds * 1_000; Date.now() < end; await Bun.sleep(100)) {
    const seen = await look();
    if (seen !== undefined) return seen;
  }
  throw new Error(`timed out after ${seconds} s waiting for ${what}`);
};

export const check = (what: string, holds: boolean): void => {
  if (!holds) throw new Error(`✖ ${what}`);
  console.log(`✔ ${what}`);
};

/** A call to the host at `base` as `token`'s holder: a POST when there is a body. */
export const request = (base: string, token: string, path: string, body?: unknown): Promise<Response> =>
  fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

export const startHost = async (port: number, settings: Readonly<Record<string, string>>, preload: readonly string[]) => {
  const log = `${process.env["TMPDIR"] ?? "/tmp"}/fugue-smoke-host-${port}.log`;
  const host = Bun.spawn([process.execPath, ...preload.flatMap((file) => ["--preload", file]), "packages/host/src/main.ts"], {
    cwd: ROOT,
    env: {
      PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", PORT: String(port), REDIS_URL, ADMIN_TOKEN,
      DAGS_LOCAL_PATH: import.meta.dir, DAGS_REPO_URL: "local-smoke", LLM_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-ant-smoke-placeholder",
      ...settings,
    },
    stdin: "ignore", stdout: Bun.file(log), stderr: Bun.file(log),
  });
  const base = `http://127.0.0.1:${port}`;
  const stop = async (signal: "SIGTERM" | "SIGKILL" = "SIGTERM"): Promise<void> => {
    host.kill(signal);
    await host.exited;
  };
  try {
    await until(`the host on ${port} (log: ${log})`, 30, async () => {
      if (host.exitCode !== null) throw new Error(`the host on ${port} exited with ${host.exitCode}; see ${log}`);
      // unread-failure: not listening yet is what is being waited for
      return (await fetch(`${base}/health`).catch(() => undefined))?.ok || undefined;
    });
  } catch (e) {
    await stop("SIGKILL");
    throw e;
  }
  const call = async (path: string, body?: unknown): Promise<Run> => {
    const response = await request(base, ADMIN_TOKEN, path, body);
    const text = await response.text();
    const run = RunSchema.safeParse(JSON.parse(text));
    if (!response.ok || !run.success) throw new Error(`${path} answered ${response.status}: ${text}`);
    return run.data.data;
  };
  return {
    log,
    base,
    startRun: () => call("/dags/approval-demo/run", { orderId: `order-${port}`, amount: 42 }),
    /** A run whose review closes after three seconds. */
    startHurriedRun: () => call("/dags/hurried-demo/run", { offer: `offer-${port}` }),
    run: (id: string) => call(`/runs/${id}`),
    stop,
  };
};
export type Host = Awaited<ReturnType<typeof startHost>>;

export const settled = (host: Host, id: string, seconds: number): Promise<Run> =>
  until(`run ${id} to end`, seconds, async () => {
    const run = await host.run(id);
    return run.status === "completed" || run.status === "failed" ? run : undefined;
  });

/** Runs `verify` on an empty database, which it empties again. */
export const onEmptyRedis = async (verify: () => Promise<void>): Promise<void> => {
  const redis = new Bun.RedisClient(REDIS_URL);
  if ((await redis.randomkey()) !== null) throw new Error("REDIS_URL must name an empty database: this check empties it when it ends");
  try {
    await verify();
  } finally {
    await redis.send("FLUSHDB", []);
    redis.close();
  }
};

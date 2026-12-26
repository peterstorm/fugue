/**
 * The two host binaries as real processes over a real Redis (REDIS_URL): each
 * boots, answers its health check, and on SIGTERM drains and exits 0. A binary
 * that booted its host without owning the process would die of the signal
 * instead, and one that handed the step another port would never exit.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const redisUrl = process.env.REDIS_URL;
const BOOT_TIMEOUT_MS = 30_000;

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

/** Every line both streams print until they close, and the wait for one of them. */
const linesOf = (child: Bun.Subprocess<"ignore", "pipe", "pipe">) => {
  const lines: string[] = [];
  let wake = Promise.withResolvers<void>();
  const drain = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of stream) {
      const parts = (rest + decoder.decode(chunk, { stream: true })).split("\n");
      rest = parts.pop() ?? "";
      lines.push(...parts);
      wake.resolve();
      wake = Promise.withResolvers();
    }
  };
  const closed = Promise.all([drain(child.stdout), drain(child.stderr)]);
  const seen = async (text: string): Promise<void> => {
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    while (!lines.some((line) => line.includes(text))) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`never printed "${text}":\n${lines.join("\n")}`);
      await Promise.race([wake.promise, child.exited, Bun.sleep(500)]);
    }
  };
  return { lines, closed, seen };
};

/** Only what the binary needs, so no setting of the machine running the test reaches it. */
const baseEnv = (dags: string): Record<string, string> => ({
  PATH: process.env.PATH ?? "",
  HOME: dags,
  REDIS_URL: redisUrl ?? "",
  ADMIN_TOKEN: "entrypoint-process-test-admin-token",
  LLM_PROVIDER: "anthropic",
  ANTHROPIC_API_KEY: "sk-ant-placeholder",
  DAGS_REPO_URL: "local-test",
  DAGS_LOCAL_PATH: dags,
});

type Started = { readonly env: Record<string, string>; readonly health: () => Promise<Response> };

const mainOnAPort = (): Started => {
  const port = freePort();
  return { env: { ...baseEnv(scratch()), PORT: String(port) }, health: () => fetch(`http://127.0.0.1:${port}/health`) };
};

const workerOnASocket = (): Started => {
  const dir = scratch();
  const secrets = join(dir, "secrets.env");
  writeFileSync(secrets, "ANTHROPIC_API_KEY=sk-ant-placeholder\n", { mode: 0o600 });
  return {
    env: { ...baseEnv(dir), TENANT_ID: "entrytest", FUGUE_SECRETS_REF: secrets, WORKER_UDS_DIR: dir },
    health: () => fetch("http://worker/health", { unix: join(dir, "entrytest.sock") }),
  };
};

describe.skipIf(redisUrl === undefined)("the host binaries as processes", () => {
  it.each([
    ["main.ts", mainOnAPort],
    ["worker-main.ts", workerOnASocket],
  ])("%s boots, answers /health, and drains and exits 0 on SIGTERM", async (entrypoint, start) => {
    const { env, health } = start();
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "..", "..", entrypoint)], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    cleanups.push(async () => { child.kill("SIGKILL"); await child.exited; });
    const { lines, closed, seen } = linesOf(child);

    // Printed after the signal handlers are registered.
    await seen(" is running");
    expect(await (await health()).json()).toMatchObject({ status: "ok", failedAuditWrites: 0 });

    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
    await closed;
    const said = lines.join("\n");
    expect(said).toContain("Received SIGTERM — beginning graceful shutdown");
    expect(said).toContain("Host stopped");
    expect(said).toContain("Graceful shutdown complete");
  }, 60_000);
});

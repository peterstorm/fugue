/**
 * createHost UDS-bind path (T6, FR-007) — the PRIMARY per-tenant isolation
 * boundary and, layered on top, the worker-side `X-Fugue-Tenant` verification
 * (defense-in-depth, C9).
 *
 * Covered here:
 *   1. `bind: { unix }` actually binds a Unix-domain socket, and the socket file
 *      is chmod'd 0600 (fs.statSync mode & 0o777 === 0o600) — the per-tenant
 *      isolation boundary FR-007 depends on.
 *   2. A real request over that UDS round-trips to a worker bound (via `tenant`)
 *      to a specific TenantId.
 *   3. Worker-side header verification is FAIL-CLOSED when
 *      `FUGUE_SUPERVISOR_HMAC_KEY` is set + UDS mode: a request with NO header is
 *      401, a forged/mismatched header is 403, and a correctly supervisor-signed
 *      header for THIS tenant is served (200 from the unauthenticated /health
 *      route, which proves the request reached `app.fetch`).
 *   4. When the key is UNSET, verification is skipped and the same /health
 *      request is served (legacy single-tenant/TCP posture preserved, FR-035).
 *   5. A bind failure (binding the SAME socket path twice) is a fail-closed boot
 *      ABORT (`internal-invariant-violated`), never a half-booted host.
 *   6. The socket file of a killed process does not stop the next boot (ADR-0066).
 *   7. The team-token store's digest posture is logged at boot (ADR-0113): an
 *      unkeyed store is a warning on a worker (a UDS bind, whose Redis the
 *      supervisor shares) and information on a single-tenant TCP host.
 *
 * No real Redis/git/filesystem-of-DAGs: ports are faked. The socket lives under
 * the OS temp dir and is cleaned up after each test.
 */

import { describe, test, expect, afterEach, mock } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import type { HostInstance } from "../host.js";
import { createHost, stopBoundServerAfterBindFailure } from "../host.js";
import { deriveWorkerHmacKey, signTenantHeader, TENANT_HEADER_NAME } from "../domain/tenant-header.js";
import { TEST_TOKEN_STORE_KEYS } from "./fixtures/team-token.js";
import {
  makeConfig,
  makeConfigOnEphemeralPort,
  fakeGit,
  fakeLoader,
  fakeRedis,
  fakeInfra,
  testLogger,
  mkTenant,
  fetchOverUds,
} from "./fixtures/host-boot-fakes.js";
import { tid } from "./fixtures/tenant-id.js";
import { leaveDeadSocket } from "./fixtures/dead-socket.js";

const HMAC_KEY = "internal-platform-hmac-key-not-a-tenant-secret";
/** The supervisor derives this for the acme worker; the worker never sees HMAC_KEY (#229). */
const WORKER_KEY = deriveWorkerHmacKey(HMAC_KEY, tid("acme"));

// ── Tests ──────────────────────────────────────────────────────────────────

describe("stopBoundServerAfterBindFailure", () => {
  test("returns a total diagnostic when stop and the logger both throw", () => {
    const hostile = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(hostile, "message", { get: () => { throw new Error("message trap"); } });
    Object.defineProperty(hostile, "toString", { value: () => { throw new Error("string trap"); } });

    const diagnostic = stopBoundServerAfterBindFailure(
      { stop: () => { throw hostile; } },
      "unix socket /tmp/tenant.sock",
      { error: () => { throw new Error("logger trap"); } },
    );

    expect(diagnostic).toBeTypeOf("string");
    expect(diagnostic).not.toBe("");
  });

  test("returns no diagnostic when no listener was acquired", () => {
    expect(stopBoundServerAfterBindFailure(undefined, "port 8080", testLogger())).toBeUndefined();
  });
});

describe("createHost — UDS bind + chmod 0600 (FR-007)", () => {
  let host: HostInstance | null = null;
  let sock: string | null = null;

  afterEach(async () => {
    if (host) { await host.shutdown(); host = null; }
    if (sock && existsSync(sock)) rmSync(sock, { force: true });
    sock = null;
  });

  test("binds a UDS, chmods it 0600, and serves a real request over it", async () => {
    sock = join(tmpdir(), `fugue-bind-${crypto.randomUUID()}.sock`);
    const { port, redis } = fakeRedis();
    const result = await createHost({
      config: makeConfig(),
      git: fakeGit(),
      loader: fakeLoader(),
      redis: port,
      sharedInfra: fakeInfra(redis),
      logger: testLogger(),
      tenant: mkTenant("acme"),
      bind: { unix: sock },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    host = result.value;

    // PRIMARY isolation boundary: the socket exists and is 0600 (owner-only).
    expect(existsSync(sock)).toBe(true);
    expect(statSync(sock).mode & 0o777).toBe(0o600);

    // A real request round-trips over the socket (no HMAC key → no header check).
    const res = await fetchOverUds(sock, "/health");
    expect(res.status).toBe(200);

    // The handle reports no TCP port for a UDS server.
    expect(host.server?.port).toBe(0);
  });

  test("worker-side header verification is FAIL-CLOSED when the HMAC key is set", async () => {
    sock = join(tmpdir(), `fugue-bind-${crypto.randomUUID()}.sock`);
    const tenant = mkTenant("acme");
    const { port, redis } = fakeRedis();
    const logger = testLogger();
    const result = await createHost({
      config: makeConfig({ FUGUE_SUPERVISOR_HMAC_KEY: WORKER_KEY }),
      git: fakeGit(),
      loader: fakeLoader(),
      redis: port,
      sharedInfra: fakeInfra(redis),
      logger,
      tenant,
      bind: { unix: sock },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    host = result.value;

    // Posture is observable in the boot log.
    expect(logger.logs.some((l) => l.msg.includes("tenant-header verification ACTIVE"))).toBe(true);

    // Absent header → 401 (no usable principal proof), fail-closed BEFORE dispatch.
    const absent = await fetchOverUds(sock, "/health");
    expect(absent.status).toBe(401);

    // Malformed header → 401.
    const malformed = await fetchOverUds(sock, "/health", { [TENANT_HEADER_NAME]: "no-dot-here" });
    expect(malformed.status).toBe(401);

    // Valid signature but a DIFFERENT tenant → 403 (tenant-mismatch).
    const otherTenant = await fetchOverUds(sock, "/health", {
      [TENANT_HEADER_NAME]: signTenantHeader(deriveWorkerHmacKey(HMAC_KEY, tid("evil")), tid("evil")),
    });
    expect(otherTenant.status).toBe(403);

    // Right tenant, WRONG key (forged signature) → 403 (bad-signature).
    const forged = await fetchOverUds(sock, "/health", {
      [TENANT_HEADER_NAME]: signTenantHeader("wrong-key", tid("acme")),
    });
    expect(forged.status).toBe(403);

    // The master key the supervisor derived from does not verify: a worker never holds it (#229).
    const masterSigned = await fetchOverUds(sock, "/health", {
      [TENANT_HEADER_NAME]: signTenantHeader(HMAC_KEY, tid("acme")),
    });
    expect(masterSigned.status).toBe(403);

    // Correct supervisor-signed header for THIS tenant → reaches app.fetch (200).
    const good = await fetchOverUds(sock, "/health", {
      [TENANT_HEADER_NAME]: signTenantHeader(WORKER_KEY, tid("acme")),
    });
    expect(good.status).toBe(200);
  });

  test("verification is SKIPPED when the key is unset (legacy posture, FR-035)", async () => {
    sock = join(tmpdir(), `fugue-bind-${crypto.randomUUID()}.sock`);
    const { port, redis } = fakeRedis();
    const logger = testLogger();
    const result = await createHost({
      config: makeConfig(), // no FUGUE_SUPERVISOR_HMAC_KEY
      git: fakeGit(),
      loader: fakeLoader(),
      redis: port,
      sharedInfra: fakeInfra(redis),
      logger,
      tenant: mkTenant("acme"),
      bind: { unix: sock },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    host = result.value;

    expect(logger.logs.some((l) => l.msg.includes("tenant-header verification INACTIVE"))).toBe(true);
    // No FUGUE_TOKEN_STORE_KEYS on a worker: the unkeyed posture is a warning.
    expect(logger.logs.some((l) => l.level === "warn" && l.msg.includes("unkeyed SHA-256"))).toBe(true);

    // No header, no key → still served (socket isolation alone).
    const res = await fetchOverUds(sock, "/health");
    expect(res.status).toBe(200);
  });

  test("a bind failure is a fail-closed boot ABORT (internal-invariant-violated)", async () => {
    sock = join(tmpdir(), `fugue-bind-${crypto.randomUUID()}.sock`);
    const { port, redis } = fakeRedis();

    // First host claims the socket.
    const first = await createHost({
      config: makeConfig(),
      git: fakeGit(),
      loader: fakeLoader(),
      redis: port,
      sharedInfra: fakeInfra(redis),
      logger: testLogger(),
      tenant: mkTenant("acme"),
      bind: { unix: sock },
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    host = first.value;

    // The first host still answers, so its socket is not a dead one to remove.
    // Second host on the SAME path must fail to bind → boot abort, not a partial host.
    let onShutdownCalled = false;
    const second = await createHost({
      config: makeConfig(),
      git: fakeGit(),
      loader: fakeLoader(),
      redis: port,
      sharedInfra: fakeInfra(redis),
      logger: testLogger(),
      tenant: mkTenant("acme"),
      bind: { unix: sock },
      onShutdown: async () => { onShutdownCalled = true; },
    });
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.kind).toBe("internal-invariant-violated");
    }
    // The boot-abort cleanup path ran onShutdown (no leaked resources).
    expect(onShutdownCalled).toBe(true);
    expect((await fetchOverUds(sock, "/health")).status).toBe(200);
  });

  test("the socket file of a killed process does not stop the next boot (ADR-0066)", async () => {
    sock = join(tmpdir(), `fugue-bind-${crypto.randomUUID()}.sock`);
    await leaveDeadSocket(sock);
    const { port, redis } = fakeRedis();
    const logger = testLogger();
    const result = await createHost({
      config: makeConfig(),
      git: fakeGit(),
      loader: fakeLoader(),
      redis: port,
      sharedInfra: fakeInfra(redis),
      logger,
      tenant: mkTenant("acme"),
      bind: { unix: sock },
    });
    if (!result.ok) throw new Error(`boot failed: ${result.error.kind}`);
    host = result.value;

    expect((await fetchOverUds(sock, "/health")).status).toBe(200);
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    expect(logger.logs.some((l) => l.level === "warn" && l.msg.includes("Removed the socket file"))).toBe(true);
  });

  // Root passes every permission check, so neither refusal can be shown.
  test.skipIf(process.getuid?.() === 0).each([
    ["may not connect to", (socket: string, _dir: string) => chmodSync(socket, 0), 1],
    ["cannot remove", (_socket: string, dir: string) => chmodSync(dir, 0o500), 0],
  ] as const)("a dead socket the worker %s aborts boot", async (_why, forbid, unknownWarnings) => {
    const dir = mkdtempSync(join(tmpdir(), "fugue-bind-"));
    const socket = join(dir, "acme.sock");
    await leaveDeadSocket(socket);
    forbid(socket, dir);
    const { port, redis } = fakeRedis();
    const logger = testLogger();
    let cleanedUp = false;
    try {
      const result = await createHost({
        config: makeConfig(),
        git: fakeGit(),
        loader: fakeLoader(),
        redis: port,
        sharedInfra: fakeInfra(redis),
        logger,
        tenant: mkTenant("acme"),
        bind: { unix: socket },
        onShutdown: async () => { cleanedUp = true; },
      });
      if (result.ok) host = result.value;
      expect(result.ok ? "booted" : result.error.kind).toBe("internal-invariant-violated");
      expect(cleanedUp).toBe(true);
      expect(existsSync(socket)).toBe(true);
      expect(logger.logs.filter((l) => l.level === "warn" && l.msg.includes("Could not tell whether"))).toHaveLength(unknownWarnings);
    } finally {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a chmod failure AFTER a successful bind aborts boot AND leaves no listener (FR-007)", async () => {
    // REGRESSION: `Bun.serve` binds the UDS the instant it returns; if the
    // subsequent `chmodSync(unixPath, 0o600)` throws, the catch must `bunServer.stop()`
    // the already-bound server. The old catch only closed capabilities + onShutdown,
    // leaving a mis-permissioned socket LISTENING. The earlier bind-failure test
    // double-binds, which makes `Bun.serve` ITSELF throw BEFORE assignment — it does
    // NOT exercise this chmod-after-bind branch. This test forces chmod to fail.
    sock = join(tmpdir(), `fugue-bind-${crypto.randomUUID()}.sock`);

    // Mock ONLY chmodSync to throw; every other `node:fs` export stays real so the
    // module mock is harmless to the rest of the file. `await import("node:fs")` in
    // host.ts resolves through this mock; we restore it in `finally` so no leakage.
    const actualFs = (await import("node:fs")) as typeof import("node:fs");
    const realChmodSync = actualFs.chmodSync;
    mock.module("node:fs", () => ({
      ...actualFs,
      default: actualFs,
      chmodSync: () => {
        throw new Error("EPERM chmod test");
      },
    }));

    let onShutdownCalled = false;
    try {
      const { port, redis } = fakeRedis();
      const result = await createHost({
        config: makeConfig(),
        git: fakeGit(),
        loader: fakeLoader(),
        redis: port,
        sharedInfra: fakeInfra(redis),
        logger: testLogger(),
        tenant: mkTenant("acme"),
        bind: { unix: sock },
        onShutdown: async () => {
          onShutdownCalled = true;
        },
      });

      // (1) Boot is a fail-closed abort, not a half-booted host.
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("internal-invariant-violated");
      }
      // The boot-abort cleanup path ran onShutdown (mirrors the bind-failure test).
      expect(onShutdownCalled).toBe(true);
    } finally {
      // Restore the REAL `node:fs` before any other test runs (the harness's
      // top-level statSync/existsSync/rmSync bindings, and any later
      // `await import("node:fs")` in host.ts, must point at the real impl).
      // NOTE: in Bun 1.3.x mock.restore() does NOT clear a `mock.module`
      // override — you must re-mock with the real exports, and the throwing
      // `chmodSync` must be replaced EXPLICITLY with the captured real fn.
      mock.module("node:fs", () => ({ ...actualFs, default: actualFs, chmodSync: realChmodSync }));
    }

    // (2) NO server remains listening on the socket. The bug left the bound server
    // up; the fix's `bunServer.stop()` tears it down. Proven two ways:
    //   (a) a fresh request over the socket FAILS to connect (nothing is listening), and
    //   (b) a SECOND createHost on the SAME path now binds cleanly — only possible
    //       if the first boot released the socket.
    await expect(fetchOverUds(sock, "/health")).rejects.toThrow();

    const { port, redis } = fakeRedis();
    const second = await createHost({
      config: makeConfig(),
      git: fakeGit(),
      loader: fakeLoader(),
      redis: port,
      sharedInfra: fakeInfra(redis),
      logger: testLogger(),
      tenant: mkTenant("acme"),
      bind: { unix: sock },
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    host = second.value; // afterEach shuts it down + removes the socket.

    // With chmod restored, the second boot fully succeeded: socket is 0600 and serves.
    expect(existsSync(sock)).toBe(true);
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    const res = await fetchOverUds(sock, "/health");
    expect(res.status).toBe(200);
  });
});

describe("createHost — the token store's digest posture at boot (ADR-0113)", () => {
  let host: HostInstance | null = null;
  let sock: string | null = null;

  afterEach(async () => {
    if (host) { await host.shutdown(); host = null; }
    if (sock && existsSync(sock)) rmSync(sock, { force: true });
    sock = null;
  });

  const boot = async (config: ReturnType<typeof makeConfig>, bind?: { readonly unix: string }) => {
    const { port, redis } = fakeRedis();
    const logger = testLogger();
    const result = await createHost({
      config,
      git: fakeGit(),
      loader: fakeLoader(),
      redis: port,
      sharedInfra: fakeInfra(redis),
      logger,
      tenant: mkTenant("acme"),
      ...(bind === undefined ? {} : { bind }),
    });
    if (!result.ok) throw new Error(`boot failed: ${result.error.kind}`);
    host = result.value;
    return logger.logs.filter((l) => l.msg.startsWith("[token-store]"));
  };

  test("an unkeyed store on a single-tenant TCP host is information, never a warning", async () => {
    const lines = await boot(makeConfigOnEphemeralPort());
    expect(lines.find((l) => l.msg.includes("unkeyed SHA-256"))?.level).toBe("info");
    expect(lines.some((l) => l.level === "warn")).toBe(false);
  });

  test("a keyed worker logs its active kid and the census, with no warning", async () => {
    sock = join(tmpdir(), `fugue-bind-${crypto.randomUUID()}.sock`);
    const lines = await boot(makeConfig({ FUGUE_TOKEN_STORE_KEYS: TEST_TOKEN_STORE_KEYS }), { unix: sock });
    expect(lines.some((l) => l.level === "info" && l.msg.includes("HMAC-SHA256 under kid 'test-1'"))).toBe(true);
    expect(lines.some((l) => l.msg.includes("all 0 team-token records are under the active digest"))).toBe(true);
    expect(lines.some((l) => l.level === "warn")).toBe(false);
  });
});

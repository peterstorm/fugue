import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { z } from "zod";
import { createFetchNode, dagId, defineLinearDag, err, gitSha, ok } from "@fuguejs/framework";
import type { TokenStorePort, RedisPort } from "../ports.js";
import type { AuthIdentity } from "../domain/auth.js";
import { markTeam } from "../domain/auth.js";
import type { HostState } from "../domain/host-state.js";
import type { RegisteredDag } from "../domain/registry.js";
import { freeze } from "../domain/registry.js";
import { GENERIC_SERVER_FAULT_MESSAGE, redisUnavailable } from "../domain/host-error.js";
import { createBunGitAdapter, sanitizeGitText, sanitizeGitUrl } from "../adapters/git-sync.js";
import { createNamespacedCache } from "../adapters/node-context-factory.js";
import { createFetchHttpPost, type FetchLike as HttpPostFetch } from "../adapters/fetch-http-post.js";
import { createMsGraphTokenProvider, type TokenFetch } from "../adapters/ms-graph-token.js";
import { fetchWebhookHttp } from "../hitl/adapters/webhook-notifier.js";
import { handleAdminTenants, type AdminTenantsDeps } from "../http/handlers/admin/tenants.js";
import { createManifestHandler } from "../http/handlers/manifest.js";
import { collectLogs } from "../adapters/__tests__/fixtures/log-capture.js";
import { teamToken } from "./fixtures/team-token.js";
import { mkTenant } from "./fixtures/host-boot-fakes.js";
import { buildCacheKey } from "../domain/cache-keys.js";

describe("git-sync URL redaction", () => {
  it("strips credentials from URLs and free text", () => {
    expect(sanitizeGitUrl("https://alice:s3cret@git.example/org/repo.git")).toBe("https://git.example/org/repo.git");
    expect(sanitizeGitUrl("ssh://git@git.example/org/repo.git")).toBe("ssh://git.example/org/repo.git");
    expect(sanitizeGitUrl("git@github.com:org/repo.git")).toBe("git@github.com:org/repo.git");
    expect(sanitizeGitText("fatal: https://alice:s3cret@git.example/repo.git failed")).toBe("fatal: https://git.example/repo.git failed");
  });

  it("a failed clone carries no credentials in its error, even when git echoes the remote", async () => {
    const base = await mkdtemp(join(tmpdir(), "fugue-236-git-"));
    try {
      const result = await createBunGitAdapter(4_000).clone(
        "https://alice:supersecret@127.0.0.1:1/repo.git",
        join(base, "repo"),
      );
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.kind).toBe("git-clone-failed");
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain("supersecret");
      expect(serialized).not.toContain("alice");
      expect(serialized).toContain("127.0.0.1");
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

describe("corrupted cache entries do not leak payloads", () => {
  it("logs the raw length and a fixed parse error, never the raw value or parser text", async () => {
    const raw = 'not-json{"secret":"raw-secret-payload"}';
    const redis = { get: async () => ok(raw) } as unknown as RedisPort; // test double: createNamespacedCache's get path only calls get
    const { logger, logs } = collectLogs();
    const cache = createNamespacedCache(redis, mkTenant("eng"), dagId("d"), 60, logger);
    expect(await cache.get("bad")).toEqual({ hit: false });
    const line = logs.find((entry) => entry.msg.includes("corrupted"));
    expect(line?.level).toBe("warn");
    expect(line?.data).toMatchObject({
      key: buildCacheKey(mkTenant("eng"), dagId("d"), "bad"),
      rawLength: raw.length,
      parseError: "invalid JSON",
    });
    expect(JSON.stringify(logs)).not.toContain("raw-secret-payload");
  });
});

describe("5xx disclosure", () => {
  const logs = () => collectLogs();

  it("admin tenant handler redacts a server fault and logs the detail", async () => {
    const failingStore: TokenStorePort = {
      resolve: async () => err(redisUnavailable("token-resolve")),
      store: async () => ok(undefined),
      listTeams: async () => ok([]),
      revoke: async () => ok(undefined),
    };
    const { logger, logs: captured } = logs();
    const deps = {
      auth: { adminToken: "admin-secret", tokenStore: failingStore },
      audit: { record: async () => {} },
      logger,
      now: () => 1,
    } as unknown as AdminTenantsDeps; // test double: auth fails before registry, lifecycle or token store are read
    const request = new Request("http://supervisor/admin/tenants/acme", {
      method: "POST",
      headers: { Authorization: `Bearer ${teamToken("acme")}` },
    });
    const res = await handleAdminTenants(deps, request);
    expect(res).toBeDefined();
    if (res === undefined) return;
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, error: GENERIC_SERVER_FAULT_MESSAGE });
    const line = captured.find((entry) => entry.level === "error" && entry.msg.includes("[admin/tenants]"));
    expect(line).toBeDefined();
    expect(String(line?.data?.["detail"])).toContain("token-resolve");
  });

  it("manifest handler redacts a build server fault and logs the framework detail", async () => {
    const first = createFetchNode({
      id: "cycle-a",
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      fetch: async () => ok({}),
    });
    const second = createFetchNode({
      id: "cycle-b",
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      fetch: async () => ok({}),
    });
    const base = defineLinearDag({ id: "cyclic-dag", nodes: [first, second] });
    const cyclicDag = {
      ...base,
      edges: [...base.edges, { kind: "unconditional" as const, from: second.id, to: first.id }],
    };
    const registered: RegisteredDag = {
      id: dagId("cyclic-dag"),
      team: markTeam("eng"),
      route: "/dags/cyclic-dag/run",
      dag: cyclicDag,
      inputSchema: z.object({}),
      config: { timeout: 30_000, maxConcurrency: 10, cacheTtlMs: 60_000, checkpointTtlMs: 60_000 },
      meta: { description: "cycle", version: "1.0.0" },
      loadedAt: 1000,
      sha: gitSha("abc123"),
      status: { kind: "healthy" },
      prompts: new Map(),
      modulePath: "/tmp/dags/eng/cyclic-dag/dag.ts",
    };
    const sha = gitSha("abc123");
    const state: HostState = {
      phase: "ready",
      registry: freeze([registered], sha, 1000),
      lastSyncAt: 1000,
      lastSyncSha: sha,
    };
    const { logger, logs: captured } = logs();
    type HostEnv = { Variables: { hostState: HostState; authIdentity: AuthIdentity } };
    const app = new Hono<HostEnv>();
    app.use("*", async (c, next) => {
      c.set("hostState", state);
      c.set("authIdentity", { kind: "admin" });
      await next();
    });
    app.get("/dags/:id/manifest", createManifestHandler({
      logger,
      brokering: { kind: "unbrokered" },
      agentClientMap: {},
    }));
    const res = await app.request("/dags/cyclic-dag/manifest");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      ok: false,
      error: "manifest-build-failed",
      message: GENERIC_SERVER_FAULT_MESSAGE,
      dagId: "cyclic-dag",
    });
    const line = captured.find((entry) => entry.level === "error" && entry.msg.includes("[manifest] manifest build failed"));
    expect(line).toBeDefined();
    expect(String(line?.data?.["detail"])).toContain("cycle detected");
  });
});

describe("credential-bearing egress refuses redirects and bounds requests", () => {
  it("form-POST token transport sets redirect:error and a signal", async () => {
    const calls: Parameters<HttpPostFetch>[] = [];
    const transport = createFetchHttpPost(async (url, init) => {
      calls.push([url, init]);
      return { status: 200, text: async () => "{}" };
    });
    const res = await transport.post("https://auth.example/token", "a=b");
    expect(res.status).toBe(200);
    expect(calls[0]?.[1].redirect).toBe("error");
    expect(calls[0]?.[1].signal).toBeInstanceOf(AbortSignal);
  });

  it("Graph token provider sets redirect:error and a signal", async () => {
    const calls: Parameters<TokenFetch>[] = [];
    const getToken = createMsGraphTokenProvider({
      tenantId: "tenant",
      clientId: "client",
      clientSecret: "secret",
      fetchImpl: async (url, init) => {
        calls.push([url, init]);
        return { status: 200, json: async () => ({ access_token: "tok", expires_in: 3600 }) };
      },
    });
    expect(await getToken()).toBe("tok");
    expect(calls[0]?.[1].redirect).toBe("error");
    expect(calls[0]?.[1].signal).toBeInstanceOf(AbortSignal);
  });

  it("Teams webhook transport sets redirect:error and a signal", async () => {
    const original = globalThis.fetch;
    const seen: RequestInit[] = [];
    try {
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(init ?? {});
        return new Response(null, { status: 202 });
      }) as unknown as typeof fetch; // test double: capture the global fetch call
      const res = await fetchWebhookHttp().post("https://hooks.example/x", "{}");
      expect(res.status).toBe(202);
      expect(seen[0]?.redirect).toBe("error");
      expect(seen[0]?.signal).toBeInstanceOf(AbortSignal);
    } finally {
      globalThis.fetch = original;
    }
  });
});

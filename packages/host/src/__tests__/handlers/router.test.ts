import { describe, it, expect } from "bun:test";
import { gitSha } from "@fuguejs/framework";
import type { CapabilityHandle } from "@fuguejs/framework";
import { createRouter } from "../../http/router.js";
import type { RouterDeps } from "../../http/router.js";
import type { HostState } from "../../domain/host-state.js";
import { freeze } from "../../domain/registry.js";
import type { AdmissionRefusal } from "../../domain/run-authority-contract.js";
import { createInMemoryTokenStore } from "../../adapters/token-store.js";
import { canonicalTeam } from "../../domain/auth.js";
import type { TokenStorePort } from "../../ports.js";
import { UNBROKERED_AUTHORITY } from "../fixtures/run-authority-fakes.js";
import { routeOf } from "../fixtures/run-route-seams.js";

/** The recorded run-start seams one router is built over. */
type RouteSeams = ReturnType<typeof routeOf>;

const ADMIN_TOKEN = "admin-secret-token-long-enough";
const noopLogger = { info: () => {}, warn: () => {}, error: () => {} };
const SHA = gitSha("a".repeat(40));

const readyState = (): HostState => ({
  phase: "ready",
  registry: freeze([], SHA, Date.now()),
  lastSyncAt: Date.now(),
  lastSyncSha: SHA,
});

/**
 * The router over `route`'s run-start seams (fixtures/run-route-seams.ts, the
 * set run-dag-authority.test.ts crosses too): by default admission answers the
 * unbrokered plan for the routed DAG and the sync bracket is the real
 * lifecycle's, each recorded; no HITL engine is wired.
 */
const makeRouterDeps = (tokenStore: TokenStorePort, route: RouteSeams = routeOf({ hitl: false })): RouterDeps => ({
  ...route.deps,
  getHostState: readyState,
  failedAuditWrites: () => 0,
  adminToken: ADMIN_TOKEN,
  tokenStore,
  adminHandlerDeps: { tokenStore, clock: Date.now, generateRandomBytes: () => new Uint8Array(32) },
  capabilityHealthDeps: { getHandles: () => [] },
  logger: noopLogger,
  brokering: { kind: "unbrokered" },
  agentClientMap: {},
});

describe("createRouter — Bot Framework /teams/messages mount (ADR-0060)", () => {
  it("dispatches to the bot handler WITHOUT a fugue team token (own JWT auth)", async () => {
    const calls: { authHeader: string | undefined; activity: unknown }[] = [];
    const deps: RouterDeps = {
      ...makeRouterDeps(createInMemoryTokenStore()),
      teamsBot: async (input) => { calls.push(input); return { status: 200, body: { ok: true } }; },
    };
    const app = createRouter(deps);

    // No Authorization header at all — the team-token middleware would 401, but
    // this route is mounted before it and delegates auth to the bot handler.
    const res = await app.request("/teams/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "conversationUpdate" }),
    });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect((calls[0]!.activity as { type: string }).type).toBe("conversationUpdate");
  });

  it("is absent (404) when no bot handler is wired", async () => {
    const app = createRouter(makeRouterDeps(createInMemoryTokenStore()));
    const res = await app.request("/teams/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ADMIN_TOKEN}` },
      body: JSON.stringify({ type: "conversationUpdate" }),
    });
    // Falls through to the custom-route catch-all → no DAG at this route → 404.
    expect(res.status).toBe(404);
  });
});

describe("createRouter — /admin/* defense-in-depth guard", () => {
  it("serves /health unauthenticated (registered before the auth middleware)", async () => {
    const app = createRouter(makeRouterDeps(createInMemoryTokenStore()));
    const res = await app.request("/health");
    expect(res.status).toBe(200);
  });

  it("returns 403 at the router guard for a VALID team token hitting /admin/*", async () => {
    // A valid, resolvable team token — it authenticates fine, but the router-level
    // guard must still block it from /admin/* (independent of the handler's own check).
    const alphaToken = teamToken("team_alpha_rawtoken");
    const store = createInMemoryTokenStore();
    await store.store("team-alpha", alphaToken, {
      team: canonicalTeam("team-alpha"),
      label: "Alpha",
      createdAt: 0,
    });
    const app = createRouter(makeRouterDeps(store));

    const res = await app.request("/admin/teams", {
      headers: { Authorization: `Bearer ${alphaToken}` },
    });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("forbidden");
  });

  it("lets an admin token through the router guard", async () => {
    const app = createRouter(makeRouterDeps(createInMemoryTokenStore()));
    const res = await app.request("/admin/teams", {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(res.status).not.toBe(403);
  });

  it("returns 401 for an unauthenticated /admin request (auth runs before the guard)", async () => {
    const app = createRouter(makeRouterDeps(createInMemoryTokenStore()));
    const res = await app.request("/admin/teams");
    expect(res.status).toBe(401);
  });
});

// ── The auth middleware covers every path (GHSA-h7mg-cq63-vhpq) ─────────────
//
// The router attaches it with a wildcard. Before 4.13.16, Hono's wildcard did
// not match an encoded line terminator, so an unknown path with one skipped the
// middleware and got 404. A path that matched a route still ran it.
describe("createRouter — no path gets past the wildcard middleware", () => {
  const LINE_TERMINATORS = ["%0A", "%0D", "%E2%80%A8", "%E2%80%A9"];
  const PROTECTED: readonly (readonly [method: string, path: (segment: string) => string])[] = [
    ["GET", (s) => `/${s}`],
    ["POST", (s) => `/${s}`],
    ["GET", (s) => `/health/${s}`],
    ["GET", (s) => `/admin/${s}`],
    ["DELETE", (s) => `/admin/teams/${s}`],
    ["GET", (s) => `/dags/${s}/manifest`],
    ["POST", (s) => `/dags/${s}/run`],
    ["GET", (s) => `/runs/${s}`],
    ["GET", (s) => `/runs/${s}/review`],
    ["GET", () => "/reviews"],
    ["POST", (s) => `/runs/${s}/approve`],
    ["POST", (s) => `/runs/${s}/delegation`],
  ];
  const SEGMENTS = ["x", ...LINE_TERMINATORS.flatMap((end) => [end, `x${end}`, `${end}x`])];
  const rows = PROTECTED.flatMap(([method, path]) => SEGMENTS.map((segment) => [method, path(segment)] as const));

  it.each(rows)("%s %s without a token is refused, and not cached", async (method, path) => {
    const app = createRouter(makeRouterDeps(createInMemoryTokenStore()));
    const res = await app.request(path, { method });
    expect(res.status).toBe(401);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it.each(SEGMENTS)("GET /admin/%s with a team token is refused by the admin guard", async (segment) => {
    const token = teamToken("team_alpha_rawtoken");
    const store = createInMemoryTokenStore();
    await store.store("team-alpha", token, { team: canonicalTeam("team-alpha"), label: "Alpha", createdAt: 0 });
    const res = await createRouter(makeRouterDeps(store)).request(`/admin/${segment}`, { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(403);
  });
});

// ── Cache-Control: no-store on every answer (#59) ───────────────────────────
//
// Run results, status polls, manifests, listings and error bodies can carry
// user data or DAG output; no shared cache may keep any of them. Each row goes
// through a different answer path: a handler, the auth middleware's refusal,
// `app.onError` and Hono's `notFound`.
describe("createRouter — every answer carries Cache-Control: no-store (#59)", () => {
  const admin = { Authorization: `Bearer ${ADMIN_TOKEN}` };
  const throwingHealth: RouterDeps["capabilityHealthDeps"] = {
    getHandles: () => {
      throw new Error("capability handles unavailable");
    },
  };

  it.each([
    ["a 200 data response (GET /dags)", "/dags", admin, 200, undefined],
    ["a 4xx refusal (GET /dags without a token)", "/dags", {}, 401, undefined],
    ["a 5xx answered by app.onError (a handler that throws)", "/admin/capabilities/health", admin, 500, throwingHealth],
    ["a 404 answered by notFound (GET on no route)", "/no-such-route", admin, 404, undefined],
  ] as const)("%s", async (_label, path, headers, status, capabilityHealthDeps) => {
    const deps = makeRouterDeps(createInMemoryTokenStore());
    const app = createRouter(capabilityHealthDeps === undefined ? deps : { ...deps, capabilityHealthDeps });
    const res = await app.request(path, { headers });
    expect(res.status).toBe(status);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });
});

// ---------------------------------------------------------------------------
// Custom route overrides (DagRegistration.route / fugue.yaml route)
// ---------------------------------------------------------------------------

import { z } from "zod";
import { dagId } from "@fuguejs/framework";
import type { Registry, RegisteredDag } from "../../domain/registry.js";
import { teamToken } from "../fixtures/team-token.js";

const makeRoutedDag = (id: string, route: string): RegisteredDag => ({
  id: dagId(id),
  team: canonicalTeam("test-team"),
  route,
  dag: { id: dagId(id), nodes: [], edges: [] } as unknown as RegisteredDag["dag"],
  inputSchema: z.object({ query: z.string() }),
  config: { timeout: 5000, maxConcurrency: 10, cacheTtlMs: 0, checkpointTtlMs: 60_000 },
  meta: { description: "test", version: "1.0" },
  loadedAt: Date.now(),
  sha: SHA,
  status: { kind: "healthy" },
  prompts: new Map(),
  modulePath: `/tmp/dags/test-team/${id}/dag.ts`,
});

const stateWith = (registry: Registry): HostState => ({
  phase: "ready",
  registry,
  lastSyncAt: Date.now(),
  lastSyncSha: SHA,
});

describe("createRouter — custom route overrides", () => {
  const routedDeps = (registry: Registry): RouterDeps => ({
    ...makeRouterDeps(createInMemoryTokenStore()),
    getHostState: () => stateWith(registry),
  });

  it("serves a DAG at its registration route override", async () => {
    const registry = freeze([makeRoutedDag("lead-scoring", "/score-leads")], SHA, Date.now());
    const app = createRouter(routedDeps(registry));
    const res = await app.request("/score-leads", {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ query: "x" }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
  });

  it("still serves the same DAG at the default /dags/:id/run route", async () => {
    const registry = freeze([makeRoutedDag("lead-scoring", "/score-leads")], SHA, Date.now());
    const app = createRouter(routedDeps(registry));
    const res = await app.request("/dags/lead-scoring/run", {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ query: "x" }),
    });
    expect(res.status).toBe(200);
  });

  it("admits a run at its custom route like the default one: one admission for the routed DAG, the context and execution inside its bracket under the admitted authority", async () => {
    const registry = freeze([makeRoutedDag("lead-scoring", "/score-leads")], SHA, Date.now());
    const route = routeOf({ hitl: false });
    const app = createRouter({ ...makeRouterDeps(createInMemoryTokenStore(), route), getHostState: () => stateWith(registry) });
    const res = await app.request("/score-leads", {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ query: "x" }),
    });
    expect(res.status).toBe(200);
    const { observed } = route;
    expect(observed.admits.map(({ registered }) => registered.id)).toEqual([dagId("lead-scoring")]);
    expect(observed.brackets).toHaveLength(1);
    expect(observed.contexts).toHaveLength(1);
    expect(observed.executions.map((run) => run.authority)).toEqual([UNBROKERED_AUTHORITY]);
    expect<unknown>(observed.executions).toEqual([{ kind: "unbrokered", authority: UNBROKERED_AUTHORITY }]);
    expect(observed.order).toEqual(["admit", "bracket", "context", "execute"]);
  });

  it("answers an admission refusal at a custom route with run-authority-refused, before any bracket, context or execution", async () => {
    const registry = freeze([makeRoutedDag("lead-scoring", "/score-leads")], SHA, Date.now());
    const refusal: AdmissionRefusal = { kind: "agent-client-unmapped", dagId: dagId("lead-scoring") };
    const route = routeOf({ hitl: false, refuse: refusal });
    const app = createRouter({ ...makeRouterDeps(createInMemoryTokenStore(), route), getHostState: () => stateWith(registry) });
    const res = await app.request("/score-leads", {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ query: "x" }),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, error: "run-authority-refused", dagId: "lead-scoring", details: { refusal } });
    const { observed } = route;
    expect(observed.admits.map(({ registered }) => registered.id)).toEqual([dagId("lead-scoring")]);
    expect(observed.brackets).toEqual([]);
    expect(observed.contexts).toEqual([]);
    expect(observed.executions).toEqual([]);
  });

  it("404s an unregistered path with a typed error (no handler fall-through)", async () => {
    const registry = freeze([makeRoutedDag("lead-scoring", "/score-leads")], SHA, Date.now());
    const app = createRouter(routedDeps(registry));
    const res = await app.request("/not-a-route", {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ query: "x" }),
    });
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("not-found");
  });

  it("custom routes resolve against the CURRENT registry (hot-reload safe)", async () => {
    let registry = freeze([makeRoutedDag("lead-scoring", "/score-leads")], SHA, Date.now());
    const deps: RouterDeps = {
      ...makeRouterDeps(createInMemoryTokenStore()),
      getHostState: () => stateWith(registry),
    };
    const app = createRouter(deps);
    const hit = () => app.request("/score-leads", {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ query: "x" }),
    });
    expect((await hit()).status).toBe(200);
    // Simulate a sync that renames the route — the old path must 404 immediately.
    registry = freeze([makeRoutedDag("lead-scoring", "/score-leads-v2")], SHA, Date.now());
    expect((await hit()).status).toBe(404);
  });

  it("returns 503 for custom-route requests during boot (not 404)", async () => {
    const bootingState: HostState = { phase: "booting", startedAt: Date.now() };
    const deps: RouterDeps = {
      ...makeRouterDeps(createInMemoryTokenStore()),
      getHostState: () => bootingState,
    };
    const app = createRouter(deps);
    const res = await app.request("/score-leads", {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ query: "x" }),
    });
    // During boot, custom routes should signal "retry later" (503), not "no such route" (404)
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("host-unavailable");
  });
});


// ── Admin capability-health diagnostics ─────────────────────────────────────
//
// The report names every wired capability and echoes each failure reason, so the
// route must be admin-gated like the rest of /admin/*. It deliberately does NOT
// live on /health or /readiness: `healthCheck()` does real I/O per adapter, and
// a slow dependency on the liveness path would get the pod restarted.
describe("createRouter — GET /admin/capabilities/health", () => {
  const handleFor = (
    name: string,
    healthCheck?: () => Promise<{ ok: true; value: void } | { ok: false; error: string }>,
  ) =>
    ({ name, client: {}, ...(healthCheck ? { healthCheck } : {}) }) as unknown as CapabilityHandle;

  it("requires an admin token", async () => {
    const deps: RouterDeps = makeRouterDeps(createInMemoryTokenStore());
    const app = createRouter(deps);
    const res = await app.request("/admin/capabilities/health");
    expect(res.status).not.toBe(200);
  });

  it("aggregates each capability's health check under an admin token", async () => {
    const deps: RouterDeps = {
      ...makeRouterDeps(createInMemoryTokenStore()),
      capabilityHealthDeps: {
        getHandles: () => [
          handleFor("pg", async () => ({ ok: true, value: undefined })),
          handleFor("graph", async () => ({ ok: false, error: "token mint failed" })),
          handleFor("fs-no-check"),
        ],
      },
    };
    const app = createRouter(deps);
    const res = await app.request("/admin/capabilities/health", {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      overall: string;
      capabilities: { status: string; name: string; reason?: string }[];
    };
    // One unhealthy dependency degrades the overall verdict without failing the
    // request — the endpoint answering IS the successful outcome.
    expect(body.overall).toBe("degraded");
    expect(body.capabilities).toEqual([
      { status: "healthy", name: "pg" },
      { status: "unhealthy", name: "graph", reason: "token mint failed" },
      { status: "no-check", name: "fs-no-check" },
    ]);
  });

  it("reads handles at request time, not at wiring time", async () => {
    // The host assigns `sortedHandles` AFTER the router is built, so capturing by
    // value would freeze the diagnostic at "no capabilities" forever.
    let handles: readonly CapabilityHandle[] = [];
    const deps: RouterDeps = {
      ...makeRouterDeps(createInMemoryTokenStore()),
      capabilityHealthDeps: { getHandles: () => handles },
    };
    const app = createRouter(deps);
    handles = [handleFor("late-bound", async () => ({ ok: true, value: undefined }))];

    const res = await app.request("/admin/capabilities/health", {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    const body = (await res.json()) as { capabilities: { name: string }[] };
    expect(body.capabilities.map((c) => c.name)).toEqual(["late-bound"]);
  });
});

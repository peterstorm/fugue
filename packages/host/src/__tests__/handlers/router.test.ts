import { describe, it, expect } from "bun:test";
import { err, gitSha, ok } from "@fuguejs/framework";
import type { NodeContext, DagId, CapabilityHandle, FrameworkError, RunId, ScopedLlmMeter } from "@fuguejs/framework";
import { createRouter } from "../../http/router.js";
import type { RouterDeps } from "../../http/router.js";
import type { RunDagDeps } from "../../http/handlers/run-dag.js";
import { initConcurrency } from "../../domain/concurrency.js";
import { initCircuit } from "../../domain/circuit-breaker.js";
import type { CircuitState } from "../../domain/circuit-breaker.js";
import { epochMsOf } from "../../domain/duration.js";
import type { HostState } from "../../domain/host-state.js";
import { freeze } from "../../domain/registry.js";
import { unbrokeredAccessOf } from "../../domain/run-authority.js";
import type { AdmissionRefusal, AdmittedRun, AuthorizedRun, RunAuthority } from "../../domain/run-authority-contract.js";
import { createInMemoryTokenStore } from "../../adapters/token-store.js";
import { canonicalTeam, hashToken } from "../../domain/auth.js";
import type { TokenStorePort } from "../../ports.js";

const ADMIN_TOKEN = "admin-secret-token-long-enough";
const noopLogger = { info: () => {}, warn: () => {}, error: () => {} };
const SHA = gitSha("a".repeat(40));

const readyState = (): HostState => ({
  phase: "ready",
  registry: freeze([], SHA, Date.now()),
  lastSyncAt: Date.now(),
  lastSyncSha: SHA,
});

/** The decided unbrokered plan every admission answers: the authority the bracket establishes as itself. */
const UNBROKERED: Extract<RunAuthority, { readonly kind: "unbrokered" }> = {
  kind: "unbrokered",
  principal: { kind: "agent" },
  access: unbrokeredAccessOf([]),
};

// The context's minted-LLM meter: never called, since the fake executor mints nothing.
const UNMETERED: ScopedLlmMeter = () => err({ kind: "unmetered" } as unknown as FrameworkError);

/** What the run route did with a submission: each admission's DAG, each bracket's run, each context's authority, each execution's run. */
type RouteRecord = {
  readonly admitted: DagId[];
  readonly brackets: RunId[];
  readonly contexts: RunAuthority[];
  readonly executions: AuthorizedRun[];
};

/**
 * The route's run-start seams (run-dag-authority.test.ts's shape): admission
 * answers the unbrokered plan for the routed DAG, or `refusal`; the sync
 * bracket hands its body the plan as an unbrokered run; createContext and
 * executeDag record what the bracket handed them.
 */
const runStartDeps = (
  record: RouteRecord,
  refusal?: AdmissionRefusal,
): Pick<RunDagDeps, "admitRunAuthority" | "runAuthority" | "createContext" | "executeDag"> => ({
  admitRunAuthority: async (_identity, registered, _header, runId) => {
    record.admitted.push(registered.id);
    if (refusal !== undefined) return err(refusal);
    // Test-only: the AdmittedRun admitRunAuthority's planner would build for this DAG.
    return ok({ runId, dagId: registered.id, ownerTeam: registered.team, plan: UNBROKERED } as unknown as AdmittedRun);
  },
  runAuthority: {
    withEstablishedAuthority: async (admitted, window, body) => {
      record.brackets.push(admitted.runId);
      const run = { kind: "unbrokered", authority: admitted.plan } as unknown as AuthorizedRun;
      const { value } = await body(run, epochMsOf(Date.now() + window));
      return ok(value);
    },
  },
  createContext: async (_registered, runId, _signal, authority) => {
    record.contexts.push(authority);
    return { ctx: { runId } as unknown as NodeContext, authority, meterMintedLlm: UNMETERED };
  },
  executeDag: (async (_dag: unknown, _input: unknown, _ctx: NodeContext, run: AuthorizedRun) => {
    record.executions.push(run);
    return ok({});
  }) as RunDagDeps["executeDag"],
});

const newRouteRecord = (): RouteRecord => ({ admitted: [], brackets: [], contexts: [], executions: [] });

const makeRouterDeps = (tokenStore: TokenStorePort, record: RouteRecord = newRouteRecord(), refusal?: AdmissionRefusal): RouterDeps => {
  let concurrency = initConcurrency(50, 10);
  const circuits = new Map<DagId, CircuitState>();
  return {
    getHostState: readyState,
    ...runStartDeps(record, refusal),
    getConcurrency: () => concurrency,
    setConcurrency: (s) => { concurrency = s; },
    circuit: {
      get: (id) => circuits.get(id) ?? initCircuit(Date.now()),
      set: (id, s) => { circuits.set(id, s); },
    },
    circuitConfig: { threshold: 5, windowMs: 60_000 },
    clock: Date.now,
    adminToken: ADMIN_TOKEN,
    tokenStore,
    adminHandlerDeps: { tokenStore, clock: Date.now, generateRandomBytes: () => new Uint8Array(32) },
    capabilityHealthDeps: { getHandles: () => [] },
    logger: noopLogger,
    brokering: { kind: "unbrokered" },
    agentClientMap: {},
  };
};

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
    const teamToken = "fug_team_alpha_rawtoken";
    const store = createInMemoryTokenStore();
    await store.store("team-alpha", await hashToken(teamToken), {
      team: canonicalTeam("team-alpha"),
      label: "Alpha",
      createdAt: 0,
    });
    const app = createRouter(makeRouterDeps(store));

    const res = await app.request("/admin/teams", {
      headers: { Authorization: `Bearer ${teamToken}` },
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

// ---------------------------------------------------------------------------
// Custom route overrides (DagRegistration.route / fugue.yaml route)
// ---------------------------------------------------------------------------

import { z } from "zod";
import { dagId } from "@fuguejs/framework";
import type { Registry, RegisteredDag } from "../../domain/registry.js";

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
    const record = newRouteRecord();
    const app = createRouter({ ...makeRouterDeps(createInMemoryTokenStore(), record), getHostState: () => stateWith(registry) });
    const res = await app.request("/score-leads", {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ query: "x" }),
    });
    expect(res.status).toBe(200);
    expect(record.admitted).toEqual([dagId("lead-scoring")]);
    expect(record.brackets).toHaveLength(1);
    expect(record.contexts).toEqual([UNBROKERED]);
    expect(record.executions).toEqual([{ kind: "unbrokered", authority: UNBROKERED } as unknown as AuthorizedRun]);
  });

  it("answers an admission refusal at a custom route with run-authority-refused, before any bracket, context or execution", async () => {
    const registry = freeze([makeRoutedDag("lead-scoring", "/score-leads")], SHA, Date.now());
    const record = newRouteRecord();
    const refusal: AdmissionRefusal = { kind: "agent-client-unmapped", dagId: dagId("lead-scoring") };
    const app = createRouter({ ...makeRouterDeps(createInMemoryTokenStore(), record, refusal), getHostState: () => stateWith(registry) });
    const res = await app.request("/score-leads", {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ query: "x" }),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, error: "run-authority-refused", dagId: "lead-scoring", details: { refusal } });
    expect(record.admitted).toEqual([dagId("lead-scoring")]);
    expect(record.brackets).toEqual([]);
    expect(record.contexts).toEqual([]);
    expect(record.executions).toEqual([]);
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

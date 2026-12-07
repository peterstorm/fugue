/**
 * Hono router — wires routes, middleware, and handlers.
 *
 * The router is parameterized by shared state injected via Hono's
 * context variables. This keeps handlers testable without mocks.
 *
 * Route protection:
 * - /health, /readiness — unauthenticated (k8s probes)
 * - /admin/* — requires admin token (includes /admin/capabilities/health)
 * - /dags/* — requires any valid token (team or admin), authorization checked per-DAG
 *
 * Every answer, errors and 404s included, carries `Cache-Control: no-store`
 * (middleware/no-store.ts).
 */

import { Hono } from "hono";
import type { HostState } from "../domain/host-state.js";
import { createErrorHandler } from "./middleware/error-handler.js";
import { createAuthMiddleware } from "./middleware/auth.js";
import { noStoreMiddleware } from "./middleware/no-store.js";
import type { AuthMiddlewareDeps } from "./middleware/auth.js";
import { healthHandler, readinessHandler } from "./handlers/health.js";
import { listDagsHandler } from "./handlers/list-dags.js";
import { createManifestHandler } from "./handlers/manifest.js";
import { createRunDagHandler } from "./handlers/run-dag.js";
import type { RunDagDeps } from "./handlers/run-dag.js";
import { createGetRunHandler, createApproveRunHandler, createReauthorizeRunHandler } from "./handlers/runs.js";
import { createCreateTeamHandler, createListTeamsHandler, createRevokeTeamHandler } from "./handlers/admin/teams.js";
import type { AdminHandlerDeps } from "./handlers/admin/teams.js";
import { createCapabilityHealthHandler } from "./handlers/admin/capabilities.js";
import type { CapabilityHealthHandlerDeps } from "./handlers/admin/capabilities.js";
import type { LogPort } from "../ports.js";
import type { AgentClientMap } from "../domain/auth.js";
import type { BrokeringNow } from "../domain/run-authority-contract.js";
import { errorResponse, hostUnavailableResponse } from "./response.js";

import type { HostEnv } from "./env.js";

// ---------------------------------------------------------------------------
// Router factory
// ---------------------------------------------------------------------------

export interface RouterDeps extends RunDagDeps, AuthMiddlewareDeps {
  readonly getHostState: () => HostState;
  readonly logger: LogPort;
  /** The boot BrokeringNow the run-authority wiring built (IN-21): the manifest publishes each DAG's modes and delegated header from it. */
  readonly brokering: BrokeringNow;
  /** AGENT_CLIENT_MAP: the agent whose delegated audience the manifest publishes. */
  readonly agentClientMap: AgentClientMap;
  readonly adminHandlerDeps: AdminHandlerDeps;
  /**
   * Connected capability handles, for the admin capability-health diagnostic.
   * Read lazily: the host assigns them during boot, after this router is built.
   */
  readonly capabilityHealthDeps: CapabilityHealthHandlerDeps;
  /**
   * Inbound Bot Framework activity handler (ADR-0060). When wired, mounts
   * `POST /teams/messages` BEFORE the team-token auth middleware — Teams
   * authenticates with a Bot Framework JWT (verified inside the handler), not a
   * fugue team token. Undefined when the in-Teams transport isn't configured.
   */
  readonly teamsBot?: (input: { authHeader: string | undefined; activity: unknown }) => Promise<{ status: number; body?: unknown }>;
}

type Router = Hono<HostEnv>;

/**
 * Bot Framework inbound endpoint (ADR-0060).
 * Registered BEFORE the team-token auth middleware: Teams authenticates with
 * a Bot Framework JWT (verified inside the handler), not a fugue team token.
 */
const registerTeamsBotRoute = (app: Router, teamsBot: NonNullable<RouterDeps["teamsBot"]>): void => {
  app.post("/teams/messages", async (c) => {
    let activity: unknown;
    try {
      activity = await c.req.json();
    } catch {
      return errorResponse(c, 400, "body-parse-failed", "Bot activity is not valid JSON");
    }
    const result = await teamsBot({ authHeader: c.req.header("authorization"), activity });
    return result.body !== undefined ? c.json(result.body as object, result.status as 200) : c.body(null, result.status as 200);
  });
};

/** Admin route guard (defense-in-depth at router level) + admin routes. */
const registerAdminRoutes = (app: Router, deps: RouterDeps): void => {
  app.use("/admin/*", async (c, next) => {
    const identity = c.get("authIdentity");
    if (!identity || identity.kind !== "admin") {
      return errorResponse(c, 403, "forbidden", "Admin access required");
    }
    await next();
    // Admin identity verified; the downstream handler owns the response.
    return undefined;
  });

  const createTeam = createCreateTeamHandler(deps.adminHandlerDeps);
  const listTeams = createListTeamsHandler(deps.adminHandlerDeps);
  const revokeTeam = createRevokeTeamHandler(deps.adminHandlerDeps);

  // Operator-driven dependency diagnostics (admin-gated — the report names every
  // wired capability and echoes failure reasons; see the handler's module doc for
  // why this is deliberately NOT on /health or /readiness).
  app.get("/admin/capabilities/health", createCapabilityHealthHandler(deps.capabilityHealthDeps));

  app.post("/admin/teams", createTeam);
  app.get("/admin/teams", listTeams);
  app.delete("/admin/teams/:team", revokeTeam);
};

/** DAG routes (authenticated — authorization checked per-DAG) + HITL run routes. */
const registerDagRoutes = (app: Router, deps: RouterDeps): void => {
  app.get("/dags", listDagsHandler);

  // GET /dags/:id/manifest — registered before the param-less /run route so
  // both bind cleanly; auth + team-isolation is enforced inside the handler.
  const { logger, brokering, agentClientMap } = deps;
  app.get("/dags/:id/manifest", createManifestHandler({ logger, brokering, agentClientMap }));

  // POST /dags/:id/run
  const runDagHandler = createRunDagHandler(deps);
  app.post("/dags/:id/run", runDagHandler);

  // ── HITL run routes (ADR-0060) — async status + approval ─────────────────
  // Registered BEFORE the custom-route POST catch-all so the approval route
  // binds rather than being swallowed as a custom DAG route.
  app.get("/runs/:runId", createGetRunHandler(deps));
  app.post("/runs/:runId/approve", createApproveRunHandler(deps));
  // AD-13: the initiator's re-authorization of a run parked awaiting it.
  app.post("/runs/:runId/delegation", createReauthorizeRunHandler(deps));
};

/** Resolve the request path to the DAG id owning that custom route ("" when none). */
const routeOf = (c: { get: (k: "hostState") => HostState; req: { path: string } }): string => {
  const state = c.get("hostState");
  const registry = "registry" in state ? state.registry : undefined;
  if (!registry) return "";
  for (const dag of registry.dags.values()) {
    if (dag.route === c.req.path) return dag.id;
  }
  return "";
};

/**
 * Custom route overrides (DagRegistration.route / fugue.yaml route).
 * Registered as a POST fallback so hot-reloaded DAGs (whose routes change
 * between syncs) resolve against the CURRENT registry on every request —
 * static mounts would leak stale routes after a sync removes/renames a DAG.
 * The resolver maps the request path back to the owning DAG id and reuses
 * the same run handler (auth, team isolation, concurrency, circuit).
 */
const registerCustomRouteFallback = (app: Router, deps: RouterDeps): void => {
  const runDagByRouteHandler = createRunDagHandler(deps, (c) => routeOf(c));
  app.post("*", async (c) => {
    const state = c.get("hostState");
    const unavailable = hostUnavailableResponse(c, state);
    if (unavailable) return unavailable;
    if (routeOf(c) === "") {
      return errorResponse(c, 404, "not-found", `No DAG is registered at route '${c.req.path}'`);
    }
    return runDagByRouteHandler(c);
  });
};

/**
 * Creates the Hono app with all routes wired up.
 *
 * Dependencies are injected via closure — no global state.
 * The host lifecycle (startup) calls this once and passes
 * mutable references to state containers.
 */
export const createRouter = (deps: RouterDeps): Hono<HostEnv> => {
  const app = new Hono<HostEnv>();

  // ── Global error handler ─────────────────────────────────────────────────
  app.onError(createErrorHandler(deps.logger));

  // ── Cache-Control: no-store on every answer (#59) — FIRST, so it wraps the
  //    error handler's answer and the 404 too ────────────────────────────────
  app.use("*", noStoreMiddleware);

  // ── Inject shared state into context ─────────────────────────────────────
  app.use("*", async (c, next) => {
    c.set("hostState", deps.getHostState());
    await next();
  });

  // ── Health routes (no auth, no concurrency guard) ────────────────────────
  app.get("/health", healthHandler);
  app.get("/readiness", readinessHandler);

  // ── Bot Framework inbound endpoint (ADR-0060) — BEFORE the auth middleware ──
  if (deps.teamsBot) registerTeamsBotRoute(app, deps.teamsBot);

  // ── Auth middleware (applied to all routes below) ────────────────────────
  app.use("*", createAuthMiddleware(deps));

  registerAdminRoutes(app, deps);
  registerDagRoutes(app, deps);
  registerCustomRouteFallback(app, deps);

  return app;
};

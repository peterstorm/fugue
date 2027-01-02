/**
 * The Hono app: middleware, routes and handlers.
 *
 * Route protection:
 * - /health, /readiness — unauthenticated (k8s probes)
 * - /teams/messages — Bot Framework JWT, verified in the handler (ADR-0060)
 * - /review — the review page, a static document (ADR-0124)
 * - /admin/* — admin token
 * - /dags/*, /runs/*, /reviews — any valid token, authorization checked per DAG
 */

import { Hono } from "hono";
import type { HostState } from "../domain/host-state.js";
import { servingRegistry } from "../domain/host-state.js";
import type { Registry } from "../domain/registry.js";
import { createErrorHandler } from "./middleware/error-handler.js";
import { createAuthMiddleware } from "./middleware/auth.js";
import { noStoreMiddleware } from "./middleware/no-store.js";
import type { AuthMiddlewareDeps } from "./middleware/auth.js";
import { createHealthHandler, readinessHandler } from "./handlers/health.js";
import { listDagsHandler } from "./handlers/list-dags.js";
import { createManifestHandler } from "./handlers/manifest.js";
import { createRunDagHandler } from "./handlers/run-dag.js";
import type { RunDagDeps } from "./handlers/run-dag.js";
import { createGetRunHandler, createApproveRunHandler, createCancelRunHandler, createListReviewsHandler, createReadReviewHandler, createReauthorizeRunHandler } from "./handlers/runs.js";
import { createCreateTeamHandler, createListTeamsHandler, createRevokeTeamHandler } from "./handlers/admin/teams.js";
import type { AdminHandlerDeps } from "./handlers/admin/teams.js";
import { createCapabilityHealthHandler } from "./handlers/admin/capabilities.js";
import type { CapabilityHealthHandlerDeps } from "./handlers/admin/capabilities.js";
import type { LogPort } from "../ports.js";
import type { AgentClientMap } from "../domain/auth.js";
import type { BrokeringNow } from "../domain/run-authority-contract.js";
import { errorResponse, requireServingRegistry } from "./response.js";
import type { HostEnv } from "./env.js";
import { TEAMS_MESSAGES_PATH } from "../hitl/adapters/bot/ports.js";
import { REVIEW_PAGE_PATH, reviewPageResponse } from "./review-page.js";
import type { ServedReviewPage } from "./review-page.js";

export interface RouterDeps extends RunDagDeps, AuthMiddlewareDeps, ServedReviewPage {
  readonly getHostState: () => HostState;
  /** Audit writes the log refused (ADR-0129), shown on `/health`. */
  readonly failedAuditWrites: () => number;
  readonly logger: LogPort;
  /** IN-21: the manifest publishes each DAG's modes and delegated header from it. */
  readonly brokering: BrokeringNow;
  readonly agentClientMap: AgentClientMap;
  readonly adminHandlerDeps: AdminHandlerDeps;
  /** Read lazily: the host assigns the handles during boot, after this router is built. */
  readonly capabilityHealthDeps: CapabilityHealthHandlerDeps;
  /** Inbound Bot Framework activity handler (ADR-0060); undefined when the in-Teams transport isn't configured. */
  readonly teamsBot?: ((input: { authHeader: string | undefined; activity: unknown }) => Promise<{ status: number; body?: unknown }>) | undefined;
}

type Router = Hono<HostEnv>;

/** Registered before the auth middleware: Teams authenticates with a Bot Framework JWT, verified inside the handler. */
const registerTeamsBotRoute = (app: Router, teamsBot: NonNullable<RouterDeps["teamsBot"]>): void => {
  app.post(TEAMS_MESSAGES_PATH, async (c) => {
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

/** The admin guard is defense in depth at router level. */
const registerAdminRoutes = (app: Router, deps: RouterDeps): void => {
  app.use("/admin/*", async (c, next) => {
    const identity = c.get("authIdentity");
    if (!identity || identity.kind !== "admin") {
      return errorResponse(c, 403, "forbidden", "Admin access required");
    }
    await next();
    return undefined;
  });

  // Admin-gated: the report names every wired capability and echoes failure reasons.
  app.get("/admin/capabilities/health", createCapabilityHealthHandler(deps.capabilityHealthDeps));

  app.post("/admin/teams", createCreateTeamHandler(deps.adminHandlerDeps));
  app.get("/admin/teams", createListTeamsHandler(deps.adminHandlerDeps));
  app.delete("/admin/teams/:team", createRevokeTeamHandler(deps.adminHandlerDeps));
};

const registerDagRoutes = (app: Router, deps: RouterDeps): void => {
  app.get("/dags", listDagsHandler);

  const { logger, brokering, agentClientMap } = deps;
  app.get("/dags/:id/manifest", createManifestHandler({ logger, brokering, agentClientMap }));
  app.post("/dags/:id/run", createRunDagHandler(deps));

  // HITL run routes (ADR-0060), registered before the custom-route POST catch-all.
  app.get("/reviews", createListReviewsHandler(deps));
  app.get("/runs/:runId", createGetRunHandler(deps));
  app.get("/runs/:runId/review", createReadReviewHandler(deps));
  app.post("/runs/:runId/approve", createApproveRunHandler(deps));
  app.post("/runs/:runId/cancel", createCancelRunHandler(deps));
  // AD-13: the initiator's re-authorization of a run parked awaiting it.
  app.post("/runs/:runId/delegation", createReauthorizeRunHandler(deps));
};

/** Pure: the DAG id in `registry` owning custom route `path` ("" when none). */
const dagIdOwningRoute = (registry: Registry, path: string): string => {
  for (const dag of registry.dags.values()) {
    if (dag.route === path) return dag.id;
  }
  return "";
};

/**
 * The handler's raw-id resolver, which runs before its own serving check:
 * the DAG id owning the request path's custom route ("" when none, or when no
 * registry is serving).
 */
const routeOf = (c: { get: (k: "hostState") => HostState; req: { path: string } }): string => {
  const registry = servingRegistry(c.get("hostState"));
  return registry ? dagIdOwningRoute(registry, c.req.path) : "";
};

/**
 * Custom DAG routes, as a POST fallback so hot-reloaded DAGs resolve against
 * the current registry on every request: static mounts would leak stale routes
 * after a sync removes or renames a DAG.
 */
const registerCustomRouteFallback = (app: Router, deps: RouterDeps): void => {
  const runDagByRouteHandler = createRunDagHandler(deps, routeOf);
  app.post("*", async (c) => {
    const serving = requireServingRegistry(c, c.get("hostState"));
    if (!serving.ok) return serving.response;
    if (dagIdOwningRoute(serving.value, c.req.path) === "") {
      return errorResponse(c, 404, "not-found", `No DAG is registered at route '${c.req.path}'`);
    }
    return runDagByRouteHandler(c);
  });
};

export const createRouter = (deps: RouterDeps): Hono<HostEnv> => {
  const app = new Hono<HostEnv>();

  app.onError(createErrorHandler(deps.logger));
  // First, so it wraps the error handler's answer and the 404 too.
  app.use("*", noStoreMiddleware);
  app.use("*", async (c, next) => {
    c.set("hostState", deps.getHostState());
    await next();
  });

  app.get("/health", createHealthHandler(deps.failedAuditWrites));
  app.get("/readiness", readinessHandler);

  if (deps.teamsBot) registerTeamsBotRoute(app, deps.teamsBot);
  const { reviewPage } = deps;
  if (reviewPage) app.get(REVIEW_PAGE_PATH, () => reviewPageResponse(reviewPage));

  // Every route registered below is authenticated.
  app.use("*", createAuthMiddleware(deps));

  registerAdminRoutes(app, deps);
  registerDagRoutes(app, deps);
  registerCustomRouteFallback(app, deps);

  return app;
};

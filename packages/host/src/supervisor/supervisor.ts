/**
 * Supervisor core: the single inbound HTTP listener for the multi-tenant host
 * (multi-tenant spec FR-001). Per request it authenticates, resolves the tenant,
 * admits a new run, routes (pure) and reverse-proxies over the owning worker's
 * socket with a signed `X-Fugue-Tenant` header. It executes no DAGs and holds no
 * tenant secrets (multi-tenant spec FR-005): the registry carries only a
 * `SecretsRef`, which the worker alone dereferences (AD-6).
 *
 * Fail-closed: unknown identity → 401; unresolved tenant → non-leaking 404; a
 * degraded registry refuses new runs (404, FR-022) while in-flight/status keep
 * working (FR-023); a down worker is that tenant's 503. Every refusal names at
 * most the caller's own tenant (FR-040/041). A message from Teams is
 * authenticated by its bot instead of a team token (`teams-tenant.ts`, ADR-0132):
 * 401 for a bad token or an unregistered bot, 503 without the signing keys.
 * Lifecycle policy lives behind `WorkerLifecyclePort`; the supervisor only asks.
 */

import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostConfig } from "../domain/config.js";
import type { HostState } from "../domain/host-state.js";
import { booting, bootComplete, beginDrain, drainComplete, redisDied, redisRecovered, canServeRequests } from "../domain/host-state.js";
import { emptyRegistry } from "../domain/registry.js";
import { gitSha, safeErrorMessage } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import { discloseHostError, retryAfterSecondsFor, tenantUnknown, GENERIC_SERVER_FAULT_MESSAGE } from "../domain/host-error.js";
import { withNoStore } from "../http/middleware/no-store.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import type { AuthIdentity } from "../domain/auth.js";
import { authenticateIdentity } from "../http/authenticate-identity.js";
import type { AuthDeps } from "../http/authenticate-identity.js";
import type { Tenant, TenantRegistryView } from "../domain/tenant.js";
import { resolveTenant } from "../domain/tenant.js";
import type { RedisConnectivityPort, LogPort, RunTenantPort } from "../ports.js";
import { startRedisProbe } from "../lifecycle/redis-probe.js";
import type { RedisProbeHandle } from "../lifecycle/redis-probe.js";
import { isRunStartingRequest, routeRequest, runIdInPath, workerSocketForTenant } from "./routing.js";
import type { AdmissionDecision, WorkerPresence, RouteDecision } from "./routing.js";
import { proxyToWorker, makeBunUdsTransport, UDS_PROXY_OVERHEAD_MS } from "./uds-proxy.js";
import type { UdsTransport } from "./uds-proxy.js";
import { handleAdminTenants } from "../http/handlers/admin/tenants.js";
import type { AdminTenantsDeps } from "../http/handlers/admin/tenants.js";
import { tcpListenerOf } from "../domain/tcp-listener.js";
import { TEAMS_MESSAGES_PATH } from "../hitl/adapters/bot/ports.js";
import type { AuthenticateTeamsBot } from "./teams-tenant.js";
import { REVIEW_PAGE_PATH, reviewPageResponse } from "../http/review-page.js";
import type { ReviewPageDocument } from "../http/review-page.js";

import type { WorkerLifecyclePort, EnsuredWorker } from "./lifecycle/spawn-port.js";

/** Any ensure error becomes `unavailable` (503 for this tenant). */
export const presenceFromEnsure = (
  result: Result<EnsuredWorker, HostError>,
): WorkerPresence =>
  // unread-failure: the lifecycle logs why at the place it refused; the caller learns only that there is no worker
  result.ok ? { kind: "live", socketPath: result.value.udsPath } : { kind: "unavailable" };

/**
 * A successful admission acquires a per-tenant slot (multi-tenant spec FR-032),
 * released once the proxied run completes, so the ceiling bounds in-flight runs
 * rather than merely gating the first request.
 */
export interface AdmissionOutcome {
  readonly decision: AdmissionDecision;
  /**
   * A no-op for refusals; called exactly once per admitted request. Synchronous
   * so each read-modify-write of admission state is atomic on Bun's single thread.
   */
  readonly release: () => void;
}

/**
 * Bound to the registry's `resolveForNewRun` (fails closed while Redis is
 * degraded, multi-tenant spec FR-022), not `lookup`, plus `admitTenant`.
 */
export interface AdmissionPort {
  readonly admit: (tenant: Tenant) => AdmissionOutcome;
}

// Re-exported for the composition root and tests; defined in `http/authenticate-identity.ts`.
export { authenticateIdentity };
export type { AuthDeps };

/** There is deliberately no tenant-secret channel (multi-tenant spec FR-005). */
export interface SupervisorDeps {
  readonly config: Pick<
    HostConfig,
    | "PORT"
    | "BIND_ADDRESS"
    | "WORKER_UDS_DIR"
    | "FUGUE_SUPERVISOR_HMAC_KEY"
    | "REDIS_PROBE_INTERVAL_MS"
    | "DRAIN_TIMEOUT_MS"
    | "MAX_DAG_TIMEOUT_MS"
  >;
  readonly redis: RedisConnectivityPort;
  readonly auth: AuthDeps;
  readonly registryView: TenantRegistryView;
  readonly admission: AdmissionPort;
  readonly lifecycle: WorkerLifecyclePort;
  /** Admin tenant lifecycle API (multi-tenant spec FR-025), dispatched before tenant resolution. */
  readonly adminTenants?: AdminTenantsDeps;
  /** Finds the tenant of a message from Teams (ADR-0132). */
  readonly authenticateTeamsBot: AuthenticateTeamsBot;
  /** Finds the tenant whose run store owns a `/runs/:runId…` request's run. */
  readonly runTenant?: RunTenantPort;
  /** The review page document served before authentication, when configured (ADR-0124). */
  readonly reviewPage?: ReviewPageDocument;
  readonly transport?: UdsTransport;
  /**
   * Fired on every probe tick (multi-tenant spec FR-022) to drive
   * `registry.markRedisDegraded`. The data path is read-only, so without it the
   * flag would flip only on a registry write and new runs would be admitted on
   * stale config. In-flight/status and `canServeRequests` are unaffected
   * (multi-tenant spec FR-023).
   */
  readonly onRedisProbeEdge?: (dead: boolean) => void;
  /** Audit writes the log refused (ADR-0129), shown on `/health`. */
  readonly failedAuditWrites?: () => number;
  readonly logger: LogPort;
  /** Stamps the supervisor's own state transitions. Defaults to `Date.now`. */
  readonly clock?: () => number;
  readonly onShutdown?: () => Promise<void>;
}

interface SupervisorInstance {
  readonly getState: () => HostState;
  readonly handle: (request: Request) => Promise<Response>;
  /** Every caller shares one shutdown: the thin-init signals the supervisor twice. */
  readonly shutdown: () => Promise<void>;
  readonly server: SupervisorServer | null;
}

interface SupervisorServer {
  readonly port: number;
  /** Stops accepting connections; resolves once every open request has been answered. */
  readonly stop: () => Promise<void>;
  /** Cuts the connections that `stop` is still waiting for. */
  readonly closeConnections: () => Promise<void>;
  readonly openRequests: () => number;
}

/**
 * The greppable seam for FR-005 (ADR-0064): a no-op, since the guarantee is the
 * shape of `SupervisorDeps`. A dep widening that smuggled a secret channel would
 * be a reviewable edit here.
 */
export const assertNoTenantSecrets = (_deps: SupervisorDeps): void => {};

/**
 * The body is `discloseHostError`'s (#59): a refusal keeps its non-leaking line; a
 * server fault answers the generic message with its detail logged.
 */
const errorToResponse = (logger: LogPort, error: HostError): Response => {
  const disclosure = discloseHostError(error);
  const headers = new Headers({ "Content-Type": "application/json" });
  const retryAfter = retryAfterSecondsFor(error);
  if (retryAfter !== undefined) headers.set("Retry-After", String(retryAfter));
  if (error.kind === "unauthorized") headers.set("WWW-Authenticate", "Bearer");
  if (disclosure.kind === "server-fault") {
    logWithoutThrowing(logger, "error", "[supervisor] request refused with a server fault", { kind: error.kind, detail: disclosure.detail });
  }
  return new Response(JSON.stringify({ error: disclosure.message }), { status: disclosure.status, headers });
};

const JSON_HEADERS = { "Content-Type": "application/json" } as const;

/**
 * Always 200 while the listener is up: `degraded` alerts through the body without
 * a restart storm. Mirrors the worker's `/health`, including the count of refused
 * audit writes (ADR-0129).
 */
export const buildLivenessResponse = (state: HostState, failedAuditWrites = 0): Response =>
  new Response(
    JSON.stringify({
      status: state.phase === "degraded" || failedAuditWrites > 0 ? "degraded" : "ok",
      failedAuditWrites,
    }),
    { status: 200, headers: JSON_HEADERS },
  );

/** 200 iff `canServeRequests`, else 503 so an unready pod stays out of the load balancer. */
export const buildReadinessResponse = (state: HostState): Response => {
  const ready = canServeRequests(state);
  return new Response(JSON.stringify({ ready, phase: state.phase }), {
    status: ready ? 200 : 503,
    headers: JSON_HEADERS,
  });
};

/**
 * SIGTERM/SIGINT handler that always terminates: a rejected `shutdown()` must not
 * leave the pod hanging until SIGKILL. Clean → exit 0; failed → logged, exit 1.
 */
export const createTerminationHandler = (deps: {
  readonly shutdown: () => Promise<void>;
  readonly logger: Pick<LogPort, "error">;
  readonly exit: (code: number) => void;
}): (() => Promise<void>) => async () => {
  try {
    await deps.shutdown();
    deps.exit(0);
  } catch (e) {
    deps.logger.error("[supervisor] shutdown failed during signal handling — forcing exit", {
      error: e instanceof Error ? e.message : String(e),
      // A shutdown failing inside a signal handler is hard to reproduce.
      stack: e instanceof Error ? e.stack : undefined,
    });
    deps.exit(1);
  }
};

interface SupervisorShell {
  state: HostState;
  redisProbe: RedisProbeHandle | null;
  server: SupervisorServer | null;
}

interface RequestContext {
  readonly deps: SupervisorDeps;
  readonly transport: UdsTransport;
  readonly shell: SupervisorShell;
}

/**
 * The supervisor executes no DAGs; the empty registry and fixed sha only satisfy
 * the reused `HostState` transitions.
 */
const bootSupervisorState = (clock: () => number): Result<HostState, HostError> => {
  const BOOT_SHA = gitSha("supervisor");
  const readyResult = bootComplete(booting(clock()), emptyRegistry(), BOOT_SHA, clock());
  if (!readyResult.ok) {
    return err({ kind: "internal-invariant-violated", message: "supervisor boot → ready transition failed", context: { from: readyResult.error.from, to: readyResult.error.to } });
  }
  return ok(readyResult.value);
};

/**
 * Only for an admitted request. A live presence must name the resolved tenant's
 * own socket (multi-tenant spec FR-004); a mismatch is refused.
 */
const resolveWorkerPresence = async (
  deps: SupervisorDeps,
  tenant: Tenant,
  admission: AdmissionDecision,
): Promise<WorkerPresence> => {
  const { logger } = deps;
  if (admission.kind !== "admitted") {
    // Never cold-spawn for a refused request: during a Redis outage every admit is
    // `unknown`, and spawning per request would amplify the fault.
    return { kind: "unavailable" };
  }
  let presence: WorkerPresence;
  try {
    presence = presenceFromEnsure(await deps.lifecycle.ensureWorker(tenant.id));
  } catch (e) {
    logger.warn("[supervisor] ensureWorker threw — worker unavailable", {
      tenant: tenant.id,
      error: e instanceof Error ? e.message : String(e),
    });
    return { kind: "unavailable" };
  }
  if (presence.kind === "live" && presence.socketPath !== workerSocketForTenant(deps.config.WORKER_UDS_DIR, tenant)) {
    logger.error("[supervisor] lifecycle returned a non-owning socket — refusing (multi-tenant spec FR-004)", {
      tenant: tenant.id,
    });
    return { kind: "unavailable" };
  }
  return presence;
};

const isTeamsMessage = (request: Request): boolean =>
  request.method === "POST" && new URL(request.url).pathname === TEAMS_MESSAGES_PATH;

/**
 * A non-run request is admitted without consuming a slot or consulting the
 * new-run gate; worker presence is still ensured below, so only a down worker
 * refuses it.
 */
const NON_RUN_ADMISSION: AdmissionOutcome = {
  decision: { kind: "admitted" },
  release: () => {},
};

/**
 * Admin routes the supervisor does not serve (team token minting and capability
 * health are per-tenant worker concerns) are explicitly refused after admin
 * auth, never mistaken for a tenant path and answered `tenant-unknown`.
 */
const handleUnsupportedAdminRoute = async (
  deps: SupervisorDeps,
  request: Request,
): Promise<Response | undefined> => {
  const pathname = new URL(request.url).pathname;
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  let message: string | undefined;
  if (normalized === "/admin/capabilities/health") {
    message = "Capability health is not served by the multi-tenant supervisor; capabilities are scoped to each tenant worker";
  } else if (normalized === "/admin/teams" || normalized.startsWith("/admin/teams/")) {
    message = "Team token administration is not served by the multi-tenant supervisor; manage team tokens through declarative bootstrap";
  }
  if (message === undefined) return undefined;

  const identityResult = await authenticateIdentity(deps.auth, request.headers.get("Authorization") ?? undefined);
  if (!identityResult.ok) return errorToResponse(deps.logger, identityResult.error);
  if (identityResult.value.kind !== "admin") {
    return new Response(JSON.stringify({ ok: false, error: "Admin access required" }), { status: 403, headers: JSON_HEADERS });
  }
  return new Response(JSON.stringify({ ok: false, error: message }), { status: 501, headers: JSON_HEADERS });
};

/** An identity mapping to no tenant is a non-leaking `tenant-unknown` (multi-tenant spec FR-002). */
const authenticateTenant = async (
  deps: SupervisorDeps,
  request: Request,
): Promise<Result<Tenant, HostError>> => {
  const authHeader = request.headers.get("Authorization") ?? undefined;
  if (isTeamsMessage(request)) return deps.authenticateTeamsBot(authHeader);
  const identityResult = await authenticateIdentity(deps.auth, authHeader);
  if (!identityResult.ok) return identityResult;
  const identity: AuthIdentity = identityResult.value;
  if (identity.kind !== "user") return resolveTenant(identity, deps.registryView);
  const runId = runIdInPath(new URL(request.url).pathname);
  if (runId === undefined || deps.runTenant === undefined) {
    return resolveTenant(identity, deps.registryView);
  }
  const owner = await deps.runTenant.tenantOfRun(runId);
  if (!owner.ok) return owner;
  if (owner.value === undefined) return err(tenantUnknown());
  return resolveTenant(identity, deps.registryView, owner.value);
};

/** The admission slot is released exactly once: on a refusal, or in `finally` after the proxy. */
const routeAndProxy = async (
  ctx: RequestContext,
  request: Request,
  tenant: Tenant,
  admission: AdmissionOutcome,
  presence: WorkerPresence,
): Promise<Response> => {
  const decision: RouteDecision = routeRequest(tenant, admission.decision, presence);
  if (decision.kind === "refuse") {
    // An admitted request refused for worker presence must not leak its slot.
    admission.release();
    return errorToResponse(ctx.deps.logger, decision.error);
  }
  try {
    const proxied = await proxyToWorker(
      { hmacKey: ctx.deps.config.FUGUE_SUPERVISOR_HMAC_KEY, transport: ctx.transport, logger: ctx.deps.logger },
      request,
      decision.tenant,
      decision.socketPath,
    );
    return proxied.ok ? proxied.value : errorToResponse(ctx.deps.logger, proxied.error);
  } finally {
    admission.release();
  }
};

/**
 * Unauthenticated probes, served before admin dispatch and auth; otherwise
 * `/health` would 401 and the container would read as permanently unhealthy.
 */
const probeResponseFor = (request: Request, state: HostState, failedAuditWrites: () => number): Response | undefined => {
  if (request.method !== "GET") return undefined;
  const pathname = new URL(request.url).pathname;
  if (pathname === "/health") return buildLivenessResponse(state, failedAuditWrites());
  if (pathname === "/readiness") return buildReadinessResponse(state);
  return undefined;
};

/** The review page is one static document for every tenant, served before auth (ADR-0124). */
const reviewPageResponseFor = (request: Request, page: ReviewPageDocument | undefined): Response | undefined =>
  page !== undefined && request.method === "GET" && new URL(request.url).pathname === REVIEW_PAGE_PATH
    ? reviewPageResponse(page)
    : undefined;

const handleRequest = async (ctx: RequestContext, request: Request): Promise<Response> => {
  const { deps, shell } = ctx;
  const probe = probeResponseFor(request, shell.state, deps.failedAuditWrites ?? (() => 0));
  if (probe !== undefined) return probe;
  const page = reviewPageResponseFor(request, deps.reviewPage);
  if (page !== undefined) return page;

  // An admin request is never resolved as a tenant or proxied; the handler does
  // its own authz and returns `undefined` for a non-admin route.
  if (deps.adminTenants) {
    const adminResponse = await handleAdminTenants(deps.adminTenants, request);
    if (adminResponse !== undefined) return adminResponse;
  }
  const unsupportedAdmin = await handleUnsupportedAdminRoute(deps, request);
  if (unsupportedAdmin !== undefined) return unsupportedAdmin;

  const tenantResult = await authenticateTenant(deps, request);
  if (!tenantResult.ok) return errorToResponse(deps.logger, tenantResult.error);
  const tenant: Tenant = tenantResult.value;

  // `canServeRequests` is deliberately not consulted: it stays true while degraded
  // so in-flight work is unaffected; only new-run admission fails closed
  // (multi-tenant spec FR-022/FR-023). Reads, approvals and Teams callbacks never
  // take a run slot or consult the degraded registry gate.
  const admission: AdmissionOutcome = isRunStartingRequest(request)
    ? deps.admission.admit(tenant)
    : NON_RUN_ADMISSION;

  const presence = await resolveWorkerPresence(deps, tenant, admission.decision);

  return routeAndProxy(ctx, request, tenant, admission, presence);
};

/**
 * Every response, proxied ones included, is `Cache-Control: no-store` (#59). A
 * throw is logged and answered as a generic 500, never Bun's default error page.
 */
const answerRequest = async (ctx: RequestContext, request: Request): Promise<Response> =>
  withNoStore(await handleRequest(ctx, request).catch((e: unknown) => unhandledErrorResponse(ctx.deps.logger, e)));

const unhandledErrorResponse = (logger: LogPort, e: unknown): Response => {
  logWithoutThrowing(logger, "error", "[supervisor] unhandled error answering a request", { error: safeErrorMessage(e) });
  return new Response(JSON.stringify({ error: GENERIC_SERVER_FAULT_MESSAGE }), { status: 500, headers: JSON_HEADERS });
};

const bindSupervisorServer = async (
  deps: SupervisorDeps,
  fetch: (request: Request) => Promise<Response>,
): Promise<Result<SupervisorServer, HostError>> => {
  const { config, logger } = deps;
  const listener = tcpListenerOf(config);
  let bunServer;
  try {
    bunServer = Bun.serve({
      fetch,
      ...listener.options,
      maxRequestBodySize: 10 * 1024 * 1024,
    });
  } catch (e) {
    if (deps.onShutdown) {
      await deps.onShutdown().catch((cleanupErr) => {
        logger.error("[supervisor] cleanup after port-bind failure failed", {
          error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
        });
      });
    }
    return err({
      kind: "internal-invariant-violated",
      message: `supervisor failed to bind HTTP server on ${listener.describe()}: ${e instanceof Error ? e.message : String(e)}`,
      context: { port: config.PORT },
    });
  }
  logger.info(`[supervisor] HTTP listener on ${listener.describe(bunServer.port)}`);
  return ok({
    port: bunServer.port ?? config.PORT,
    stop: () => bunServer.stop(),
    closeConnections: () => bunServer.stop(true),
    openRequests: () => bunServer.pendingRequests,
  });
};

const startSupervisorRedisProbe = (
  deps: SupervisorDeps,
  shell: SupervisorShell,
  clock: () => number,
): RedisProbeHandle => {
  const { logger } = deps;
  return startRedisProbe(
    deps.redis,
    deps.config.REDIS_PROBE_INTERVAL_MS,
    {
      onDead: () => {
        // Close the new-run gate first, on every tick (multi-tenant spec FR-022).
        deps.onRedisProbeEdge?.(true);
        const r = redisDied(shell.state, clock());
        // unread-failure: the error only repeats the phase, which the branch below logs
        if (r.ok) {
          shell.state = r.value;
          logger.warn("[supervisor] Redis probe failed — degraded (redis-disconnected)");
        } else if (shell.state.phase !== "degraded") {
          logger.warn("[supervisor] redisDied transition unexpectedly rejected", { currentPhase: shell.state.phase });
        }
      },
      onAlive: () => {
        deps.onRedisProbeEdge?.(false);
        if (shell.state.phase === "degraded" && shell.state.reason === "redis-disconnected") {
          const r = redisRecovered(shell.state);
          // unread-failure: the condition above is the one it checks
          if (r.ok) {
            shell.state = r.value;
            logger.info("[supervisor] Redis recovered — ready");
          }
        }
      },
    },
    logger,
  );
};

/**
 * The workers finish their runs during the same `DRAIN_TIMEOUT_MS`, so a caller
 * waiting for one still gets its answer. Bounded, because a client that never
 * completes its request would otherwise hold the pod open.
 */
const answerOpenRequests = async (server: SupervisorServer, timeoutMs: number, logger: LogPort): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"deadline">((resolve) => { timer = setTimeout(() => resolve("deadline"), timeoutMs); });
  const answered = server.stop().then(() => "answered" as const);
  const outcome = await Promise.race([answered, deadline]).finally(() => clearTimeout(timer));
  if (outcome === "deadline") {
    logger.warn("[supervisor] drain timeout — closing connections that are still open", { openRequests: server.openRequests(), timeoutMs });
    await server.closeConnections();
  }
};

const shutdownSupervisor = async (
  deps: SupervisorDeps,
  shell: SupervisorShell,
  clock: () => number,
): Promise<void> => {
  const { logger } = deps;
  logger.info("[supervisor] shutdown initiated", { openRequests: shell.server?.openRequests() ?? 0 });
  deps.lifecycle.stopSpawning();
  if (shell.redisProbe) { shell.redisProbe.stop(); shell.redisProbe = null; }
  const drainResult = beginDrain(shell.state, 0, clock());
  // unread-failure: only a state that is draining or stopped refuses, and the shutdown runs once
  if (drainResult.ok) shell.state = drainResult.value;
  if (shell.server) {
    await answerOpenRequests(shell.server, deps.config.DRAIN_TIMEOUT_MS, logger);
    shell.server = null;
  }
  if (deps.onShutdown) {
    try { await deps.onShutdown(); }
    catch (e) { logger.error("[supervisor] infrastructure cleanup failed", { error: e instanceof Error ? e.message : String(e) }); }
  }
  const stoppedResult = drainComplete(shell.state);
  // unread-failure: the drain began above
  if (stoppedResult.ok) shell.state = stoppedResult.value;
  logger.info("[supervisor] stopped");
};

export const createSupervisor = async (
  deps: SupervisorDeps,
): Promise<Result<SupervisorInstance, HostError>> => {
  const { config } = deps;
  const clock = deps.clock ?? Date.now;
  assertNoTenantSecrets(deps);

  // Bounded (see uds-proxy.ts): an unbounded wait would leak the admission slot.
  const transport: UdsTransport =
    deps.transport ?? makeBunUdsTransport(config.MAX_DAG_TIMEOUT_MS + UDS_PROXY_OVERHEAD_MS);

  const booted = bootSupervisorState(clock);
  if (!booted.ok) return booted;
  const shell: SupervisorShell = { state: booted.value, redisProbe: null, server: null };
  const ctx: RequestContext = { deps, transport, shell };
  const handle = (request: Request): Promise<Response> => answerRequest(ctx, request);

  const bound = await bindSupervisorServer(deps, handle);
  if (!bound.ok) return bound;
  shell.server = bound.value;
  shell.redisProbe = startSupervisorRedisProbe(deps, shell, clock);

  let shutdown: Promise<void> | undefined;
  return ok({
    getState: () => shell.state,
    handle,
    shutdown: () => (shutdown ??= shutdownSupervisor(deps, shell, clock)),
    get server() { return shell.server; },
  });
};

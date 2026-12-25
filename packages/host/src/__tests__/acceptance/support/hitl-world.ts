/**
 * The HITL acceptance world: one assembly of the production HITL run path over
 * the identity fakes, shared by CT-3 (delegated-continuation,
 * run-reauthorization) and CT-5 (hitl-decision-record) so every HITL
 * acceptance file starts, suspends, approves, notifies and resumes through
 * exactly the same path.
 *
 * A request enters at proxyToWorker, crosses an in-process UDS transport into
 * a worker that applies host.ts's fail-closed tenant-header check, and is
 * served by an app mounting createAuthMiddleware, createRunDagHandler,
 * createGetRunHandler, createApproveRunHandler and (when asked)
 * createReauthorizeRunHandler, refusals serialized by errorResponse. One
 * composeRunAuthorityWiring feeds the route, the sync path
 * (createRunContextFactory, createDagExecutor, or an unreached guard for a
 * world that only runs HITL DAGs) and composeHitlRunService, as host.ts
 * composes them; the HITL queue worker runs service.processRun over an
 * in-process QueueBackend that can be held. Review cards and notices are
 * rendered by the production createBotFrameworkNotifier and
 * createWebhookNotifier, faked only at BotConnectorPort and WebhookHttp, and
 * Teams clicks enter through handleBotActivity.
 *
 * Only transports, Redis, the queue backend, the Bot Framework token verifier
 * and the clock are fakes. The Entra token endpoint is entra-token-endpoint's tagged
 * one (entraTokenAnswer), recorded and scriptable per testcase; the Graph
 * transport is identity-transports', answering a site read with a site and a
 * mail send with 202, and records the bearer each handle presented.
 *
 * The worker, its auth middleware and the forwarder are acceptance-world's
 * worker harness (workerHarness, realmJwtDeps, createForwarder), handed the
 * production imports below, so the HITL and run-start worlds share one request
 * path. The production factories are imported statically and used at their own
 * types: a drift between this world and production fails to compile.
 */

import { expect } from "bun:test";
import { runId as makeRunId } from "@fuguejs/framework";
import type { WorkerHandle } from "@fuguejs/framework";
import { composeRunAuthorityWiring } from "../../../adapters/run-authority-wiring.js";
import { composeHitlRunService, createDagExecutor, createRunContextFactory } from "../../../adapters/run-composition.js";
import { proxyToWorker } from "../../../supervisor/uds-proxy.js";
import { createAuthMiddleware } from "../../../http/middleware/auth.js";
import { createRunDagHandler } from "../../../http/handlers/run-dag.js";
import type { RunDagDeps } from "../../../http/handlers/run-dag.js";
import { createApproveRunHandler, createGetRunHandler, createReauthorizeRunHandler } from "../../../http/handlers/runs.js";
import { errorResponse } from "../../../http/response.js";
import { handleBotActivity } from "../../../hitl/adapters/bot/messages-handler.js";
import { parseApproverTeams } from "../../../hitl/identity.js";
import { createBotFrameworkNotifier } from "../../../hitl/adapters/bot/notifier.js";
import { createRedisConversationStore } from "../../../hitl/adapters/bot/conversation-store.js";
import { REVIEW_VERB } from "../../../hitl/adapters/bot/card.js";
import { createWebhookNotifier } from "../../../hitl/adapters/webhook-notifier.js";
import type { RunNotification } from "../../../hitl/types.js";
import type { HitlRunService } from "../../../hitl/service.js";
import { parseCapabilityCatalog } from "../../../domain/capability-catalog.js";
import { freeze } from "../../../domain/registry.js";
import type { HostState } from "../../../domain/host-state.js";
import { initConcurrency } from "../../../domain/concurrency.js";
import type { ConcurrencyState } from "../../../domain/concurrency.js";
import { parseHostConfig } from "../../../domain/config.js";
import type { HostConfig } from "../../../domain/config.js";
import { createRedisTokenStore, tokenStoreRedisOf } from "../../../adapters/token-store.js";
import { KEYED_TOKEN_POSTURE } from "../../fixtures/team-token.js";
import { epochMsOf } from "../../../domain/duration.js";
import type { HitlRedisPort, RedisPort, SharedInfra, LogPort } from "../../../ports.js";
import type { CapabilityCatalog, IdentityTransports } from "../../../domain/run-authority-contract.js";
import type { RunContinuityWiring } from "../../../domain/delegated-custody-contract.js";
import { createCapturingLogger, createCapturingTracer } from "./capturing-sinks.js";
import type { CapturingLogger, CapturingTracer } from "./capturing-sinks.js";
import { createFakeVerifyBotToken, createRecordingBotConnector, createRecordingWebhookHttp } from "./notifier-fakes.js";
import type { RecordingBotConnector, RecordingWebhookHttp } from "./notifier-fakes.js";
import { createIdentityTransports } from "./identity-transports.js";
import type { CapturedFormPost, IssuedTokens } from "./entra-token-endpoint.js";
import type { IdentityTransportFakes } from "./identity-transports.js";
import { createInMemoryRedis } from "./in-memory-redis.js";
import type { InMemoryRedis } from "./in-memory-redis.js";
import { createIssuedTokens } from "./entra-token-endpoint.js";
import { createSharedInfra } from "./shared-infra.js";
import { identityDeploymentEnv } from "./identity-deployment.js";
import type { IdentityDeployment } from "./identity-deployment.js";
import type { JwtClaims, JwtSigner } from "./jwt-signer.js";
import { createCredentialLedger } from "./credential-sentinel.js";
import type { CredentialLedger } from "./credential-sentinel.js";
import { unwrap } from "./parse.js";
import { circuitStore, createForwarder, DELEGATED_HEADER, ENTRA_TENANT, realmJwtDeps, signEntraUserToken, signRealmUserToken, TENANT_ID, workerHarness } from "./acceptance-world.js";
import type { AcceptanceSigners, EntraUserTokenKind, RealmUserTokenKind } from "./acceptance-world.js";
import type { Responder, DisarmPark, GraphCall } from "./park-causes.js";
import { createHeldQueue, fanOutNotifier, syncPathUnreached } from "./hitl-edges.js";
import { hitlSigners, INITIATOR, sha } from "./hitl-fixtures.js";
import type { BotReply, Exchange, NodeHook, RealmUser, TeamsUser } from "./hitl-fixtures.js";
import { siteAndMailAnswer } from "./park-causes.js";
import type { HeldQueue } from "./hitl-edges.js";
import type { WorldScope } from "./world-scope.js";
import type { RegisteredDag } from "../../../domain/registry.js";

// ── The deployment's edges ───────────────────────────────────────────────────

const BASE_URL = "https://fugue.acceptance.test";

const BOT_TOKEN = "bot-framework-acceptance-token";
const BOT_ID = "28:fugue-review-bot";
const TEAMS_SERVICE_URL = "https://smba.trafficmanager.net/emea/";
const TEAMS_CONVERSATION = "19:team-a-review-channel@thread.tacv2";
/** The Teams team (aadGroupId) whose channel HITL_TEAM_CHANNELS routes team-a's cards to. */
export const TEAM_A_GROUP = "6a7b8c9d-0e1f-4a2b-9c3d-5e6f7a8b9c0d";
const WEBHOOK_URL = "https://hooks.acceptance.test/workflows/review";

/** The per-testcase levers on the capability nodes: a hook set for a node runs before it calls its handles. */
export type NodeHooks = { readonly set: (nodeId: string, hook: NodeHook) => void };

// ── Tokens ───────────────────────────────────────────────────────────────────

/**
 * The initiator's delegated presentation for a delegated run: the
 * `X-Fugue-Delegated-Authorization` header value `Bearer <jwt>` (FR-036,
 * AD-7), over an Entra user token bound to the realm user and carrying the
 * delegated scope. Its consumer hands it to `startRun` verbatim, which sends
 * it as that header, exactly as a delegated-continuation caller does.
 */
export const initiatorEntraToken = async (deployment: IdentityDeployment, ledger: CredentialLedger): Promise<string> =>
  `Bearer ${await signEntraUserToken({
    signer: (await hitlSigners()).entra,
    ledger,
    kind: "entra-user-token",
    delegatedScope: deployment.delegation?.scope,
  })}`;

/** A realm user token from the deployment's realm for `user`, recorded in the ledger under `kind`. */
const realmUserTokens = (deployment: IdentityDeployment, ledger: CredentialLedger, signer: JwtSigner) =>
  async (user: RealmUser, kind: RealmUserTokenKind = "realm-user-token"): Promise<string> => {
    const realm = deployment.realm;
    if (realm === undefined) throw new Error("the HITL world's deployment is not brokered: no realm user token exists");
    return signRealmUserToken({ signer, ledger, kind, user, realm });
  };

// ── The world ────────────────────────────────────────────────────────────────

export type HitlWorldOptions = {
  /** The registry; every DAG must be mapped to an agent by `deployment`. */
  readonly dags: readonly RegisteredDag[];
  /** The raw test catalog, parsed by the production parseCapabilityCatalog. */
  readonly catalog: Readonly<Record<string, unknown>>;
  readonly deployment: IdentityDeployment;
  /** Host env beyond the deployment's (HITL maps, scope assignments, overrides), applied last. */
  readonly env?: Readonly<Record<string, string>>;
  /** The wiring's audit channel. */
  readonly audit: LogPort;
  /** The in-memory Redis behind the world; a fresh one unless rebooting over an earlier world's. */
  readonly storage?: InMemoryRedis | undefined;
  /** The Redis port every adapter is given: `storage.redis`, or a decoration of it. */
  readonly redis?: RedisPort & HitlRedisPort;
  readonly ledger?: CredentialLedger | undefined;
  readonly issued?: IssuedTokens | undefined;
  /** composed: createRunContextFactory and createDagExecutor; unreached: a world that only runs HITL DAGs. */
  readonly syncPath: "composed" | "unreached";
  /** Mount POST /runs/:runId/delegation (createReauthorizeRunHandler). */
  readonly reauthorization?: boolean;
  readonly runIdPrefix: string;
};

/**
 * A re-authorization: who presents (a realm user, under a fresh token minted
 * for them; a raw bearer such as the admin or a team CI token; or no
 * Authorization header at all), with which X-Fugue-Delegated-Authorization
 * value (undefined sends none).
 */
export type Presentation = { readonly delegated?: string } & (
  | { readonly as: RealmUser }
  | { readonly bearer: string }
  | { readonly anonymous: true }
);

export type HitlWorld = {
  readonly config: HostConfig;
  /** The host env the config was parsed from. */
  readonly env: Readonly<Record<string, string>>;
  readonly deployment: IdentityDeployment;
  readonly signers: AcceptanceSigners;
  readonly ledger: CredentialLedger;
  readonly issued: IssuedTokens;
  readonly fakes: IdentityTransportFakes;
  readonly storage: InMemoryRedis;
  /** The worker's logger: the auth middleware, the routes, the wiring and the HITL composition log here. */
  readonly logger: CapturingLogger;
  /** proxyToWorker's own logger: the supervisor side of every request. */
  readonly proxyLogger: CapturingLogger;
  readonly tracer: CapturingTracer;
  readonly bot: RecordingBotConnector;
  readonly webhook: RecordingWebhookHttp;
  /** Every notification handed to the notifiers, as handed over. */
  readonly notifications: readonly RunNotification[];
  readonly queue: HeldQueue;
  readonly service: HitlRunService;
  /** Every Entra token request, scripted ones included. */
  readonly calls: { readonly entra: readonly CapturedFormPost[] };
  /**
   * Script the Entra token endpoint for the testcase, read on every request: a
   * request the given responder answers takes that answer, any other the answer
   * before it. Returns the disarm that restores the answer before it.
   */
  readonly scriptEntra: (responder: Responder) => DisarmPark;
  readonly graph: readonly GraphCall[];
  readonly responses: readonly Exchange[];
  /** Every proxyToWorker failure, as the proxy reported it. */
  readonly errors: readonly unknown[];
  readonly realmToken: (user: RealmUser, kind?: RealmUserTokenKind) => Promise<string>;
  /** An Entra user token for the blueprint, the initiator's unless `claims` override, recorded under `kind`. */
  readonly entraToken: (kind: EntraUserTokenKind, claims?: JwtClaims, signer?: JwtSigner) => Promise<string>;
  /** POST /dags/:id/run as the initiator, with `delegated` as the X-Fugue-Delegated-Authorization value, verbatim. */
  readonly startRun: (dagId: string, delegated?: string) => Promise<Exchange>;
  readonly getRun: (runId: string, as?: RealmUser) => Promise<Exchange>;
  readonly approve: (runId: string, as: RealmUser, body?: Readonly<Record<string, unknown>>) => Promise<Exchange>;
  readonly reauthorize: (runId: string, presentation: Presentation) => Promise<Exchange>;
  /** A Teams Action.Execute on the review card, carrying `data` as the card's action data. */
  readonly clickInTeams: (data: unknown, from: TeamsUser, activityId: string) => Promise<BotReply>;
  /** Idempotent. */
  readonly close: () => Promise<void>;
};

/** The fakes and capturing edges one world is assembled over. */
type WorldEdges = Pick<HitlWorld, "config" | "env" | "ledger" | "issued" | "fakes" | "storage" | "logger" | "tracer" | "calls" | "scriptEntra" | "graph"> & {
  readonly transports: IdentityTransports;
  readonly redis: RedisPort & HitlRedisPort;
};

/** The testcase's Entra script: the responder armed last, or none (the endpoint's own answer). */
const entraScript = (): { readonly answer: Responder; readonly arm: HitlWorld["scriptEntra"] } => {
  let current: Responder | undefined;
  return {
    answer: (request) => current?.(request),
    arm: (responder) => {
      const before = current;
      // A request the responder leaves unanswered takes the answer before it.
      current = (request) => responder(request) ?? before?.(request);
      return () => {
        current = before;
      };
    },
  };
};

const worldEdges = (options: HitlWorldOptions, signers: AcceptanceSigners): WorldEdges => {
  const env = { ...identityDeploymentEnv(options.deployment), ...options.env };
  const ledger = options.ledger ?? createCredentialLedger();
  const script = entraScript();
  const fakes = createIdentityTransports({
    ledger,
    realm: { issuer: options.deployment.realm?.issuer ?? "", signer: signers.realm },
    entra: { tenants: [ENTRA_TENANT], signer: signers.entra },
    issued: options.issued ?? createIssuedTokens(),
    graphAnswer: siteAndMailAnswer,
    // The testcase's script, read on every request; undefined takes the endpoint's own answer.
    script: { entraToken: script.answer },
  });
  const storage = options.storage ?? createInMemoryRedis();
  return {
    config: unwrap(parseHostConfig(env), "host config"),
    env,
    ledger,
    issued: fakes.issued,
    fakes,
    calls: { entra: fakes.requests.entraToken },
    scriptEntra: script.arm,
    graph: fakes.requests.graph,
    transports: fakes.transports,
    storage,
    redis: options.redis ?? storage.redis,
    logger: createCapturingLogger(),
    tracer: createCapturingTracer(),
  };
};

/** The production notifiers, faked only at their transports, behind one fan-out notifier. */
const productionNotifiers = (edges: WorldEdges) => {
  const conversations = createRedisConversationStore(edges.redis, TENANT_ID, edges.logger);
  const bot = createRecordingBotConnector();
  const webhook = createRecordingWebhookHttp();
  const notifications: RunNotification[] = [];
  const notifier = fanOutNotifier(
    [
      createBotFrameworkNotifier({ connector: bot, conversations }),
      createWebhookNotifier({ webhookUrl: WEBHOOK_URL, approvalBaseUrl: BASE_URL }, webhook),
    ],
    notifications,
  );
  return { conversations, bot, webhook, notifications, notifier };
};

type ComposedRunPath = ReturnType<typeof productionNotifiers> & {
  readonly wiring: RunContinuityWiring;
  readonly hostState: HostState;
  readonly sharedInfra: SharedInfra;
  readonly queue: HeldQueue;
  readonly service: HitlRunService;
  readonly worker: WorkerHandle;
};

/** One composeRunAuthorityWiring and one composeHitlRunService over the edges, as host.ts composes them, its queue worker started. */
const composeRunPath = (options: HitlWorldOptions, edges: WorldEdges): ComposedRunPath => {
  const catalog: CapabilityCatalog = unwrap(parseCapabilityCatalog(options.catalog), "test catalog");
  const { config, redis, logger, tracer } = edges;
  const wiring = unwrap(
    composeRunAuthorityWiring({ config, catalog, redis, routedTenant: TENANT_ID, transports: edges.transports, logger, tracer, audit: options.audit, now: () => epochMsOf(Date.now()) }),
    "composeRunAuthorityWiring",
  );
  const hostState: HostState = { phase: "ready", registry: freeze(options.dags, sha, Date.now()), lastSyncAt: Date.now(), lastSyncSha: sha };
  const notifiers = productionNotifiers(edges);
  const queue = createHeldQueue();
  const sharedInfra = createSharedInfra({ redis, logger, tracer });
  const { service, runQueue } = composeHitlRunService(
    { config, sharedInfra, routedTenant: TENANT_ID, runAuthority: wiring, getHostState: () => hostState, audit: options.audit },
    queue.backend,
    notifiers.notifier,
  );
  return { ...notifiers, wiring, hostState, sharedInfra, queue, service, worker: runQueue.startWorker(service.processRun, { concurrency: 2 }) };
};

/** The run route's deps: admission and the bracket from the wiring, the HITL service, and the sync path. */
const routeDepsOf = (options: HitlWorldOptions, edges: WorldEdges, run: ComposedRunPath): RunDagDeps => {
  let concurrency: ConcurrencyState = initConcurrency(50, 10);
  let runCounter = 0;
  return {
    hitl: run.service,
    admitRunAuthority: run.wiring.admitRunAuthority,
    runAuthority: run.wiring.lifecycle,
    ...(options.syncPath === "composed"
      ? { createContext: createRunContextFactory(run.sharedInfra, TENANT_ID), executeDag: createDagExecutor(edges.config) }
      : syncPathUnreached()),
    getConcurrency: () => concurrency,
    setConcurrency: (next: ConcurrencyState) => {
      concurrency = next;
    },
    circuit: circuitStore(),
    circuitConfig: { threshold: 5, windowMs: 60_000 },
    clock: () => Date.now(),
    newRunId: () => makeRunId(`${options.runIdPrefix}-${++runCounter}`),
    logger: edges.logger,
  };
};

/** The worker harness with the run route, then the runs routes (status, approve and, when asked, re-authorization). */
const hitlWorker = (options: HitlWorldOptions, edges: WorldEdges, run: ComposedRunPath, signers: AcceptanceSigners) => {
  const runsDeps = { hitl: run.service };
  const { logger } = edges;
  const { realm, adminToken } = options.deployment;
  const realmJwt = realm === undefined ? {} : { realmJwt: realmJwtDeps(signers.realm, realm) };
  return workerHarness({
    seams: { createAuthMiddleware, errorResponse },
    hostState: run.hostState,
    logger,
    auth: { adminToken, tokenStore: createRedisTokenStore(tokenStoreRedisOf(edges.redis), TENANT_ID, KEYED_TOKEN_POSTURE, logger), logger, ...realmJwt },
    routes: (app) => {
      app.post("/dags/:id/run", createRunDagHandler(routeDepsOf(options, edges, run)));
      app.get("/runs/:runId", createGetRunHandler(runsDeps));
      app.post("/runs/:runId/approve", createApproveRunHandler(runsDeps));
      if (options.reauthorization === true) app.post("/runs/:runId/delegation", createReauthorizeRunHandler(runsDeps));
    },
  });
};

type RouteRequests = Pick<HitlWorld, "startRun" | "getRun" | "approve" | "reauthorize">;

/** A presentation's own headers: a realm user's fresh re-authorization token, a raw bearer, or no Authorization at all. */
const presenterHeaders = async (
  presentation: Presentation,
  authorized: (as: RealmUser, kind?: RealmUserTokenKind) => Promise<Record<string, string>>,
): Promise<Record<string, string>> => {
  if ("as" in presentation) return authorized(presentation.as, "reauthorization-realm-user-token");
  if ("bearer" in presentation) return { "Content-Type": "application/json", Authorization: `Bearer ${presentation.bearer}` };
  return { "Content-Type": "application/json" };
};

/** The start, status, approve and re-authorization routes, each authenticated by a fresh realm user token. */
const routeRequests = (forward: (inbound: Request) => Promise<Exchange>, realmToken: HitlWorld["realmToken"]): RouteRequests => {
  const authorized = async (as: RealmUser, kind?: RealmUserTokenKind): Promise<Record<string, string>> => ({
    "Content-Type": "application/json",
    Authorization: `Bearer ${await realmToken(as, kind)}`,
  });
  const post = (path: string, headers: Record<string, string>, body: string): Promise<Exchange> =>
    forward(new Request(`${BASE_URL}${path}`, { method: "POST", headers, body }));
  return {
    startRun: async (dagId, delegated) => {
      const headers = await authorized(INITIATOR);
      if (delegated !== undefined) headers[DELEGATED_HEADER] = delegated;
      return post(`/dags/${dagId}/run`, headers, JSON.stringify({ query: "acceptance" }));
    },
    getRun: async (runId, as = INITIATOR) =>
      forward(new Request(`${BASE_URL}/runs/${runId}`, { method: "GET", headers: { Authorization: `Bearer ${await realmToken(as)}` } })),
    approve: async (runId, as, body = { decision: "approve" }) => post(`/runs/${runId}/approve`, await authorized(as), JSON.stringify(body)),
    reauthorize: async (runId, presentation) => {
      const headers = await presenterHeaders(presentation, authorized);
      if (presentation.delegated !== undefined) headers[DELEGATED_HEADER] = presentation.delegated;
      return post(reauthorizationEndpointOf(runId), headers, "{}");
    },
  };
};

/** The Teams channel through handleBotActivity: the bot joins team-a's channel, then cards are clicked in it. */
const teamsChannel = async (edges: WorldEdges, run: ComposedRunPath): Promise<HitlWorld["clickInTeams"]> => {
  const botDeps = {
    verify: createFakeVerifyBotToken(BOT_TOKEN),
    hitl: run.service,
    conversations: run.conversations,
    messages: run.bot,
    // Parsed once, as host.ts's composition root parses it.
    approverTeams: parseApproverTeams(edges.config.HITL_APPROVER_TEAMS).approvers,
    teamChannels: edges.config.HITL_TEAM_CHANNELS,
    logger: edges.logger,
  };
  const toBot = async (activity: unknown): Promise<BotReply> => handleBotActivity(botDeps, { authHeader: `Bearer ${BOT_TOKEN}`, activity });
  const inChannel = { serviceUrl: TEAMS_SERVICE_URL, channelId: "msteams", conversation: { id: TEAMS_CONVERSATION }, recipient: { id: BOT_ID } };
  // The production handler stores the reference the notifier routes team-a's cards to.
  const joined = await toBot({ type: "conversationUpdate", ...inChannel, membersAdded: [{ id: BOT_ID }], channelData: { team: { aadGroupId: TEAM_A_GROUP } } });
  expect(joined.status).toBe(200);
  return async (data, from, activityId) =>
    toBot({
      type: "invoke",
      name: "adaptiveCard/action",
      id: activityId,
      replyToId: "review-card-message",
      ...inChannel,
      from: { id: `29:${from.aadObjectId}`, aadObjectId: from.aadObjectId, name: from.name },
      value: { action: { type: "Action.Execute", verb: REVIEW_VERB, data } },
    });
};

export const buildHitlWorld = async (scope: WorldScope, options: HitlWorldOptions): Promise<HitlWorld> => {
  const signers = await hitlSigners();
  const edges = worldEdges(options, signers);
  const run = composeRunPath(options, edges);
  const proxyLogger = createCapturingLogger();
  const { responses, errors, forward } = createForwarder(proxyToWorker, hitlWorker(options, edges, run, signers), proxyLogger);
  const { deployment } = options;
  const realmToken = realmUserTokens(deployment, edges.ledger, signers.realm);
  const clickInTeams = await teamsChannel(edges, run);
  const { queue, worker } = run;
  let closed = false;
  const { config, env, ledger, issued, fakes, storage, logger, tracer, calls, scriptEntra, graph } = edges;
  return scope.track({
    config,
    env,
    ledger,
    issued,
    fakes,
    storage,
    logger,
    proxyLogger,
    tracer,
    calls,
    scriptEntra,
    graph,
    deployment,
    signers,
    bot: run.bot,
    webhook: run.webhook,
    notifications: run.notifications,
    queue,
    service: run.service,
    responses,
    errors,
    realmToken,
    entraToken: (kind, claims, signer = signers.entra) => signEntraUserToken({ signer, ledger, kind, claims, delegatedScope: deployment.delegation?.scope }),
    ...routeRequests(forward, realmToken),
    clickInTeams,
    close: async () => {
      if (closed) return;
      closed = true;
      await queue.release();
      await worker.close();
      await queue.backend.close();
    },
  });
};

/** The route a parked run is re-authorized through. */
export const reauthorizationEndpointOf = (runId: string): string => `/runs/${runId}/delegation`;

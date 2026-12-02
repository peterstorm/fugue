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
 * and the clock are fakes. The Entra token endpoint is the tagged one
 * (identity-fakes' entraTokenAnswer), recorded and scriptable per testcase; the
 * Graph transport records the bearer each handle presented.
 *
 * The wiring and HITL composition modules (and the re-authorization handler)
 * load per world, so while any is missing each testcase fails on its import,
 * never collection.
 */

import { afterEach, expect } from "bun:test";
import { Hono } from "hono";
import { z } from "zod";
import {
  DAG_INPUT,
  createFetchNode,
  createTransformNode,
  dagId as makeDagId,
  defineDag,
  err,
  gitSha,
  ok,
  runId as makeRunId,
  tryFromJson,
  withHumanReview,
} from "@fuguejs/framework";
import type { DagId, FrameworkError, QueueBackend, Result, WorkerHandle } from "@fuguejs/framework";
import type { HttpPostResponse } from "../../../adapters/fetch-http-post.js";
import type { GraphRequest } from "../../../adapters/graph-capability.js";
import { proxyToWorker } from "../../../supervisor/uds-proxy.js";
import { createAuthMiddleware } from "../../../http/middleware/auth.js";
import { createRunDagHandler } from "../../../http/handlers/run-dag.js";
import type { RunDagDeps } from "../../../http/handlers/run-dag.js";
import { createApproveRunHandler, createGetRunHandler } from "../../../http/handlers/runs.js";
import { errorResponse } from "../../../http/response.js";
import { createErrorHandler } from "../../../http/middleware/error-handler.js";
import type { HostEnv } from "../../../http/env.js";
import { handleBotActivity } from "../../../hitl/adapters/bot/messages-handler.js";
import { createBotFrameworkNotifier } from "../../../hitl/adapters/bot/notifier.js";
import { createRedisConversationStore } from "../../../hitl/adapters/bot/conversation-store.js";
import { REVIEW_VERB } from "../../../hitl/adapters/bot/card.js";
import { createWebhookNotifier } from "../../../hitl/adapters/webhook-notifier.js";
import type { HumanReviewNotifierPort } from "../../../hitl/ports.js";
import { freeze } from "../../../domain/registry.js";
import type { RegisteredDag } from "../../../domain/registry.js";
import type { HostState } from "../../../domain/host-state.js";
import { initConcurrency } from "../../../domain/concurrency.js";
import type { ConcurrencyState } from "../../../domain/concurrency.js";
import { initCircuit } from "../../../domain/circuit-breaker.js";
import type { CircuitState } from "../../../domain/circuit-breaker.js";
import { parseHostConfig } from "../../../domain/config.js";
import type { HostConfig } from "../../../domain/config.js";
import { createRedisTokenStore } from "../../../adapters/token-store.js";
import { markTenant } from "../../../domain/tenant.js";
import type { Tenant } from "../../../domain/tenant.js";
import { TENANT_HEADER_NAME, verifyTenantHeader } from "../../../domain/tenant-header.js";
import type { AuthenticatedUser, Team } from "../../../domain/auth.js";
import { epochMsOf } from "../../../domain/duration.js";
import type { HitlRedisPort, LogPort, RedisPort, SharedInfra } from "../../../ports.js";
import type {
  CapabilityCatalog,
  ComposeRunAuthorityWiringFn,
  IdentityTransports,
  TokenEndpointTransport,
} from "../../../domain/run-authority-contract.js";
import type { RunContinuityWiring } from "../../../domain/delegated-custody-contract.js";
import {
  createCapturingLogger,
  createCapturingTracer,
  createClockControl,
  createFakeRealmVerifier,
  createFakeVerifyBotToken,
  createIdentityTransports,
  createInMemoryRedis,
  createInProcessQueueBackend,
  createInProcessUdsTransport,
  createRecordingBotConnector,
  createRecordingWebhookHttp,
  createSharedInfra,
  entraTokenAnswer,
  identityDeploymentEnv,
} from "./identity-fakes.js";
import type {
  CapturedFormPost,
  CapturingAuditSink,
  CapturingLogger,
  CapturingTracer,
  ClockControl,
  IdentityDeployment,
  IdentityTransportFakes,
  InMemoryRedis,
  IssuedToken,
  JwtClaims,
  JwtSigner,
  RecordingBotConnector,
  RecordingWebhookHttp,
} from "./identity-fakes.js";
import { capturedSurfaces, createCredentialLedger } from "./credential-sentinel.js";
import type { CapturedSurfaces, CredentialKind, CredentialLedger } from "./credential-sentinel.js";
import {
  ALLOWED_CLIENT,
  BLUEPRINT,
  DELEGATED_HEADER,
  ENTRA_TENANT,
  SUPERVISOR_HMAC_KEY,
  TEAM_A,
  TENANT_ID,
  USER_OID,
  USER_SUB,
  createAcceptanceSigners,
  nowSec,
} from "./acceptance-world.js";
import type { AcceptanceSigners } from "./acceptance-world.js";

// ── The deployment's edges ───────────────────────────────────────────────────

const SOCKET_PATH = "/run/fugue/acme.sock";
const FRONTEND_CLIENT = "leaddesk-frontend";
const BASE_URL = "https://fugue.acceptance.test";

const BOT_TOKEN = "bot-framework-acceptance-token";
const BOT_ID = "28:fugue-review-bot";
const TEAMS_SERVICE_URL = "https://smba.trafficmanager.net/emea/";
const TEAMS_CONVERSATION = "19:team-a-review-channel@thread.tacv2";
/** The Teams team (aadGroupId) whose channel HITL_TEAM_CHANNELS routes team-a's cards to. */
export const TEAM_A_GROUP = "6a7b8c9d-0e1f-4a2b-9c3d-5e6f7a8b9c0d";
const WEBHOOK_URL = "https://hooks.acceptance.test/workflows/review";

/**
 * The realm's and Entra's signing keys every HITL world signs with, created
 * once: the realm verifier, the Entra JWKS fake and initiatorEntraToken must
 * share one key set.
 */
let signerSet: Promise<AcceptanceSigners> | undefined;
export const hitlSigners = (): Promise<AcceptanceSigners> => (signerSet ??= createAcceptanceSigners());

// ── People ───────────────────────────────────────────────────────────────────

export type RealmUser = { readonly sub: string; readonly oid: string; readonly teams: readonly string[] };
export type TeamsUser = { readonly aadObjectId: string; readonly name: string };

/** The submitting user: team-a, the realm and Entra identity every run is initiated by. */
export const INITIATOR: RealmUser = { sub: USER_SUB, oid: USER_OID, teams: ["team-a"] };
export const APPROVER: RealmUser = { sub: "realm-approver-4b21", oid: "2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f", teams: ["team-a"] };
/** A realm user of team-b only: canAccessDag refuses them every team-a run. */
export const OUTSIDER: RealmUser = { sub: "realm-outsider-e5a8", oid: "4e5f6a7b-8c9d-4e0f-9a1b-3c4d5e6f7a8b", teams: ["team-b"] };
export const TEAMS_APPROVER: TeamsUser = { aadObjectId: "5f6a7b8c-9d0e-4f1a-8b2c-4d5e6f7a8b9c", name: "Teams Approver" };

export const realmUserRef = (u: RealmUser) => ({ kind: "realm-user" as const, realmSub: u.sub, entra: { oid: u.oid, tid: ENTRA_TENANT } });
export const teamsUserRef = (u: TeamsUser) => ({ kind: "teams-user" as const, aadObjectId: u.aadObjectId });

// ── Keys (the production keyspace under the routed tenant) ───────────────────

export const custodyKeyOf = (runId: string): string => `fugue:${TENANT_ID}:authority:custody:${runId}`;
export const CUSTODY_KEYSPACE = `fugue:${TENANT_ID}:authority:custody:`;
export const runKeyOf = (runId: string): string => `fugue:${TENANT_ID}:hitl:run:${runId}`;
export const checkpointKeyOf = (runId: string): string => `fugue:${TENANT_ID}:hitl:ckpt:${runId}`;
export const HITL_KEYSPACE = `fugue:${TENANT_ID}:hitl:`;

// ── Wire shapes, parsed (never cast) ─────────────────────────────────────────

export const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> => typeof v === "object" && v !== null && !Array.isArray(v);

export const parseOrFail = <T>(schema: z.ZodType<T>, raw: unknown, what: string): T => {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`${what} does not have the decided shape: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}\n${JSON.stringify(raw)}`);
  }
  return parsed.data;
};

/**
 * A stored HITL value (run record, checkpoint, decision) decoded exactly as the
 * production adapters decode it: framework fromJson, with no fallback. A value
 * the production decoder rejects fails the testcase.
 */
export const decodeStored = (raw: string): unknown => {
  const decoded = tryFromJson(raw);
  if (!decoded.ok) throw new Error(`a stored value the production decoder (fromJson) rejects: ${decoded.error.message}`);
  return decoded.value;
};

export const unwrap = <T, E>(r: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E }, what: string): T => {
  if (!r.ok) throw new Error(`${what}: ${JSON.stringify(r.error)}`);
  return r.value;
};

const jsonObjectSchema = z.record(z.string(), z.unknown());
const runStatusSchema = z.object({ ok: z.literal(true), data: z.object({ status: z.string() }).passthrough() });
const startedSchema = z.object({ data: z.object({ runId: z.string() }).passthrough() }).passthrough();

/** One HTTP exchange through proxyToWorker: the status, the body text and its parsed JSON object. */
export type Exchange = { readonly status: number; readonly text: string; readonly json: Readonly<Record<string, unknown>> };
export type BotReply = { readonly status: number; readonly body?: unknown };

/** The run id of a HITL start, after its 202. */
export const startedRunId = (started: Exchange): string => {
  expect(started.status).toBe(202);
  return parseOrFail(startedSchema, started.json, "the run start response").data.runId;
};

// ── The CT-3 catalog and DAGs: real framework nodes calling the narrowed handles ──

export const MAIL_SEND = "msgraph:mail.send";
export const SITES_READ = "msgraph:sites.read";

/** The parsed CT-3 catalog (OOS-004): one app and one delegated capability. */
export const CONTINUITY_CATALOG = {
  [MAIL_SEND]: { authority: "app", resource: "graph" },
  [SITES_READ]: { authority: "delegated", resource: "graph" },
} as const;

const sha = gitSha("e".repeat(40));
const MAIL = { from: "agent@acme.test", to: "lead@acme.test", subject: "Follow-up", body: "Drafted by the agent." };
const SITE_ID = "acme.sharepoint.com,site-1";

/** A per-world lever on one node, acting on a fake edge; a returned error fails the node. */
type NodeHook = () => Promise<FrameworkError | void>;

export type NodeObservation = {
  readonly nodeRuns: Map<string, number>;
  readonly hooks: Map<string, NodeHook>;
};

export const createNodeObservation = (): NodeObservation => ({ nodeRuns: new Map(), hooks: new Map() });

/** The node calls each required capability's narrowed handle: sendMail for mail.send, readSite for sites.read. */
const callHandle = async (ctx: unknown, capability: string, nodeId: string): Promise<Result<unknown, FrameworkError>> => {
  const handle = isRecord(ctx) ? ctx[capability] : undefined;
  if (capability === MAIL_SEND && isRecord(handle) && typeof handle.sendMail === "function") {
    const sendMail = handle.sendMail as (m: typeof MAIL) => Promise<Result<unknown, FrameworkError>>;
    return sendMail(MAIL);
  }
  if (capability === SITES_READ && isRecord(handle) && typeof handle.readSite === "function") {
    const readSite = handle.readSite as (id: string) => Promise<Result<unknown, FrameworkError>>;
    return readSite(SITE_ID);
  }
  return err({ kind: "validation", nodeId: nodeId as never, message: `no ${capability} handle on the node context` });
};

/** A fetch node that counts its runs, runs its hook (if any), then calls each required capability's handle. */
export const capabilityNode = (observe: NodeObservation, id: string, requires: readonly string[]) =>
  createFetchNode({
    id,
    inputSchema: z.unknown(),
    outputSchema: z.unknown(),
    requires: requires as never,
    fetch: async (_input: unknown, ctx: unknown) => {
      observe.nodeRuns.set(id, (observe.nodeRuns.get(id) ?? 0) + 1);
      const hooked = await observe.hooks.get(id)?.();
      if (hooked !== undefined) return err(hooked);
      for (const capability of requires) {
        const used = await callHandle(ctx, capability, id);
        if (!used.ok) return used;
      }
      return ok({ node: id });
    },
  });

const collectNode = (id: string) =>
  createTransformNode({ id, inputSchema: z.unknown(), outputSchema: z.unknown(), transform: (input: unknown) => ok({ collected: input }) });

/** A healthy team-a registration of `dag` under `id`, timing out after `timeout` ms. */
export const registeredDag = (id: string, dag: RegisteredDag["dag"], timeout: number): RegisteredDag => ({
  id: makeDagId(id),
  team: TEAM_A,
  route: `/dags/${id}/run`,
  dag,
  inputSchema: z.object({ query: z.string() }),
  config: { timeout, maxConcurrency: 10, cacheTtlMs: 0, checkpointTtlMs: 3_600_000 },
  meta: { description: `acceptance ${id}`, version: "1.0" },
  loadedAt: Date.now(),
  sha,
  status: { kind: "healthy" },
  prompts: new Map(),
  modulePath: `/tmp/dags/${TEAM_A}/${id}/dag.ts`,
});

/** What each node of the gated wave DAG requires. */
type GatedWaveRequires = { readonly draft: readonly string[]; readonly send: readonly string[]; readonly read: readonly string[] };

/** HITL: `draft` (gated) → `send` and `read` (one wave) → `done`, each capability node requiring its capabilities. */
export const gatedWaveDag = (observe: NodeObservation, id: string, requires: GatedWaveRequires): RegisteredDag => {
  const draft = withHumanReview(capabilityNode(observe, "draft", requires.draft), { prompt: "Send the drafted follow-up?" });
  const send = capabilityNode(observe, "send", requires.send);
  const read = capabilityNode(observe, "read", requires.read);
  const done = collectNode("done");
  const dag = defineDag({
    id,
    nodes: { draft, send, read, done },
    edges: [
      { from: DAG_INPUT, to: "draft" },
      { from: "draft", to: "send" },
      { from: "draft", to: "read" },
      { from: "send", to: "done" },
      { from: "read", to: "done" },
    ],
    outputNodeId: "done",
  });
  return registeredDag(id, dag, 10_000);
};

// ── The Entra token endpoint, scriptable per testcase ────────────────────────

/** A scripted token-endpoint answer, or undefined for the default answer. */
type Responder = (request: CapturedFormPost) => HttpPostResponse | undefined;

const INVALID_GRANT: HttpPostResponse = {
  status: 400,
  json: { error: "invalid_grant", error_description: "AADSTS50057: The user account is disabled.", error_codes: [50057] },
};

/** Refuse every refresh redeem (Entra's invalid_grant); every other request takes the default answer. */
export const refuseRefresh: Responder = (r) => (r.form.grant_type === "refresh_token" ? INVALID_GRANT : undefined);

/** Records every request and answers by the test's responder first, else by the fake. */
const instrumented = (inner: TokenEndpointTransport, calls: CapturedFormPost[], responder: () => Responder | undefined): TokenEndpointTransport => ({
  post: async (url, body) => {
    const request: CapturedFormPost = { url, form: Object.fromEntries(new URLSearchParams(body)) };
    calls.push(request);
    return responder()?.(request) ?? (await inner.post(url, body));
  },
});

/** One Graph request a handle made, with the bearer it presented. */
export type GraphCall = { readonly method: string; readonly url: string; readonly bearer: string };

/** The Graph transport: records each request's bearer; a GET reads a site, a POST sends mail. */
const recordingGraph = (graph: GraphCall[]): IdentityTransports["graph"] => ({
  request: async (req: GraphRequest) => {
    graph.push({ method: req.method, url: req.url, bearer: req.bearer });
    return req.method === "GET" ? { status: 200, json: { displayName: "Acme site" } } : { status: 202, json: {} };
  },
});

// ── Edge decorations: held queue, fan-out notifier ───────────────────────────

export type HeldQueue = {
  readonly backend: QueueBackend;
  readonly hold: () => void;
  readonly isHeld: () => boolean;
  readonly release: () => Promise<void>;
};

/** The in-process QueueBackend with a delivery gate: while held, enqueues wait and are delivered on release. */
export const createHeldQueue = (): HeldQueue => {
  const inner = createInProcessQueueBackend();
  let held: (() => Promise<void>)[] | undefined;
  const backend: QueueBackend = {
    createQueue: (name, opts) => {
      const handle = inner.createQueue(name, opts);
      return {
        ...handle,
        enqueue: async (id, data, enqueueOpts) => {
          if (held === undefined) return handle.enqueue(id, data, enqueueOpts);
          held.push(() => handle.enqueue(id, data, enqueueOpts));
        },
        drain: () => handle.drain(),
        close: () => handle.close(),
      };
    },
    createWorker: (name, process, opts) => inner.createWorker(name, process, opts),
    close: () => inner.close(),
  };
  return {
    backend,
    hold: () => {
      held ??= [];
    },
    isHeld: () => held !== undefined,
    release: async () => {
      const pending = held ?? [];
      held = undefined;
      for (const deliver of pending) await deliver();
    },
  };
};

/**
 * Both production renderers behind the one notifier the composition takes:
 * each port method the renderers implement is called on both, its notification
 * recorded as handed over; the first renderer's failure, if any, is the answer.
 * Only the renderers' own methods are answered, so the notifier is never
 * mistaken for a promise.
 */
export const fanOutNotifier = (
  renderers: readonly [HumanReviewNotifierPort, ...HumanReviewNotifierPort[]],
  notifications: unknown[],
): HumanReviewNotifierPort =>
  new Proxy(renderers[0], {
    get: (target, property, receiver) => {
      if (typeof Reflect.get(target, property, receiver) !== "function") return undefined;
      return async (...args: unknown[]) => {
        if (args.length > 0) notifications.push(args[0]);
        const results: unknown[] = [];
        for (const renderer of renderers) {
          const member: unknown = Reflect.get(renderer, property);
          if (typeof member === "function") results.push(await Reflect.apply(member, renderer, args));
        }
        return results.find((r) => isRecord(r) && r.ok === false) ?? results[0];
      };
    },
  });

// ── The production seams, loaded per world ───────────────────────────────────

/** The HITL service as the queue worker and the reconciliation timer use it. */
export type HitlServiceSeam = {
  processRun(lease: never): Promise<unknown>;
  reconcileActiveRuns(): Promise<unknown>;
};

/** composeHitlRunService's arguments: host.ts's HitlWiringArgs over the one wiring (runAuthority) and the audit channel. */
type HitlCompositionArgs = {
  readonly config: HostConfig;
  readonly sharedInfra: SharedInfra;
  readonly routedTenant: typeof TENANT_ID;
  readonly logger: LogPort;
  readonly runAuthority: RunContinuityWiring;
  readonly queueBackend: QueueBackend;
  readonly getHostState: () => HostState;
  readonly audit: LogPort;
};

type ComposeHitlRunService = (
  args: HitlCompositionArgs,
  queueBackend: QueueBackend,
  notifier: HumanReviewNotifierPort,
) => {
  readonly service: HitlServiceSeam;
  readonly runQueue: { startWorker(processRun: HitlServiceSeam["processRun"], opts?: { readonly concurrency?: number }): WorkerHandle };
};

type RunsDeps = Parameters<typeof createGetRunHandler>[0];
type RunsRouteHandler = (deps: RunsDeps) => ReturnType<typeof createGetRunHandler>;

type CompositionSeams = {
  readonly composeRunAuthorityWiring: ComposeRunAuthorityWiringFn;
  readonly composeHitlRunService: ComposeHitlRunService;
  readonly createRunContextFactory: (config: HostConfig, sharedInfra: SharedInfra, routedTenant: typeof TENANT_ID) => RunDagDeps["createContext"];
  readonly createDagExecutor: (config: HostConfig) => RunDagDeps["executeDag"];
};

/** The compositions: missing modules fail each testcase on import, not collection. */
const compositionSeams = async (): Promise<CompositionSeams> => {
  const { composeRunAuthorityWiring } = await import("../../../adapters/run-authority-wiring.js");
  const composition = await import("../../../adapters/run-composition.js");
  return {
    composeRunAuthorityWiring,
    composeHitlRunService: composition.composeHitlRunService as unknown as ComposeHitlRunService,
    createRunContextFactory: composition.createRunContextFactory as unknown as CompositionSeams["createRunContextFactory"],
    createDagExecutor: composition.createDagExecutor as unknown as CompositionSeams["createDagExecutor"],
  };
};

/** POST /runs/:runId/delegation's handler factory, from http/handlers/runs.ts. */
const reauthorizeRunHandler = async (): Promise<RunsRouteHandler> => {
  const runs: Readonly<Record<string, unknown>> = await import("../../../http/handlers/runs.js");
  const reauthorize = runs.createReauthorizeRunHandler;
  if (typeof reauthorize !== "function") throw new Error("http/handlers/runs.ts exports no createReauthorizeRunHandler");
  return reauthorize as RunsRouteHandler;
};

/** The sync path's two hops: a HITL DAG never takes them, so reaching either fails the testcase. */
const syncPathUnreached = (): Pick<RunDagDeps, "createContext" | "executeDag"> => {
  const unreached = async (): Promise<never> => {
    throw new Error("a HITL DAG must fork to the HITL run service, never the sync path");
  };
  return { createContext: unreached, executeDag: unreached } as unknown as Pick<RunDagDeps, "createContext" | "executeDag">;
};

const circuitStore = (): RunDagDeps["circuit"] => {
  const circuits = new Map<DagId, CircuitState>();
  return {
    get: (id: DagId) => circuits.get(id) ?? initCircuit(Date.now()),
    set: (id: DagId, s: CircuitState) => {
      circuits.set(id, s);
    },
  };
};

/** The worker's fail-closed tenant-header check (host.ts), in front of the app. */
const tenantCheckedWorker = (app: Hono<HostEnv>) => (req: Request): Response | Promise<Response> => {
  const outcome = verifyTenantHeader(SUPERVISOR_HMAC_KEY, TENANT_ID, req.headers.get(TENANT_HEADER_NAME) ?? undefined);
  if (outcome.kind === "ok") return app.fetch(req);
  return new Response(JSON.stringify({ error: "tenant principal verification failed", reason: outcome.kind }), { status: 401 });
};

// ── Tokens ───────────────────────────────────────────────────────────────────

/** An Entra user token for the deployment's blueprint (the initiator's unless `claims` say otherwise), recorded under `kind`. */
const signEntraUserToken = async (
  signer: JwtSigner,
  deployment: IdentityDeployment,
  ledger: CredentialLedger,
  kind: CredentialKind,
  claims: JwtClaims = {},
): Promise<string> => {
  const merged: Record<string, unknown> = {
    iss: `https://login.microsoftonline.com/${ENTRA_TENANT}/v2.0`,
    tid: ENTRA_TENANT,
    aud: BLUEPRINT,
    azp: ALLOWED_CLIENT,
    oid: USER_OID,
    sub: "entra-pairwise-subject",
    scp: `User.Read ${deployment.delegation?.scope ?? ""}`,
    ver: "2.0",
    iat: nowSec(),
    nbf: nowSec() - 30,
    exp: nowSec() + 3600,
    jti: ledger.sentinels[kind],
    ...claims,
  };
  const token = await signer.sign(Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== undefined)));
  ledger.record(kind, token);
  return token;
};

/**
 * The initiator's delegated presentation for a delegated run: the
 * `X-Fugue-Delegated-Authorization` header value `Bearer <jwt>` (FR-036,
 * AD-7), over an Entra user token bound to the realm user and carrying the
 * delegated scope. Its consumer hands it to `startRun` verbatim, which sends
 * it as that header, exactly as a delegated-continuation caller does.
 */
export const initiatorEntraToken = async (deployment: IdentityDeployment, ledger: CredentialLedger): Promise<string> =>
  `Bearer ${await signEntraUserToken((await hitlSigners()).entra, deployment, ledger, "entra-user-token")}`;

/** A realm user token for `user`, its jti the `kind` sentinel, recorded in the ledger. */
const realmUserTokens = (deployment: IdentityDeployment, ledger: CredentialLedger, signer: JwtSigner) =>
  async (user: RealmUser, kind: CredentialKind = "realm-user-token"): Promise<string> => {
    const realm = deployment.realm;
    if (realm === undefined) throw new Error("the HITL world's deployment is not brokered: no realm user token exists");
    const token = await signer.sign({
      iss: realm.issuer,
      aud: [realm.audience],
      azp: FRONTEND_CLIENT,
      sub: user.sub,
      teams: user.teams,
      entra_oid: user.oid,
      entra_tid: ENTRA_TENANT,
      iat: nowSec(),
      exp: nowSec() + 300,
      jti: ledger.sentinels[kind],
    });
    ledger.record(kind, token);
    return token;
  };

// ── World scope: worlds closed and the clock restored after each testcase ────

export type ClockAt = { readonly clock: ClockControl; readonly t0: number };

export type WorldScope = {
  /** Close `world` after the current testcase. */
  readonly track: <W extends { readonly close: () => Promise<void> }>(world: W) => W;
  /** A controlled clock for this testcase, frozen at a whole second; restored after it. */
  readonly controlClock: () => ClockAt;
};

/** Registers the afterEach that closes every tracked world and restores the clock; call once, at a test file's top level. */
export const useWorldScope = (): WorldScope => {
  const open: { readonly close: () => Promise<void> }[] = [];
  let clock: ClockControl | undefined;
  afterEach(async () => {
    for (const world of open.splice(0)) await world.close();
    clock?.restore();
    clock = undefined;
  });
  return {
    track: (world) => {
      open.push(world);
      return world;
    },
    controlClock: () => {
      const control = createClockControl();
      clock = control;
      const t0 = Math.floor(Date.now() / 1000) * 1000;
      control.set(t0);
      return { clock: control, t0 };
    },
  };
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
  readonly storage?: InMemoryRedis;
  /** The Redis port every adapter is given: `storage.redis`, or a decoration of it. */
  readonly redis?: RedisPort & HitlRedisPort;
  readonly ledger?: CredentialLedger;
  readonly issued?: Map<string, IssuedToken>;
  /** composed: createRunContextFactory and createDagExecutor; unreached: a world that only runs HITL DAGs. */
  readonly syncPath: "composed" | "unreached";
  /** Mount POST /runs/:runId/delegation (createReauthorizeRunHandler). */
  readonly reauthorization?: boolean;
  readonly runIdPrefix: string;
};

/** A re-authorization: who presents, with which X-Fugue-Delegated-Authorization value (undefined sends none). */
export type Presentation = { readonly as: RealmUser; readonly delegated?: string };

export type HitlWorld = {
  readonly config: HostConfig;
  /** The host env the config was parsed from. */
  readonly env: Readonly<Record<string, string>>;
  readonly deployment: IdentityDeployment;
  readonly signers: AcceptanceSigners;
  readonly ledger: CredentialLedger;
  readonly issued: Map<string, IssuedToken>;
  readonly fakes: IdentityTransportFakes;
  readonly storage: InMemoryRedis;
  readonly logger: CapturingLogger;
  readonly tracer: CapturingTracer;
  readonly bot: RecordingBotConnector;
  readonly webhook: RecordingWebhookHttp;
  /** Every notification handed to the notifiers, as handed over. */
  readonly notifications: readonly unknown[];
  readonly queue: HeldQueue;
  readonly service: HitlServiceSeam;
  /** Every Entra token request, scripted ones included. */
  readonly calls: { readonly entra: readonly CapturedFormPost[] };
  /** The per-testcase Entra script, read on every request. */
  readonly respond: { entra?: Responder };
  readonly graph: readonly GraphCall[];
  readonly responses: readonly Exchange[];
  readonly realmToken: (user: RealmUser, kind?: CredentialKind) => Promise<string>;
  /** An Entra user token for the blueprint, the initiator's unless `claims` override, recorded under `kind`. */
  readonly entraToken: (kind: CredentialKind, claims?: JwtClaims, signer?: JwtSigner) => Promise<string>;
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
type WorldEdges = Pick<HitlWorld, "config" | "env" | "ledger" | "issued" | "fakes" | "storage" | "logger" | "tracer" | "calls" | "respond" | "graph"> & {
  readonly calls: { readonly entra: CapturedFormPost[] };
  readonly graph: GraphCall[];
  readonly transports: IdentityTransports;
  readonly redis: RedisPort & HitlRedisPort;
};

const worldEdges = (options: HitlWorldOptions, signers: AcceptanceSigners): WorldEdges => {
  const env = { ...identityDeploymentEnv(options.deployment), ...options.env };
  const ledger = options.ledger ?? createCredentialLedger();
  const issued = options.issued ?? new Map<string, IssuedToken>();
  const fakes = createIdentityTransports({
    ledger,
    realm: { issuer: options.deployment.realm?.issuer ?? "", signer: signers.realm },
    entra: { tenants: [ENTRA_TENANT], signer: signers.entra },
    script: { entraToken: entraTokenAnswer(ledger, issued) },
  });
  const calls = { entra: [] as CapturedFormPost[] };
  const respond: HitlWorld["respond"] = {};
  const graph: GraphCall[] = [];
  const storage = options.storage ?? createInMemoryRedis();
  return {
    config: unwrap(parseHostConfig(env), "host config"),
    env,
    ledger,
    issued,
    fakes,
    calls,
    respond,
    graph,
    transports: {
      ...fakes.transports,
      entraToken: instrumented(fakes.transports.entraToken, calls.entra, () => respond.entra),
      graph: recordingGraph(graph),
    },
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
  const notifications: unknown[] = [];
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
  readonly service: HitlServiceSeam;
  readonly worker: WorkerHandle;
};

/** One composeRunAuthorityWiring and one composeHitlRunService over the edges, as host.ts composes them, its queue worker started. */
const composeRunPath = async (seams: CompositionSeams, options: HitlWorldOptions, edges: WorldEdges): Promise<ComposedRunPath> => {
  const { parseCapabilityCatalog } = await import("../../../domain/capability-catalog.js");
  const catalog: CapabilityCatalog = unwrap(parseCapabilityCatalog(options.catalog), "test catalog");
  const { config, redis, logger, tracer } = edges;
  const wiring = unwrap(
    seams.composeRunAuthorityWiring({ config, catalog, redis, routedTenant: TENANT_ID, transports: edges.transports, logger, tracer, audit: options.audit, now: () => epochMsOf(Date.now()) }),
    "composeRunAuthorityWiring",
  ) as unknown as RunContinuityWiring;
  const hostState: HostState = { phase: "ready", registry: freeze(options.dags, sha, Date.now()), lastSyncAt: Date.now(), lastSyncSha: sha };
  const notifiers = productionNotifiers(edges);
  const queue = createHeldQueue();
  const sharedInfra = createSharedInfra({ redis, logger, tracer });
  const { service, runQueue } = seams.composeHitlRunService(
    { config, sharedInfra, routedTenant: TENANT_ID, logger, runAuthority: wiring, queueBackend: queue.backend, getHostState: () => hostState, audit: options.audit },
    queue.backend,
    notifiers.notifier,
  );
  return { ...notifiers, wiring, hostState, sharedInfra, queue, service, worker: runQueue.startWorker(service.processRun, { concurrency: 2 }) };
};

// The composition is loaded per world (compositionSeams), so the world can name
// its service only as HitlServiceSeam: the processRun and reconcileActiveRuns the
// worker and the timer call. Each handler's dependency record wants
// hitl/service.ts's whole HitlRunService, so the composed service is cast to it
// once per record: the route's, the runs handlers' and the bot handler's.

/** The run route's deps: admission and the bracket from the wiring, the HITL service, and the sync path. */
const routeDepsOf = (seams: CompositionSeams, options: HitlWorldOptions, edges: WorldEdges, run: ComposedRunPath): RunDagDeps => {
  let concurrency: ConcurrencyState = initConcurrency(50, 10);
  let runCounter = 0;
  return {
    hitl: run.service,
    admitRunAuthority: run.wiring.admitRunAuthority,
    runAuthority: run.wiring.lifecycle,
    ...(options.syncPath === "composed"
      ? { createContext: seams.createRunContextFactory(edges.config, run.sharedInfra, TENANT_ID), executeDag: seams.createDagExecutor(edges.config) }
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
  } as unknown as RunDagDeps;
};

/** The worker app in createRouter's order: host state, auth middleware, then the run and runs routes. */
const workerApp = async (seams: CompositionSeams, options: HitlWorldOptions, edges: WorldEdges, run: ComposedRunPath, signers: AcceptanceSigners): Promise<Hono<HostEnv>> => {
  const runsDeps = { hitl: run.service } as unknown as RunsDeps;
  const { logger } = edges;
  const app = new Hono<HostEnv>();
  app.onError(createErrorHandler(logger));
  app.use("*", async (c, next) => {
    c.set("hostState", run.hostState);
    await next();
  });
  const { realm, adminToken } = options.deployment;
  const realmJwt = realm === undefined
    ? {}
    : {
        realmJwt: {
          verify: createFakeRealmVerifier(signers.realm),
          expectedIss: realm.issuer,
          expectedAud: realm.audience,
          authorizeUserRun: (user: AuthenticatedUser, dagTeam: Team) => user.teams.includes(dagTeam),
        },
      };
  app.use("*", createAuthMiddleware({ adminToken, tokenStore: createRedisTokenStore(edges.redis, TENANT_ID, logger), logger, ...realmJwt }));
  app.post("/dags/:id/run", createRunDagHandler(routeDepsOf(seams, options, edges, run)));
  app.get("/runs/:runId", createGetRunHandler(runsDeps));
  app.post("/runs/:runId/approve", createApproveRunHandler(runsDeps));
  if (options.reauthorization === true) app.post("/runs/:runId/delegation", (await reauthorizeRunHandler())(runsDeps));
  app.notFound((c) => errorResponse(c, 404, "not-found", "No route"));
  return app;
};

/** Requests through proxyToWorker into the tenant-checked worker, every response captured. */
const forwarderOf = (app: Hono<HostEnv>) => {
  const uds = createInProcessUdsTransport(tenantCheckedWorker(app));
  const proxyLogger = createCapturingLogger();
  const tenant: Tenant = markTenant(TENANT_ID, TEAM_A);
  const responses: Exchange[] = [];
  const forward = async (inbound: Request): Promise<Exchange> => {
    const proxied = await proxyToWorker({ hmacKey: SUPERVISOR_HMAC_KEY, transport: uds.transport, logger: proxyLogger }, inbound, tenant, SOCKET_PATH);
    if (!proxied.ok) throw new Error(`proxyToWorker failed: ${JSON.stringify(proxied.error)}`);
    const text = await proxied.value.text();
    const raw: unknown = text.length > 0 ? JSON.parse(text) : {};
    const exchange = { status: proxied.value.status, text, json: parseOrFail(jsonObjectSchema, raw, "an HTTP response body") };
    responses.push(exchange);
    return exchange;
  };
  return { responses, forward };
};

type RouteRequests = Pick<HitlWorld, "startRun" | "getRun" | "approve" | "reauthorize">;

/** The start, status, approve and re-authorization routes, each authenticated by a fresh realm user token. */
const routeRequests = (forward: (inbound: Request) => Promise<Exchange>, realmToken: HitlWorld["realmToken"]): RouteRequests => {
  const authorized = async (as: RealmUser, kind?: CredentialKind): Promise<Record<string, string>> => ({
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
      const headers = await authorized(presentation.as, "reauthorization-realm-user-token");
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
    approverTeams: edges.config.HITL_APPROVER_TEAMS,
    teamChannels: edges.config.HITL_TEAM_CHANNELS,
    logger: edges.logger,
  } as unknown as Parameters<typeof handleBotActivity>[0];
  const toBot = async (activity: unknown): Promise<BotReply> => handleBotActivity(botDeps, { authHeader: `Bearer ${BOT_TOKEN}`, activity });
  const inChannel = { serviceUrl: TEAMS_SERVICE_URL, channelId: "msteams", conversation: { id: TEAMS_CONVERSATION }, recipient: { id: BOT_ID } };
  // The production handler stores the reference the notifier routes team-a's cards to.
  const joined = await toBot({ type: "conversationUpdate", ...inChannel, channelData: { team: { aadGroupId: TEAM_A_GROUP } } });
  expect(joined.status).toBe(200);
  return async (data, from, activityId) =>
    toBot({
      type: "invoke",
      name: "adaptiveCard/action",
      id: activityId,
      ...inChannel,
      from: { id: `29:${from.aadObjectId}`, aadObjectId: from.aadObjectId, name: from.name },
      value: { action: { type: "Action.Execute", verb: REVIEW_VERB, data } },
    });
};

export const buildHitlWorld = async (scope: WorldScope, options: HitlWorldOptions): Promise<HitlWorld> => {
  const seams = await compositionSeams();
  const signers = await hitlSigners();
  const edges = worldEdges(options, signers);
  const run = await composeRunPath(seams, options, edges);
  const { responses, forward } = forwarderOf(await workerApp(seams, options, edges, run, signers));
  const { deployment } = options;
  const realmToken = realmUserTokens(deployment, edges.ledger, signers.realm);
  const clickInTeams = await teamsChannel(edges, run);
  const { queue, worker } = run;
  let closed = false;
  const { config, env, ledger, issued, fakes, storage, logger, tracer, calls, respond, graph } = edges;
  return scope.track({
    config,
    env,
    ledger,
    issued,
    fakes,
    storage,
    logger,
    tracer,
    calls,
    respond,
    graph,
    deployment,
    signers,
    bot: run.bot,
    webhook: run.webhook,
    notifications: run.notifications,
    queue,
    service: run.service,
    responses,
    realmToken,
    entraToken: (kind, claims, signer = signers.entra) => signEntraUserToken(signer, deployment, ledger, kind, claims),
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

// ── Waiting on the queue worker ──────────────────────────────────────────────

/** Polls `ready` until it holds; measured on the monotonic clock, so a frozen wall clock (setSystemTime) never stalls it. */
export const eventually = async (what: string, ready: () => Promise<boolean> | boolean, onEach?: () => Promise<unknown>, timeoutMs = 15_000): Promise<void> => {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (await ready()) return;
    if (performance.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    if (onEach !== undefined) await onEach();
    await Bun.sleep(10);
  }
};

type RunReader = { readonly getRun: (runId: string) => Promise<{ readonly status: number; readonly json: unknown }> };

/** The run's status as GET /runs/:runId shows the initiator, or `http-<status>` when it is not shown. */
export const statusOf = async (world: RunReader, runId: string): Promise<string> => {
  const polled = await world.getRun(runId);
  return polled.status === 200 ? parseOrFail(runStatusSchema, polled.json, "the run status").data.status : `http-${polled.status}`;
};

export const mentionsRun = (value: unknown, runId: string): boolean => JSON.stringify(value).includes(runId);

export const awaitStatus = async (world: RunReader, runId: string, status: string, onEach?: () => Promise<unknown>): Promise<void> =>
  eventually(`run ${runId} is ${status}`, async () => (await statusOf(world, runId)) === status, onEach);

type ReviewReader = RunReader & {
  readonly bot: RecordingBotConnector;
  readonly webhook: RecordingWebhookHttp;
};

/** Parked at its gate, with the review card delivered on both transports. */
export const awaitReview = async (world: ReviewReader, runId: string): Promise<void> =>
  eventually(`run ${runId} is suspended and its review card is delivered on both transports`, async () =>
    (await statusOf(world, runId)) === "suspended" &&
    world.bot.sent.some((s) => mentionsRun(s.activity, runId)) &&
    world.webhook.posted.some((p) => mentionsRun(p.body, runId)),
  );

/** The `decision` action data on the review card the Bot Framework renderer delivered for `runId`, as Teams posts it back. */
export const actionOnCard = (
  world: { readonly bot: RecordingBotConnector },
  runId: string,
  decision: "approve" | "reject",
): Readonly<Record<string, unknown>> => {
  const delivered = world.bot.sent.find((s) => mentionsRun(s.activity, runId));
  if (delivered === undefined) throw new Error(`no review card was delivered for ${runId}`);
  const found: Readonly<Record<string, unknown>>[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (isRecord(node)) {
      if (node.verb === REVIEW_VERB && node.decision === decision && node.runId === runId) found.push(node);
      Object.values(node).forEach(walk);
    }
  };
  walk(delivered.activity);
  const action = found[0];
  if (action === undefined) throw new Error(`the delivered card for ${runId} carries no ${decision} action`);
  return action;
};

// ── Reading the authoritative records ────────────────────────────────────────

/** The run's custody record at rest: its key and stored bytes, or nothing. */
export const custodyAtRest = (world: Pick<HitlWorld, "storage">, runId: string): readonly { readonly key: string; readonly value: string }[] =>
  world.storage.entries(custodyKeyOf(runId)).filter((e) => e.key === custodyKeyOf(runId));

/** The run record's stored value, decoded. */
export const storedRunRecord = (world: Pick<HitlWorld, "storage">, runId: string): unknown => {
  const stored = world.storage.entries(runKeyOf(runId)).find((e) => e.key === runKeyOf(runId));
  if (stored === undefined) throw new Error(`no run record is stored for ${runId}`);
  return decodeStored(stored.value);
};

export const issuedOfKind = (world: Pick<HitlWorld, "issued">, kind: CredentialKind): readonly IssuedToken[] =>
  [...world.issued.values()].filter((t) => t.kind === kind);

export const onBehalfOfExchanges = (world: Pick<HitlWorld, "calls">): readonly CapturedFormPost[] =>
  world.calls.entra.filter((r) => r.form.requested_token_use === "on_behalf_of");

export const refreshRequests = (world: Pick<HitlWorld, "calls">): readonly CapturedFormPost[] =>
  world.calls.entra.filter((r) => r.form.grant_type === "refresh_token");

export const siteReads = (world: Pick<HitlWorld, "graph">): readonly GraphCall[] =>
  world.graph.filter((g) => g.method === "GET" && g.url.includes("/sites/"));

type SurfaceSources = Pick<HitlWorld, "logger" | "tracer" | "responses" | "storage" | "notifications" | "bot" | "webhook"> & {
  readonly audit: CapturingAuditSink;
};

/** Every surface FR-022 names, from the world's capturing edges and the HITL and custody keyspaces. */
export const surfacesOf = (world: SurfaceSources): CapturedSurfaces =>
  capturedSurfaces({
    logs: world.logger.lines,
    audit: world.audit.records,
    spans: world.tracer.spans,
    httpResponses: world.responses.flatMap((r) => [r.text, r.json]),
    runRecords: world.storage.entries(HITL_KEYSPACE),
    custodyAtRest: world.storage.entries(CUSTODY_KEYSPACE),
    notifications: [...world.notifications, ...world.bot.sent, ...world.webhook.posted],
  });

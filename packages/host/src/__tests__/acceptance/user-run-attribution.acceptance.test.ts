/**
 * CT-4 acceptance — user-origin run attribution through execution (AS-006,
 * AS-039, FR-004, FR-020).
 *
 * A user-origin sync run of a DAG whose nodes require only `app` capabilities
 * is submitted at proxyToWorker with a realm user JWT carrying the sub,
 * entra_oid and entra_tid claims. It crosses an in-process UDS transport into a
 * worker that verifies the signed tenant header and mounts createAuthMiddleware
 * then createRunDagHandler in createRouter's order. The route's deps are the
 * production ones: admission and the sync bracket from composeRunAuthorityWiring,
 * `createContext` from run-composition.ts's createRunContextFactory (which
 * builds the context with createNodeContextForDag) and `executeDag` from its
 * createDagExecutor, which mints each node through the bracket's one minting
 * handle (entry point: adapters/run-composition.ts). Every node runs for real
 * and calls its narrowed handle, so each credential reaches the Graph transport.
 *
 * Fakes sit only at the network, storage and clock edges (identity-fakes.ts):
 * realm, Entra, JWKS and Graph transports, the realm signature verifier and an
 * in-memory Redis. No dep is stubbed and no AuthIdentity, plan or RunAuthority
 * is hand-built. `createContext` and `executeDag` are wrapped only to record
 * what they are handed and return. Neither wrapper changes an answer. The one
 * substituted argument is the AuthorizedRun's minting handle: executeDag is
 * handed it with the broker swapped for an observing Proxy that forwards every
 * call and records each node's Invocation and handle. An executeDag that mints
 * through anything but that handle records no invocation and fails.
 *
 * Supported domain (each row decided below, for both identity models):
 *
 *   initiator            | DAG needs           | outcome
 *   ---------------------+---------------------+---------------------------------------------------------------
 *   realm user (sub,     | app capabilities    | user-app authority carrying initiator{realmSub, oid, tid}; every
 *   entra_oid, entra_tid)| only                | node minted over the agent's own Entra credential; zero
 *                        |                     | on-behalf-of and zero RFC 8693 bodies; one audit record per node
 *                        |                     | with the initiator; every InvocationOrigin is originOf(authority)
 *   team CI token        | the same DAG        | agent authority; audit records carry no initiator (the control
 *                        |                     | an attribution hard-coded in the executor fails)
 *
 * Laws: the inbound realm bearer is retained nowhere and custody holds no
 * record for an app-only run (FR-004); no credential material on the app path
 * (AS-039, FR-022).
 *
 * The wiring, run-composition and run-authority modules are imported per world,
 * so a module that fails to load fails each testcase, never collection. The
 * seam types below are declared here against the CT-1/CT-2 contract, and the
 * production factories are cast to them.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { decodeJwt } from "jose";
import { z } from "zod";
import {
  DAG_INPUT,
  createFetchNode,
  dagId as makeDagId,
  defineDag,
  err,
  gitSha,
  ok,
  runId as makeRunId,
} from "@fuguejs/framework";
import type {
  CapabilityBroker,
  DagDef,
  DagId,
  FrameworkError,
  InvocationOrigin,
  NodeContext,
  Result,
  RunId,
  ScopedCapabilityHandle,
  ScopedLlmMeter,
} from "@fuguejs/framework";
import { proxyToWorker } from "../../supervisor/uds-proxy.js";
import { createAuthMiddleware } from "../../http/middleware/auth.js";
import type { AuthMiddlewareDeps } from "../../http/middleware/auth.js";
import { createRunDagHandler } from "../../http/handlers/run-dag.js";
import type { RunDagDeps } from "../../http/handlers/run-dag.js";
import { createErrorHandler } from "../../http/middleware/error-handler.js";
import type { HostEnv } from "../../http/env.js";
import { createNodeContextForDag } from "../../adapters/node-context-factory.js";
import { createRedisTokenStore } from "../../adapters/token-store.js";
import { parseCapabilityCatalog } from "../../domain/capability-catalog.js";
import { parseHostConfig } from "../../domain/config.js";
import type { HostConfig } from "../../domain/config.js";
import { freeze } from "../../domain/registry.js";
import type { RegisteredDag } from "../../domain/registry.js";
import type { HostState } from "../../domain/host-state.js";
import { initConcurrency } from "../../domain/concurrency.js";
import type { ConcurrencyState } from "../../domain/concurrency.js";
import { initCircuit } from "../../domain/circuit-breaker.js";
import type { CircuitState } from "../../domain/circuit-breaker.js";
import { markTenant } from "../../domain/tenant.js";
import type { Tenant } from "../../domain/tenant.js";
import type { TenantId } from "../../domain/tenant-id.js";
import { TENANT_HEADER_NAME, verifyTenantHeader } from "../../domain/tenant-header.js";
import { formatToken, hashToken } from "../../domain/auth.js";
import type { AuthenticatedUser, Team } from "../../domain/auth.js";
import type { MailSendHandle, SitesReadHandle } from "../../domain/capability-scope.js";
import { epochMsOf } from "../../domain/duration.js";
import type { SharedInfra } from "../../ports.js";
import type {
  AuthorizedRun,
  CapabilityCatalog,
  ComposeRunAuthorityWiringFn,
  GraphTransport,
  OriginOfFn,
  RunAuthority,
  RunMintingAuthority,
  RunStartWiring,
} from "../../domain/run-authority-contract.js";
import {
  createCapturingAuditSink,
  createCapturingLogger,
  createCapturingTracer,
  createFakeRealmVerifier,
  createIdentityTransports,
  createInMemoryRedis,
  createInProcessUdsTransport,
  createSharedInfra,
  identityDeploymentEnv,
} from "./support/identity-fakes.js";
import type {
  CapturingAuditSink,
  CapturingLogger,
  CapturingTracer,
  IdentityDeployment,
  IdentityTransportFakes,
  InMemoryRedis,
  InProcessUdsTransport,
} from "./support/identity-fakes.js";
import {
  assertNoCredentialMaterial,
  capturedSurfaces,
  createCredentialLedger,
  findCredentialMaterial,
} from "./support/credential-sentinel.js";
import type { CredentialLeak, CredentialLedger, Needle } from "./support/credential-sentinel.js";
import {
  ADMIN_TOKEN,
  AGENT_CLIENT,
  AGENT_ENTRA_ID,
  BLUEPRINT,
  ENTRA_TENANT,
  SUPERVISOR_HMAC_KEY,
  TEAM_A,
  TENANT_ID,
  USER_OID,
  USER_SUB,
  createAcceptanceSigners,
  identityDeploymentOf,
  nowSec,
} from "./support/acceptance-world.js";
import type { AcceptanceSigners } from "./support/acceptance-world.js";

// ── Deployment ───────────────────────────────────────────────────────────────

type Model = "agent-id" | "app-registration";
const MODELS: readonly Model[] = ["agent-id", "app-registration"];

const MAIL_SEND = "msgraph:mail.send";
const SITES_READ = "msgraph:sites.read";
type AppCapability = typeof MAIL_SEND | typeof SITES_READ;

/** The parsed test catalog (OOS-004): both capabilities `app`, so a user run of the DAG is user-app. */
const TEST_CATALOG = {
  [MAIL_SEND]: { authority: "app", resource: "graph" },
  [SITES_READ]: { authority: "app", resource: "graph" },
} as const;

/** The realm-side assignment (AGENT_CLIENT_SCOPES): the agent holds both scopes. */
const AGENT_SCOPES = { [AGENT_CLIENT]: [MAIL_SEND, SITES_READ] } as const;

const DAG_ID = "attribution-dag";
const SOCKET_PATH = "/run/fugue/acme.sock";
const FRONTEND_CLIENT = "leaddesk-frontend";
const CLIENT_ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
const CUSTODY_PREFIX = `fugue:${TENANT_ID}:authority:custody:`;
const SITE_TITLE = "Acceptance site";
const TEST_TIMEOUT_MS = 30_000;

/** The initiator a user-app RunAuthority carries (CT-1's Initiator). */
const INITIATOR = { realmSub: USER_SUB, entra: { oid: USER_OID, tid: ENTRA_TENANT } };
/** The initiator an audit record carries (FR-021's flat shape). */
const AUDITED_INITIATOR = { realmSub: USER_SUB, oid: USER_OID, tid: ENTRA_TENANT };
/** originOf of the admitted user-app authority: user origin, the initiator's realm sub, the DAG's agent client. */
const USER_ORIGIN: InvocationOrigin = { kind: "user", sub: USER_SUB, agentClientId: AGENT_CLIENT };
const AGENT_ORIGIN: InvocationOrigin = { kind: "agent", agentClientId: AGENT_CLIENT };

const deploymentFor = (model: Model): IdentityDeployment => ({
  ...identityDeploymentOf({ mappedDags: [DAG_ID] }),
  entra: {
    tenant: ENTRA_TENANT,
    model,
    ...(model === "agent-id" ? { blueprint: BLUEPRINT } : {}),
    agentIdentities: { [AGENT_CLIENT]: AGENT_ENTRA_ID },
  },
});

const envFor = (model: Model): Record<string, string> => ({
  ...identityDeploymentEnv(deploymentFor(model)),
  AGENT_CLIENT_SCOPES: JSON.stringify(AGENT_SCOPES),
});

// ── The DAG: three app-capability nodes, each calling its handle ─────────────

/** The nodes in run order, with the one app capability each requires. */
const NODES = [
  { id: "send", capability: MAIL_SEND },
  { id: "read-site", capability: SITES_READ },
  { id: "send-again", capability: MAIL_SEND },
] as const satisfies readonly { readonly id: string; readonly capability: AppCapability }[];

const NODE_IDS: readonly string[] = NODES.map((n) => n.id);

const MESSAGE = { from: "agent@acme.test", to: "ops@acme.test", subject: "attribution", body: "hello" };

/** Each node's output: its input plus one entry naming what its handle returned. */
const stepSchema = z.record(z.string(), z.string());

/** The minted handle the framework merged into this node's context under its capability name. */
const handleIn = <H>(ctx: unknown, capability: AppCapability): H => {
  const handle: unknown = (ctx as Readonly<Record<string, unknown>>)[capability];
  if (handle === undefined) throw new Error(`the node context carries no ${capability} handle`);
  return handle as H;
};

/** Invoke the capability's one operation, so its credential reaches the Graph transport. */
const operate = async (ctx: unknown, capability: AppCapability): Promise<Result<string, FrameworkError>> => {
  if (capability === MAIL_SEND) {
    const sent = await handleIn<MailSendHandle>(ctx, MAIL_SEND).sendMail(MESSAGE);
    return sent.ok ? ok(sent.value.messageId) : sent;
  }
  const site = await handleIn<SitesReadHandle>(ctx, SITES_READ).readSite("site-1");
  return site.ok ? ok(site.value.title) : site;
};

const sha = gitSha("e".repeat(40));

/** Built per world: a defineDag failure fails a testcase, never collection. */
const attributionDag = (): RegisteredDag => {
  const nodes = Object.fromEntries(
    NODES.map(({ id, capability }) => [
      id,
      createFetchNode({
        id,
        inputSchema: stepSchema,
        outputSchema: stepSchema,
        requires: [capability] as never,
        fetch: async (input: Record<string, string>, ctx: unknown) => {
          const used = await operate(ctx, capability);
          return used.ok ? ok({ ...input, [id]: used.value }) : err(used.error);
        },
      }),
    ]),
  );
  const dag: DagDef = defineDag({
    id: DAG_ID,
    nodes,
    edges: [
      { from: DAG_INPUT, to: "send" },
      { from: "send", to: "read-site" },
      { from: "read-site", to: "send-again" },
    ],
    outputNodeId: "send-again",
  });
  return {
    id: makeDagId(DAG_ID),
    team: TEAM_A,
    route: `/dags/${DAG_ID}/run`,
    dag,
    inputSchema: z.object({ query: z.string() }),
    config: { timeout: 10_000, maxConcurrency: 10, cacheTtlMs: 0, checkpointTtlMs: 3_600_000 },
    meta: { description: "acceptance attribution DAG", version: "1.0" },
    loadedAt: Date.now(),
    sha,
    status: { kind: "healthy" },
    prompts: new Map(),
    modulePath: `/tmp/dags/${TEAM_A}/${DAG_ID}/dag.ts`,
  };
};

// ── The production seams, loaded per world ───────────────────────────────────

/** NodeContextForDag as this contract pins it: the context and the RunAuthority beside it, no origin. */
type NodeContextForDagSeam = {
  readonly ctx: NodeContext;
  readonly authority: RunAuthority;
  readonly meterMintedLlm: ScopedLlmMeter;
};

/** RunDagDeps.createContext: the bracket's RunAuthority in, its context out. */
type CreateContextSeam = (
  registered: RegisteredDag,
  runId: RunId,
  signal: AbortSignal,
  authority: RunAuthority,
) => Promise<NodeContextForDagSeam>;

/** RunDagDeps.executeDag: minting only through mintingAuthorityOf over the bracket's AuthorizedRun. */
type ExecuteDagSeam = (
  dag: DagDef,
  input: unknown,
  ctx: NodeContext,
  run: AuthorizedRun,
  meterMintedLlm: ScopedLlmMeter,
) => Promise<Result<unknown, FrameworkError>>;

type CreateNodeContextForDagSeam = (
  shared: SharedInfra,
  registered: RegisteredDag,
  runId: RunId,
  signal: AbortSignal,
  authority: RunAuthority,
  options: { readonly routedTenant: TenantId },
) => Promise<NodeContextForDagSeam>;

type ProductionSeams = {
  readonly composeRunAuthorityWiring: ComposeRunAuthorityWiringFn;
  readonly createRunContextFactory: (config: HostConfig, sharedInfra: SharedInfra, routedTenant: TenantId) => CreateContextSeam;
  readonly createDagExecutor: (config: HostConfig) => ExecuteDagSeam;
  readonly createNodeContextForDag: CreateNodeContextForDagSeam;
  readonly originOf: OriginOfFn;
};

/**
 * The run path's production factories, imported per world so a load failure
 * fails a testcase, never collection. The run-composition factories and
 * createNodeContextForDag are cast to the seam types this file declares
 * against the CT-1/CT-2 contract, which name the signatures CT-4 pins.
 */
const productionSeams = async (): Promise<ProductionSeams> => {
  const { composeRunAuthorityWiring } = await import("../../adapters/run-authority-wiring.js");
  const composition = await import("../../adapters/run-composition.js");
  const { originOf } = await import("../../domain/run-authority.js");
  return {
    composeRunAuthorityWiring,
    createRunContextFactory: composition.createRunContextFactory as unknown as ProductionSeams["createRunContextFactory"],
    createDagExecutor: composition.createDagExecutor as unknown as ProductionSeams["createDagExecutor"],
    createNodeContextForDag: createNodeContextForDag as unknown as CreateNodeContextForDagSeam,
    originOf,
  };
};

// ── The world ────────────────────────────────────────────────────────────────

/** One node dispatch as the bracket's broker received it. */
type ObservedInvocation = { readonly runId: RunId; readonly nodeId: string; readonly origin: InvocationOrigin };

/** What the production hops were handed and returned, keyed by run id. */
type Observed = {
  readonly contexts: { readonly runId: RunId; readonly authority: RunAuthority; readonly built: NodeContextForDagSeam }[];
  readonly executions: { readonly runId: RunId; readonly run: AuthorizedRun }[];
  readonly invocations: ObservedInvocation[];
  readonly handles: ScopedCapabilityHandle[];
};

type Submitted = {
  readonly status: number;
  readonly text: string;
  readonly json: Readonly<Record<string, unknown>>;
  readonly headers: Readonly<Record<string, string>>;
};

type World = {
  readonly model: Model;
  readonly seams: ProductionSeams;
  readonly dag: RegisteredDag;
  readonly ledger: CredentialLedger;
  readonly fakes: IdentityTransportFakes;
  readonly storage: InMemoryRedis;
  readonly sharedInfra: SharedInfra;
  readonly workerLogger: CapturingLogger;
  readonly proxyLogger: CapturingLogger;
  readonly tracer: CapturingTracer;
  readonly audit: CapturingAuditSink;
  readonly uds: InProcessUdsTransport;
  readonly observed: Observed;
  readonly responses: Submitted[];
  readonly proxyErrors: unknown[];
  readonly teamToken: string;
  readonly realmUserToken: () => Promise<string>;
  readonly submit: (authorization: string) => Promise<Submitted>;
};

let signers: AcceptanceSigners;

beforeAll(async () => {
  signers = await createAcceptanceSigners();
});

const unwrap = <T, E>(r: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E }, what: string): T => {
  if (!r.ok) throw new Error(`${what}: ${JSON.stringify(r.error)}`);
  return r.value;
};

const bearer = (token: string): string => `Bearer ${token}`;

/** The Graph fake answers a site read with a title, so readSite returns a site; every request stays captured. */
const graphWithSites = (graph: GraphTransport): GraphTransport => ({
  request: async (req) => {
    const answered = await graph.request(req);
    return req.method === "GET" && req.url.includes("/sites/") ? { status: 200, json: { displayName: SITE_TITLE } } : answered;
  },
});

/**
 * The bracket's minting handle, observed: a Proxy over its broker that forwards
 * every member to it unchanged and records each dispatch's Invocation and the
 * handle it minted. The origin is the handle's own.
 */
const observedMinting = (minting: RunMintingAuthority, observed: Observed): RunMintingAuthority => {
  const mintFor: CapabilityBroker["mintFor"] = async (inv, requires) => {
    observed.invocations.push({ runId: inv.runId, nodeId: inv.nodeId, origin: inv.origin });
    const minted = await minting.broker.mintFor(inv, requires);
    if (minted.ok) observed.handles.push(minted.value);
    return minted;
  };
  const broker = new Proxy(minting.broker, {
    get: (target, property) => (property === "mintFor" ? mintFor : Reflect.get(target, property, target)),
  });
  return { broker, origin: minting.origin };
};

/**
 * The two production hops, observed: each records what it was handed and
 * returned, and calls the production factory's function with the same
 * arguments. The AuthorizedRun handed on carries the bracket's own kind and
 * authority, and its observed minting handle: the one cast, since only the
 * lifecycle constructs an AuthorizedRun.
 */
const observedHops = (
  seams: ProductionSeams,
  config: HostConfig,
  sharedInfra: SharedInfra,
  observed: Observed,
): { readonly createContext: CreateContextSeam; readonly executeDag: ExecuteDagSeam } => {
  const createContext = seams.createRunContextFactory(config, sharedInfra, TENANT_ID);
  const executeDag = seams.createDagExecutor(config);
  return {
    createContext: async (registered, runId, signal, authority) => {
      const built = await createContext(registered, runId, signal, authority);
      observed.contexts.push({ runId, authority, built });
      return built;
    },
    executeDag: (dag, input, ctx, run, meterMintedLlm) => {
      observed.executions.push({ runId: ctx.runId, run });
      const handedOn = run.kind === "brokered" ? ({ ...run, minting: observedMinting(run.minting, observed) } as AuthorizedRun) : run;
      return executeDag(dag, input, ctx, handedOn, meterMintedLlm);
    },
  };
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

/**
 * The route's deps: admission and the sync bracket from the one wiring, the
 * observed production hops, and in-memory concurrency and circuit state.
 * The hops are typed by the seam types declared here against the CT-1/CT-2
 * contract, so the deps object is cast to RunDagDeps.
 */
const routeDeps = (
  wiring: RunStartWiring,
  hops: ReturnType<typeof observedHops>,
  logger: CapturingLogger,
): RunDagDeps => {
  let concurrency: ConcurrencyState = initConcurrency(50, 10);
  let runCounter = 0;
  const deps = {
    admitRunAuthority: wiring.admitRunAuthority,
    runAuthority: wiring.lifecycle,
    createContext: hops.createContext,
    executeDag: hops.executeDag,
    getConcurrency: () => concurrency,
    setConcurrency: (next: ConcurrencyState) => {
      concurrency = next;
    },
    circuit: circuitStore(),
    circuitConfig: { threshold: 5, windowMs: 60_000 },
    clock: () => Date.now(),
    newRunId: () => makeRunId(`attribution-run-${++runCounter}`),
    logger,
  };
  return deps as unknown as RunDagDeps;
};

/** The worker's fail-closed tenant-header check (host.ts), in front of the app. */
const tenantCheckedWorker =
  (app: Hono<HostEnv>) =>
  (req: Request): Response | Promise<Response> => {
    const outcome = verifyTenantHeader(SUPERVISOR_HMAC_KEY, TENANT_ID, req.headers.get(TENANT_HEADER_NAME) ?? undefined);
    if (outcome.kind === "ok") return app.fetch(req);
    return new Response(JSON.stringify({ error: "tenant principal verification failed", reason: outcome.kind }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  };

const jsonBody = z.record(z.string(), z.unknown());

const buildWorld = async (model: Model): Promise<World> => {
  const seams = await productionSeams();
  const deployment = deploymentFor(model);
  const realm = deployment.realm;
  if (realm === undefined) throw new Error("the CT-4 deployment is brokered");
  const config = unwrap(parseHostConfig(envFor(model)), "host config");
  const catalog: CapabilityCatalog = unwrap(parseCapabilityCatalog(TEST_CATALOG), "test catalog");
  const ledger = createCredentialLedger();
  const fakes = createIdentityTransports({
    ledger,
    realm: { issuer: realm.issuer, signer: signers.realm },
    entra: { tenants: [ENTRA_TENANT], signer: signers.entra },
  });
  const storage = createInMemoryRedis();
  const workerLogger = createCapturingLogger();
  const tracer = createCapturingTracer();
  const audit = createCapturingAuditSink();
  const wiring = unwrap(
    seams.composeRunAuthorityWiring({
      config,
      catalog,
      redis: storage.redis,
      routedTenant: TENANT_ID,
      transports: { ...fakes.transports, graph: graphWithSites(fakes.transports.graph) },
      logger: workerLogger,
      tracer,
      audit: audit.sink,
      now: () => epochMsOf(Date.now()),
    }),
    "composeRunAuthorityWiring",
  );

  const sharedInfra = createSharedInfra({ redis: storage.redis, logger: workerLogger, tracer });
  const observed: Observed = { contexts: [], executions: [], invocations: [], handles: [] };
  const deps = routeDeps(wiring, observedHops(seams, config, sharedInfra, observed), workerLogger);

  const tokenStore = createRedisTokenStore(storage.redis, TENANT_ID, workerLogger);
  const teamToken = formatToken(crypto.getRandomValues(new Uint8Array(32)));
  unwrap(await tokenStore.store(TEAM_A, await hashToken(teamToken), { team: TEAM_A, label: "team-a-ci", createdAt: Date.now() }), "team token");

  const dag = attributionDag();
  const hostState: HostState = { phase: "ready", registry: freeze([dag], sha, Date.now()), lastSyncAt: Date.now(), lastSyncSha: sha };
  const realmJwt: AuthMiddlewareDeps["realmJwt"] = {
    verify: createFakeRealmVerifier(signers.realm),
    expectedIss: realm.issuer,
    expectedAud: realm.audience,
    authorizeUserRun: (user: AuthenticatedUser, dagTeam: Team) => user.teams.includes(dagTeam),
  };
  const app = new Hono<HostEnv>();
  app.onError(createErrorHandler(workerLogger));
  app.use("*", async (c, next) => {
    c.set("hostState", hostState);
    await next();
  });
  app.use("*", createAuthMiddleware({ adminToken: ADMIN_TOKEN, tokenStore, logger: workerLogger, realmJwt }));
  app.post("/dags/:id/run", createRunDagHandler(deps));

  const uds = createInProcessUdsTransport(tenantCheckedWorker(app));
  const proxyLogger = createCapturingLogger();
  const tenant: Tenant = markTenant(TENANT_ID, TEAM_A);
  const responses: Submitted[] = [];
  const proxyErrors: unknown[] = [];

  const submit = async (authorization: string): Promise<Submitted> => {
    const inbound = new Request(`http://fugue.acceptance.test/dags/${DAG_ID}/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: authorization },
      body: JSON.stringify({ query: "acceptance" }),
    });
    const proxied = await proxyToWorker({ hmacKey: SUPERVISOR_HMAC_KEY, transport: uds.transport, logger: proxyLogger }, inbound, tenant, SOCKET_PATH);
    if (!proxied.ok) {
      proxyErrors.push(proxied.error);
      throw new Error(`proxyToWorker failed: ${JSON.stringify(proxied.error)}`);
    }
    const text = await proxied.value.text();
    const raw: unknown = text.length > 0 ? JSON.parse(text) : {};
    const submitted: Submitted = {
      status: proxied.value.status,
      text,
      json: jsonBody.parse(raw),
      headers: Object.fromEntries(proxied.value.headers),
    };
    responses.push(submitted);
    return submitted;
  };

  const realmUserToken = async (): Promise<string> => {
    const token = await signers.realm.sign({
      iss: realm.issuer,
      aud: [realm.audience],
      azp: FRONTEND_CLIENT,
      sub: USER_SUB,
      teams: ["team-a"],
      entra_oid: USER_OID,
      entra_tid: ENTRA_TENANT,
      iat: nowSec(),
      exp: nowSec() + 300,
      jti: ledger.sentinels["realm-user-token"],
    });
    ledger.record("realm-user-token", token);
    return token;
  };

  return {
    model,
    seams,
    dag,
    ledger,
    fakes,
    storage,
    sharedInfra,
    workerLogger,
    proxyLogger,
    tracer,
    audit,
    uds,
    observed,
    responses,
    proxyErrors,
    teamToken,
    realmUserToken,
    submit,
  };
};

// ── Runs ─────────────────────────────────────────────────────────────────────

/** One completed sync run, as the production hops saw it. */
type ObservedRun = {
  readonly submitted: Submitted;
  readonly runId: RunId;
  /** The RunAuthority the route handed createContext. */
  readonly authority: RunAuthority;
  /** The NodeContextForDag createContext returned. */
  readonly context: NodeContextForDagSeam;
  /** The AuthorizedRun the route handed executeDag. */
  readonly authorized: AuthorizedRun;
  readonly invocations: readonly ObservedInvocation[];
};

/** Submit through proxyToWorker; the run completes with every node's output, through exactly one context and one execution. */
const runAs = async (w: World, authorization: string): Promise<ObservedRun> => {
  const before = { contexts: w.observed.contexts.length, executions: w.observed.executions.length };
  const submitted = await w.submit(authorization);
  expect(submitted.status).toBe(200);
  expect(submitted.json.ok).toBe(true);
  expect(submitted.json.data).toEqual({
    query: "acceptance",
    send: "accepted",
    "read-site": SITE_TITLE,
    "send-again": "accepted",
  });
  const contexts = w.observed.contexts.slice(before.contexts);
  const executions = w.observed.executions.slice(before.executions);
  expect(contexts).toHaveLength(1);
  expect(executions).toHaveLength(1);
  const [context] = contexts;
  const [execution] = executions;
  if (context === undefined || execution === undefined) throw new Error("the run reached neither createContext nor executeDag");
  expect(submitted.json.runId).toBe(context.runId);
  expect(execution.runId).toBe(context.runId);
  return {
    submitted,
    runId: context.runId,
    authority: context.authority,
    context: context.built,
    authorized: execution.run,
    invocations: w.observed.invocations.filter((i) => i.runId === context.runId),
  };
};

const brokeredMinting = (run: ObservedRun): RunMintingAuthority => {
  if (run.authorized.kind !== "brokered") throw new Error(`expected a brokered run, got ${run.authorized.kind}`);
  return run.authorized.minting;
};

// ── Audit records ────────────────────────────────────────────────────────────

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The run's mint, reuse and refusal records: brokerAuditPayload's fields, as structured lines on the wiring's audit channel. */
const mintAuditRecords = (w: World, runId: RunId): readonly Readonly<Record<string, unknown>>[] =>
  w.audit.records
    .flatMap((r) => r.args.filter(isRecord))
    .filter((payload) => payload.runId === runId && typeof payload.scope === "string" && typeof payload.nodeId === "string");

/** Exactly one record per node, each an app mint by the DAG's agent client over its Entra identity, attributed as given. */
const expectOneAttributedMintPerNode = (
  w: World,
  runId: RunId,
  attribution: { readonly kind: "user" } | { readonly kind: "agent" },
): void => {
  const records = mintAuditRecords(w, runId);
  expect(records).toHaveLength(NODES.length);
  for (const { id, capability } of NODES) {
    const ofNode = records.filter((r) => r.nodeId === id);
    expect(ofNode).toHaveLength(1);
    const [record] = ofNode;
    expect(record).toMatchObject({ runId, nodeId: id, scope: capability, agentClientId: AGENT_CLIENT, authority: "app", result: "mint" });
    expect(JSON.stringify(record?.entraIdentity)).toContain(AGENT_ENTRA_ID);
    if (attribution.kind === "user") expect(record?.initiator).toEqual(AUDITED_INITIATOR);
    else expect(record?.initiator).toBeUndefined();
  }
  if (attribution.kind === "agent") {
    // No attribution hard-coded below the bracket: the agent run names no person at all.
    expect(JSON.stringify(records)).not.toContain(USER_SUB);
    expect(JSON.stringify(records)).not.toContain(USER_OID);
  }
};

// ── Egress ───────────────────────────────────────────────────────────────────

const realmSubjectOf = (assertion: string): unknown => decodeJwt(assertion).sub;

/** FR-003: every realm request is the agent's own client_credentials mint of entra-exchange and one app capability. */
const expectRealmMintsOnly = (w: World): void => {
  expect(w.fakes.requests.realmToken.length).toBeGreaterThan(0);
  for (const { form } of w.fakes.requests.realmToken) {
    expect(form.grant_type).toBe("client_credentials");
    expect(form.client_id).toBe(AGENT_CLIENT);
    expect(form.subject_token).toBeUndefined();
    expect(form.requested_token_type).toBeUndefined();
    expect(form.audience).toBeUndefined();
    expect([`entra-exchange ${MAIL_SEND}`, `entra-exchange ${SITES_READ}`]).toContain(form.scope ?? "");
  }
};

/**
 * AS-006: the Entra transport sees only the agent's own grants. Every request
 * is a client_credentials grant authenticated by a jwt-bearer client assertion
 * that is the agent's realm assertion or (agent-id) the blueprint's T1 for the
 * agent identity: zero on-behalf-of and zero RFC 8693 bodies, no secret.
 */
const expectAgentOwnEntraGrants = (w: World): void => {
  const t1 = w.ledger.sentinels["t1-token"];
  const realmAssertions = new Set(w.ledger.needles().filter((n) => n.kind === "realm-assertion").map((n) => n.value));
  expect(w.fakes.requests.entraToken.length).toBeGreaterThan(0);
  for (const { form } of w.fakes.requests.entraToken) {
    expect(form.grant_type).toBe("client_credentials");
    expect(form.grant_type).not.toBe(TOKEN_EXCHANGE_GRANT);
    expect(form.requested_token_use).toBeUndefined();
    expect(form.subject_token).toBeUndefined();
    expect(form.client_secret).toBeUndefined();
    expect(form.client_assertion_type).toBe(CLIENT_ASSERTION_TYPE);
    const assertion = form.client_assertion ?? "";
    if (assertion === t1) {
      expect(w.model).toBe("agent-id");
      expect(form.client_id).toBe(AGENT_ENTRA_ID);
      continue;
    }
    expect(realmAssertions.has(assertion)).toBe(true);
    expect(realmSubjectOf(assertion)).toBe(`service-account-${AGENT_CLIENT}`);
    if (w.model === "agent-id") {
      expect(form.client_id).toBe(BLUEPRINT);
      expect(form.fmi_path).toBe(AGENT_ENTRA_ID);
    } else {
      expect(form.client_id).toBe(AGENT_ENTRA_ID);
    }
  }
  expect(w.fakes.onBehalfOfExchanges()).toEqual([]);
};

/** Every downstream request presents the agent's own app credential, one per node operation. */
const expectAgentOwnDownstreamCredentials = (w: World, nodeOperations: number): void => {
  expect(w.fakes.requests.graph).toHaveLength(nodeOperations);
  for (const request of w.fakes.requests.graph) expect(request.bearer).toBe(w.ledger.sentinels["entra-app-access-token"]);
};

// ── Credential scans ─────────────────────────────────────────────────────────

/** The inbound realm bearer a user run was submitted with: its sentinel and every token signed around it. */
const inboundBearerNeedles = (w: World): readonly Needle[] => w.ledger.needles().filter((n) => n.kind === "realm-user-token");

/** Where any needle appears in `values`, named by index, rendering, kind and form, never by value. */
const leaksIn = (values: readonly unknown[], needles: readonly Needle[]): readonly Omit<CredentialLeak, "surface">[] =>
  findCredentialMaterial(capturedSurfaces({ origins: values }), needles).map(({ index, rendering, kind, form }) => ({
    index,
    rendering,
    kind,
    form,
  }));

const logLines = (w: World): readonly unknown[] => [...w.workerLogger.lines, ...w.proxyLogger.lines];

/** Every request body the identity and Graph transports received. */
const egressBodies = (w: World): readonly unknown[] => [
  ...w.fakes.requests.realmToken,
  ...w.fakes.requests.entraToken,
  ...w.fakes.requests.graph,
];

/** The run's HTTP answers: what proxyToWorker returned and what crossed the socket back, response side only. */
const httpResponses = (w: World): readonly unknown[] => [
  ...w.responses,
  ...w.uds.exchanges.map((e) => ({ status: e.status, headers: e.responseHeaders, body: e.body })),
];

// ── Testcases, per identity model ────────────────────────────────────────────

for (const model of MODELS) {
  describe(`CT-4 user-origin run attribution (${model})`, () => {
    test(
      `AS-006: a user-origin run of app-only nodes mints every node over the agent's own Entra credential with zero user-token exchanges, each mint audited once with the initiator's attribution (${model})`,
      async () => {
        const w = await buildWorld(model);
        const run = await runAs(w, bearer(await w.realmUserToken()));
        expect(run.authority).toMatchObject({ kind: "user-app", agentClientId: AGENT_CLIENT, initiator: INITIATOR });
        expectAgentOwnDownstreamCredentials(w, NODES.length);
        expectRealmMintsOnly(w);
        expectAgentOwnEntraGrants(w);
        // No delegated token was presented, so the signing keys were never fetched.
        expect(w.fakes.requests.entraJwks).toEqual([]);
        expectOneAttributedMintPerNode(w, run.runId, { kind: "user" });
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `FR-020: the admitted user-app authority carries the initiator unchanged from createContext through the bracket's minting handle, every InvocationOrigin is originOf of it, and a team-origin run of the same DAG audits no initiator (${model})`,
      async () => {
        const w = await buildWorld(model);
        const userRun = await runAs(w, bearer(await w.realmUserToken()));
        expect(userRun.authority.kind).toBe("user-app");
        expect(userRun.authority).toMatchObject({ agentClientId: AGENT_CLIENT, initiator: INITIATOR, access: { kind: "app" } });
        // createContext and executeDag are handed the one admitted authority: none dropped, swapped or rebuilt.
        expect(userRun.context.authority).toBe(userRun.authority);
        expect(userRun.authorized.authority).toBe(userRun.authority);
        const userAuthority = userRun.authorized.authority;
        if (userAuthority.kind === "unbrokered") throw new Error("expected a brokered user-app authority");
        const userOrigin = w.seams.originOf(userAuthority);
        expect(userOrigin).toEqual(USER_ORIGIN);
        expect(brokeredMinting(userRun).origin).toEqual(userOrigin);
        // Every node minted through the bracket's handle, as the authority's origin.
        expect(userRun.invocations.map((i) => i.nodeId)).toEqual([...NODE_IDS]);
        for (const invocation of userRun.invocations) expect(invocation.origin).toEqual(userOrigin);
        expectOneAttributedMintPerNode(w, userRun.runId, { kind: "user" });

        const teamRun = await runAs(w, bearer(w.teamToken));
        expect(teamRun.authority).toMatchObject({ kind: "agent", agentClientId: AGENT_CLIENT, access: { kind: "app" } });
        expect(teamRun.authority).not.toHaveProperty("initiator");
        expect(teamRun.context.authority).toBe(teamRun.authority);
        expect(teamRun.authorized.authority).toBe(teamRun.authority);
        const teamAuthority = teamRun.authorized.authority;
        if (teamAuthority.kind === "unbrokered") throw new Error("expected a brokered agent authority");
        expect(w.seams.originOf(teamAuthority)).toEqual(AGENT_ORIGIN);
        expect(brokeredMinting(teamRun).origin).toEqual(AGENT_ORIGIN);
        expect(teamRun.invocations.map((i) => i.nodeId)).toEqual([...NODE_IDS]);
        for (const invocation of teamRun.invocations) expect(invocation.origin).toEqual(AGENT_ORIGIN);
        expectOneAttributedMintPerNode(w, teamRun.runId, { kind: "agent" });
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `FR-004: the inbound realm bearer is retained nowhere: not in the RunAuthority, NodeContextForDag or RunMintingAuthority, any realm, Entra or Graph request body, audit record, log line (the proxy's included) or stored key, and custody holds no record for the run (${model})`,
      async () => {
        const w = await buildWorld(model);
        const run = await runAs(w, bearer(await w.realmUserToken()));
        expect(run.authority.kind).toBe("user-app");
        const inbound = inboundBearerNeedles(w);
        // The scan is not vacuous: the signed inbound token itself is a needle beside its sentinel.
        expect(inbound.some((n) => n.value !== w.ledger.sentinels["realm-user-token"])).toBe(true);
        expect(leaksIn([run.authority], inbound)).toEqual([]);
        expect(leaksIn([run.context], inbound)).toEqual([]);
        expect(leaksIn([brokeredMinting(run)], inbound)).toEqual([]);
        expect(leaksIn(egressBodies(w), inbound)).toEqual([]);
        expect(leaksIn(w.audit.records, inbound)).toEqual([]);
        expect(leaksIn(logLines(w), inbound)).toEqual([]);
        expect(leaksIn(w.storage.entries(), inbound)).toEqual([]);
        expect(w.storage.entries(CUSTODY_PREFIX)).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `FR-004: createNodeContextForDag, called directly on the admitted user-app authority, passes it on unchanged with no origin of its own and no inbound bearer, as the route's context does (${model})`,
      async () => {
        const w = await buildWorld(model);
        const run = await runAs(w, bearer(await w.realmUserToken()));
        expect(run.authority.kind).toBe("user-app");
        const directRunId = makeRunId("attribution-direct-context");
        const direct = await w.seams.createNodeContextForDag(
          w.sharedInfra,
          w.dag,
          directRunId,
          new AbortController().signal,
          run.authority,
          { routedTenant: TENANT_ID },
        );
        expect(direct.authority).toBe(run.authority);
        expect(direct.ctx.runId).toBe(directRunId);
        expect(typeof direct.meterMintedLlm).toBe("function");
        expect(Object.keys(direct)).not.toContain("origin");
        expect(run.context.authority).toBe(run.authority);
        expect(Object.keys(run.context)).not.toContain("origin");
        const inbound = inboundBearerNeedles(w);
        expect(leaksIn([direct, run.context], inbound)).toEqual([]);
        expect(w.storage.entries(CUSTODY_PREFIX)).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `AS-039: no credential material on the app path: the inbound realm JWT, realm assertion, T1 and Entra access token, nor any encoding or signature segment of them, appear in the RunAuthority, RunMintingAuthority, any InvocationOrigin, capability handle, audit record, log line, trace span or the run's HTTP response (${model})`,
      async () => {
        const w = await buildWorld(model);
        const run = await runAs(w, bearer(await w.realmUserToken()));
        expect(run.authority.kind).toBe("user-app");
        const minting = brokeredMinting(run);
        // Every credential kind of the app path was issued and used, so the scan below is not vacuous.
        const issued = w.ledger.needles();
        for (const kind of ["realm-user-token", "realm-assertion"] as const) {
          expect(issued.some((n) => n.kind === kind && n.value !== w.ledger.sentinels[kind])).toBe(true);
        }
        expectAgentOwnDownstreamCredentials(w, NODES.length);
        if (model === "agent-id") {
          expect(w.fakes.requests.entraToken.some((r) => r.form.client_assertion === w.ledger.sentinels["t1-token"])).toBe(true);
        }
        expect(w.observed.handles).toHaveLength(NODES.length);
        expect(run.invocations).toHaveLength(NODES.length);
        assertNoCredentialMaterial(
          capturedSurfaces({
            logs: logLines(w),
            audit: w.audit.records,
            spans: w.tracer.spans,
            httpResponses: httpResponses(w),
            errors: w.proxyErrors,
            handles: w.observed.handles.flatMap((h) => [h, ...Object.values(h)]),
            origins: [run.authority, minting, minting.origin, ...run.invocations.map((i) => i.origin)],
          }),
          issued,
        );
      },
      TEST_TIMEOUT_MS,
    );
  });
}

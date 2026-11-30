/**
 * CT-6 acceptance — resume-slice authority scoping (AS-042, FR-026, NFR-010).
 *
 * A resume slice runs only under the authority admitted at run start, checked
 * against the host as it is now (AD-12). Every testcase starts a HITL run on
 * one host, waits until it is suspended at its gate, closes that host, and
 * boots a SECOND host (its own composeRunAuthorityWiring and
 * composeHitlRunService, its own boot catalog, its own registration of the
 * DAG) over the same in-memory Redis: a redeployed host. The run is approved
 * on the second host through POST /runs/:runId/approve, which wakes the
 * resume slice there; GET /runs/:runId on the second host shows how it ended.
 *
 * A brokered host is the shared HITL world (support/hitl-world.ts:
 * proxyToWorker → tenant-checked worker → createAuthMiddleware →
 * createRunDagHandler, createGetRunHandler, createApproveRunHandler; the
 * production notifiers faked only at their transports). An unbrokered host
 * (no REALM_JWT_ISSUER) has no realm user, so the shared world cannot submit
 * to it; this file assembles one from the same production seams, its
 * requests authenticated by the admin token as on a real unbrokered host.
 * Only transports, Redis, the queue backend and the clock are fakes: no plan,
 * authority, run record or catalog value is hand-built. Each brokered host
 * parses its own test catalog with the production parseCapabilityCatalog; an
 * unbrokered host is given no catalog and boots the code catalog as host.ts
 * does when none is handed (bootCapabilityCatalog), which its unbrokered
 * BrokeringNow never consults.
 *
 * The DAG on every host: `draft` (gated) → `send` and `read` (one wave) →
 * `done`, real framework fetch nodes. On a brokered host a node calls the
 * narrowed handle of each mail.send or sites.read requirement; every other
 * requirement is passed through (another provider serves it) and called by
 * nobody. On an unbrokered host no node calls a handle.
 *
 * Drift (each row a testcase; the second host's slice fails
 * authority-unavailable{authority-changed} naming exactly these changes,
 * sorted by capability, before any node runs, with zero realm, Entra, JWKS
 * and Graph egress, custody released):
 *
 *   run admitted on the first host        | second host's boot catalog / brokering      | changes
 *   --------------------------------------+---------------------------------------------+------------------------------------------
 *   app: mail.send, sites.read            | mail.send made delegated                    | mail.send mode-changed
 *   app: mail.send, sites.read            | sites.read removed                          | sites.read removed
 *   app: mail.send; crm:accounts.read     | a crm key added (crm now brokered)          | crm:accounts.read newly-brokered
 *   passed through                        |                                             |
 *   app: mail.send, sites.read            | mail.send's resource now dynamics           | mail.send resource-changed (IN-22)
 *   app: mail.send, sites.read;           | mail.send delegated, sites.read removed,    | crm:accounts.read newly-brokered,
 *   crm:accounts.read passed through      | crm brokered                                | mail.send mode-changed, sites.read removed
 *   delegated: sites.read (delegated),    | sites.read made app                         | sites.read mode-changed; the custody
 *   mail.send (app); custody held         |                                             | credential released
 *   unbrokered (no REALM_JWT_ISSUER):     | REALM_JWT_ISSUER set, catalog mail.send     | mail.send newly-brokered (http and crm,
 *   http, mail.send, crm:accounts.read    |                                             | not brokered there, never reported)
 *
 * No drift (the slice resumes and the run completes on the second host):
 *
 *   an app run on an unchanged brokered host (the remaining nodes mint there)
 *   an unbrokered run on an unchanged unbrokered host (zero egress anywhere)
 *
 * Widening (NFR-010): an app run whose DAG the second host registers with the
 * same nodes and edges (the resume fingerprint still matches) but changed
 * requirements:
 *
 *   `read` newly requires sites.read (a catalog capability the run was not
 *   admitted for): the drift check passes (a name neither admitted nor passed
 *   through is never reported), and `read` fails
 *   authority-unavailable{capability-not-admitted} naming sites.read; the node
 *   never runs, no Graph site is read, and no realm or Entra request names
 *   sites.read.
 *   `read` newly requires `http` (not brokered): the run completes, `read` ran.
 *
 * What these tests decide about shapes (the implementation's freedom ends here):
 * - The failed run record at `fugue:<tenant>:hitl:run:<runId>` carries
 *   `status: {kind: "failed", error}` with `error` the framework's
 *   authority-unavailable: `{kind, scope, agentClientId, cause}`; for drift
 *   `cause: {kind: "authority-changed", changes: [{capability, change}]}`
 *   (authorityChangedError: `scope` is the first change's capability), for
 *   widening `cause: {kind: "capability-not-admitted"}` with `scope` the
 *   refused capability.
 * - GET /runs/:runId of that run: `data.status: "failed"`, `data.error.kind:
 *   "authority-unavailable"`, and a message naming every change as
 *   `<capability> (<change>)` (formatFrameworkError).
 *
 * The wiring and composition modules load per host, so while either is
 * missing each testcase fails on its import, never collection.
 */

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { z } from "zod";
import { DAG_INPUT, createTransformNode, defineDag, ok, runId as makeRunId, withHumanReview } from "@fuguejs/framework";
import type { DagId } from "@fuguejs/framework";
import { proxyToWorker } from "../../supervisor/uds-proxy.js";
import { createAuthMiddleware } from "../../http/middleware/auth.js";
import { createRunDagHandler } from "../../http/handlers/run-dag.js";
import type { RunDagDeps } from "../../http/handlers/run-dag.js";
import { createApproveRunHandler, createGetRunHandler } from "../../http/handlers/runs.js";
import { errorResponse } from "../../http/response.js";
import { createErrorHandler } from "../../http/middleware/error-handler.js";
import type { HostEnv } from "../../http/env.js";
import { createWebhookNotifier } from "../../hitl/adapters/webhook-notifier.js";
import { freeze } from "../../domain/registry.js";
import type { RegisteredDag } from "../../domain/registry.js";
import type { HostState } from "../../domain/host-state.js";
import { initConcurrency } from "../../domain/concurrency.js";
import type { ConcurrencyState } from "../../domain/concurrency.js";
import { initCircuit } from "../../domain/circuit-breaker.js";
import type { CircuitState } from "../../domain/circuit-breaker.js";
import { parseHostConfig } from "../../domain/config.js";
import { createRedisTokenStore } from "../../adapters/token-store.js";
import { markTenant } from "../../domain/tenant.js";
import { TENANT_HEADER_NAME, verifyTenantHeader } from "../../domain/tenant-header.js";
import { epochMsOf } from "../../domain/duration.js";
import type { LogPort } from "../../ports.js";
import type { AdmitRunAuthorityFn, AuthorityChange, CapabilityCatalog, SyncRunBracket } from "../../domain/run-authority-contract.js";
import type { CapabilityDefinitionInput } from "../../domain/capability-catalog.js";
import { bootCapabilityCatalog } from "../../host.js";
import {
  createCapturingAuditSink,
  createCapturingLogger,
  createCapturingTracer,
  createIdentityTransports,
  createInMemoryRedis,
  createInProcessUdsTransport,
  createRecordingWebhookHttp,
  createSharedInfra,
  identityDeploymentEnv,
} from "./support/identity-fakes.js";
import type { CapturedFormPost, InMemoryRedis, IssuedToken } from "./support/identity-fakes.js";
import { createCredentialLedger } from "./support/credential-sentinel.js";
import type { CredentialLedger } from "./support/credential-sentinel.js";
import {
  ADMIN_TOKEN,
  AGENT_CLIENT,
  ENTRA_TENANT,
  SUPERVISOR_HMAC_KEY,
  TEAM_A,
  TENANT_ID,
  identityDeploymentOf,
} from "./support/acceptance-world.js";
import {
  APPROVER,
  MAIL_SEND,
  SITES_READ,
  TEAM_A_GROUP,
  awaitReview,
  awaitStatus,
  buildHitlWorld,
  capabilityNode,
  createHeldQueue,
  createNodeObservation,
  custodyAtRest,
  eventually,
  hitlSigners,
  mentionsRun,
  parseOrFail,
  registeredDag,
  startedRunId,
  statusOf,
  storedRunRecord,
  unwrap,
  useWorldScope,
} from "./support/hitl-world.js";
import type { Exchange, NodeObservation } from "./support/hitl-world.js";

// ── Deployment ───────────────────────────────────────────────────────────────

const TEST_TIMEOUT_MS = 30_000;
const DRIFT_DAG = "ct6-drift";

/** A capability in a namespace no host brokers until a catalog gives `crm` a key. */
const CRM_ACCOUNTS = "crm:accounts.read";
/** The key that makes `crm` a brokered namespace. */
const CRM_CONTACTS = "crm:contacts.read";
/** The framework's built-in HTTP capability: no namespace, never brokered. */
const HTTP = "http";

/**
 * One raw catalog entry: the production entry shape (an AuthorityMode and a
 * CapabilityResource, both required), so a fixture cannot name a mode or a
 * resource the production parser does not know.
 */
type CatalogEntry = CapabilityDefinitionInput;
/** A raw test catalog in the shape the code catalog is written in, parsed by each host with the production parseCapabilityCatalog. */
type RawCatalog = Readonly<Record<string, CatalogEntry>>;

const APP_GRAPH: CatalogEntry = { authority: "app", resource: "graph" };
const DELEGATED_GRAPH: CatalogEntry = { authority: "delegated", resource: "graph" };
const APP_DYNAMICS: CatalogEntry = { authority: "app", resource: "dynamics" };

/** Both Graph capabilities under `app`. */
const APP_CATALOG: RawCatalog = { [MAIL_SEND]: APP_GRAPH, [SITES_READ]: APP_GRAPH };
/** sites.read delegated, mail.send app: the CT-3 catalog. */
const DELEGATING_CATALOG: RawCatalog = { [MAIL_SEND]: APP_GRAPH, [SITES_READ]: DELEGATED_GRAPH };

/** The host env beyond the identity deployment: the owner team's Teams channel, and the agent's scopes (the host's catalog keys). */
const hostEnv = (catalog: RawCatalog): Readonly<Record<string, string>> => ({
  HITL_TEAM_CHANNELS: JSON.stringify({ [TEAM_A_GROUP]: "team-a" }),
  AGENT_CLIENT_SCOPES: JSON.stringify({ [AGENT_CLIENT]: Object.keys(catalog) }),
});

const BASE_URL = "https://fugue.acceptance.test";
const SOCKET_PATH = "/run/fugue/acme.sock";
const WEBHOOK_URL = "https://hooks.acceptance.test/workflows/review";

// ── Wire shapes, parsed (never cast) ─────────────────────────────────────────

/**
 * Every change kind of the production AuthorityChange union, each keyed by
 * itself. When the union gains a kind (a missing key) or loses one (an excess
 * key), this file fails to compile, so the drift rows are revisited with it.
 */
const AUTHORITY_CHANGE_KINDS = {
  "mode-changed": "mode-changed",
  removed: "removed",
  "newly-brokered": "newly-brokered",
  "resource-changed": "resource-changed",
} as const satisfies { readonly [K in AuthorityChange["change"]]: K };

/** One change as the failed run record carries it (the framework's AuthorityChangedCapability: capability and kind only). */
const recordedChangeSchema = z.object({
  capability: z.string(),
  change: z.enum(AUTHORITY_CHANGE_KINDS),
});
type RecordedChange = z.infer<typeof recordedChangeSchema>;

const failedRecordSchema = z
  .object({ status: z.object({ kind: z.literal("failed"), error: z.record(z.string(), z.unknown()) }) })
  .passthrough();
const failedViewSchema = z.object({
  ok: z.literal(true),
  data: z
    .object({
      status: z.literal("failed"),
      error: z.object({ kind: z.literal("authority-unavailable"), message: z.string() }),
    })
    .passthrough(),
});
const jsonObjectSchema = z.record(z.string(), z.unknown());

/** The framework error the run record's failed status carries, as the production decoder stored it. */
const failureOf = (host: Host, runId: string): Readonly<Record<string, unknown>> =>
  parseOrFail(failedRecordSchema, storedRunRecord(host, runId), "the failed run record").status.error;

/** The failure as GET /runs/:runId shows it. */
const failureViewOf = async (host: Host, runId: string) =>
  parseOrFail(failedViewSchema, (await host.getRun(runId)).json, "the failed run status").data.error;

// ── The DAG: real framework nodes ────────────────────────────────────────────

/** What each capability node of the DAG requires. */
type DagShape = { readonly draft: readonly string[]; readonly send: readonly string[]; readonly read: readonly string[] };

/** The requirements whose narrowed handle a node on a brokered host calls; every other requirement is passed through. */
const HANDLED: ReadonlySet<string> = new Set([MAIL_SEND, SITES_READ]);
const NOTHING_HANDLED: ReadonlySet<string> = new Set();

/**
 * The shared capability node (it counts its runs and calls the narrowed handle
 * of each requirement it is built with), built with only the handled
 * requirements and declaring every one: the rest are passed through.
 */
const driftNode = (observe: NodeObservation, id: string, requires: readonly string[], handled: ReadonlySet<string>) => ({
  ...capabilityNode(observe, id, requires.filter((r) => handled.has(r))),
  requires: requires as never,
});

/** `draft` (gated) → `send` and `read` (one wave) → `done`: the same nodes and edges on every host, whatever they require. */
const driftDag = (observe: NodeObservation, shape: DagShape, handled: ReadonlySet<string>): RegisteredDag => {
  const draft = withHumanReview(driftNode(observe, "draft", shape.draft, handled), { prompt: "Send the drafted follow-up?" });
  const send = driftNode(observe, "send", shape.send, handled);
  const read = driftNode(observe, "read", shape.read, handled);
  const done = createTransformNode({ id: "done", inputSchema: z.unknown(), outputSchema: z.unknown(), transform: (input: unknown) => ok({ collected: input }) });
  const dag = defineDag({
    id: DRIFT_DAG,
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
  return registeredDag(DRIFT_DAG, dag, 10_000);
};

// ── Hosts ────────────────────────────────────────────────────────────────────

const scope = useWorldScope();

/** Every request a host's identity and resource transports received. */
type Egress = {
  readonly realm: readonly CapturedFormPost[];
  readonly entra: readonly CapturedFormPost[];
  readonly jwks: readonly string[];
  readonly graph: readonly { readonly method: string; readonly url: string }[];
};

/** What a host redeployed over this one carries: its Redis, its credential ledger and its custody keyring. */
type Carried = {
  readonly storage: InMemoryRedis;
  readonly ledger: CredentialLedger;
  readonly issued?: Map<string, IssuedToken>;
  readonly custodyKeys?: string;
};

type Host = {
  readonly storage: InMemoryRedis;
  readonly observe: NodeObservation;
  readonly egress: Egress;
  readonly carried: Carried;
  /** POST /dags/ct6-drift/run; `delegated` presents the initiator's Entra user token. Resolves to the run id after the 202. */
  readonly start: (presentation?: "delegated") => Promise<string>;
  /** Suspended at its gate, the review card delivered. */
  readonly awaitGate: (runId: string) => Promise<void>;
  readonly approve: (runId: string) => Promise<Exchange>;
  readonly getRun: (runId: string) => Promise<Exchange>;
  readonly close: () => Promise<void>;
};

/** A brokered host's boot (REALM_JWT_ISSUER set): the test catalog it parses and the DAG it registers. */
type BrokeredHostSpec = { readonly brokering: "brokered"; readonly catalog: RawCatalog; readonly dag: DagShape };
/** An unbrokered host's boot (no REALM_JWT_ISSUER): no test catalog, only the DAG it registers. */
type UnbrokeredHostSpec = { readonly brokering: "unbrokered"; readonly dag: DagShape };
type HostSpec = BrokeredHostSpec | UnbrokeredHostSpec;

/** A brokered host: the shared HITL world, every DAG mapped to AGENT_CLIENT; the initiator starts, APPROVER approves. */
const bootBrokeredHost = async (spec: BrokeredHostSpec, over: Carried | undefined, runIdPrefix: string): Promise<Host> => {
  const observe = createNodeObservation();
  const world = await buildHitlWorld(scope, {
    dags: [driftDag(observe, spec.dag, HANDLED)],
    catalog: spec.catalog,
    deployment: identityDeploymentOf({ mappedDags: [DRIFT_DAG] }),
    env: { ...hostEnv(spec.catalog), ...(over?.custodyKeys === undefined ? {} : { DELEGATED_CUSTODY_KEYS: over.custodyKeys }) },
    audit: createCapturingAuditSink().sink,
    storage: over?.storage,
    ledger: over?.ledger,
    issued: over?.issued,
    syncPath: "unreached",
    runIdPrefix,
  });
  return {
    storage: world.storage,
    observe,
    egress: { realm: world.fakes.requests.realmToken, entra: world.calls.entra, jwks: world.fakes.requests.entraJwks, graph: world.graph },
    carried: { storage: world.storage, ledger: world.ledger, issued: world.issued, custodyKeys: world.env.DELEGATED_CUSTODY_KEYS },
    start: async (presentation) =>
      startedRunId(await world.startRun(DRIFT_DAG, presentation === "delegated" ? `Bearer ${await world.entraToken("entra-user-token")}` : undefined)),
    awaitGate: (runId) => awaitReview(world, runId),
    approve: (runId) => world.approve(runId, APPROVER),
    getRun: (runId) => world.getRun(runId),
    close: () => world.close(),
  };
};

/** The production wiring and HITL composition, loaded per host: while either module is missing each testcase fails on its import, not collection. */
const compositionSeams = async () => {
  const { composeRunAuthorityWiring } = await import("../../adapters/run-authority-wiring.js");
  const { composeHitlRunService } = await import("../../adapters/run-composition.js");
  return { composeRunAuthorityWiring, composeHitlRunService };
};

/** What the run route takes from the wiring (admission and the bracket; RunDagDeps declares both from the Phase 4 cut-over on) and the HITL composition. */
type RouteIdentityDeps = Pick<RunDagDeps, "hitl"> & { readonly admitRunAuthority: AdmitRunAuthorityFn; readonly runAuthority: SyncRunBracket };

/** The run route's deps; a HITL DAG never takes the sync path, so reaching it fails the testcase. */
const routeDepsOf = (identity: RouteIdentityDeps, logger: LogPort, runIdPrefix: string): RunDagDeps => {
  let concurrency: ConcurrencyState = initConcurrency(50, 10);
  let runCounter = 0;
  const circuits = new Map<DagId, CircuitState>();
  const unreached = async (): Promise<never> => {
    throw new Error("a HITL DAG must fork to the HITL run service, never the sync path");
  };
  return {
    ...identity,
    createContext: unreached,
    executeDag: unreached,
    getConcurrency: () => concurrency,
    setConcurrency: (next: ConcurrencyState) => {
      concurrency = next;
    },
    circuit: {
      get: (id: DagId) => circuits.get(id) ?? initCircuit(Date.now()),
      set: (id: DagId, s: CircuitState) => {
        circuits.set(id, s);
      },
    },
    circuitConfig: { threshold: 5, windowMs: 60_000 },
    clock: () => Date.now(),
    newRunId: () => makeRunId(`${runIdPrefix}-${++runCounter}`),
    logger,
  } satisfies RunDagDeps;
};

/** Requests through proxyToWorker into host.ts's fail-closed tenant-header check in front of `app`, as the admin. */
const adminForwarder = (app: Hono<HostEnv>) => {
  const uds = createInProcessUdsTransport((req) => {
    const outcome = verifyTenantHeader(SUPERVISOR_HMAC_KEY, TENANT_ID, req.headers.get(TENANT_HEADER_NAME) ?? undefined);
    if (outcome.kind === "ok") return app.fetch(req);
    return new Response(JSON.stringify({ error: "tenant principal verification failed", reason: outcome.kind }), { status: 401 });
  });
  const proxyLogger = createCapturingLogger();
  const tenant = markTenant(TENANT_ID, TEAM_A);
  return async (method: "GET" | "POST", path: string, body?: string): Promise<Exchange> => {
    const headers = { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" };
    const inbound = new Request(`${BASE_URL}${path}`, { method, headers, ...(body === undefined ? {} : { body }) });
    const proxied = await proxyToWorker({ hmacKey: SUPERVISOR_HMAC_KEY, transport: uds.transport, logger: proxyLogger }, inbound, tenant, SOCKET_PATH);
    if (!proxied.ok) throw new Error(`proxyToWorker failed: ${JSON.stringify(proxied.error)}`);
    const text = await proxied.value.text();
    const raw: unknown = text.length > 0 ? JSON.parse(text) : {};
    return { status: proxied.value.status, text, json: parseOrFail(jsonObjectSchema, raw, "an HTTP response body") };
  };
};

/**
 * The unbrokered host's run path as host.ts composes it: the boot catalog
 * host.ts parses when none is handed, one composeRunAuthorityWiring over the
 * identity fakes (an unbrokered config, so its boot BrokeringNow is
 * unbrokered) and one composeHitlRunService, the HITL queue worker started,
 * the review card rendered by the production webhook notifier faked only at
 * WebhookHttp.
 */
const composeUnbrokeredRunPath = async (spec: UnbrokeredHostSpec, over: Carried | undefined) => {
  const { composeRunAuthorityWiring, composeHitlRunService } = await compositionSeams();
  const signers = await hitlSigners();
  const config = unwrap(parseHostConfig(identityDeploymentEnv(identityDeploymentOf({ brokered: false, mappedDags: [] }))), "host config");
  const catalog: CapabilityCatalog = unwrap(bootCapabilityCatalog({}), "the boot catalog");
  const ledger = over?.ledger ?? createCredentialLedger();
  const storage = over?.storage ?? createInMemoryRedis();
  const fakes = createIdentityTransports({ ledger, realm: { issuer: "", signer: signers.realm }, entra: { tenants: [ENTRA_TENANT], signer: signers.entra } });
  const logger = createCapturingLogger();
  const tracer = createCapturingTracer();
  const audit = createCapturingAuditSink().sink;
  const now = () => epochMsOf(Date.now());
  const wiring = unwrap(
    composeRunAuthorityWiring({ config, catalog, redis: storage.redis, routedTenant: TENANT_ID, transports: fakes.transports, logger, tracer, audit, now }),
    "composeRunAuthorityWiring",
  );
  const observe = createNodeObservation();
  const registered = driftDag(observe, spec.dag, NOTHING_HANDLED);
  const hostState: HostState = { phase: "ready", registry: freeze([registered], registered.sha, Date.now()), lastSyncAt: Date.now(), lastSyncSha: registered.sha };
  const queue = createHeldQueue();
  const webhook = createRecordingWebhookHttp();
  const sharedInfra = createSharedInfra({ redis: storage.redis, logger, tracer });
  const { service, runQueue } = composeHitlRunService(
    { config, sharedInfra, routedTenant: TENANT_ID, logger, runAuthority: wiring, queueBackend: queue.backend, getHostState: () => hostState, audit },
    queue.backend,
    createWebhookNotifier({ webhookUrl: WEBHOOK_URL, approvalBaseUrl: BASE_URL }, webhook),
  );
  const worker = runQueue.startWorker(service.processRun, { concurrency: 2 });
  return { ledger, storage, fakes, logger, wiring, observe, hostState, queue, webhook, service, worker };
};

/** An unbrokered host (no REALM_JWT_ISSUER: no realm user, no capability brokering); every request is the admin's. */
const bootUnbrokeredHost = async (spec: UnbrokeredHostSpec, over: Carried | undefined, runIdPrefix: string): Promise<Host> => {
  const run = await composeUnbrokeredRunPath(spec, over);
  const { storage, logger, service, queue, worker, webhook, fakes } = run;
  const app = new Hono<HostEnv>();
  app.onError(createErrorHandler(logger));
  app.use("*", async (c, next) => {
    c.set("hostState", run.hostState);
    await next();
  });
  app.use("*", createAuthMiddleware({ adminToken: ADMIN_TOKEN, tokenStore: createRedisTokenStore(storage.redis, TENANT_ID, logger), logger }));
  const identity = { hitl: service, admitRunAuthority: run.wiring.admitRunAuthority, runAuthority: run.wiring.lifecycle };
  app.post("/dags/:id/run", createRunDagHandler(routeDepsOf(identity, logger, runIdPrefix)));
  app.get("/runs/:runId", createGetRunHandler({ hitl: service }));
  app.post("/runs/:runId/approve", createApproveRunHandler({ hitl: service }));
  app.notFound((c) => errorResponse(c, 404, "not-found", "No route"));
  const forward = adminForwarder(app);
  let closed = false;
  const host: Host = {
    storage,
    observe: run.observe,
    egress: { realm: fakes.requests.realmToken, entra: fakes.requests.entraToken, jwks: fakes.requests.entraJwks, graph: fakes.requests.graph },
    carried: { storage, ledger: run.ledger },
    start: async (presentation) => {
      if (presentation === "delegated") throw new Error("an unbrokered host admits no delegated run");
      return startedRunId(await forward("POST", `/dags/${DRIFT_DAG}/run`, JSON.stringify({ query: "acceptance" })));
    },
    awaitGate: (runId) =>
      eventually(`run ${runId} is suspended and its review card is delivered`, async () =>
        (await statusOf(host, runId)) === "suspended" && webhook.posted.some((p) => mentionsRun(p.body, runId)),
      ),
    approve: (runId) => forward("POST", `/runs/${runId}/approve`, JSON.stringify({ decision: "approve" })),
    getRun: (runId) => forward("GET", `/runs/${runId}`),
    close: async () => {
      if (closed) return;
      closed = true;
      await queue.release();
      await worker.close();
      await queue.backend.close();
    },
  };
  return scope.track(host);
};

const bootHost = (spec: HostSpec, over: Carried | undefined, runIdPrefix: string): Promise<Host> =>
  spec.brokering === "brokered" ? bootBrokeredHost(spec, over, runIdPrefix) : bootUnbrokeredHost(spec, over, runIdPrefix);

// ── The redeployment ─────────────────────────────────────────────────────────

type Redeployment = {
  readonly first: HostSpec & { readonly presentation?: "delegated" };
  readonly second: HostSpec;
};

type Redeployed = {
  readonly runId: string;
  readonly first: Host;
  readonly second: Host;
  /** The run's custody record at rest when the first host closed. */
  readonly custodyAtSuspension: readonly { readonly key: string; readonly value: string }[];
};

/** Start on the first host, suspend at the gate, close it, boot the second over the same Redis, and approve there (200). */
const suspendThenRedeploy = async ({ first, second }: Redeployment): Promise<Redeployed> => {
  const firstHost = await bootHost(first, undefined, "ct6-drift-run");
  const runId = await firstHost.start(first.presentation);
  await firstHost.awaitGate(runId);
  const custodyAtSuspension = custodyAtRest(firstHost, runId);
  await firstHost.close();
  const secondHost = await bootHost(second, firstHost.carried, "ct6-drift-run-redeployed");
  const approved = await secondHost.approve(runId);
  expect(approved.status).toBe(200);
  return { runId, first: firstHost, second: secondHost, custodyAtSuspension };
};

const expectNoEgress = (egress: Egress): void => {
  expect(egress.realm).toEqual([]);
  expect(egress.entra).toEqual([]);
  expect(egress.jwks).toEqual([]);
  expect(egress.graph).toEqual([]);
};

/** The slice failed authority-changed naming exactly `changes`, before any node ran, with no egress and custody released. */
const expectAuthorityChanged = async (redeployed: Redeployed, changes: readonly [RecordedChange, ...RecordedChange[]], agentClientId: unknown): Promise<void> => {
  const { runId, second } = redeployed;
  await awaitStatus(second, runId, "failed");
  expect(failureOf(second, runId)).toEqual({
    kind: "authority-unavailable",
    scope: changes[0].capability,
    agentClientId,
    cause: { kind: "authority-changed", changes: [...changes] },
  });
  const view = await failureViewOf(second, runId);
  for (const { capability, change } of changes) expect(view.message).toContain(`${capability} (${change})`);
  expect([...second.observe.nodeRuns.keys()]).toEqual([]);
  expectNoEgress(second.egress);
  await eventually(`run ${runId}'s custody is released`, () => custodyAtRest(second, runId).length === 0);
};

// ── Shapes and hosts per row ─────────────────────────────────────────────────

/** An app run touching both Graph capabilities. */
const GRAPH_DAG: DagShape = { draft: [MAIL_SEND], send: [MAIL_SEND], read: [SITES_READ] };
/** An app run whose `read` passes crm:accounts.read through. */
const CRM_DAG: DagShape = { draft: [MAIL_SEND], send: [MAIL_SEND], read: [CRM_ACCOUNTS] };
/** An app run touching both Graph capabilities and passing crm:accounts.read through. */
const MIXED_DAG: DagShape = { draft: [MAIL_SEND], send: [MAIL_SEND], read: [SITES_READ, CRM_ACCOUNTS] };
/** A delegated run: `draft` and `read` read the site on the initiator's behalf, `send` mails as the agent. */
const DELEGATED_DAG: DagShape = { draft: [SITES_READ], send: [MAIL_SEND], read: [SITES_READ] };
/** A run admitted unbrokered: every requirement passed through. */
const UNBROKERED_DAG: DagShape = { draft: [HTTP], send: [MAIL_SEND], read: [CRM_ACCOUNTS] };
/** An app run whose `read` requires nothing at admission. */
const NARROW_DAG: DagShape = { draft: [MAIL_SEND], send: [MAIL_SEND], read: [] };

const brokered = (catalog: RawCatalog, dag: DagShape): BrokeredHostSpec => ({ brokering: "brokered", catalog, dag });
const unbrokered = (dag: DagShape): UnbrokeredHostSpec => ({ brokering: "unbrokered", dag });

// ── Drift: the slice fails before any node runs ──────────────────────────────

describe("CT-6 drift at a resume slice", () => {
  test(
    "AS-042: a suspended app run whose capability the redeployed host's catalog made delegated fails authority-changed{mail.send mode-changed} before any node runs, with zero realm and Entra egress",
    async () => {
      const redeployed = await suspendThenRedeploy({
        first: brokered(APP_CATALOG, GRAPH_DAG),
        second: brokered({ [MAIL_SEND]: DELEGATED_GRAPH, [SITES_READ]: APP_GRAPH }, GRAPH_DAG),
      });
      await expectAuthorityChanged(redeployed, [{ capability: MAIL_SEND, change: "mode-changed" }], AGENT_CLIENT);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "AS-042: a suspended app run whose capability the redeployed host's catalog removed fails authority-changed{sites.read removed} before any node runs, with zero realm and Entra egress",
    async () => {
      const redeployed = await suspendThenRedeploy({
        first: brokered(APP_CATALOG, GRAPH_DAG),
        second: brokered({ [MAIL_SEND]: APP_GRAPH }, GRAPH_DAG),
      });
      await expectAuthorityChanged(redeployed, [{ capability: SITES_READ, change: "removed" }], AGENT_CLIENT);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "AS-042: a suspended app run that passed crm:accounts.read through fails authority-changed{crm:accounts.read newly-brokered} once the redeployed host brokers the crm namespace",
    async () => {
      const redeployed = await suspendThenRedeploy({
        first: brokered(APP_CATALOG, CRM_DAG),
        second: brokered({ ...APP_CATALOG, [CRM_CONTACTS]: APP_DYNAMICS }, CRM_DAG),
      });
      await expectAuthorityChanged(redeployed, [{ capability: CRM_ACCOUNTS, change: "newly-brokered" }], AGENT_CLIENT);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-026: a suspended app run whose capability's resource the redeployed host's catalog changed fails authority-changed{mail.send resource-changed} before any node runs",
    async () => {
      const redeployed = await suspendThenRedeploy({
        first: brokered(APP_CATALOG, GRAPH_DAG),
        second: brokered({ [MAIL_SEND]: APP_DYNAMICS, [SITES_READ]: APP_GRAPH }, GRAPH_DAG),
      });
      await expectAuthorityChanged(redeployed, [{ capability: MAIL_SEND, change: "resource-changed" }], AGENT_CLIENT);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-026: every change at once is named, exactly and sorted by capability: crm:accounts.read newly-brokered, mail.send mode-changed, sites.read removed",
    async () => {
      const redeployed = await suspendThenRedeploy({
        first: brokered(APP_CATALOG, MIXED_DAG),
        second: brokered({ [MAIL_SEND]: DELEGATED_GRAPH, [CRM_CONTACTS]: APP_DYNAMICS }, MIXED_DAG),
      });
      await expectAuthorityChanged(
        redeployed,
        [
          { capability: CRM_ACCOUNTS, change: "newly-brokered" },
          { capability: MAIL_SEND, change: "mode-changed" },
          { capability: SITES_READ, change: "removed" },
        ],
        AGENT_CLIENT,
      );
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-026: a suspended delegated run whose delegated capability the redeployed host made app fails authority-changed{sites.read mode-changed} with no custody redeem, and its custody is released",
    async () => {
      const redeployed = await suspendThenRedeploy({
        first: { ...brokered(DELEGATING_CATALOG, DELEGATED_DAG), presentation: "delegated" },
        second: brokered(APP_CATALOG, DELEGATED_DAG),
      });
      expect(redeployed.custodyAtSuspension.map((e) => parseOrFail(jsonObjectSchema, JSON.parse(e.value), "the custody record").kind)).toEqual(["held"]);
      await expectAuthorityChanged(redeployed, [{ capability: SITES_READ, change: "mode-changed" }], AGENT_CLIENT);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-026: a run admitted unbrokered resumes on a host with REALM_JWT_ISSUER and fails authority-changed naming only its brokered-namespace requirement (mail.send newly-brokered; http and crm never reported)",
    async () => {
      const redeployed = await suspendThenRedeploy({
        first: unbrokered(UNBROKERED_DAG),
        second: brokered({ [MAIL_SEND]: APP_GRAPH }, UNBROKERED_DAG),
      });
      expectNoEgress(redeployed.first.egress);
      await expectAuthorityChanged(redeployed, [{ capability: MAIL_SEND, change: "newly-brokered" }], expect.any(String));
    },
    TEST_TIMEOUT_MS,
  );
});

// ── No drift: the slice resumes ──────────────────────────────────────────────

describe("CT-6 unchanged host", () => {
  test(
    "FR-026: a suspended app run resumed by an unchanged redeployed host completes, its remaining nodes minting there and draft not re-run",
    async () => {
      const { runId, second } = await suspendThenRedeploy({
        first: brokered(APP_CATALOG, GRAPH_DAG),
        second: brokered(APP_CATALOG, GRAPH_DAG),
      });
      await awaitStatus(second, runId, "completed");
      expect(Object.fromEntries(second.observe.nodeRuns)).toEqual({ send: 1, read: 1 });
      expect(second.egress.graph.filter((g) => g.method === "POST")).toHaveLength(1);
      expect(second.egress.graph.filter((g) => g.method === "GET" && g.url.includes("/sites/"))).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-026: a suspended delegated run resumed by an unchanged redeployed host completes, its custody redeemed once",
    async () => {
      const { runId, second, custodyAtSuspension } = await suspendThenRedeploy({
        first: { ...brokered(DELEGATING_CATALOG, DELEGATED_DAG), presentation: "delegated" },
        second: brokered(DELEGATING_CATALOG, DELEGATED_DAG),
      });
      expect(custodyAtSuspension.map((e) => parseOrFail(jsonObjectSchema, JSON.parse(e.value), "the custody record").kind)).toEqual(["held"]);
      // Custody is read before the status on every poll: the executor persists completion
      // before the lifecycle releases, so custody gone while the run is not yet completed
      // is a release before completion.
      const releasedBeforeCompletion: string[] = [];
      await eventually(`run ${runId} is completed`, async () => {
        const held = custodyAtRest(second, runId).length > 0;
        const status = await statusOf(second, runId);
        if (!held && status !== "completed") releasedBeforeCompletion.push(status);
        return status === "completed";
      });
      expect(releasedBeforeCompletion).toEqual([]);
      expect(Object.fromEntries(second.observe.nodeRuns)).toEqual({ send: 1, read: 1 });
      expect(second.egress.entra.filter((r) => r.form.grant_type === "refresh_token")).toHaveLength(1);
      expect(second.egress.graph.filter((g) => g.method === "GET" && g.url.includes("/sites/"))).toHaveLength(1);
      await eventually(`run ${runId}'s custody is released`, () => custodyAtRest(second, runId).length === 0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-026: a run admitted unbrokered resumed by an unchanged unbrokered host completes, every requirement still passed through, with zero egress on either host",
    async () => {
      const { runId, first, second } = await suspendThenRedeploy({
        first: unbrokered(UNBROKERED_DAG),
        second: unbrokered(UNBROKERED_DAG),
      });
      await awaitStatus(second, runId, "completed");
      expect(Object.fromEntries(second.observe.nodeRuns)).toEqual({ send: 1, read: 1 });
      expectNoEgress(first.egress);
      expectNoEgress(second.egress);
    },
    TEST_TIMEOUT_MS,
  );
});

// ── Widening: a resumed slice cannot exceed the admitted authority ───────────

describe("CT-6 widening at a resume slice", () => {
  test(
    "FR-026: a resumed slice cannot widen the admitted authority: a node of a re-registered DAG (same nodes and edges) newly requiring a catalog capability the run was not admitted for fails authority-unavailable{capability-not-admitted} naming it and never runs, no Graph site is read, and no realm or Entra request names it",
    async () => {
      const { runId, second } = await suspendThenRedeploy({
        first: brokered(APP_CATALOG, NARROW_DAG),
        second: brokered(APP_CATALOG, { ...NARROW_DAG, read: [SITES_READ] }),
      });
      await awaitStatus(second, runId, "failed");
      expect(failureOf(second, runId)).toEqual({
        kind: "authority-unavailable",
        scope: SITES_READ,
        agentClientId: AGENT_CLIENT,
        cause: { kind: "capability-not-admitted" },
      });
      expect((await failureViewOf(second, runId)).message).toContain(SITES_READ);
      expect(second.observe.nodeRuns.get("read")).toBeUndefined();
      expect(second.egress.graph.filter((g) => g.method === "GET" && g.url.includes("/sites/"))).toEqual([]);
      expect(JSON.stringify([...second.egress.realm, ...second.egress.entra])).not.toContain(SITES_READ);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-026: a resumed slice cannot widen the admitted authority: a node of a re-registered DAG (same nodes and edges) newly requiring the not-brokered http capability still runs, and the run completes",
    async () => {
      const { runId, second } = await suspendThenRedeploy({
        first: brokered(APP_CATALOG, NARROW_DAG),
        second: brokered(APP_CATALOG, { ...NARROW_DAG, read: [HTTP] }),
      });
      await awaitStatus(second, runId, "completed");
      expect(second.observe.nodeRuns.get("read")).toBe(1);
    },
    TEST_TIMEOUT_MS,
  );
});

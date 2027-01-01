/**
 * The acceptance world for run-start admission: one assembly of the production
 * run path over the identity fakes, shared by the CT-1 behaviour and budget
 * files so both submit through exactly the same path.
 *
 * A submission enters at proxyToWorker, crosses an in-process UDS transport
 * into a worker that applies host.ts's fail-closed tenant-header check, and is
 * served by an app mounting createAuthMiddleware then createRunDagHandler in
 * createRouter's order. The route's identity deps come from
 * composeRunAuthorityWiring over the fake transports, the production config
 * parser and a test catalog parsed by the production catalog parser (OOS-004):
 * nothing in admission is stubbed, no AuthIdentity, plan or authority is
 * hand-built. createContext, executeDag, hitl.startRun and setConcurrency are
 * recording observation points; refusals serialize through errorResponse.
 *
 * Those five production seams (RunPathSeams) are injected by each acceptance
 * file, never imported here: they are loaded in one place
 * (run-path-seams.ts's loadRunPathSeams), and this module only assembles them.
 * The worker harness
 * (workerHarness, realmJwtDeps) and the forwarder (createForwarder) are the one
 * request path every world is assembled over; the HITL world hands them its
 * own production imports and mounts its runs routes beside the run route.
 *
 * Two variants of one path: the behaviour variant mints a CI token per named
 * team; the lean variant (the AS-036 budget) mints none, so its setup carries
 * nothing the budget does not measure.
 *
 * The wiring module and the catalog parser load when a world is built, so a
 * failure to load either fails the testcase building it, never collection.
 */

import { Hono } from "hono";
import type { Context, Next } from "hono";
import { createFetchNode, dagId as makeDagId, defineLinearDag, err, gitSha, nodeId as makeNodeId, ok, runId as makeRunId, withHumanReview } from "@fuguejs/framework";
import type { Capability, DagId, GitSha, Result, RunId } from "@fuguejs/framework";
import { z } from "zod";
import type { AuthMiddlewareDeps } from "../../../http/middleware/auth.js";
import type { RunDagDeps } from "../../../http/handlers/run-dag.js";
import { createErrorHandler } from "../../../http/middleware/error-handler.js";
import type { HostEnv } from "../../../http/env.js";
import { freeze } from "../../../domain/registry.js";
import type { RegisteredDag } from "../../../domain/registry.js";
import type { HostState } from "../../../domain/host-state.js";
import { initConcurrency } from "../../../domain/concurrency.js";
import type { ConcurrencyState } from "../../../domain/concurrency.js";
import { initCircuit } from "../../../domain/circuit-breaker.js";
import type { CircuitState } from "../../../domain/circuit-breaker.js";
import { parseHostConfig } from "../../../domain/config.js";
import type { HostConfig } from "../../../domain/config.js";
import { createRedisTokenStore, tokenStoreRedisOf } from "../../../adapters/token-store.js";
import { KEYED_TOKEN_POSTURE } from "../../fixtures/team-token.js";
import { markTenant } from "../../../domain/tenant.js";
import type { Tenant, TenantId } from "../../../domain/tenant.js";
import { tenantId as parseTenantId } from "../../../domain/tenant-id.js";
import { deriveWorkerHmacKey, TENANT_HEADER_NAME, verifyTenantHeader } from "../../../domain/tenant-header.js";
import { canonicalTeam, formatToken } from "../../../domain/auth.js";
import type { AuthenticatedUser, Team } from "../../../domain/auth.js";
import { epochMsOf } from "../../../domain/duration.js";
import type { HitlRedisPort, LogPort, RedisPort, TokenStorePort } from "../../../ports.js";
import type {
  AdmitRunAuthorityFn,
  AdmittedRun,
  AuthorizedRun,
  CapabilityCatalog,
  ComposeRunAuthorityWiringFn,
  DelegatedAuthorizationHeaderName,
  DelegatedTokenInvalidReason,
  Initiator,
  RunAuthorityIdentity,
  RunStartWiring,
  SyncRunBracket,
} from "../../../domain/run-authority-contract.js";
import { parseEntraObjectId, parseEntraTenantId } from "../../../domain/entra-guid.js";
import { parseRealmSubject } from "../../../domain/jwt-validation.js";
import type { brokerAuditPayload } from "../../../adapters/broker-audit.js";
import { isRecord, parseOrFail, unwrap } from "./parse.js";
import { REALM_ASSERTION_KID, createIdentityTransports } from "./identity-transports.js";
import { createCapturingAuditSink, createCapturingLogger, createCapturingTracer } from "./capturing-sinks.js";
import { createFakeRealmVerifier, createJwtSigner } from "./jwt-signer.js";
import { createInMemoryRedis } from "./in-memory-redis.js";
import { createInProcessUdsTransport } from "./in-process-uds.js";
import { identityDeploymentEnv } from "./identity-deployment.js";
import type { AuditCall, CapturingLogger, CapturingTracer } from "./capturing-sinks.js";
import type { CapturedFormPost } from "./entra-token-endpoint.js";
import type { IdentityTransportFakes, IdentityTransportOptions } from "./identity-transports.js";
import type { IdentityDeployment } from "./identity-deployment.js";
import type { InMemoryRedis } from "./in-memory-redis.js";
import type { InProcessUdsTransport } from "./in-process-uds.js";
import type { JwtClaims, JwtSigner } from "./jwt-signer.js";
import { createCredentialLedger } from "./credential-sentinel.js";
import type { CredentialKind, CredentialLedger } from "./credential-sentinel.js";

// ── The deployment ───────────────────────────────────────────────────────────

export const DELEGATED_HEADER: DelegatedAuthorizationHeaderName = "X-Fugue-Delegated-Authorization";

/** The acceptance realm: its issuer, the audience its user tokens carry, and its token endpoint. */
export const ACCEPTANCE_REALM = {
  issuer: "https://realm.acceptance.test/realms/fugue",
  audience: "fugue-host",
  tokenUrl: "https://realm.acceptance.test/realms/fugue/protocol/openid-connect/token",
} as const;
export const ADMIN_TOKEN = "acceptance-admin-token-0123456789abcdef";

export const ENTRA_TENANT = "3f6c1a52-8d4e-4b7a-9c21-5e0d7f8a9b10";
export const BLUEPRINT = "b1e2c3d4-5f60-4718-a9b0-c1d2e3f4a5b6";
export const AGENT_ENTRA_ID = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
export const ALLOWED_CLIENT = "c0ffee00-1234-4abc-8def-0123456789ab";
/** The delegation leg's scope (DELEGATED_SCOPE) when a deployment shape names none. */
export const DELEGATED_SCOPE = "access_agent";

/** The brokered Graph capabilities the acceptance DAGs require: one app, one delegated in the HITL and authority catalogs. */
export const MAIL_SEND = "msgraph:mail.send";
export const SITES_READ = "msgraph:sites.read";

/** The raw test catalog (OOS-004) of the two Graph capabilities: mail.send by the agent's app, sites.read delegated. */
export const GRAPH_CATALOG = {
  [MAIL_SEND]: { authority: "app", resource: "graph" },
  [SITES_READ]: { authority: "delegated", resource: "graph", permissions: ["Sites.Read.All"] },
} as const;

/** The scope every app Graph credential the Entra fake issues is for. */
export const GRAPH_DEFAULT_SCOPE = "https://graph.microsoft.com/.default";

/** The scope a delegated sites.read credential is requested for: exactly its catalog permissions, never `.default` (ADR-0106). */
export const SITES_READ_DELEGATED_SCOPE = "https://graph.microsoft.com/Sites.Read.All";

/** The scopes the realm assigns AGENT_CLIENT: the app and the delegated capability the acceptance DAGs require. */
const AGENT_SCOPES: readonly string[] = [MAIL_SEND, "msgraph:calendar.read"];

export const AGENT_CLIENT = "fugue-agent-mail";
export const USER_SUB = "realm-user-7f3a";
export const USER_OID = "0a1b2c3d-4e5f-4a6b-9c7d-8e9f0a1b2c3d";
/** The realm client a user's browser session is issued for: every realm user token's azp. */
export const FRONTEND_CLIENT = "leaddesk-frontend";

export const SUPERVISOR_HMAC_KEY = "acceptance-supervisor-hmac-key-0123456789";
/** The worker socket proxyToWorker forwards to (the in-process UDS transport accepts any path). */
export const SOCKET_PATH = "/run/fugue/acme.sock";
/** The routed tenant's team, which owns the acceptance DAGs. */
export const TEAM_A = canonicalTeam("team-a");

export const TENANT_ID: TenantId = unwrap(parseTenantId("acme"), "tenant id");
const TENANT: Tenant = markTenant(TENANT_ID, TEAM_A);

export const nowSec = (): number => Math.floor(Date.now() / 1000);

/** The Entra identity models a deployment's agent identity can take. */
export type EntraIdentityModel = NonNullable<NonNullable<IdentityDeployment["entra"]>["model"]>;

/** Every Entra identity model, in the order the per-model suites iterate them. */
export const ENTRA_IDENTITY_MODELS: readonly EntraIdentityModel[] = ["agent-id", "app-registration"];

/** Entra token requests one cold acquisition makes: blueprint then agent identity (agent-id), or the app alone. */
export const ENTRA_STEPS: Readonly<Record<EntraIdentityModel, number>> = { "agent-id": 2, "app-registration": 1 };

/**
 * The audience a user's delegated Entra token is issued for (INV-5): the
 * agent's own blueprint under agent-id (BLUEPRINT, the acceptance agent's,
 * unless given), the agent's own app under app-registration.
 */
export const delegatedAudienceOf = (model: EntraIdentityModel, agentEntraId: string, agentBlueprint: string = BLUEPRINT): string =>
  model === "agent-id" ? agentBlueprint : agentEntraId;

/** The identity a team CI token's run is admitted under: team-a's CI token. */
export const TEAM_IDENTITY: RunAuthorityIdentity = { kind: "team", team: TEAM_A, label: "team-a-ci" };

/** The LLM meter a capability-authority minting is handed: no LLM capability is minted on that path, so a call fails the testcase. */
export const NO_LLM_METER = (): never => {
  throw new Error("no LLM capability is minted on the capability authority path");
};

// ── Keys, token requests and audit records every world reads ─────────────────

/** The production custody keyspace under the routed tenant, and a run's custody key in it. */
export const CUSTODY_KEYSPACE = `fugue:${TENANT_ID}:authority:custody:`;
export const custodyKeyOf = (runId: string): string => `${CUSTODY_KEYSPACE}${runId}`;

/** The key id retireCustodyKid stamps on a record: one no keyring of a world holds. */
export const RETIRED_CUSTODY_KID = "retired-kid";

const heldRecordSchema = z.object({ kind: z.literal("held"), sealed: z.object({ kid: z.string() }).passthrough() }).passthrough();

/**
 * The held custody record at `key`, its sealed credential's kid replaced by
 * RETIRED_CUSTODY_KID with its TTL kept: a record that is present and reads as
 * held, but that the keyring cannot open (as after its key was retired).
 */
export const retireCustodyKid = async (storage: Pick<InMemoryRedis, "redis" | "ttlSecOf">, key: string): Promise<void> => {
  const stored = unwrap(await storage.redis.get(key), "custody read");
  if (stored === null) throw new Error(`retiring a custody kid needs a held custody record at ${key}`);
  const held = heldRecordSchema.parse(JSON.parse(stored));
  const retired = JSON.stringify({ ...held, sealed: { ...held.sealed, kid: RETIRED_CUSTODY_KID } });
  const ttl = storage.ttlSecOf(key);
  unwrap(await storage.redis.set(key, retired, ttl === undefined ? undefined : { expiresInSec: ttl }), "custody rewrite");
};

/** A world that records every request its Entra token endpoint received. */
type EntraRequests = { readonly calls: { readonly entra: readonly CapturedFormPost[] } };

/** Every refresh redeem Entra received: the custody credential presented for a delegated access credential. */
export const refreshRequests = (world: EntraRequests): readonly CapturedFormPost[] =>
  world.calls.entra.filter((r) => r.form.grant_type === "refresh_token");

/** Every on-behalf-of exchange Entra received: a delegation's establishment. */
export const onBehalfOfExchanges = (world: EntraRequests): readonly CapturedFormPost[] =>
  world.calls.entra.filter((r) => r.form.requested_token_use === "on_behalf_of");

/** One mint, reuse or refusal record: brokerAuditPayload's fields, as one structured line on the wiring's audit channel. */
export type BrokerAuditRecord = ReturnType<typeof brokerAuditPayload>;

/** The broker audit records among `calls` for `runId`: every structured payload naming the run, a scope and a node. */
export const brokerAuditRecordsOf = (calls: readonly AuditCall[], runId: string): readonly BrokerAuditRecord[] =>
  calls
    .flatMap((r) => r.args.filter(isRecord))
    .filter((payload) => payload.runId === runId && typeof payload.scope === "string" && typeof payload.nodeId === "string");

/** The shape of a deployment under test; identityDeploymentOf spells it with the constants above. */
export type DeploymentShape = {
  /** Brokered (realm configured, catalog brokered) unless false. */
  readonly brokered?: boolean;
  /** The DAG ids AGENT_CLIENT_MAP maps to AGENT_CLIENT. */
  readonly mappedDags: readonly string[];
  /** Override the delegation leg's keys; an omitted key stays at its wired value, an undefined one is unset. */
  readonly delegation?: { readonly clients?: readonly string[] | undefined; readonly scope?: string | undefined };
};

export const identityDeploymentOf = (shape: DeploymentShape): IdentityDeployment => {
  if (shape.brokered === false) return { adminToken: ADMIN_TOKEN, agentClientMap: {}, agentClientCredentials: {} };
  const delegation = shape.delegation ?? {};
  return {
    adminToken: ADMIN_TOKEN,
    realm: ACCEPTANCE_REALM,
    agentClientMap: Object.fromEntries(shape.mappedDags.map((id) => [id, AGENT_CLIENT])),
    agentClientCredentials: { [AGENT_CLIENT]: { clientId: AGENT_CLIENT, clientSecret: "agent-client-secret-acceptance" } },
    agentClientScopes: { [AGENT_CLIENT]: AGENT_SCOPES },
    entra: { tenant: ENTRA_TENANT, model: "agent-id", blueprints: { [AGENT_CLIENT]: BLUEPRINT }, agentIdentities: { [AGENT_CLIENT]: AGENT_ENTRA_ID } },
    delegation: {
      custodyKeys: "generated",
      clients: "clients" in delegation ? delegation.clients : [ALLOWED_CLIENT],
      scope: "scope" in delegation ? delegation.scope : DELEGATED_SCOPE,
    },
  };
};

// ── DAGs and signers ─────────────────────────────────────────────────────────

export type NodeSpec = { readonly id: string; readonly requires: readonly string[]; readonly humanReview?: boolean };

const sha = gitSha("c".repeat(40));

/**
 * Requirement names as the framework's Capability. The registry is open and
 * keyed by string (ADR-0051), and the acceptance DAGs declare names outside
 * the host's code catalog on purpose (a crm operation, a passed-through
 * capability), so the names are widened here, once, instead of at each node.
 */
export const declaredCapabilities = (names: readonly string[]): readonly Capability[] => names as readonly Capability[];

/** What a registration varies by: every world registers its DAGs through registeredDagOf, so they share one shape. */
export type RegistrationSpec = {
  readonly id: string;
  readonly team: Team;
  /** A DAG built by the framework's own defineDag family, so a framework shape change fails here. */
  readonly dag: RegisteredDag["dag"];
  readonly timeout: number;
  readonly sha: GitSha;
};

/** A healthy registration of `spec.dag` under `spec.id` for `spec.team`, as the registry holds it. */
export const registeredDagOf = (spec: RegistrationSpec): RegisteredDag => ({
  id: makeDagId(spec.id),
  team: spec.team,
  route: `/dags/${spec.id}/run`,
  dag: spec.dag,
  inputSchema: z.object({ query: z.string() }),
  config: { timeout: spec.timeout, maxConcurrency: 10, cacheTtlMs: 0, checkpointTtlMs: 3_600_000 },
  meta: { description: `acceptance ${spec.id}`, version: "1.0" },
  loadedAt: Date.now(),
  sha: spec.sha,
  status: { kind: "healthy" },
  prompts: new Map(),
  modulePath: `/tmp/dags/${spec.team}/${spec.id}/dag.ts`,
});

/**
 * A run-start node: a framework fetch node declaring its requirements, gated
 * when the spec asks. The run-start world's execution is a recording
 * observation point, so the node never runs; running it fails the node.
 */
const runStartNode = (spec: NodeSpec) => {
  const node = createFetchNode({
    id: spec.id,
    inputSchema: z.unknown(),
    outputSchema: z.unknown(),
    requires: declaredCapabilities(spec.requires),
    fetch: async () => err({ kind: "validation", nodeId: makeNodeId(spec.id), message: "a run-start acceptance node is never executed" }),
  });
  return spec.humanReview === true ? withHumanReview(node, { prompt: "Approve?" }) : node;
};

/**
 * A healthy registered DAG of fetch nodes chained in order, each requiring its
 * capabilities, built by the framework's defineLinearDag; a humanReview node
 * makes it a HITL DAG.
 */
export const acceptanceDag = (id: string, team: Team, nodes: readonly NodeSpec[]): RegisteredDag =>
  registeredDagOf({ id, team, dag: defineLinearDag({ id, nodes: nodes.map(runStartNode) }), timeout: 5000, sha });

/**
 * The realm's and Entra's signing keys, and a rogue key under Entra's kid (a
 * signature failure). The realm's key also signs its client-credentials
 * assertions, under their own kid (REALM_ASSERTION_KID).
 */
export type AcceptanceSigners = { readonly realm: JwtSigner; readonly entra: JwtSigner; readonly rogue: JwtSigner };

export const createAcceptanceSigners = async (): Promise<AcceptanceSigners> => {
  const entra = await createJwtSigner("entra-key-1");
  return { realm: await createJwtSigner("realm-key-1", [REALM_ASSERTION_KID]), entra, rogue: await createJwtSigner(entra.kid) };
};

// ── The run path's production seams ──────────────────────────────────────────

/**
 * The five production seams the run path is assembled from, injected by each
 * acceptance file (see the module comment). The wiring seam is the contract's
 * ComposeRunAuthorityWiringFn, exactly. The four route seams use method syntax
 * on purpose: method parameters compare bivariantly, so each production factory
 * slots in with its own, narrower, parameter types.
 */
export type RunPathSeams = Readonly<{
  proxyToWorker(
    deps: { readonly hmacKey: string; readonly transport: InProcessUdsTransport["transport"]; readonly logger: CapturingLogger },
    inbound: Request,
    tenant: Tenant,
    socketPath: string,
  ): Promise<Result<Response, unknown>>;
  createAuthMiddleware(deps: AuthMiddlewareDeps): (c: Context<HostEnv>, next: Next) => Promise<Response | void>;
  createRunDagHandler(deps: RunDagDeps): (c: Context<HostEnv>) => Promise<Response>;
  errorResponse(c: Context<HostEnv>, status: number, error: string, message: string): Response;
  composeRunAuthorityWiring: ComposeRunAuthorityWiringFn;
}>;

// ── The world ────────────────────────────────────────────────────────────────

/** behaviour: a CI token minted per named team. lean (AS-036): no team token; the same submission path. */
export type WorldVariant<T extends string> =
  | { readonly kind: "behaviour"; readonly teams: Readonly<Record<T, Team>> }
  | { readonly kind: "lean" };

export type AcceptanceWorldOptions<D extends string, T extends string> = {
  readonly seams: RunPathSeams;
  readonly signers: AcceptanceSigners;
  /** The registry, keyed by the name a submission uses. */
  readonly dags: Readonly<Record<D, RegisteredDag>>;
  /** The raw test catalog, parsed by the production parseCapabilityCatalog. */
  readonly catalog: Readonly<Record<string, unknown>>;
  readonly deployment: IdentityDeployment;
  readonly variant: WorldVariant<T>;
};

/** What the recording observation points saw past admission. */
export type Observed = {
  readonly contexts: readonly RunId[];
  readonly executions: readonly AuthorizedRun[];
  readonly hitlStarts: readonly HitlStart[];
  readonly concurrencyWrites: number;
};

/** One hitl.startRun the route made: the admitted run and its input. */
export type HitlStart = { readonly admitted: AdmittedRun; readonly input: unknown };

export type Submission<D extends string> = {
  readonly dag: D;
  /** The Authorization header value, verbatim; undefined sends none. */
  readonly authorization?: string;
  /** The X-Fugue-Delegated-Authorization header value, verbatim; undefined sends none. */
  readonly delegated?: string;
  readonly forgedTenant?: string;
};

/** One HTTP exchange through proxyToWorker: the status, the body text and its parsed JSON object. Every world reads its answers as this. */
export type HttpExchange = {
  readonly status: number;
  readonly text: string;
  readonly json: Readonly<Record<string, unknown>>;
};

/** An exchange with the proxied Response itself, for the headers a submission's answer carries. */
export type Submitted = HttpExchange & { readonly response: Response };

export type AcceptanceWorld<D extends string, T extends string> = {
  readonly ledger: CredentialLedger;
  readonly fakes: IdentityTransportFakes;
  readonly observed: Observed;
  readonly workerLogger: CapturingLogger;
  readonly proxyLogger: CapturingLogger;
  readonly auditRecords: readonly unknown[];
  readonly spans: readonly unknown[];
  readonly uds: InProcessUdsTransport;
  readonly responses: readonly Submitted[];
  readonly errors: readonly unknown[];
  readonly teamTokens: Readonly<Record<T, string>>;
  /** The worker's Redis: the token store's records, among the rest. */
  readonly storage: InMemoryRedis;
  /** The inbound request a submission is, built outside any timed region. */
  readonly requestOf: (s: Submission<D>) => Request;
  /** Send an inbound request through proxyToWorker; throws when the proxy fails, after capturing its error. */
  readonly forward: (inbound: Request) => Promise<Submitted>;
  readonly submit: (s: Submission<D>) => Promise<Submitted>;
  /** A realm user token carrying the realm-user-token sentinel as its jti, recorded in the ledger. */
  readonly realmUserToken: (overrides?: JwtClaims) => Promise<string>;
  /** An Entra user token carrying the entra-user-token sentinel as its jti, recorded in the ledger. */
  readonly entraUserToken: (overrides?: JwtClaims, signer?: JwtSigner) => Promise<string>;
};

/** What one identity composition varies by; everything else about it is the same in every acceptance world. */
type IdentityWiringOptions<W> = {
  /** composeRunAuthorityWiring, handed over by the world, which decides when its module loads. */
  readonly compose: (input: Parameters<ComposeRunAuthorityWiringFn>[0]) => Result<W, unknown>;
  /** The host env, parsed by the production config parser. */
  readonly env: Readonly<Record<string, string>>;
  readonly catalog: CapabilityCatalog;
  readonly signers: AcceptanceSigners;
  /** The wiring's audit channel. */
  readonly audit: LogPort;
  /** The ledger, Redis and issued credentials of an earlier world this one is a reboot of; fresh ones unless given. */
  readonly ledger?: CredentialLedger | undefined;
  readonly storage?: InMemoryRedis | undefined;
  /** The Redis port the wiring is given: `storage.redis`, or a decoration of it. */
  readonly redis?: (RedisPort & HitlRedisPort) | undefined;
} & Pick<IdentityTransportOptions, "issued" | "graphAnswer" | "script">;

export type IdentityWiring<W> = {
  readonly wiring: W;
  readonly config: HostConfig;
  readonly ledger: CredentialLedger;
  readonly fakes: IdentityTransportFakes;
  readonly storage: InMemoryRedis;
  readonly redis: RedisPort & HitlRedisPort;
  readonly logger: CapturingLogger;
  readonly tracer: CapturingTracer;
};

/**
 * The production identity wiring over the fake identity transports: the one
 * composition every acceptance world stands on, so a change to what
 * composeRunAuthorityWiring takes is made here alone.
 */
export const composeIdentityWiring = <W>(options: IdentityWiringOptions<W>): IdentityWiring<W> => {
  const { signers, catalog, audit } = options;
  const config = unwrap(parseHostConfig(options.env), "host config");
  const ledger = options.ledger ?? createCredentialLedger();
  const storage = options.storage ?? createInMemoryRedis();
  const redis = options.redis ?? storage.redis;
  const fakes = createIdentityTransports({
    ledger,
    // An unbrokered host names no realm; its realm endpoint is never reached.
    realm: { issuer: config.REALM_JWT_ISSUER ?? "", signer: signers.realm },
    entra: { tenants: [ENTRA_TENANT], signer: signers.entra },
    issued: options.issued,
    graphAnswer: options.graphAnswer,
    script: options.script,
  });
  const logger = createCapturingLogger();
  const tracer = createCapturingTracer();
  const wiring = unwrap(
    options.compose({ config, catalog, redis, routedTenant: TENANT_ID, transports: fakes.transports, logger, tracer, audit, now: () => epochMsOf(Date.now()) }),
    "composeRunAuthorityWiring",
  );
  return { wiring, config, ledger, fakes, storage, redis, logger, tracer };
};

/** The route's in-memory circuit-breaker state, one fresh closed circuit per DAG. */
export const circuitStore = (): RunDagDeps["circuit"] => {
  const circuits = new Map<DagId, CircuitState>();
  return {
    get: (id: DagId) => circuits.get(id) ?? initCircuit(Date.now()),
    set: (id: DagId, s: CircuitState) => {
      circuits.set(id, s);
    },
  };
};

type Recordings = { readonly contexts: RunId[]; readonly executions: AuthorizedRun[]; readonly hitlStarts: HitlStart[] };

type ObservationPoints = Pick<RunDagDeps, "hitl" | "createContext" | "executeDag">;

/**
 * The recording observation points past admission, each typed by what
 * admission hands it (an AdmittedRun, the run id, an AuthorizedRun). They
 * answer with the least the route needs to finish (a context holding only the
 * run id, a canned result), never a full NodeContextForDag, HitlRunService or
 * executor result: the world's one cast, narrowed to exactly these three fields.
 */
const recordingObservationPoints = (recordings: Recordings): ObservationPoints => {
  const points = {
    hitl: {
      startRun: async (admitted: AdmittedRun, input: unknown) => {
        recordings.hitlStarts.push({ admitted, input });
        return ok({ runId: admitted.runId });
      },
    },
    createContext: async (_registered: RegisteredDag, requestedRunId: RunId, _signal: AbortSignal) => {
      recordings.contexts.push(requestedRunId);
      return { ctx: { runId: requestedRunId }, meterMintedLlm: (meter: unknown) => meter };
    },
    executeDag: async (_dag: unknown, _input: unknown, _ctx: unknown, run: AuthorizedRun) => {
      recordings.executions.push(run);
      return ok({ result: "done" });
    },
  };
  return points as unknown as ObservationPoints;
};

/** What the route takes from the wiring; RunDagDeps declares these two fields from the Phase 4 cut-over on. */
type RunStartIdentityDeps = { readonly admitRunAuthority: AdmitRunAuthorityFn; readonly runAuthority: SyncRunBracket };

/** The route's deps: admission and the sync bracket from the wiring, every hop past admission a recording observation point. */
const observedRouteDeps = (wiring: RunStartWiring, logger: CapturingLogger): { observed: Observed; deps: RunDagDeps } => {
  const recordings: Recordings = { contexts: [], executions: [], hitlStarts: [] };
  let concurrency: ConcurrencyState = initConcurrency(50, 10);
  let concurrencyWrites = 0;
  let runCounter = 0;
  const identity: RunStartIdentityDeps = { admitRunAuthority: wiring.admitRunAuthority, runAuthority: wiring.lifecycle };
  const deps = {
    ...identity,
    ...recordingObservationPoints(recordings),
    getConcurrency: () => concurrency,
    setConcurrency: (next: ConcurrencyState) => {
      concurrencyWrites += 1;
      concurrency = next;
    },
    circuit: circuitStore(),
    circuitConfig: { threshold: 5, windowMs: 60_000 },
    clock: () => Date.now(),
    newRunId: () => makeRunId(`acceptance-run-${++runCounter}`),
    logger,
  } satisfies RunDagDeps;
  const observed: Observed = {
    ...recordings,
    get concurrencyWrites() {
      return concurrencyWrites;
    },
  };
  return { observed, deps };
};

// ── The worker harness: one request path every world is assembled over ───────

/**
 * createAuthMiddleware's realm JWT path over `realm` (the acceptance realm
 * unless given), verified by the fake realm verifier over `signer`: a realm
 * user may run a DAG of a team it belongs to.
 */
export const realmJwtDeps = (
  signer: JwtSigner,
  realm: { readonly issuer: string; readonly audience: string } = ACCEPTANCE_REALM,
): NonNullable<AuthMiddlewareDeps["realmJwt"]> => ({
  verify: createFakeRealmVerifier(signer),
  expectedIss: realm.issuer,
  expectedAud: realm.audience,
  authorizeUserRun: (user: AuthenticatedUser, dagTeam: Team) => user.teams.includes(dagTeam),
});

export type WorkerHarnessInput = {
  readonly seams: Pick<RunPathSeams, "createAuthMiddleware" | "errorResponse">;
  readonly hostState: HostState;
  readonly logger: CapturingLogger;
  readonly auth: AuthMiddlewareDeps;
  /** Mounts the world's routes, after the auth middleware and before the not-found answer. */
  readonly routes: (app: Hono<HostEnv>) => void;
};

/**
 * The worker in createRouter's order (error handler, host state, auth
 * middleware, the world's routes, not-found through errorResponse), behind
 * host.ts's fail-closed tenant-header check, on an in-process UDS transport.
 */
export const workerHarness = ({ seams, hostState, logger, auth, routes }: WorkerHarnessInput): InProcessUdsTransport => {
  const app = new Hono<HostEnv>();
  app.onError(createErrorHandler(logger));
  app.use("*", async (c, next) => {
    c.set("hostState", hostState);
    await next();
  });
  app.use("*", seams.createAuthMiddleware(auth));
  routes(app);
  app.notFound((c) => seams.errorResponse(c, 404, "not-found", "No route"));
  return createInProcessUdsTransport(tenantCheckedWorker(app));
};

/**
 * The worker's fail-closed tenant-header check in front of the app, as host.ts
 * applies it in UDS worker mode: a request whose signed header does not verify
 * against the routed tenant is answered 401 when no principal proof is usable
 * (absent, malformed) and 403 when the proof names the wrong or a forged
 * principal (every other outcome), and never reaches the app.
 */
export const tenantCheckedWorker =
  (app: { readonly fetch: (req: Request) => Response | Promise<Response> }) =>
  (req: Request): Response | Promise<Response> => {
    // The worker holds the key derived for its tenant, never the supervisor's master key (#229).
    const workerKey = deriveWorkerHmacKey(SUPERVISOR_HMAC_KEY, TENANT_ID);
    const outcome = verifyTenantHeader(workerKey, TENANT_ID, req.headers.get(TENANT_HEADER_NAME) ?? undefined);
    if (outcome.kind === "ok") return app.fetch(req);
    const status = outcome.kind === "absent" || outcome.kind === "malformed" ? 401 : 403;
    return new Response(JSON.stringify({ error: "tenant principal verification failed", reason: outcome.kind }), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  };

/** A CI token per named team, stored hashed under `<team>-ci`; the lean variant mints none. */
export const mintTeamTokens = async <T extends string>(
  store: TokenStorePort,
  variant: WorldVariant<T>,
): Promise<Readonly<Record<T, string>>> => {
  const teams: readonly (readonly [string, Team])[] = variant.kind === "behaviour" ? Object.entries<Team>(variant.teams) : [];
  const minted: (readonly [string, string])[] = [];
  for (const [name, team] of teams) {
    const token = formatToken(crypto.getRandomValues(new Uint8Array(32)));
    unwrap(await store.store(team, token, { team, label: `${team}-ci`, createdAt: Date.now() }), "team token");
    minted.push([name, token]);
  }
  return Object.fromEntries(minted) as Record<T, string>;
};

const jsonBody = z.record(z.string(), z.unknown());

/** Requests through proxyToWorker into a worker; every answer and every proxy error is captured, for the credential scan. */
export type Forwarder = {
  readonly responses: readonly Submitted[];
  readonly errors: readonly unknown[];
  /** Send an inbound request through proxyToWorker; throws when the proxy fails, after capturing its error. */
  readonly forward: (inbound: Request) => Promise<Submitted>;
};

export const createForwarder = (proxyToWorker: RunPathSeams["proxyToWorker"], uds: InProcessUdsTransport, proxyLogger: CapturingLogger): Forwarder => {
  const responses: Submitted[] = [];
  const errors: unknown[] = [];
  const forward = async (inbound: Request): Promise<Submitted> => {
    const proxied = await proxyToWorker({ hmacKey: SUPERVISOR_HMAC_KEY, transport: uds.transport, logger: proxyLogger }, inbound, TENANT, SOCKET_PATH);
    if (!proxied.ok) {
      errors.push(proxied.error);
      throw new Error(`proxyToWorker failed: ${JSON.stringify(proxied.error)}`);
    }
    const response = proxied.value;
    const text = await response.text();
    const raw: unknown = text.length > 0 ? JSON.parse(text) : {};
    const submitted = { status: response.status, text, json: parseOrFail(jsonBody, raw, "an HTTP response body"), response };
    responses.push(submitted);
    return submitted;
  };
  return { responses, errors, forward };
};

export type Submitter<D extends string> = Pick<AcceptanceWorld<D, never>, "responses" | "errors" | "requestOf" | "forward" | "submit">;

/** Submissions through proxyToWorker, every response and proxy error captured for the credential scan. */
export const createSubmitter = <D extends string>(
  proxyToWorker: RunPathSeams["proxyToWorker"],
  dags: Readonly<Record<D, RegisteredDag>>,
  uds: InProcessUdsTransport,
  proxyLogger: CapturingLogger,
): Submitter<D> => {
  const { responses, errors, forward } = createForwarder(proxyToWorker, uds, proxyLogger);
  const requestOf = (s: Submission<D>): Request => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (s.authorization !== undefined) headers.Authorization = s.authorization;
    if (s.delegated !== undefined) headers[DELEGATED_HEADER] = s.delegated;
    if (s.forgedTenant !== undefined) headers[TENANT_HEADER_NAME] = s.forgedTenant;
    return new Request(`http://fugue.acceptance.test/dags/${dags[s.dag].id}/run`, {
      method: "POST",
      headers,
      body: JSON.stringify({ query: "acceptance" }),
    });
  };
  return { responses, errors, requestOf, forward, submit: (s) => forward(requestOf(s)) };
};

// ── User tokens: one claim policy per issuer ─────────────────────────────────

const withoutUndefined = (claims: JwtClaims): JwtClaims =>
  Object.fromEntries(Object.entries(claims).filter(([, v]) => v !== undefined));

/** Whom a realm user token is for: the realm subject, the teams claim and the linked Entra oid. */
export type RealmUserClaims = { readonly sub: string; readonly oid: string; readonly teams: readonly string[] };

/** The submitting user every acceptance run is initiated by: team-a, realm subject USER_SUB, Entra oid USER_OID. */
export const ACCEPTANCE_USER: RealmUserClaims = { sub: USER_SUB, oid: USER_OID, teams: ["team-a"] };

/** ACCEPTANCE_USER as a run records its Initiator: the realm subject and the Entra principal it is bound to, each parsed into its brand. */
export const ACCEPTANCE_INITIATOR: Initiator = {
  realmSub: unwrap(parseRealmSubject(ACCEPTANCE_USER.sub), "the acceptance realm subject"),
  entra: {
    oid: unwrap(parseEntraObjectId(ACCEPTANCE_USER.oid), "the acceptance user's Entra oid"),
    tid: unwrap(parseEntraTenantId(ENTRA_TENANT), "the acceptance Entra tenant"),
  },
};

/** The credential kinds a realm user token is recorded under: run start, or a re-authorization's own. */
export type RealmUserTokenKind = Extract<CredentialKind, "realm-user-token" | "reauthorization-realm-user-token">;

/** The credential kinds an Entra user token is recorded under: run start, or a re-authorization's own. */
export type EntraUserTokenKind = Extract<CredentialKind, "entra-user-token" | "reauthorization-entra-user-token">;

/** What every user token is signed with and recorded in: the signer, the ledger, the kind, and claim overrides (an undefined one drops the claim). */
type UserTokenRequest<K extends CredentialKind> = {
  readonly signer: JwtSigner;
  readonly ledger: CredentialLedger;
  readonly kind: K;
  readonly claims?: JwtClaims | undefined;
};

/**
 * A realm user token for `user` (ACCEPTANCE_USER unless given) from `realm`'s
 * issuer for its audience (the acceptance realm unless given), azp the
 * frontend client, valid 300 s, its jti the `kind` sentinel; recorded in the
 * ledger under `kind`.
 */
export const signRealmUserToken = async (
  request: UserTokenRequest<RealmUserTokenKind> & {
    readonly user?: RealmUserClaims;
    readonly realm?: { readonly issuer: string; readonly audience: string };
  },
): Promise<string> => {
  const { signer, ledger, kind, claims = {}, user = ACCEPTANCE_USER, realm = ACCEPTANCE_REALM } = request;
  const token = await signer.sign(
    withoutUndefined({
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
      ...claims,
    }),
  );
  ledger.record(kind, token);
  return token;
};

/**
 * A v2.0 Entra user token from the acceptance tenant for `audience` (the
 * blueprint unless given: delegatedAudienceOf names it per identity model),
 * azp the allow-listed client, the user USER_OID, scp `User.Read
 * <delegatedScope>`, valid 3600 s, its jti the `kind` sentinel; recorded in the
 * ledger under `kind`.
 */
export const signEntraUserToken = async (
  request: UserTokenRequest<EntraUserTokenKind> & { readonly delegatedScope: string | undefined; readonly audience?: string },
): Promise<string> => {
  const { signer, ledger, kind, claims = {}, delegatedScope, audience = BLUEPRINT } = request;
  const token = await signer.sign(
    withoutUndefined({
      iss: `https://login.microsoftonline.com/${ENTRA_TENANT}/v2.0`,
      tid: ENTRA_TENANT,
      aud: audience,
      azp: ALLOWED_CLIENT,
      oid: USER_OID,
      sub: "entra-pairwise-subject",
      scp: `User.Read ${delegatedScope ?? ""}`,
      ver: "2.0",
      iat: nowSec(),
      nbf: nowSec() - 30,
      exp: nowSec() + 3600,
      jti: ledger.sentinels[kind],
      ...claims,
    }),
  );
  ledger.record(kind, token);
  return token;
};

// ── The delegated-token checks, one row per DelegatedTokenInvalidReason ──────

/** An Entra tenant other than the acceptance tenant. */
export const FOREIGN_TENANT = "9e8d7c6b-5a49-4382-a716-0f1e2d3c4b5a";
/** A client id not on DELEGATED_CLIENT_APPS. */
export const UNLISTED_CLIENT = "deadbeef-4321-4cba-8fed-ba9876543210";
/** A delegated scope other than DELEGATED_SCOPE. */
export const UNLISTED_SCOPE = "Calendars.ReadWrite.Unlisted";

/** How to build an Entra user token failing exactly one run-start check. */
export type InvalidEntraTokenCase = {
  /** The requirement the check is decided under. */
  readonly requirement: "AS-023" | "AS-040" | "FR-008";
  /** Claim overrides on the valid token, read when the token is signed (an undefined one drops the claim). */
  readonly claims: () => JwtClaims;
  /** The key the token is signed with: Entra's, or the rogue key under Entra's kid. */
  readonly signer: "entra" | "rogue";
  /** The claim value the refusal names only by its check, never verbatim; absent when the check carries none. */
  readonly withheld?: string;
};

/** The delegated-token checks a token can fail; `malformed` is the header's own shape, decided before any token exists. */
export type TokenClaimCheck = Exclude<DelegatedTokenInvalidReason, "malformed">;

/**
 * The run-start verifier's claim checks, one case per reason (each case names
 * its own key, which the type holds equal): run-start admission and
 * re-authorization iterate the same table, so a reason added to
 * DelegatedTokenInvalidReason fails to compile here until both suites decide it.
 */
export const INVALID_ENTRA_TOKEN_CASES: { readonly [R in TokenClaimCheck]: InvalidEntraTokenCase & { readonly reason: R } } = {
  signature: { reason: "signature", requirement: "AS-023", claims: () => ({}), signer: "rogue" },
  issuer: { reason: "issuer", requirement: "AS-023", claims: () => ({ iss: `https://sts.windows.net/${ENTRA_TENANT}/` }), signer: "entra" },
  tenant: { reason: "tenant", requirement: "AS-023", claims: () => ({ tid: FOREIGN_TENANT }), signer: "entra" },
  audience: { reason: "audience", requirement: "AS-023", claims: () => ({ aud: AGENT_ENTRA_ID }), signer: "entra" },
  expired: {
    reason: "expired",
    requirement: "AS-023",
    claims: () => ({ exp: nowSec() - 3600, nbf: nowSec() - 7200, iat: nowSec() - 7200 }),
    signer: "entra",
  },
  "not-delegated": { reason: "not-delegated", requirement: "AS-023", claims: () => ({ scp: undefined, roles: ["Mail.Send"] }), signer: "entra" },
  version: { reason: "version", requirement: "AS-023", claims: () => ({ ver: "1.0" }), signer: "entra" },
  "not-yet-valid": { reason: "not-yet-valid", requirement: "FR-008", claims: () => ({ nbf: nowSec() + 3600 }), signer: "entra" },
  client: { reason: "client", requirement: "AS-040", claims: () => ({ azp: UNLISTED_CLIENT }), signer: "entra", withheld: UNLISTED_CLIENT },
  scope: { reason: "scope", requirement: "AS-040", claims: () => ({ scp: `User.Read ${UNLISTED_SCOPE}` }), signer: "entra", withheld: UNLISTED_SCOPE },
};

export const createAcceptanceWorld = async <D extends string, T extends string = never>(
  options: AcceptanceWorldOptions<D, T>,
): Promise<AcceptanceWorld<D, T>> => {
  const { parseCapabilityCatalog } = await import("../../../domain/capability-catalog.js");
  const audit = createCapturingAuditSink();
  const composed = composeIdentityWiring({
    compose: options.seams.composeRunAuthorityWiring,
    env: identityDeploymentEnv(options.deployment),
    catalog: unwrap(parseCapabilityCatalog(options.catalog), "test catalog"),
    signers: options.signers,
    audit: audit.sink,
  });
  const { ledger, logger } = composed;
  const tokenStore = createRedisTokenStore(tokenStoreRedisOf(composed.storage.redis), TENANT_ID, KEYED_TOKEN_POSTURE, logger);
  const teamTokens = await mintTeamTokens(tokenStore, options.variant);
  const registry = freeze(Object.values<RegisteredDag>(options.dags), sha, Date.now());
  const hostState: HostState = { phase: "ready", registry, lastSyncAt: Date.now(), lastSyncSha: sha };
  const { observed, deps } = observedRouteDeps(composed.wiring, logger);
  // The realm JWT path only when brokered.
  const realmJwt = options.deployment.realm === undefined ? {} : { realmJwt: realmJwtDeps(options.signers.realm) };
  const uds = workerHarness({
    seams: options.seams,
    hostState,
    logger,
    auth: { adminToken: ADMIN_TOKEN, tokenStore, logger, ...realmJwt },
    routes: (app) => {
      app.post("/dags/:id/run", options.seams.createRunDagHandler(deps));
    },
  });
  const proxyLogger = createCapturingLogger();
  return {
    ledger,
    fakes: composed.fakes,
    observed,
    workerLogger: logger,
    proxyLogger,
    auditRecords: audit.records,
    spans: composed.tracer.spans,
    uds,
    teamTokens,
    storage: composed.storage,
    ...createSubmitter(options.seams.proxyToWorker, options.dags, uds, proxyLogger),
    realmUserToken: (claims) => signRealmUserToken({ signer: options.signers.realm, ledger, kind: "realm-user-token", claims }),
    entraUserToken: (claims, signer = options.signers.entra) =>
      signEntraUserToken({ signer, ledger, kind: "entra-user-token", claims, delegatedScope: DELEGATED_SCOPE }),
  };
};

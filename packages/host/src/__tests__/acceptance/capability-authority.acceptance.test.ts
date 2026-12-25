/**
 * CT-2 acceptance — the capability authority mint path, per identity model.
 *
 * Every case takes its handles from a withEstablishedAuthority bracket of the
 * lifecycle composeRunAuthorityWiring builds, for each ENTRA_IDENTITY_MODEL,
 * over the identity fakes (identity-transports.ts): realm, Entra and Graph
 * transports, in-memory Redis and the clock. Nothing on the mint path is
 * stubbed: the realm mint, the Entra authority of the configured model, the
 * custody cell and cipher, and the capability authority (entry point
 * adapters/capability-authority.ts) are the ones the wiring composes. Runs are
 * admitted by the wiring's admitRunAuthority, so a user-delegated authority is
 * established by the bracket from a real on-behalf-of exchange, never
 * hand-sealed. Each node's Invocation is derived by invocationFor from the
 * bracket's minting authority, and minted by its broker.
 *
 * The fake Entra token endpoint issues every credential as a ledger sentinel
 * tagged with what it was issued for (client, scope, user), so a bearer a
 * handle presents to the Graph transport proves whose credential backs it.
 *
 * Supported domain (each row is a testcase below, for both identity models):
 *
 *   run authority   | capability      | outcome
 *   ----------------+-----------------+--------------------------------------------------------------------
 *   agent, user-app | app             | handle over the agent's own Entra credential: agent-id via the
 *                   |                 | blueprint (fmi_path, T1) then the agent identity; app-registration
 *                   |                 | via the agent's app with its realm assertion
 *   user-delegated  | delegated       | handle over the on-behalf-of credential the agent's identity redeems
 *                   |                 | from write-once custody, for the initiator only
 *   user-delegated  | app + delegated | both handles in one node, each over its own credential
 *   any             | repeated        | one realm and one Entra acquisition per (identity, mode, capability),
 *                   |                 | concurrent callers included; never across identity, mode or user
 *
 * Unsupported (refused, each a typed failure, none falling back to app):
 *
 *   condition                                   | outcome
 *   --------------------------------------------+---------------------------------------------------------
 *   scope not assigned to the agent client      | policy-refusal, zero egress, refusal audit record
 *   brokered capability the run was not         | authority-unavailable{capability-not-admitted}, zero
 *   admitted for (app-access run, delegated)    | egress: an app-access run has no delegated path
 *   realm refuses or omits a federation grant   | authority-unavailable{federation-grant-missing} naming
 *                                               | it, zero Entra egress
 *   Entra rejects the federated assertion       | authority-unavailable{federation-rejected{reason}}
 *   realm or Entra 429, 5xx, timeout, network   | infra-unreachable (the retriable kind) after one call
 *   Entra leg dark (no presence key, or one)    | authority-unavailable{authority-unconfigured} naming the
 *                                               | missing keys, zero realm and Entra egress
 *   Entra refuses the refresh (invalid_grant)   | authority-unavailable{reauthorization-required{refused}},
 *                                               | custody revoked, later acquisitions refused, zero calls
 *   the clock passed custodyExpiresAtMs         | authority-unavailable{reauthorization-required
 *                                               | {custody-expired}}, zero egress, no app credential
 *   the custody record is absent (key deleted)  | authority-unavailable{reauthorization-required
 *                                               | {custody-absent}}, zero egress, no app credential
 *
 * Laws (testcases below): refusal before egress; single flight; a transient
 * failure is never cached; custody is written once and redeemed, never
 * rotated (D1); no credential material on any observable surface (FR-022).
 *
 * The wiring module loads inside each testcase (before the catalog parser),
 * so a failure to load it fails that testcase alone, never collection.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { decodeJwt } from "jose";
import {
  dagId as makeDagId,
  formatFrameworkError,
  invocationFor,
  nodeId as makeNodeId,
  runId as makeRunId,
} from "@fuguejs/framework";
import type { FrameworkError, Result, RunId, ScopedCapabilityHandle } from "@fuguejs/framework";
import type { HttpPostResponse } from "../../adapters/fetch-http-post.js";
import { addDuration, durationOfMs, durationOfSeconds, epochMsOf } from "../../domain/duration.js";
import { parseHostConfig } from "../../domain/config.js";
import { redactSecret } from "../../domain/redacted-secret.js";
import type { RegisteredDag } from "../../domain/registry.js";
import type { ReauthorizationReason } from "../../domain/capability-authority-contract.js";
import type { DynamicsReadHandle, MailSendHandle, SitesReadHandle } from "../../domain/capability-scope.js";
import type {
  AuthorizedRun,
  DelegatedHeader,
  EntraObjectId,
  EntraTenantId,
  RealmSubject,
  RunAuthorityIdentity,
  RunMintingAuthority,
  RunStartWiring,
  TokenEndpointTransport,
} from "../../domain/run-authority-contract.js";
import { ENTRA_EXCHANGE_AUDIENCE, createIdentityTransports } from "./support/identity-transports.js";
import {
  ON_BEHALF_OF_GRANT,
  ENTRA_EXPIRES_IN_SEC,
  createIssuedTokens,
  issuedOfKind,
  stringClaim,
} from "./support/entra-token-endpoint.js";
import { createCapturingAuditSink, createCapturingLogger, createCapturingTracer } from "./support/capturing-sinks.js";
import { createClockControl } from "./support/clock-control.js";
import { createInMemoryRedis } from "./support/in-memory-redis.js";
import { identityDeploymentEnv } from "./support/identity-deployment.js";
import type { CapturedFormPost, IssuedTokens } from "./support/entra-token-endpoint.js";
import type { IdentityTransportFakes } from "./support/identity-transports.js";
import type { CapturingAuditSink, CapturingLogger, CapturingTracer } from "./support/capturing-sinks.js";
import type { IdentityDeployment } from "./support/identity-deployment.js";
import type { InMemoryRedis } from "./support/in-memory-redis.js";
import {
  assertCustodyCiphertextOnly,
  assertNoCredentialMaterial,
  capturedSurfaces,
  createCredentialLedger,
} from "./support/credential-sentinel.js";
import type { CredentialLedger, CustodyOpenCheck, CustodyRecordAtRest } from "./support/credential-sentinel.js";
import {
  AGENT_CLIENT,
  AGENT_ENTRA_ID,
  BLUEPRINT,
  CUSTODY_KEYSPACE,
  ENTRA_IDENTITY_MODELS as MODELS,
  ENTRA_STEPS,
  ENTRA_TENANT,
  GRAPH_CATALOG,
  GRAPH_DEFAULT_SCOPE,
  SITES_READ_DELEGATED_SCOPE,
  MAIL_SEND,
  NO_LLM_METER,
  SITES_READ,
  TEAM_A,
  TEAM_IDENTITY,
  TENANT_ID,
  USER_OID,
  USER_SUB,
  acceptanceDag,
  brokerAuditRecordsOf,
  createAcceptanceSigners,
  custodyKeyOf,
  delegatedAudienceOf,
  identityDeploymentOf,
  nowSec,
  onBehalfOfExchanges,
  RETIRED_CUSTODY_KID,
  refreshRequests,
  retireCustodyKid,
  signEntraUserToken,
} from "./support/acceptance-world.js";
import type { AcceptanceSigners, BrokerAuditRecord, EntraIdentityModel as Model } from "./support/acceptance-world.js";
import { probeOutcomeOfMint, transplantOpenCheck } from "./support/custody-transplant-probe.js";
import { unwrap } from "./support/parse.js";

// ── Deployment ───────────────────────────────────────────────────────────────

const OPS_CLIENT = "fugue-agent-ops";
const IDLE_CLIENT = "fugue-agent-idle";
const OPS_ENTRA_ID = "d4c3b2a1-6f5e-4b7a-8c9d-1e2f3a4b5c6d";
const IDLE_ENTRA_ID = "e5d4c3b2-7a6f-4c8b-9d0e-2f3a4b5c6d7e";
const AGENTS = [AGENT_CLIENT, OPS_CLIENT, IDLE_CLIENT] as const;
type Agent = (typeof AGENTS)[number];
const ENTRA_IDENTITY_OF: Readonly<Record<Agent, string>> = {
  [AGENT_CLIENT]: AGENT_ENTRA_ID,
  [OPS_CLIENT]: OPS_ENTRA_ID,
  [IDLE_CLIENT]: IDLE_ENTRA_ID,
};
/** Under agent-id, each agent's own blueprint (ENTRA_AGENT_BLUEPRINTS): never shared (NFR-011). */
const BLUEPRINT_OF: Readonly<Record<Agent, string>> = {
  [AGENT_CLIENT]: BLUEPRINT,
  [OPS_CLIENT]: "b2e3c4d5-6f70-4829-b0c1-d2e3f4a5b6c7",
  [IDLE_CLIENT]: "b3e4c5d6-7081-4930-a1d2-e3f4a5b6c7d8",
};

const DYNAMICS_READ = "dynamics:read";
type BrokeredCapability = typeof MAIL_SEND | typeof SITES_READ | typeof DYNAMICS_READ;

/** The parsed test catalog (OOS-004), identical under both models (FR-011): the Graph pair and a Dataverse capability. */
const TEST_CATALOG = {
  ...GRAPH_CATALOG,
  [DYNAMICS_READ]: { authority: "delegated", resource: "dynamics", permissions: ["user_impersonation"] },
} as const;

/** The realm-side assignment (AGENT_CLIENT_SCOPES): the idle agent holds none. */
const AGENT_SCOPES: Readonly<Record<Agent, readonly BrokeredCapability[]>> = {
  [AGENT_CLIENT]: [MAIL_SEND, SITES_READ, DYNAMICS_READ],
  [OPS_CLIENT]: [MAIL_SEND, SITES_READ],
  [IDLE_CLIENT]: [],
};

const DYNAMICS_HOST = "acme.crm4.dynamics.com";
/** The scope a delegated dynamics read is requested for: exactly its catalog permission (ADR-0106). */
const DYNAMICS_DELEGATED_SCOPE = `https://${DYNAMICS_HOST}/user_impersonation`;
const CLIENT_ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
const FRONTEND_CLIENT = "leaddesk-frontend";
const CUSTODY_DEFAULT_MAX_MS = 604_800_000;

/** The behaviour deployment's realm and delegation legs, spelled by the shared world. */
const BASE_DEPLOYMENT = identityDeploymentOf({ mappedDags: [] });
const DELEGATED_SCOPE = BASE_DEPLOYMENT.delegation?.scope ?? "access_agent";

// ── DAGs (identical under both models) ───────────────────────────────────────

const DAGS = {
  mailApp: acceptanceDag("mail-app-dag", TEAM_A, [
    { id: "send", requires: [MAIL_SEND] },
    { id: "send-again", requires: [MAIL_SEND] },
  ]),
  opsApp: acceptanceDag("ops-app-dag", TEAM_A, [{ id: "send", requires: [MAIL_SEND] }]),
  idleApp: acceptanceDag("idle-app-dag", TEAM_A, [{ id: "send", requires: [MAIL_SEND] }]),
  mailMixed: acceptanceDag("mail-mixed-dag", TEAM_A, [
    { id: "act", requires: [MAIL_SEND, SITES_READ] },
    { id: "act-again", requires: [MAIL_SEND, SITES_READ] },
  ]),
  mailDelegated: acceptanceDag("mail-delegated-dag", TEAM_A, [
    { id: "read-site", requires: [SITES_READ] },
    { id: "read-crm", requires: [DYNAMICS_READ] },
    { id: "read-site-again", requires: [SITES_READ] },
  ]),
} as const;

type DagKey = keyof typeof DAGS;

const DAG_AGENT: Readonly<Record<DagKey, Agent>> = {
  mailApp: AGENT_CLIENT,
  opsApp: OPS_CLIENT,
  idleApp: IDLE_CLIENT,
  mailMixed: AGENT_CLIENT,
  mailDelegated: AGENT_CLIENT,
};

// ── Run identities ───────────────────────────────────────────────────────────

type TestUser = { readonly sub: string; readonly oid: string };
const USER: TestUser = { sub: USER_SUB, oid: USER_OID };
const OTHER_USER: TestUser = { sub: "realm-user-9c4d", oid: "1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e" };

/**
 * The realm identity the auth middleware hands admission for a user. Test
 * constants stand in for the verified realm claims: CT-1 decides that path, so
 * the brand casts below are the only ones in this file.
 */
const userIdentity = (user: TestUser): RunAuthorityIdentity => ({
  kind: "user",
  sub: user.sub as RealmSubject,
  azp: FRONTEND_CLIENT,
  entra: { oid: user.oid as EntraObjectId, tid: ENTRA_TENANT as EntraTenantId },
});

// ── The world ────────────────────────────────────────────────────────────────

/** How the Entra leg is configured: wired for a model, or dark with no presence key or only the tenant. */
type Leg = { readonly kind: "wired"; readonly model: Model } | { readonly kind: "dark"; readonly presence: "none" | "tenant-only" };

/** A scripted token-endpoint answer, a transport rejection, or undefined for the default answer. */
type Responder = (request: CapturedFormPost) => HttpPostResponse | { readonly reject: "timeout" | "network" } | undefined;

type World = {
  readonly leg: Leg;
  readonly wiring: RunStartWiring;
  readonly ledger: CredentialLedger;
  readonly fakes: IdentityTransportFakes;
  readonly storage: InMemoryRedis;
  readonly logger: CapturingLogger;
  readonly tracer: CapturingTracer;
  readonly audit: CapturingAuditSink;
  /** Every token request each endpoint received, rejected and scripted ones included. */
  readonly calls: { readonly realm: CapturedFormPost[]; readonly entra: CapturedFormPost[] };
  /** Per-test fault and answer scripts, read on every request. */
  readonly respond: { realm?: Responder; entra?: Responder };
  readonly realmAssertions: string[];
  readonly userTokens: string[];
  readonly issued: IssuedTokens;
  readonly errors: FrameworkError[];
  readonly handles: ScopedCapabilityHandle[];
  readonly origins: unknown[];
  /** A user's Entra token for the wired leg's delegated audience (delegatedAudienceOf); a dark leg has no model to audience one for. */
  readonly entraUserToken: (user: TestUser, agent: Agent) => Promise<string>;
  readonly signedRealmAssertion: (agent: Agent, claims: { readonly aud: readonly string[]; readonly scope: string }) => Promise<string>;
  nextRun: number;
};

let signers: AcceptanceSigners;

beforeAll(async () => {
  signers = await createAcceptanceSigners();
});

const deploymentFor = (leg: Leg): IdentityDeployment => ({
  ...BASE_DEPLOYMENT,
  agentClientMap: Object.fromEntries((Object.keys(DAGS) as DagKey[]).map((k) => [DAGS[k].id, DAG_AGENT[k]])),
  agentClientCredentials: Object.fromEntries(AGENTS.map((a) => [a, { clientId: a, clientSecret: `${a}-realm-secret` }])),
  entra:
    leg.kind === "wired"
      ? {
          tenant: ENTRA_TENANT,
          model: leg.model,
          ...(leg.model === "agent-id" ? { blueprints: BLUEPRINT_OF } : {}),
          agentIdentities: ENTRA_IDENTITY_OF,
        }
      : undefined,
});

/**
 * The host env: the deployment, the realm-side scope assignment and the
 * Dataverse host, then the testcase's overrides; a dark leg keeps at most its
 * tenant.
 */
const envFor = (leg: Leg, overrides: Readonly<Record<string, string>>): Record<string, string> => {
  const env: Record<string, string> = {
    ...identityDeploymentEnv(deploymentFor(leg)),
    AGENT_CLIENT_SCOPES: JSON.stringify(AGENT_SCOPES),
    DYNAMICS_ORG_HOST: DYNAMICS_HOST,
    ...overrides,
  };
  if (leg.kind === "dark" && leg.presence === "tenant-only") env.ENTRA_TENANT_ID = ENTRA_TENANT;
  return env;
};

const transportRejection = (reject: "timeout" | "network"): Error =>
  reject === "timeout" ? new DOMException("The operation was aborted due to timeout", "TimeoutError") : new TypeError("fetch failed");

/** Wraps a fake token endpoint: records every request, answers by the test's responder first, else by the fake. */
const instrumented = (
  inner: TokenEndpointTransport,
  calls: CapturedFormPost[],
  responder: () => Responder | undefined,
  answered: (response: HttpPostResponse) => void,
): TokenEndpointTransport => ({
  post: async (url, body) => {
    const request: CapturedFormPost = { url, form: Object.fromEntries(new URLSearchParams(body)) };
    calls.push(request);
    const scripted = responder()?.(request);
    if (scripted !== undefined && "reject" in scripted) throw transportRejection(scripted.reject);
    const response = scripted ?? (await inner.post(url, body));
    answered(response);
    return response;
  },
});

const createWorld = async (leg: Leg, envOverrides: Readonly<Record<string, string>> = {}): Promise<World> => {
  const { composeRunAuthorityWiring } = await import("../../adapters/run-authority-wiring.js");
  const { parseCapabilityCatalog } = await import("../../domain/capability-catalog.js");
  const config = unwrap(parseHostConfig(envFor(leg, envOverrides)), "host config");
  const catalog = unwrap(parseCapabilityCatalog(TEST_CATALOG), "test catalog");
  const ledger = createCredentialLedger();
  const issued = createIssuedTokens();
  const realmIssuer = BASE_DEPLOYMENT.realm?.issuer ?? "";
  const fakes = createIdentityTransports({
    ledger,
    realm: { issuer: realmIssuer, signer: signers.realm },
    entra: { tenants: [ENTRA_TENANT], signer: signers.entra },
    issued,
  });
  const storage = createInMemoryRedis();
  const logger = createCapturingLogger();
  const tracer = createCapturingTracer();
  const audit = createCapturingAuditSink();
  const calls = { realm: [] as CapturedFormPost[], entra: [] as CapturedFormPost[] };
  const respond: World["respond"] = {};
  const realmAssertions: string[] = [];
  const userTokens: string[] = [];
  const transports = {
    ...fakes.transports,
    realmToken: instrumented(fakes.transports.realmToken, calls.realm, () => respond.realm, (response) => {
      if (response.status === 200 && typeof response.json.access_token === "string") realmAssertions.push(response.json.access_token);
    }),
    entraToken: instrumented(fakes.transports.entraToken, calls.entra, () => respond.entra, () => undefined),
  };
  const wiring = unwrap(
    composeRunAuthorityWiring({
      config,
      catalog,
      redis: storage.redis,
      routedTenant: TENANT_ID,
      transports,
      logger,
      tracer,
      audit: audit.sink,
      now: () => epochMsOf(Date.now()),
    }),
    "composeRunAuthorityWiring",
  );
  return {
    leg,
    wiring,
    ledger,
    fakes,
    storage,
    logger,
    tracer,
    audit,
    calls,
    respond,
    realmAssertions,
    userTokens,
    issued,
    errors: [],
    handles: [],
    origins: [],
    nextRun: 0,
    entraUserToken: async (user, agent) => {
      if (leg.kind === "dark") throw new Error("a dark Entra leg has no identity model, so no delegated audience to issue a user token for");
      const token = await signEntraUserToken({
        signer: signers.entra,
        ledger,
        kind: "entra-user-token",
        claims: { oid: user.oid, sub: `entra-pairwise-${user.oid}` },
        delegatedScope: DELEGATED_SCOPE,
        audience: delegatedAudienceOf(leg.model, ENTRA_IDENTITY_OF[agent], BLUEPRINT_OF[agent]),
      });
      userTokens.push(token);
      return token;
    },
    signedRealmAssertion: async (agent, claims) => {
      const token = await signers.realm.sign({
        iss: realmIssuer,
        aud: claims.aud,
        azp: agent,
        sub: `service-account-${agent}`,
        scope: claims.scope,
        iat: nowSec(),
        exp: nowSec() + 300,
        jti: ledger.sentinels["realm-assertion"],
      });
      ledger.record("realm-assertion", token);
      return token;
    },
  };
};

const wiredWorld = (model: Model, envOverrides: Readonly<Record<string, string>> = {}): Promise<World> =>
  createWorld({ kind: "wired", model }, envOverrides);

// ── Runs and mints ───────────────────────────────────────────────────────────

type MintResult = Result<ScopedCapabilityHandle, FrameworkError>;

type OpenRun = {
  readonly runId: RunId;
  readonly authorized: AuthorizedRun;
  readonly minting: RunMintingAuthority;
  readonly deadlineMs: number;
  /** Mint through the run's broker, the Invocation derived by invocationFor. */
  readonly mint: (node: string, requires: readonly BrokeredCapability[]) => Promise<MintResult>;
};

type RunSpec = {
  readonly dag: DagKey;
  readonly identity: RunAuthorityIdentity;
  /** The Entra user token's user, for a user-delegated run. */
  readonly delegatedFor?: TestUser;
  readonly windowMs?: number;
};

/** Admit a run with the wiring's admitRunAuthority and run the body inside its withEstablishedAuthority bracket. */
const inRun = async <T>(w: World, spec: RunSpec, body: (run: OpenRun) => Promise<T>): Promise<T> => {
  const registered: RegisteredDag = DAGS[spec.dag];
  const runId = makeRunId(`cap-run-${++w.nextRun}`);
  const header: DelegatedHeader =
    spec.delegatedFor === undefined
      ? { kind: "absent" }
      : { kind: "present", token: redactSecret(await w.entraUserToken(spec.delegatedFor, DAG_AGENT[spec.dag])) };
  const admitted = unwrap(await w.wiring.admitRunAuthority(spec.identity, registered, header, runId), "admission");
  const established = await w.wiring.lifecycle.withEstablishedAuthority(
    admitted,
    durationOfMs(spec.windowMs ?? 60_000),
    async (authorized, deadlineMs) => {
      if (authorized.kind !== "brokered") throw new Error(`expected a brokered run, got ${authorized.kind}`);
      const minting = authorized.minting;
      w.origins.push(minting.origin);
      const mint = async (node: string, requires: readonly BrokeredCapability[]): Promise<MintResult> => {
        const invocation = invocationFor(
          { ...minting, meterLlm: NO_LLM_METER },
          { runId, dagId: makeDagId(registered.id), nodeId: makeNodeId(node) },
        );
        const minted = await minting.broker.mintFor(invocation, requires);
        if (minted.ok) w.handles.push(minted.value);
        else w.errors.push(minted.error);
        return minted;
      };
      const value = await body({ runId, authorized, minting, deadlineMs, mint });
      return { ending: { outcome: "completed" }, value };
    },
  );
  return unwrap(established, "establishment");
};

const expectHandle = (minted: MintResult): ScopedCapabilityHandle => {
  if (!minted.ok) throw new Error(`expected a handle, got ${formatFrameworkError(minted.error)}`);
  return minted.value;
};

const expectFailure = (minted: MintResult): FrameworkError => {
  if (minted.ok) throw new Error(`expected a typed failure, got a handle for ${Object.keys(minted.value).join(", ")}`);
  return minted.error;
};

const MESSAGE = { from: "agent@acme.test", to: "ops@acme.test", subject: "acceptance", body: "hello" };

type HandleClients = {
  readonly [MAIL_SEND]: MailSendHandle;
  readonly [SITES_READ]: SitesReadHandle;
  readonly [DYNAMICS_READ]: DynamicsReadHandle;
};

/** A handle entry's client, read at the entry's own type: a missing entry or one that is not a non-llm binding fails the testcase. */
const nonLlmClientOf = <T>(entry: { readonly clientKind: string; readonly client: T } | undefined, capability: BrokeredCapability): T => {
  if (entry === undefined) throw new Error(`the handle carries no ${capability}`);
  expect(entry.clientKind).toBe("non-llm");
  return entry.client;
};

/** Each capability's entry, read through the handle's registry-typed key: its client type is the handle the catalog assigns it. */
const CLIENT_READERS: { readonly [C in BrokeredCapability]: (handle: ScopedCapabilityHandle) => HandleClients[C] } = {
  [MAIL_SEND]: (handle) => nonLlmClientOf(handle[MAIL_SEND], MAIL_SEND),
  [SITES_READ]: (handle) => nonLlmClientOf(handle[SITES_READ], SITES_READ),
  [DYNAMICS_READ]: (handle) => nonLlmClientOf(handle[DYNAMICS_READ], DYNAMICS_READ),
};

const clientOf = <C extends BrokeredCapability>(handle: ScopedCapabilityHandle, capability: C): HandleClients[C] =>
  CLIENT_READERS[capability](handle);

const isBrokeredCapability = (key: string): key is BrokeredCapability => Object.hasOwn(CLIENT_READERS, key);

/** A handle key read as the brokered capability it names; any other key fails the testcase. */
const brokeredCapabilityOf = (key: string): BrokeredCapability => {
  if (!isBrokeredCapability(key)) throw new Error(`the handle carries ${key}, which no DAG here declares`);
  return key;
};

/** Invoke the capability's one operation, so its credential reaches the Graph transport. */
const invoke = async (handle: ScopedCapabilityHandle, capability: BrokeredCapability): Promise<unknown> => {
  if (capability === MAIL_SEND) return clientOf(handle, MAIL_SEND).sendMail(MESSAGE);
  if (capability === SITES_READ) return clientOf(handle, SITES_READ).readSite("site-1");
  return clientOf(handle, DYNAMICS_READ).read({ entity: "accounts" });
};

/** The bearer a handle presents downstream, and what the fake Entra endpoint issued it for. */
const presentedCredential = async (w: World, handle: ScopedCapabilityHandle, capability: BrokeredCapability) => {
  const before = w.fakes.requests.graph.length;
  await invoke(handle, capability);
  const request = w.fakes.requests.graph[before];
  if (request === undefined) throw new Error(`${capability} made no downstream request`);
  const issued = w.issued.get(request.bearer);
  if (issued === undefined) throw new Error(`${capability} presented a bearer the Entra fake never issued`);
  return { ...issued, url: request.url };
};

type Egress = { readonly realm: number; readonly entra: number; readonly graph: number };

const egressOf = (w: World): Egress => ({
  realm: w.calls.realm.length,
  entra: w.calls.entra.length,
  graph: w.fakes.requests.graph.length,
});

const egressSince = (w: World, before: Egress): Egress => {
  const now = egressOf(w);
  return { realm: now.realm - before.realm, entra: now.entra - before.entra, graph: now.graph - before.graph };
};

const NO_EGRESS: Egress = { realm: 0, entra: 0, graph: 0 };

/**
 * Script Entra to refuse every refresh redeem with invalid_grant AADSTS`code`.
 * With a `description`, the error_description is that text followed by the
 * presented refresh token, so the scans see a credential echoed in a refusal.
 * Every other request takes the default answer.
 */
const refuseRefresh = (w: World, refusal: { readonly code: number; readonly description?: string }): void => {
  w.respond.entra = (r) =>
    r.form.grant_type === "refresh_token"
      ? {
          status: 400,
          json: {
            error: "invalid_grant",
            ...(refusal.description === undefined ? {} : { error_description: `${refusal.description} ${r.form.refresh_token ?? ""}` }),
            error_codes: [refusal.code],
          },
        }
      : undefined;
};

const authorityCause = (error: FrameworkError): unknown =>
  error.kind === "authority-unavailable" ? error.cause : { notAuthorityUnavailable: error.kind };

// ── Audit records ────────────────────────────────────────────────────────────

/** The run's broker audit records: every mint, reuse or refusal line on the wiring's audit channel. */
const brokerAuditRecords = (w: World, runId: RunId): readonly BrokerAuditRecord[] => brokerAuditRecordsOf(w.audit.records, runId);

// ── Custody ──────────────────────────────────────────────────────────────────

const custodyAtRest = (w: World, runId: RunId): readonly CustodyRecordAtRest[] =>
  w.storage.entries(custodyKeyOf(runId)).filter((e) => e.key === custodyKeyOf(runId));

const allCustodyAtRest = (w: World): readonly CustodyRecordAtRest[] => w.storage.entries(CUSTODY_KEYSPACE);

/**
 * The binding-integrity open check over one world, through support's
 * transplant probe: a record is its own run's when it sits under that run's
 * key; the probe is another user-delegated run for `user`, whose act is a
 * delegated mint over the transplanted custody.
 */
const custodyOpens = (w: World, user: TestUser, ownRunId: RunId): CustodyOpenCheck =>
  transplantOpenCheck(
    {
      storage: w.storage,
      storedRefreshTokens: () => issuedOfKind(w, "refresh-token").map((t) => t.value),
      presentedRefreshTokens: () => refreshRequests(w).map((r) => r.form.refresh_token ?? ""),
      withProbeRun: (body) =>
        inRun(w, { dag: "mailDelegated", identity: userIdentity(user), delegatedFor: user }, (probe) =>
          body({ custodyKey: custodyKeyOf(probe.runId), act: async () => probeOutcomeOfMint(await probe.mint("read-site", [SITES_READ])) }),
        ),
    },
    (record) => record.key === custodyKeyOf(ownRunId),
  );

// ── Request-body checks ──────────────────────────────────────────────────────

const realmSubjectOf = (assertion: string): string | undefined => stringClaim(decodeJwt(assertion), "sub");

/** FR-002, FR-012: every Entra request authenticates with the agent's own realm assertion or its T1, as a jwt-bearer client assertion, never a secret. */
const expectAgentOwnFederation = (w: World): void => {
  const realm = new Set(w.realmAssertions);
  const t1 = new Map(issuedOfKind(w, "t1-token").map((t) => [t.value, t]));
  const humanTokens = new Set(w.userTokens);
  const agentSubjects = new Set(AGENTS.map((a) => `service-account-${a}`));
  expect(w.calls.entra.length).toBeGreaterThan(0);
  for (const request of w.calls.entra) {
    const { form } = request;
    expect(form.client_secret).toBeUndefined();
    expect(form.client_assertion_type).toBe(CLIENT_ASSERTION_TYPE);
    const assertion = form.client_assertion ?? "";
    expect(humanTokens.has(assertion)).toBe(false);
    if (realm.has(assertion)) {
      expect(agentSubjects.has(realmSubjectOf(assertion) ?? "")).toBe(true);
      expect(realmSubjectOf(assertion)).not.toBe(USER_SUB);
      expect(realmSubjectOf(assertion)).not.toBe(OTHER_USER.sub);
    } else {
      const issuedT1 = t1.get(assertion);
      expect(issuedT1).toBeDefined();
      // T1 is the blueprint's token for exactly the agent identity presenting it.
      expect(issuedT1?.fmiPath).toBe(form.client_id);
    }
  }
};

/** FR-003, FR-001: every realm request is a client_credentials mint of entra-exchange and one capability; no token exchange, no audience. */
const expectRealmMintsOnly = (w: World, capabilities: readonly BrokeredCapability[]): void => {
  expect(w.calls.realm.length).toBeGreaterThan(0);
  for (const { form } of w.calls.realm) {
    expect(form.grant_type).toBe("client_credentials");
    expect(form.grant_type).not.toBe(TOKEN_EXCHANGE_GRANT);
    expect(form.subject_token).toBeUndefined();
    expect(form.requested_token_type).toBeUndefined();
    expect(form.audience).toBeUndefined();
    const [exchange, capability, ...rest] = (form.scope ?? "").split(" ");
    expect(exchange).toBe("entra-exchange");
    expect(capabilities).toContain(capability as BrokeredCapability);
    expect(rest).toEqual([]);
  }
};

const TEST_TIMEOUT_MS = 30_000;

// ── Supported: app capabilities, per model ───────────────────────────────────

for (const model of MODELS) {
  describe(`CT-2 app acquisition (${model})`, () => {
    test(
      `AS-001: an agent-origin node requiring mail.send gets a narrowed handle over its own Entra identity's credential, the realm asked for both grants (${model})`,
      async () => {
        const w = await wiredWorld(model);
        await inRun(w, { dag: "mailApp", identity: TEAM_IDENTITY }, async (run) => {
          const handle = expectHandle(await run.mint("send", [MAIL_SEND]));
          expect(Object.keys(handle)).toEqual([MAIL_SEND]);
          expect(Object.keys(clientOf(handle, MAIL_SEND))).toEqual(["sendMail"]);
          const credential = await presentedCredential(w, handle, MAIL_SEND);
          expect(credential).toMatchObject({ kind: "entra-app-access-token", client: AGENT_ENTRA_ID, scope: GRAPH_DEFAULT_SCOPE });
        });
        expect(w.calls.realm).toHaveLength(1);
        expect(w.calls.realm[0]?.form).toMatchObject({
          grant_type: "client_credentials",
          client_id: AGENT_CLIENT,
          scope: `entra-exchange ${MAIL_SEND}`,
        });
        expect(w.calls.realm[0]?.form.audience).toBeUndefined();
        const assertion = w.realmAssertions[0] ?? "";
        expect(decodeJwt(assertion).aud).toContain(ENTRA_EXCHANGE_AUDIENCE);
        // The assertion audienced for Entra federation is what Entra received, as the agent's client assertion.
        expect(w.calls.entra[0]?.form.client_assertion).toBe(assertion);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `FR-001: every Entra-federated acquisition requests the realm credential with entra-exchange and the node's capability grant, app and delegated (${model})`,
      async () => {
        const w = await wiredWorld(model);
        await inRun(w, { dag: "mailMixed", identity: userIdentity(USER), delegatedFor: USER }, async (run) => {
          expectHandle(await run.mint("act", [MAIL_SEND, SITES_READ]));
        });
        await inRun(w, { dag: "mailDelegated", identity: userIdentity(USER), delegatedFor: USER }, async (run) => {
          expectHandle(await run.mint("read-crm", [DYNAMICS_READ]));
        });
        expectRealmMintsOnly(w, [MAIL_SEND, SITES_READ, DYNAMICS_READ]);
        const requested = w.calls.realm.map((r) => r.form.scope);
        expect(requested).toContain(`entra-exchange ${MAIL_SEND}`);
        expect(requested).toContain(`entra-exchange ${SITES_READ}`);
        expect(requested).toContain(`entra-exchange ${DYNAMICS_READ}`);
        for (const assertion of w.realmAssertions) expect(decodeJwt(assertion).aud).toContain(ENTRA_EXCHANGE_AUDIENCE);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `AS-004: two agent clients get credentials issued to two distinct Entra identities, and neither's cached credential is returned to the other (${model})`,
      async () => {
        const w = await wiredWorld(model);
        const mail = await inRun(w, { dag: "mailApp", identity: TEAM_IDENTITY }, async (run) =>
          presentedCredential(w, expectHandle(await run.mint("send", [MAIL_SEND])), MAIL_SEND),
        );
        const beforeOps = egressOf(w);
        const ops = await inRun(w, { dag: "opsApp", identity: TEAM_IDENTITY }, async (run) =>
          presentedCredential(w, expectHandle(await run.mint("send", [MAIL_SEND])), MAIL_SEND),
        );
        // The ops agent's acquisition was its own, cold: the mail agent's cache entry was not served to it.
        expect(egressSince(w, beforeOps)).toEqual({ realm: 1, entra: ENTRA_STEPS[model], graph: 1 });
        expect(w.calls.realm.at(-1)?.form.client_id).toBe(OPS_CLIENT);
        const beforeAgain = egressOf(w);
        const mailAgain = await inRun(w, { dag: "mailApp", identity: TEAM_IDENTITY }, async (run) =>
          presentedCredential(w, expectHandle(await run.mint("send", [MAIL_SEND])), MAIL_SEND),
        );
        expect(egressSince(w, beforeAgain)).toEqual({ realm: 0, entra: 0, graph: 1 });
        expect(mail.client).toBe(AGENT_ENTRA_ID);
        expect(ops.client).toBe(OPS_ENTRA_ID);
        expect(mail.value).not.toBe(ops.value);
        expect(mailAgain.value).toBe(mail.value);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `FR-014: concurrent cold acquisitions for one (Entra identity, mode, capability) make exactly one realm and one Entra acquisition, and later runs reuse it (${model})`,
      async () => {
        const w = await wiredWorld(model);
        const bearers = await inRun(w, { dag: "mailApp", identity: TEAM_IDENTITY }, async (run) => {
          const minted = await Promise.all([
            run.mint("send", [MAIL_SEND]),
            run.mint("send-again", [MAIL_SEND]),
            run.mint("send", [MAIL_SEND]),
            run.mint("send-again", [MAIL_SEND]),
          ]);
          const credentials = [];
          for (const m of minted) credentials.push(await presentedCredential(w, expectHandle(m), MAIL_SEND));
          return credentials.map((c) => c.value);
        });
        expect(w.calls.realm).toHaveLength(1);
        expect(w.calls.entra).toHaveLength(ENTRA_STEPS[model]);
        expect(new Set(bearers).size).toBe(1);
        const before = egressOf(w);
        await inRun(w, { dag: "mailApp", identity: TEAM_IDENTITY }, async (run) => {
          expectHandle(await run.mint("send", [MAIL_SEND]));
        });
        expect(egressSince(w, before)).toEqual(NO_EGRESS);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `FR-014: a cached credential is reused within its expires_in and reacquired, from a fresh realm assertion, once the clock passes it (${model})`,
      async () => {
        const clock = createClockControl();
        clock.set(epochMsOf(Math.floor(Date.now() / 1000) * 1000));
        try {
          const w = await wiredWorld(model);
          const sendOnce = () =>
            inRun(w, { dag: "mailApp", identity: TEAM_IDENTITY }, async (run) =>
              presentedCredential(w, expectHandle(await run.mint("send", [MAIL_SEND])), MAIL_SEND),
            );
          const first = await sendOnce();
          // Halfway through its lifetime the cached credential is served: no realm or Entra egress.
          clock.advance(durationOfSeconds(ENTRA_EXPIRES_IN_SEC / 2));
          const beforeReuse = egressOf(w);
          const reused = await sendOnce();
          expect(egressSince(w, beforeReuse)).toEqual({ realm: 0, entra: 0, graph: 1 });
          expect(reused.value).toBe(first.value);
          // Past its expires_in it is never served: a cold acquisition, a new realm assertion and a new bearer.
          clock.advance(durationOfSeconds(ENTRA_EXPIRES_IN_SEC / 2 + 1));
          const beforeExpiry = egressOf(w);
          const assertionsBefore = w.realmAssertions.length;
          const fresh = await sendOnce();
          expect(egressSince(w, beforeExpiry)).toEqual({ realm: 1, entra: ENTRA_STEPS[model], graph: 1 });
          expect(w.realmAssertions).toHaveLength(assertionsBefore + 1);
          // Entra received the new realm assertion, not the expired one.
          const freshAssertion = w.realmAssertions[assertionsBefore] ?? "";
          expect(freshAssertion).not.toBe(w.realmAssertions[0] ?? "");
          expect(w.calls.entra[beforeExpiry.entra]?.form.client_assertion).toBe(freshAssertion);
          expect(fresh).toMatchObject({ kind: "entra-app-access-token", client: AGENT_ENTRA_ID });
          expect(fresh.value).not.toBe(first.value);
        } finally {
          clock.restore();
        }
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `FR-014: concurrent acquisitions across agent identities, authority modes and users never receive each other's credential (${model})`,
      async () => {
        const w = await wiredWorld(model);
        const credentials = await inRun(w, { dag: "mailApp", identity: TEAM_IDENTITY }, (mailRun) =>
          inRun(w, { dag: "opsApp", identity: TEAM_IDENTITY }, (opsRun) =>
            inRun(w, { dag: "mailDelegated", identity: userIdentity(USER), delegatedFor: USER }, (userRun) =>
              inRun(w, { dag: "mailDelegated", identity: userIdentity(OTHER_USER), delegatedFor: OTHER_USER }, async (otherRun) => {
                const [mail, ops, user, other] = await Promise.all([
                  mailRun.mint("send", [MAIL_SEND]),
                  opsRun.mint("send", [MAIL_SEND]),
                  userRun.mint("read-site", [SITES_READ]),
                  otherRun.mint("read-site", [SITES_READ]),
                ]);
                return {
                  mail: await presentedCredential(w, expectHandle(mail), MAIL_SEND),
                  ops: await presentedCredential(w, expectHandle(ops), MAIL_SEND),
                  user: await presentedCredential(w, expectHandle(user), SITES_READ),
                  other: await presentedCredential(w, expectHandle(other), SITES_READ),
                };
              }),
            ),
          ),
        );
        expect(credentials.mail).toMatchObject({ kind: "entra-app-access-token", client: AGENT_ENTRA_ID });
        expect(credentials.ops).toMatchObject({ kind: "entra-app-access-token", client: OPS_ENTRA_ID });
        expect(credentials.user).toMatchObject({ kind: "obo-access-token", client: AGENT_ENTRA_ID, oid: USER.oid });
        expect(credentials.other).toMatchObject({ kind: "obo-access-token", client: AGENT_ENTRA_ID, oid: OTHER_USER.oid });
        const values = Object.values(credentials).map((c) => c.value);
        expect(new Set(values).size).toBe(values.length);
      },
      TEST_TIMEOUT_MS,
    );
  });
}

// ── Supported: the two identity models ───────────────────────────────────────

describe("CT-2 identity models", () => {
  test(
    "AS-011: under Entra Agent ID the credential is issued to the agent identity, obtained through the agent's own blueprint with fmi_path and T1, with no secret or certificate",
    async () => {
      const w = await wiredWorld("agent-id");
      const credential = await inRun(w, { dag: "mailApp", identity: TEAM_IDENTITY }, async (run) =>
        presentedCredential(w, expectHandle(await run.mint("send", [MAIL_SEND])), MAIL_SEND),
      );
      const [blueprintStep, identityStep, ...rest] = w.calls.entra;
      expect(rest).toEqual([]);
      expect(blueprintStep?.form).toMatchObject({
        grant_type: "client_credentials",
        client_id: BLUEPRINT,
        fmi_path: AGENT_ENTRA_ID,
        client_assertion_type: CLIENT_ASSERTION_TYPE,
        client_assertion: w.realmAssertions[0],
      });
      const t1 = issuedOfKind(w, "t1-token");
      expect(t1).toHaveLength(1);
      expect(identityStep?.form).toMatchObject({
        grant_type: "client_credentials",
        client_id: AGENT_ENTRA_ID,
        client_assertion_type: CLIENT_ASSERTION_TYPE,
        client_assertion: t1[0]?.value,
        scope: GRAPH_DEFAULT_SCOPE,
      });
      expect(identityStep?.form.fmi_path).toBeUndefined();
      expect(credential).toMatchObject({ kind: "entra-app-access-token", client: AGENT_ENTRA_ID });
      expectAgentOwnFederation(w);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "AS-012: under per-agent app registrations the credential is issued to the agent's own app in one call with its realm assertion, from the same catalog and DAGs",
    async () => {
      const w = await wiredWorld("app-registration");
      const credential = await inRun(w, { dag: "mailApp", identity: TEAM_IDENTITY }, async (run) =>
        presentedCredential(w, expectHandle(await run.mint("send", [MAIL_SEND])), MAIL_SEND),
      );
      expect(w.calls.entra).toHaveLength(1);
      expect(w.calls.entra[0]?.form).toMatchObject({
        grant_type: "client_credentials",
        client_id: AGENT_ENTRA_ID,
        client_assertion_type: CLIENT_ASSERTION_TYPE,
        client_assertion: w.realmAssertions[0],
        scope: GRAPH_DEFAULT_SCOPE,
      });
      expect(w.calls.entra[0]?.form.fmi_path).toBeUndefined();
      expect(credential).toMatchObject({ kind: "entra-app-access-token", client: AGENT_ENTRA_ID });
      // The deployments differ only in their Entra leg; the catalog and DAG definitions are the very same values.
      const agentId = deploymentFor({ kind: "wired", model: "agent-id" });
      const appRegistration = deploymentFor({ kind: "wired", model: "app-registration" });
      expect(appRegistration.agentClientMap).toEqual(agentId.agentClientMap);
      expect(appRegistration.entra?.agentIdentities).toEqual(agentId.entra?.agentIdentities);
      expectAgentOwnFederation(w);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-011: both identity models serve one capability-facing contract: the same DAGs, catalog and invocations give the same handles over the agent's own identity",
    async () => {
      const shapes = [];
      for (const model of MODELS) {
        const w = await wiredWorld(model);
        const shape = await inRun(w, { dag: "mailMixed", identity: userIdentity(USER), delegatedFor: USER }, async (run) => {
          const handle = expectHandle(await run.mint("act", [MAIL_SEND, SITES_READ]));
          const app = await presentedCredential(w, handle, MAIL_SEND);
          const delegated = await presentedCredential(w, handle, SITES_READ);
          return {
            capabilities: Object.keys(handle).sort(),
            operations: Object.keys(handle).sort().map((c) => Object.keys(clientOf(handle, brokeredCapabilityOf(c)))),
            app: { kind: app.kind, client: app.client, url: app.url },
            delegated: { kind: delegated.kind, client: delegated.client, oid: "oid" in delegated ? delegated.oid : undefined, url: delegated.url },
            origin: run.minting.origin,
          };
        });
        shapes.push(shape);
      }
      expect(shapes[0]).toEqual(shapes[1]);
      expect(shapes[0]?.app.client).toBe(AGENT_ENTRA_ID);
      expect(shapes[0]?.delegated).toMatchObject({ kind: "obo-access-token", client: AGENT_ENTRA_ID, oid: USER.oid });
    },
    TEST_TIMEOUT_MS,
  );
});

// ── Supported: delegated capabilities, per model ─────────────────────────────

/** DELEGATED_CUSTODY_MAX_SEC for the expiry case: custody ends an hour after establishment, well before the run deadline. */
const CUSTODY_CAP_SEC = 3600;

/**
 * Every delegated capability of the run fails reauthorization-required{reason}
 * with zero realm, Entra and Graph egress, no refresh request, and no app
 * credential issued in its place (no fallback to `app`, FR-010).
 */
const expectReauthorizationWithoutEgress = async (
  w: World,
  run: OpenRun,
  reason: Exclude<ReauthorizationReason, "refused">,
): Promise<void> => {
  const appTokensBefore = issuedOfKind(w, "entra-app-access-token").length;
  for (const [node, capability] of [
    ["read-site", SITES_READ],
    ["read-crm", DYNAMICS_READ],
    ["read-site-again", SITES_READ],
  ] as const) {
    const before = egressOf(w);
    expect(expectFailure(await run.mint(node, [capability]))).toEqual({
      kind: "authority-unavailable",
      scope: capability,
      agentClientId: AGENT_CLIENT,
      cause: { kind: "reauthorization-required", reason },
    });
    expect(egressSince(w, before)).toEqual(NO_EGRESS);
  }
  expect(refreshRequests(w)).toHaveLength(0);
  expect(issuedOfKind(w, "entra-app-access-token")).toHaveLength(appTokensBefore);
};

for (const model of MODELS) {
  describe(`CT-2 delegated acquisition (${model})`, () => {
    test(
      `AS-024: one node's app and delegated handles are each backed by their own credential, and neither is reachable through the other (${model})`,
      async () => {
        const w = await wiredWorld(model);
        await inRun(w, { dag: "mailMixed", identity: userIdentity(USER), delegatedFor: USER }, async (run) => {
          const handle = expectHandle(await run.mint("act", [MAIL_SEND, SITES_READ]));
          expect(Object.keys(handle).sort()).toEqual([MAIL_SEND, SITES_READ].sort());
          expect(Object.keys(clientOf(handle, MAIL_SEND))).toEqual(["sendMail"]);
          expect(Object.keys(clientOf(handle, SITES_READ))).toEqual(["readSite"]);
          const app = await presentedCredential(w, handle, MAIL_SEND);
          const delegated = await presentedCredential(w, handle, SITES_READ);
          expect(app).toMatchObject({ kind: "entra-app-access-token", client: AGENT_ENTRA_ID });
          expect(app).not.toHaveProperty("oid");
          expect(delegated).toMatchObject({ kind: "obo-access-token", client: AGENT_ENTRA_ID, oid: USER.oid });
          expect(app.value).not.toBe(delegated.value);
          // Each operation presents only its own credential, every time it runs.
          expect((await presentedCredential(w, handle, MAIL_SEND)).value).toBe(app.value);
          expect((await presentedCredential(w, handle, SITES_READ)).value).toBe(delegated.value);
        });
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `FR-010: delegated credentials come only from on-behalf-of by the agent's own Entra identity, then the agent identity's redeem of the stored refresh credential (${model})`,
      async () => {
        const w = await wiredWorld(model);
        const userToken = await inRun(
          w,
          { dag: "mailDelegated", identity: userIdentity(USER), delegatedFor: USER },
          async (run) => {
            const exchanges = onBehalfOfExchanges(w);
            expect(exchanges).toHaveLength(1);
            const credential = await presentedCredential(w, expectHandle(await run.mint("read-site", [SITES_READ])), SITES_READ);
            expect(credential).toMatchObject({ kind: "obo-access-token", grant: "refresh", client: AGENT_ENTRA_ID, oid: USER.oid });
            return exchanges[0];
          },
        );
        expect(userToken?.form).toMatchObject({
          grant_type: ON_BEHALF_OF_GRANT,
          requested_token_use: "on_behalf_of",
          client_id: AGENT_ENTRA_ID,
          client_assertion_type: CLIENT_ASSERTION_TYPE,
          assertion: w.userTokens[0],
        });
        expect((userToken?.form.scope ?? "").split(" ")).toContain("offline_access");
        const presented = userToken?.form.client_assertion ?? "";
        if (model === "agent-id") expect(issuedOfKind(w, "t1-token").map((t) => t.value)).toContain(presented);
        else expect(w.realmAssertions).toContain(presented);
        const stored = issuedOfKind(w, "refresh-token").map((t) => t.value);
        expect(refreshRequests(w).length).toBeGreaterThan(0);
        for (const r of refreshRequests(w)) {
          expect(r.form.client_id).toBe(AGENT_ENTRA_ID);
          expect<(string | undefined)[]>(stored).toContain(r.form.refresh_token);
        }
        // No app credential was issued for the delegated capability.
        expect(issuedOfKind(w, "entra-app-access-token")).toHaveLength(0);
        expectAgentOwnFederation(w);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `FR-010: two delegated capabilities with different resources acquired concurrently both succeed over the stored refresh credential, and custody stays byte-identical (D1) (${model})`,
      async () => {
        const w = await wiredWorld(model);
        await inRun(w, { dag: "mailDelegated", identity: userIdentity(USER), delegatedFor: USER }, async (run) => {
          const before = custodyAtRest(w, run.runId);
          expect(before).toHaveLength(1);
          const [site, crm] = await Promise.all([run.mint("read-site", [SITES_READ]), run.mint("read-crm", [DYNAMICS_READ])]);
          const siteCredential = await presentedCredential(w, expectHandle(site), SITES_READ);
          const crmCredential = await presentedCredential(w, expectHandle(crm), DYNAMICS_READ);
          expect(siteCredential).toMatchObject({ kind: "obo-access-token", oid: USER.oid, scope: SITES_READ_DELEGATED_SCOPE });
          expect(crmCredential).toMatchObject({ kind: "obo-access-token", oid: USER.oid, scope: DYNAMICS_DELEGATED_SCOPE });
          expect(crmCredential.url.startsWith(`https://${DYNAMICS_HOST}/`)).toBe(true);
          const stored = issuedOfKind(w, "refresh-token");
          expect(stored).toHaveLength(1);
          const redeems = refreshRequests(w);
          expect(redeems).toHaveLength(2);
          for (const r of redeems) expect(r.form.refresh_token).toBe(stored[0]?.value);
          expect(redeems.map((r) => r.form.scope).sort()).toEqual([DYNAMICS_DELEGATED_SCOPE, SITES_READ_DELEGATED_SCOPE].sort());
          // Each redeem's new refresh credential was dropped unread: custody is the bytes establishment wrote.
          expect(issuedOfKind(w, "redeem-refresh-token")).toHaveLength(2);
          expect(custodyAtRest(w, run.runId)).toEqual(before);
        });
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `FR-014: concurrent acquisitions of one delegated capability in one run single-flight to one redeem of the stored refresh credential, every handle presenting the same bearer (${model})`,
      async () => {
        const w = await wiredWorld(model);
        await inRun(w, { dag: "mailDelegated", identity: userIdentity(USER), delegatedFor: USER }, async (run) => {
          const before = custodyAtRest(w, run.runId);
          expect(before).toHaveLength(1);
          const redeemsBefore = refreshRequests(w).length;
          // Four acquisitions of sites.read in flight together, from both nodes that require it.
          const minted = await Promise.all([
            run.mint("read-site", [SITES_READ]),
            run.mint("read-site-again", [SITES_READ]),
            run.mint("read-site", [SITES_READ]),
            run.mint("read-site-again", [SITES_READ]),
          ]);
          // One downstream call at a time, so each bearer is read from its own request.
          const presented: Awaited<ReturnType<typeof presentedCredential>>[] = [];
          for (const m of minted) presented.push(await presentedCredential(w, expectHandle(m), SITES_READ));
          const stored = issuedOfKind(w, "refresh-token");
          expect(stored).toHaveLength(1);
          const redeems = refreshRequests(w).slice(redeemsBefore);
          expect(redeems).toHaveLength(1);
          expect(redeems[0]?.form).toMatchObject({ refresh_token: stored[0]?.value, client_id: AGENT_ENTRA_ID, scope: SITES_READ_DELEGATED_SCOPE });
          expect(issuedOfKind(w, "redeem-refresh-token")).toHaveLength(1);
          // One credential, served to every concurrent acquisition.
          expect(new Set(presented.map((p) => p.value)).size).toBe(1);
          expect(presented[0]).toMatchObject({ kind: "obo-access-token", grant: "refresh", client: AGENT_ENTRA_ID, oid: USER.oid, scope: SITES_READ_DELEGATED_SCOPE });
          expect(onBehalfOfExchanges(w)).toHaveLength(1);
          expect(custodyAtRest(w, run.runId)).toEqual(before);
        });
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `FR-014: a delegated credential is reused within its expires_in and redeemed again, from the stored refresh credential, once the clock passes it (${model})`,
      async () => {
        const clock = createClockControl();
        clock.set(epochMsOf(Math.floor(Date.now() / 1000) * 1000));
        try {
          const w = await wiredWorld(model);
          const windowMs = 4 * ENTRA_EXPIRES_IN_SEC * 1000;
          await inRun(w, { dag: "mailDelegated", identity: userIdentity(USER), delegatedFor: USER, windowMs }, async (run) => {
            const before = custodyAtRest(w, run.runId);
            const stored = issuedOfKind(w, "refresh-token");
            expect(stored).toHaveLength(1);
            const readOnce = async (node: string) => presentedCredential(w, expectHandle(await run.mint(node, [SITES_READ])), SITES_READ);
            const first = await readOnce("read-site");
            const redeemsAfterFirst = refreshRequests(w).length;
            expect(redeemsAfterFirst).toBe(1);
            // Halfway through its lifetime the cached delegated credential is served: no egress at all.
            clock.advance(durationOfSeconds(ENTRA_EXPIRES_IN_SEC / 2));
            const beforeReuse = egressOf(w);
            const reused = await readOnce("read-site-again");
            expect(egressSince(w, beforeReuse)).toEqual({ realm: 0, entra: 0, graph: 1 });
            expect(reused.value).toBe(first.value);
            // Past its expires_in it is never served: one more redeem of the stored refresh credential, a new bearer.
            clock.advance(durationOfSeconds(ENTRA_EXPIRES_IN_SEC / 2 + 1));
            const fresh = await readOnce("read-site");
            const redeems = refreshRequests(w);
            expect(redeems).toHaveLength(redeemsAfterFirst + 1);
            expect(redeems[redeemsAfterFirst]?.form).toMatchObject({ refresh_token: stored[0]?.value, client_id: AGENT_ENTRA_ID });
            expect(fresh).toMatchObject({ kind: "obo-access-token", grant: "refresh", client: AGENT_ENTRA_ID, oid: USER.oid });
            expect(fresh.value).not.toBe(first.value);
            // Reacquisition redeems custody; it never re-establishes, and custody is still establishment's bytes.
            expect(onBehalfOfExchanges(w)).toHaveLength(1);
            expect(custodyAtRest(w, run.runId)).toEqual(before);
          });
        } finally {
          clock.restore();
        }
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `AS-025: Entra refusing the refresh fails reauthorization-required{refused}, revokes custody, and every later delegated acquisition fails the same with zero Entra calls and no app fallback (${model})`,
      async () => {
        const w = await wiredWorld(model);
        await inRun(w, { dag: "mailDelegated", identity: userIdentity(USER), delegatedFor: USER }, async (run) => {
          refuseRefresh(w, { code: 50057, description: "AADSTS50057: The user account is disabled." });
          const appTokensBefore = issuedOfKind(w, "entra-app-access-token").length;
          const refused = expectFailure(await run.mint("read-site", [SITES_READ]));
          expect(refused).toMatchObject({
            kind: "authority-unavailable",
            scope: SITES_READ,
            agentClientId: AGENT_CLIENT,
            cause: { kind: "reauthorization-required", reason: "refused" },
          });
          const [record] = custodyAtRest(w, run.runId);
          expect(JSON.parse(record?.value ?? "null")).toEqual({ kind: "revoked", reason: "refused" });
          delete w.respond.entra;
          for (const [node, capability] of [
            ["read-crm", DYNAMICS_READ],
            ["read-site-again", SITES_READ],
          ] as const) {
            const before = egressOf(w);
            const later = expectFailure(await run.mint(node, [capability]));
            expect(later).toMatchObject({
              kind: "authority-unavailable",
              scope: capability,
              cause: { kind: "reauthorization-required", reason: "refused" },
            });
            expect(egressSince(w, before).entra).toBe(0);
          }
          expect(issuedOfKind(w, "entra-app-access-token")).toHaveLength(appTokensBefore);
        });
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `AS-025: a refused delegated acquisition in a node that also requires an app capability names the delegated capability that faulted (${model})`,
      async () => {
        const w = await wiredWorld(model);
        await inRun(w, { dag: "mailMixed", identity: userIdentity(USER), delegatedFor: USER }, async (run) => {
          refuseRefresh(w, { code: 50057 });
          expect(expectFailure(await run.mint("act", [MAIL_SEND, SITES_READ]))).toEqual({
            kind: "authority-unavailable",
            scope: SITES_READ,
            agentClientId: AGENT_CLIENT,
            cause: { kind: "reauthorization-required", reason: "refused" },
          });
        });
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `FR-010: once the clock passes custodyExpiresAtMs every delegated acquisition fails reauthorization-required{custody-expired} with zero egress and no app fallback (${model})`,
      async () => {
        const clock = createClockControl();
        clock.set(epochMsOf(Math.floor(Date.now() / 1000) * 1000));
        try {
          const w = await wiredWorld(model, { DELEGATED_CUSTODY_MAX_SEC: String(CUSTODY_CAP_SEC) });
          await inRun(
            w,
            {
              dag: "mailDelegated",
              identity: userIdentity(USER),
              delegatedFor: USER,
              windowMs: 2 * CUSTODY_CAP_SEC * 1000,
            },
            async (run) => {
              const authority = run.authorized.authority;
              if (authority.kind !== "user-delegated") throw new Error(`expected user-delegated, got ${authority.kind}`);
              // The custody cap, not the run deadline, bounds this run's custody.
              expect(authority.delegation.custodyExpiresAtMs).toBeLessThan(authority.delegation.runDeadlineMs);
              expect(custodyAtRest(w, run.runId)).toHaveLength(1);
              clock.set(addDuration(authority.delegation.custodyExpiresAtMs, durationOfMs(1)));
              await expectReauthorizationWithoutEgress(w, run, "custody-expired");
            },
          );
        } finally {
          clock.restore();
        }
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `FR-010: with the custody record deleted every delegated acquisition fails reauthorization-required{custody-absent} with zero egress and no app fallback (${model})`,
      async () => {
        const w = await wiredWorld(model);
        await inRun(w, { dag: "mailDelegated", identity: userIdentity(USER), delegatedFor: USER }, async (run) => {
          expect(custodyAtRest(w, run.runId)).toHaveLength(1);
          unwrap(await w.storage.redis.del(custodyKeyOf(run.runId)), "custody delete");
          expect(custodyAtRest(w, run.runId)).toHaveLength(0);
          await expectReauthorizationWithoutEgress(w, run, "custody-absent");
        });
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `FR-010, #73: with the custody record present but sealed under a retired kid every delegated acquisition fails reauthorization-required{custody-unopenable}, never custody-absent, with zero egress and no app fallback (${model})`,
      async () => {
        const w = await wiredWorld(model);
        await inRun(w, { dag: "mailDelegated", identity: userIdentity(USER), delegatedFor: USER }, async (run) => {
          await retireCustodyKid(w.storage, custodyKeyOf(run.runId));
          expect(custodyAtRest(w, run.runId)).toHaveLength(1);
          await expectReauthorizationWithoutEgress(w, run, "custody-unopenable");
          // The log names the record's kid for the operator; the reason already names what happened.
          expect(w.logger.lines.filter((e) => e.msg === "custody-unopenable")).toEqual(
            Array.from({ length: 3 }, () => expect.objectContaining({ level: "warn", data: { runId: run.runId, kid: RETIRED_CUSTODY_KID } })),
          );
        });
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `FR-010: an app-access run has no delegated path: a delegated capability fails capability-not-admitted with zero egress, never an app credential (${model})`,
      async () => {
        const w = await wiredWorld(model);
        for (const identity of [TEAM_IDENTITY, userIdentity(USER)]) {
          await inRun(w, { dag: "mailApp", identity }, async (run) => {
            const before = egressOf(w);
            const refused = expectFailure(await run.mint("send", [SITES_READ]));
            expect(refused).toMatchObject({
              kind: "authority-unavailable",
              scope: SITES_READ,
              agentClientId: AGENT_CLIENT,
              cause: { kind: "capability-not-admitted" },
            });
            expect(egressSince(w, before)).toEqual(NO_EGRESS);
          });
        }
        expect(onBehalfOfExchanges(w)).toHaveLength(0);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `FR-010: the on-behalf-of establishment holds custody until establishment + 604800 s, or the earlier run deadline, under the TTL custodyTtlSecOf gives (${model})`,
      async () => {
        const { custodyTtlSecOf } = await import("../../domain/delegated-custody.js");
        const clock = createClockControl();
        const t0 = epochMsOf(Math.floor(Date.now() / 1000) * 1000);
        clock.set(t0);
        try {
          const w = await wiredWorld(model);
          for (const row of [
            { windowMs: 8 * 86_400_000, custodyExpiresAtMs: t0 + CUSTODY_DEFAULT_MAX_MS, ttlSec: 604_800 },
            { windowMs: 60_000, custodyExpiresAtMs: t0 + 60_000, ttlSec: 60 },
          ]) {
            await inRun(
              w,
              { dag: "mailDelegated", identity: userIdentity(USER), delegatedFor: USER, windowMs: row.windowMs },
              async (run) => {
                const authority = run.authorized.authority;
                if (authority.kind !== "user-delegated") throw new Error(`expected user-delegated, got ${authority.kind}`);
                expect(run.deadlineMs).toBe(t0 + row.windowMs);
                expect(authority.delegation.runDeadlineMs).toBe(epochMsOf(t0 + row.windowMs));
                expect(authority.delegation.custodyExpiresAtMs).toBe(epochMsOf(row.custodyExpiresAtMs));
                expect(w.storage.ttlSecOf(custodyKeyOf(run.runId))).toBe(
                  custodyTtlSecOf(authority.delegation.custodyExpiresAtMs, t0),
                );
                expect(w.storage.ttlSecOf(custodyKeyOf(run.runId))).toBe(row.ttlSec);
              },
            );
          }
        } finally {
          clock.restore();
        }
      },
      TEST_TIMEOUT_MS,
    );
  });
}

// ── Unsupported: refusals and failures, per model ────────────────────────────

const FEDERATION_REJECTIONS = [
  { code: 700211, reason: "issuer" },
  { code: 700212, reason: "audience" },
  { code: 700213, reason: "subject" },
  { code: 70021, reason: "unknown" },
] as const;

type TransientRow = {
  readonly hop: "realm" | "entra";
  readonly label: string;
  readonly respond: Responder;
};

const TRANSIENT_ROWS: readonly TransientRow[] = [
  { hop: "realm", label: "a realm 429", respond: () => ({ status: 429, json: { error: "too_many_requests" } }) },
  { hop: "realm", label: "a realm 503", respond: () => ({ status: 503, json: { error: "temporarily_unavailable" } }) },
  { hop: "realm", label: "a realm timeout", respond: () => ({ reject: "timeout" }) },
  { hop: "realm", label: "a realm network failure", respond: () => ({ reject: "network" }) },
  { hop: "entra", label: "an Entra 429", respond: () => ({ status: 429, json: { error: "temporarily_unavailable", error_codes: [50196] } }) },
  { hop: "entra", label: "an Entra 500", respond: () => ({ status: 500, json: { error: "server_error", error_codes: [50000] } }) },
  { hop: "entra", label: "an Entra timeout", respond: () => ({ reject: "timeout" }) },
  { hop: "entra", label: "an Entra network failure", respond: () => ({ reject: "network" }) },
];

for (const model of MODELS) {
  describe(`CT-2 refusals and failures (${model})`, () => {
    test(
      `AS-002: an agent client not assigned the scope is refused policy-refusal before any realm or Entra egress, with a refusal audit record (${model})`,
      async () => {
        const w = await wiredWorld(model);
        await inRun(w, { dag: "idleApp", identity: TEAM_IDENTITY }, async (run) => {
          const before = egressOf(w);
          const refused = expectFailure(await run.mint("send", [MAIL_SEND]));
          expect(refused).toEqual({ kind: "policy-refusal", scope: MAIL_SEND, agentClientId: IDLE_CLIENT });
          expect(egressSince(w, before)).toEqual(NO_EGRESS);
          const records = brokerAuditRecords(w, run.runId);
          expect(records).toHaveLength(1);
          expect(records[0]).toMatchObject({
            runId: run.runId,
            nodeId: "send",
            scope: MAIL_SEND,
            agentClientId: IDLE_CLIENT,
            result: "refusal",
          });
        });
        expect(w.calls.realm).toHaveLength(0);
        expect(w.calls.entra).toHaveLength(0);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `FR-013: the scope gate decides per agent client before any egress: assigned scopes proceed to the realm, an unassigned one never reaches it (${model})`,
      async () => {
        const w = await wiredWorld(model);
        for (const row of [
          { dag: "mailApp", agent: AGENT_CLIENT, assigned: true },
          { dag: "opsApp", agent: OPS_CLIENT, assigned: true },
          { dag: "idleApp", agent: IDLE_CLIENT, assigned: false },
        ] as const) {
          await inRun(w, { dag: row.dag, identity: TEAM_IDENTITY }, async (run) => {
            const before = egressOf(w);
            const minted = await run.mint("send", [MAIL_SEND]);
            expect(minted.ok).toBe(row.assigned);
            const egress = egressSince(w, before);
            if (row.assigned) expect(egress).toEqual({ realm: 1, entra: ENTRA_STEPS[model], graph: 0 });
            else expect(egress).toEqual(NO_EGRESS);
          });
        }
        expect(w.calls.realm.map((r) => r.form.client_id)).toEqual([AGENT_CLIENT, OPS_CLIENT]);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `AS-003: a realm assertion without the Entra-exchange grant fails federation-grant-missing naming entra-exchange, with no Entra egress (${model})`,
      async () => {
        const w = await wiredWorld(model);
        const assertion = await w.signedRealmAssertion(AGENT_CLIENT, { aud: ["account"], scope: MAIL_SEND });
        w.respond.realm = () => ({ status: 200, json: { access_token: assertion, token_type: "Bearer", expires_in: 300, scope: MAIL_SEND } });
        await inRun(w, { dag: "mailApp", identity: TEAM_IDENTITY }, async (run) => {
          const failed = expectFailure(await run.mint("send", [MAIL_SEND]));
          expect(failed).toEqual({
            kind: "authority-unavailable",
            scope: MAIL_SEND,
            agentClientId: AGENT_CLIENT,
            cause: { kind: "federation-grant-missing", grants: ["entra-exchange"] },
          });
        });
        expect(w.calls.realm).toHaveLength(1);
        expect(w.calls.entra).toHaveLength(0);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `AS-003: a realm assertion without the capability grant fails federation-grant-missing naming the capability, with no Entra egress (${model})`,
      async () => {
        const w = await wiredWorld(model);
        const assertion = await w.signedRealmAssertion(AGENT_CLIENT, { aud: [ENTRA_EXCHANGE_AUDIENCE], scope: "entra-exchange" });
        w.respond.realm = () => ({ status: 200, json: { access_token: assertion, token_type: "Bearer", expires_in: 300, scope: "entra-exchange" } });
        await inRun(w, { dag: "mailApp", identity: TEAM_IDENTITY }, async (run) => {
          expect(authorityCause(expectFailure(await run.mint("send", [MAIL_SEND])))).toEqual({
            kind: "federation-grant-missing",
            grants: [MAIL_SEND],
          });
        });
        expect(w.calls.entra).toHaveLength(0);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `AS-003: a realm invalid_scope refusal fails federation-grant-missing naming the requested grants, with no Entra egress (${model})`,
      async () => {
        const w = await wiredWorld(model);
        w.respond.realm = () => ({
          status: 400,
          json: { error: "invalid_scope", error_description: `Invalid scopes: entra-exchange ${MAIL_SEND}` },
        });
        await inRun(w, { dag: "mailApp", identity: TEAM_IDENTITY }, async (run) => {
          const failed = expectFailure(await run.mint("send", [MAIL_SEND]));
          expect(failed).toMatchObject({ kind: "authority-unavailable", scope: MAIL_SEND, agentClientId: AGENT_CLIENT });
          const cause = authorityCause(failed);
          expect(cause).toMatchObject({ kind: "federation-grant-missing" });
          const grants = (cause as { readonly grants: readonly string[] }).grants;
          expect([...grants].sort()).toEqual(["entra-exchange", MAIL_SEND].sort());
        });
        expect(w.calls.realm).toHaveLength(1);
        expect(w.calls.entra).toHaveLength(0);
      },
      TEST_TIMEOUT_MS,
    );

    for (const refusal of FEDERATION_REJECTIONS) {
      test(
        `AS-005: Entra rejecting the federated assertion with AADSTS${refusal.code} fails federation-rejected{${refusal.reason}}, non-retriable, with no credential material in the error or audit (${model})`,
        async () => {
          const w = await wiredWorld(model);
          w.respond.entra = (r) =>
            w.realmAssertions.includes(r.form.client_assertion ?? "")
              ? {
                  status: 400,
                  json: {
                    error: "invalid_client",
                    error_description: `AADSTS${refusal.code}: No matching federated identity record found for presented assertion ${r.form.client_assertion ?? ""}`,
                    error_codes: [refusal.code],
                  },
                }
              : undefined;
          await inRun(w, { dag: "mailApp", identity: TEAM_IDENTITY }, async (run) => {
            const failed = expectFailure(await run.mint("send", [MAIL_SEND]));
            // #73: the failure itself keeps Entra's code, digits only, so the run's persisted failure tells the operator which rejection it was.
            expect<unknown>(failed).toEqual({
              kind: "authority-unavailable",
              scope: MAIL_SEND,
              agentClientId: AGENT_CLIENT,
              cause: { kind: "federation-rejected", reason: refusal.reason, aadsts: refusal.code },
            });
            // So does the audit trail.
            const records = brokerAuditRecords(w, run.runId);
            expect(records).toHaveLength(1);
            expect(records[0]).toMatchObject({ result: "refusal", reason: "mint-failed:federation-rejected", aadsts: refusal.code });
          });
          // One Entra answer was the whole acquisition: a settled rejection is not retried.
          expect(w.calls.entra).toHaveLength(1);
          assertNoCredentialMaterial(
            capturedSurfaces({
              errors: w.errors.flatMap((e) => [e, formatFrameworkError(e)]),
              audit: w.audit.records,
              logs: w.logger.lines,
              spans: w.tracer.spans,
            }),
            w.ledger.needles(),
          );
        },
        TEST_TIMEOUT_MS,
      );
    }

    test(
      `AS-005: a transient Entra failure at the same step is infra-unreachable, distinct from a federation rejection (${model})`,
      async () => {
        const failureIn = (w: World): Promise<FrameworkError> =>
          inRun(w, { dag: "mailApp", identity: TEAM_IDENTITY }, async (run) => expectFailure(await run.mint("send", [MAIL_SEND])));
        const rejectedWorld = await wiredWorld(model);
        rejectedWorld.respond.entra = () => ({ status: 400, json: { error: "invalid_client", error_codes: [700213] } });
        const transientWorld = await wiredWorld(model);
        transientWorld.respond.entra = () => ({ status: 503, json: { error: "temporarily_unavailable" } });
        const rejected = await failureIn(rejectedWorld);
        const transient = await failureIn(transientWorld);
        expect(rejected.kind).toBe("authority-unavailable");
        expect(authorityCause(rejected)).toEqual({ kind: "federation-rejected", reason: "subject", aadsts: 700213 });
        expect(transient.kind).toBe("infra-unreachable");
      },
      TEST_TIMEOUT_MS,
    );

    for (const row of TRANSIENT_ROWS) {
      test(
        `FR-015: ${row.label} surfaces retriable infra-unreachable after exactly one transport call, and is not cached (${model})`,
        async () => {
          const w = await wiredWorld(model);
          w.respond[row.hop] = row.respond;
          await inRun(w, { dag: "mailApp", identity: TEAM_IDENTITY }, async (run) => {
            const failed = expectFailure(await run.mint("send", [MAIL_SEND]));
            expect(failed.kind).toBe("infra-unreachable");
            expect(w.calls[row.hop]).toHaveLength(1);
            if (row.hop === "realm") expect(w.calls.entra).toHaveLength(0);
            else expect(w.calls.realm).toHaveLength(1);
            delete w.respond[row.hop];
            const before = egressOf(w);
            expectHandle(await run.mint("send-again", [MAIL_SEND]));
            expect(egressSince(w, before)).toEqual({ realm: 1, entra: ENTRA_STEPS[model], graph: 0 });
          });
        },
        TEST_TIMEOUT_MS,
      );
    }

    test(
      `FR-015: a brokered capability the run was not admitted for fails capability-not-admitted with zero egress (${model})`,
      async () => {
        const w = await wiredWorld(model);
        await inRun(w, { dag: "mailApp", identity: TEAM_IDENTITY }, async (run) => {
          const before = egressOf(w);
          expect(expectFailure(await run.mint("send", [DYNAMICS_READ]))).toEqual({
            kind: "authority-unavailable",
            scope: DYNAMICS_READ,
            agentClientId: AGENT_CLIENT,
            cause: { kind: "capability-not-admitted" },
          });
          expect(egressSince(w, before)).toEqual(NO_EGRESS);
        });
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `FR-015: a capability-not-admitted failure names the refused requirement, not the node's admitted one before it (${model})`,
      async () => {
        const w = await wiredWorld(model);
        await inRun(w, { dag: "mailApp", identity: TEAM_IDENTITY }, async (run) => {
          expect(expectFailure(await run.mint("send", [MAIL_SEND, DYNAMICS_READ]))).toEqual({
            kind: "authority-unavailable",
            scope: DYNAMICS_READ,
            agentClientId: AGENT_CLIENT,
            cause: { kind: "capability-not-admitted" },
          });
        });
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `FR-015: identity failures are typed and distinct: policy refusal, missing configuration, federation mismatch, missing grant and transient failure (${model})`,
      async () => {
        const failureOf = async (dag: DagKey, setup: (w: World) => Promise<void>): Promise<FrameworkError> => {
          const w = await wiredWorld(model);
          await setup(w);
          return inRun(w, { dag, identity: TEAM_IDENTITY }, async (run) => expectFailure(await run.mint("send", [MAIL_SEND])));
        };
        const policy = await failureOf("idleApp", async () => undefined);
        const unconfigured = await failureOf("mailApp", async (w) => {
          w.respond.realm = () => ({ status: 401, json: { error: "invalid_client" } });
        });
        const federation = await failureOf("mailApp", async (w) => {
          w.respond.entra = () => ({ status: 400, json: { error: "invalid_client", error_codes: [700211] } });
        });
        const grant = await failureOf("mailApp", async (w) => {
          w.respond.realm = () => ({ status: 400, json: { error: "invalid_scope" } });
        });
        const transient = await failureOf("mailApp", async (w) => {
          w.respond.realm = () => ({ status: 502, json: {} });
        });
        expect(policy.kind).toBe("policy-refusal");
        expect(authorityCause(unconfigured)).toMatchObject({ kind: "authority-unconfigured" });
        expect(authorityCause(federation)).toMatchObject({ kind: "federation-rejected", reason: "issuer" });
        expect(authorityCause(grant)).toMatchObject({ kind: "federation-grant-missing" });
        expect(transient.kind).toBe("infra-unreachable");
      },
      TEST_TIMEOUT_MS,
    );
  });
}

describe("CT-2 dark Entra leg", () => {
  for (const row of [
    { presence: "none", missing: ["ENTRA_TENANT_ID", "ENTRA_AGENT_IDENTITIES"] },
    { presence: "tenant-only", missing: ["ENTRA_AGENT_IDENTITIES"] },
  ] as const) {
    test(
      `FR-015: with the Entra leg dark (presence keys: ${row.presence}), every acquisition fails authority-unconfigured naming the missing keys, with zero realm and Entra egress`,
      async () => {
        const w = await createWorld({ kind: "dark", presence: row.presence });
        for (const dag of ["mailApp", "opsApp"] as const) {
          await inRun(w, { dag, identity: TEAM_IDENTITY }, async (run) => {
            const failed = expectFailure(await run.mint("send", [MAIL_SEND]));
            expect(failed).toMatchObject({ kind: "authority-unavailable", scope: MAIL_SEND, agentClientId: DAG_AGENT[dag] });
            const cause = authorityCause(failed);
            expect(cause).toMatchObject({ kind: "authority-unconfigured" });
            expect((cause as { readonly missing: readonly string[] }).missing).toEqual(expect.arrayContaining([...row.missing]));
          });
        }
        expect(w.calls.realm).toHaveLength(0);
        expect(w.calls.entra).toHaveLength(0);
        expect(w.fakes.requests.graph).toHaveLength(0);
      },
      TEST_TIMEOUT_MS,
    );
  }
});

// ── Federation request bodies, per model ─────────────────────────────────────

/** Every origin and mode on one world: an agent app run, a user-app run and a user-delegated run with both resources. */
const exerciseEveryPath = async (w: World): Promise<void> => {
  await inRun(w, { dag: "mailApp", identity: TEAM_IDENTITY }, async (run) => {
    expectHandle(await run.mint("send", [MAIL_SEND]));
  });
  await inRun(w, { dag: "opsApp", identity: userIdentity(USER) }, async (run) => {
    expectHandle(await run.mint("send", [MAIL_SEND]));
  });
  await inRun(w, { dag: "mailDelegated", identity: userIdentity(USER), delegatedFor: USER }, async (run) => {
    expectHandle(await run.mint("read-site", [SITES_READ]));
    expectHandle(await run.mint("read-crm", [DYNAMICS_READ]));
  });
};

for (const model of MODELS) {
  describe(`CT-2 federation request bodies (${model})`, () => {
    test(
      `FR-002: every Entra client assertion is the agent's own realm assertion or its T1, never a token whose subject is a human (${model})`,
      async () => {
        const w = await wiredWorld(model);
        await exerciseEveryPath(w);
        expectAgentOwnFederation(w);
        for (const assertion of w.realmAssertions) {
          expect([`service-account-${AGENT_CLIENT}`, `service-account-${OPS_CLIENT}`]).toContain(realmSubjectOf(assertion) ?? "");
        }
        // The user's token reaches Entra only as the on-behalf-of assertion, never as a client assertion.
        const asAssertion = w.calls.entra.filter((r) => w.userTokens.includes(r.form.assertion ?? ""));
        expect(asAssertion.every((r) => r.form.requested_token_use === "on_behalf_of")).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `FR-003: every realm request is a client_credentials mint, with no token-exchange body, for every run origin and authority mode (${model})`,
      async () => {
        const w = await wiredWorld(model);
        await exerciseEveryPath(w);
        expectRealmMintsOnly(w, [MAIL_SEND, SITES_READ, DYNAMICS_READ]);
        expect(w.calls.realm.every((r) => !Object.values(r.form).some((v) => w.userTokens.includes(v)))).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `FR-012: no Entra request presents a client secret or a certificate; each authenticates with a federated jwt-bearer client assertion (${model})`,
      async () => {
        const w = await wiredWorld(model);
        await exerciseEveryPath(w);
        for (const { form } of w.calls.entra) {
          expect(form.client_secret).toBeUndefined();
          expect(form.client_assertion_type).toBe(CLIENT_ASSERTION_TYPE);
          expect(typeof form.client_assertion).toBe("string");
        }
        expectAgentOwnFederation(w);
      },
      TEST_TIMEOUT_MS,
    );
  });
}

// ── Audit and credential material, per model ─────────────────────────────────

for (const model of MODELS) {
  describe(`CT-2 audit and credential material (${model})`, () => {
    test(
      `FR-021: every mint, reuse and refusal record carries run, node, agent client, Entra identity, scope, authority mode and, for user-origin runs, the initiator (${model})`,
      async () => {
        const w = await wiredWorld(model);
        const userRun = await inRun(w, { dag: "mailMixed", identity: userIdentity(USER), delegatedFor: USER }, async (run) => {
          expectHandle(await run.mint("act", [MAIL_SEND]));
          expectHandle(await run.mint("act-again", [MAIL_SEND]));
          expectHandle(await run.mint("act", [SITES_READ]));
          return run.runId;
        });
        const refusedRun = await inRun(w, { dag: "idleApp", identity: userIdentity(USER) }, async (run) => {
          expectFailure(await run.mint("send", [MAIL_SEND]));
          return run.runId;
        });
        const agentRun = await inRun(w, { dag: "opsApp", identity: TEAM_IDENTITY }, async (run) => {
          expectHandle(await run.mint("send", [MAIL_SEND]));
          return run.runId;
        });
        const initiator = { realmSub: USER.sub, oid: USER.oid, tid: ENTRA_TENANT };
        const userRecords = brokerAuditRecords(w, userRun);
        expect(userRecords.length).toBeGreaterThanOrEqual(3);
        for (const record of userRecords) {
          expect(record).toMatchObject({ runId: userRun, agentClientId: AGENT_CLIENT, initiator });
          expect(JSON.stringify(record.entraIdentity)).toContain(AGENT_ENTRA_ID);
        }
        expect(userRecords).toContainEqual(
          expect.objectContaining({ nodeId: "act", scope: MAIL_SEND, authority: "app", result: "mint", acquisition: "minted" }),
        );
        expect(userRecords).toContainEqual(
          expect.objectContaining({ nodeId: "act-again", scope: MAIL_SEND, authority: "app", result: "mint", acquisition: "cache-reuse" }),
        );
        expect(userRecords).toContainEqual(
          expect.objectContaining({ nodeId: "act", scope: SITES_READ, authority: "delegated", result: "mint" }),
        );
        const refusals = brokerAuditRecords(w, refusedRun);
        expect(refusals).toHaveLength(1);
        expect(refusals[0]).toMatchObject({
          runId: refusedRun,
          nodeId: "send",
          scope: MAIL_SEND,
          agentClientId: IDLE_CLIENT,
          authority: "app",
          result: "refusal",
          initiator,
        });
        expect(JSON.stringify(refusals[0]?.entraIdentity)).toContain(IDLE_ENTRA_ID);
        const agentRecords = brokerAuditRecords(w, agentRun);
        expect(agentRecords).toHaveLength(1);
        expect(agentRecords[0]).toMatchObject({ runId: agentRun, nodeId: "send", scope: MAIL_SEND, agentClientId: OPS_CLIENT, authority: "app" });
        expect(JSON.stringify(agentRecords[0]?.entraIdentity)).toContain(OPS_ENTRA_ID);
        expect(agentRecords[0]?.initiator).toBeUndefined();
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `FR-022: no credential material on the success path: logs, audit, spans, handles and origins carry none, and custody at rest is ciphertext opening only under its own binding (${model})`,
      async () => {
        const w = await wiredWorld(model);
        await inRun(w, { dag: "mailApp", identity: TEAM_IDENTITY }, async (run) => {
          await invoke(expectHandle(await run.mint("send", [MAIL_SEND])), MAIL_SEND);
        });
        await inRun(w, { dag: "mailMixed", identity: userIdentity(USER), delegatedFor: USER }, async (run) => {
          const handle = expectHandle(await run.mint("act", [MAIL_SEND, SITES_READ]));
          await invoke(handle, MAIL_SEND);
          await invoke(handle, SITES_READ);
          await assertCustodyCiphertextOnly(custodyAtRest(w, run.runId), w.ledger.needles(), custodyOpens(w, USER, run.runId));
        });
        // Every credential kind of the mint path was issued, so the scan below is not vacuous.
        for (const kind of ["realm-assertion", "entra-app-access-token", "obo-access-token", "refresh-token", "redeem-refresh-token"] as const) {
          expect(w.ledger.needles().some((n) => n.kind === kind && n.value !== w.ledger.sentinels[kind])).toBe(true);
        }
        if (model === "agent-id") expect(issuedOfKind(w, "t1-token").length).toBeGreaterThan(0);
        assertNoCredentialMaterial(
          capturedSurfaces({
            logs: w.logger.lines,
            audit: w.audit.records,
            spans: w.tracer.spans,
            errors: w.errors.flatMap((e) => [e, formatFrameworkError(e)]),
            handles: w.handles.flatMap((h) => [h, ...Object.values(h)]),
            origins: w.origins,
            custodyAtRest: allCustodyAtRest(w),
          }),
          w.ledger.needles(),
        );
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `FR-022: no credential material on the failure path: every refusal's and failure's error value and formatted message, audit, logs and spans carry none, and revoked custody keeps no ciphertext (${model})`,
      async () => {
        const w = await wiredWorld(model);
        await inRun(w, { dag: "idleApp", identity: TEAM_IDENTITY }, async (run) => {
          expectFailure(await run.mint("send", [MAIL_SEND]));
        });
        w.respond.entra = (r) =>
          r.form.grant_type === "client_credentials"
            ? {
                status: 400,
                json: {
                  error: "invalid_client",
                  error_description: `AADSTS700212: audience mismatch for ${r.form.client_assertion ?? ""}`,
                  error_codes: [700212],
                },
              }
            : undefined;
        await inRun(w, { dag: "mailApp", identity: TEAM_IDENTITY }, async (run) => {
          expectFailure(await run.mint("send", [MAIL_SEND]));
        });
        delete w.respond.entra;
        await inRun(w, { dag: "mailDelegated", identity: userIdentity(USER), delegatedFor: USER }, async (run) => {
          refuseRefresh(w, { code: 700082, description: "AADSTS700082: The refresh token has expired:" });
          expectFailure(await run.mint("read-site", [SITES_READ]));
          expectFailure(await run.mint("read-crm", [DYNAMICS_READ]));
          await assertCustodyCiphertextOnly(custodyAtRest(w, run.runId), w.ledger.needles(), custodyOpens(w, USER, run.runId));
        });
        w.respond.entra = () => ({ reject: "timeout" });
        await inRun(w, { dag: "opsApp", identity: TEAM_IDENTITY }, async (run) => {
          expectFailure(await run.mint("send", [MAIL_SEND]));
        });
        expect(w.errors.length).toBeGreaterThanOrEqual(5);
        assertNoCredentialMaterial(
          capturedSurfaces({
            logs: w.logger.lines,
            audit: w.audit.records,
            spans: w.tracer.spans,
            errors: w.errors.flatMap((e) => [e, formatFrameworkError(e)]),
            origins: w.origins,
            custodyAtRest: allCustodyAtRest(w),
          }),
          w.ledger.needles(),
        );
      },
      TEST_TIMEOUT_MS,
    );
  });
}

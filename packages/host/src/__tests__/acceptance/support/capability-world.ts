/**
 * The capability-authority world (CT-2, capability-authority.acceptance.test.ts):
 * three agents over the shared identity wiring, each run admitted by the
 * wiring's admitRunAuthority and minted for inside its withEstablishedAuthority
 * bracket, with no HTTP or HITL surface in between.
 *
 * It varies what acceptance-world's worlds hold fixed: the Entra identity
 * model, a dark Entra leg, several agents with their own blueprints and scopes,
 * and scripted token endpoints. The composition itself is acceptance-world's
 * (composeIdentityWiring).
 */

import { expect } from "bun:test";
import { dagId as makeDagId, formatFrameworkError, invocationFor, nodeId as makeNodeId, runId as makeRunId } from "@fuguejs/framework";
import type { FrameworkError, Result, RunId, ScopedCapabilityHandle } from "@fuguejs/framework";
import { durationOfMs } from "../../../domain/duration.js";
import { redactSecret } from "../../../domain/redacted-secret.js";
import type { RegisteredDag } from "../../../domain/registry.js";
import type { DynamicsReadHandle, MailSendHandle, SitesReadHandle } from "../../../domain/capability-scope.js";
import type {
  AuthorizedRun,
  DelegatedHeader,
  EntraObjectId,
  EntraTenantId,
  RealmSubject,
  RunAuthorityIdentity,
  RunMintingAuthority,
  RunStartWiring,
} from "../../../domain/run-authority-contract.js";
import { createCapturingAuditSink } from "./capturing-sinks.js";
import { identityDeploymentEnv } from "./identity-deployment.js";
import type { CapturedFormPost, IssuedTokens } from "./entra-token-endpoint.js";
import type { CapturingAuditSink } from "./capturing-sinks.js";
import type { IdentityDeployment } from "./identity-deployment.js";
import type { CredentialLedger } from "./credential-sentinel.js";
import {
  AGENT_CLIENT,
  AGENT_ENTRA_ID,
  BLUEPRINT,
  ENTRA_TENANT,
  GRAPH_CATALOG,
  MAIL_SEND,
  NO_LLM_METER,
  SITES_READ,
  TEAM_A,
  USER_OID,
  USER_SUB,
  acceptanceDag,
  delegatedAudienceOf,
  identityDeploymentOf,
  nowSec,
  signEntraUserToken,
  ACCEPTANCE_REALM,
  composeIdentityWiring,
  DELEGATED_SCOPE,
  FRONTEND_CLIENT,
} from "./acceptance-world.js";
import type { EntraIdentityModel as Model, IdentityWiring } from "./acceptance-world.js";
import { unwrap } from "./parse.js";
import { hitlSigners } from "./hitl-fixtures.js";
import type { TokenEndpointScript } from "./identity-transports.js";

// ── Deployment ───────────────────────────────────────────────────────────────

export const OPS_CLIENT = "fugue-agent-ops";
export const IDLE_CLIENT = "fugue-agent-idle";
export const OPS_ENTRA_ID = "d4c3b2a1-6f5e-4b7a-8c9d-1e2f3a4b5c6d";
export const IDLE_ENTRA_ID = "e5d4c3b2-7a6f-4c8b-9d0e-2f3a4b5c6d7e";
export const AGENTS = [AGENT_CLIENT, OPS_CLIENT, IDLE_CLIENT] as const;
export type Agent = (typeof AGENTS)[number];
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

export const DYNAMICS_READ = "dynamics:read";
export type BrokeredCapability = typeof MAIL_SEND | typeof SITES_READ | typeof DYNAMICS_READ;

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

export const DYNAMICS_HOST = "acme.crm4.dynamics.com";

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

export type DagKey = keyof typeof DAGS;

export const DAG_AGENT: Readonly<Record<DagKey, Agent>> = {
  mailApp: AGENT_CLIENT,
  opsApp: OPS_CLIENT,
  idleApp: IDLE_CLIENT,
  mailMixed: AGENT_CLIENT,
  mailDelegated: AGENT_CLIENT,
};

// ── Run identities ───────────────────────────────────────────────────────────

export type TestUser = { readonly sub: string; readonly oid: string };
export const USER: TestUser = { sub: USER_SUB, oid: USER_OID };
export const OTHER_USER: TestUser = { sub: "realm-user-9c4d", oid: "1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e" };

/**
 * The realm identity the auth middleware hands admission for a user. Test
 * constants stand in for the verified realm claims: CT-1 decides that path, so
 * the brand casts below are the only ones in this file.
 */
export const userIdentity = (user: TestUser): RunAuthorityIdentity => ({
  kind: "user",
  sub: user.sub as RealmSubject,
  azp: FRONTEND_CLIENT,
  entra: { oid: user.oid as EntraObjectId, tid: ENTRA_TENANT as EntraTenantId },
});

// ── The world ────────────────────────────────────────────────────────────────

/** How the Entra leg is configured: wired for a model, or dark with no presence key or only the tenant. */
type Leg = { readonly kind: "wired"; readonly model: Model } | { readonly kind: "dark"; readonly presence: "none" | "tenant-only" };

export type World = Omit<IdentityWiring<RunStartWiring>, "config" | "redis"> & {
  readonly audit: CapturingAuditSink;
  /** Every token request each endpoint received, rejected and scripted ones included. */
  readonly calls: { readonly realm: readonly CapturedFormPost[]; readonly entra: readonly CapturedFormPost[] };
  /** Per-test fault and answer scripts, read on every request. */
  readonly respond: { realm?: TokenEndpointScript; entra?: TokenEndpointScript };
  /** Every assertion the realm issued unscripted, in order. */
  readonly realmAssertions: readonly string[];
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

/** The shared acceptance deployment with this world's three agents, their scopes and `leg` as its Entra leg. */
export const deploymentFor = (leg: Leg): IdentityDeployment => ({
  ...identityDeploymentOf({ mappedDags: [] }),
  agentClientMap: Object.fromEntries((Object.keys(DAGS) as DagKey[]).map((k) => [DAGS[k].id, DAG_AGENT[k]])),
  agentClientCredentials: Object.fromEntries(AGENTS.map((a) => [a, { clientId: a, clientSecret: `${a}-realm-secret` }])),
  agentClientScopes: AGENT_SCOPES,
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

/** The host env: the deployment and the Dataverse host, then the testcase's overrides; a dark leg keeps at most its tenant. */
const envFor = (leg: Leg, overrides: Readonly<Record<string, string>>): Record<string, string> => ({
  ...identityDeploymentEnv(deploymentFor(leg)),
  DYNAMICS_ORG_HOST: DYNAMICS_HOST,
  ...overrides,
  ...(leg.kind === "dark" && leg.presence === "tenant-only" ? { ENTRA_TENANT_ID: ENTRA_TENANT } : {}),
});

/** A user's Entra token for `agent`'s delegated audience under `leg`'s model. */
const entraUserTokenFor = async (leg: Leg, ledger: CredentialLedger, user: TestUser, agent: Agent): Promise<string> => {
  if (leg.kind === "dark") throw new Error("a dark Entra leg has no identity model, so no delegated audience to issue a user token for");
  return signEntraUserToken({
    signer: (await hitlSigners()).entra,
    ledger,
    kind: "entra-user-token",
    claims: { oid: user.oid, sub: `entra-pairwise-${user.oid}` },
    delegatedScope: DELEGATED_SCOPE,
    audience: delegatedAudienceOf(leg.model, ENTRA_IDENTITY_OF[agent], BLUEPRINT_OF[agent]),
  });
};

/** A realm assertion for `agent` with an audience and scope of the testcase's choosing, for a scripted realm answer. */
const signRealmAssertion = async (
  ledger: CredentialLedger,
  agent: Agent,
  claims: { readonly aud: readonly string[]; readonly scope: string },
): Promise<string> => {
  const token = await (await hitlSigners()).realm.sign({
    iss: ACCEPTANCE_REALM.issuer,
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
};

export const createWorld = async (leg: Leg, envOverrides: Readonly<Record<string, string>> = {}): Promise<World> => {
  // Loaded per world, so a failure to load the wiring fails the testcase building it, never collection.
  const { composeRunAuthorityWiring } = await import("../../../adapters/run-authority-wiring.js");
  const { parseCapabilityCatalog } = await import("../../../domain/capability-catalog.js");
  const audit = createCapturingAuditSink();
  const respond: World["respond"] = {};
  const { wiring, ledger, fakes, storage, logger, tracer } = composeIdentityWiring({
    compose: composeRunAuthorityWiring,
    env: envFor(leg, envOverrides),
    catalog: unwrap(parseCapabilityCatalog(TEST_CATALOG), "test catalog"),
    signers: await hitlSigners(),
    audit: audit.sink,
    script: { realmToken: (request) => respond.realm?.(request), entraToken: (request) => respond.entra?.(request) },
  });
  const userTokens: string[] = [];
  return {
    wiring,
    ledger,
    fakes,
    storage,
    logger,
    tracer,
    audit,
    calls: { realm: fakes.requests.realmToken, entra: fakes.requests.entraToken },
    respond,
    realmAssertions: fakes.realmAssertions,
    userTokens,
    issued: fakes.issued,
    errors: [],
    handles: [],
    origins: [],
    nextRun: 0,
    entraUserToken: async (user, agent) => {
      const token = await entraUserTokenFor(leg, ledger, user, agent);
      userTokens.push(token);
      return token;
    },
    signedRealmAssertion: (agent, claims) => signRealmAssertion(ledger, agent, claims),
  };
};

export const wiredWorld = (model: Model, envOverrides: Readonly<Record<string, string>> = {}): Promise<World> =>
  createWorld({ kind: "wired", model }, envOverrides);

// ── Runs and mints ───────────────────────────────────────────────────────────

type MintResult = Result<ScopedCapabilityHandle, FrameworkError>;

export type OpenRun = {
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
export const inRun = async <T>(w: World, spec: RunSpec, body: (run: OpenRun) => Promise<T>): Promise<T> => {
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

export const expectHandle = (minted: MintResult): ScopedCapabilityHandle => {
  if (!minted.ok) throw new Error(`expected a handle, got ${formatFrameworkError(minted.error)}`);
  return minted.value;
};

export const expectFailure = (minted: MintResult): FrameworkError => {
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

export const clientOf = <C extends BrokeredCapability>(handle: ScopedCapabilityHandle, capability: C): HandleClients[C] =>
  CLIENT_READERS[capability](handle);

const isBrokeredCapability = (key: string): key is BrokeredCapability => Object.hasOwn(CLIENT_READERS, key);

/** A handle key read as the brokered capability it names; any other key fails the testcase. */
export const brokeredCapabilityOf = (key: string): BrokeredCapability => {
  if (!isBrokeredCapability(key)) throw new Error(`the handle carries ${key}, which no DAG here declares`);
  return key;
};

/** Invoke the capability's one operation, so its credential reaches the Graph transport. */
export const invoke = async (handle: ScopedCapabilityHandle, capability: BrokeredCapability): Promise<unknown> => {
  if (capability === MAIL_SEND) return clientOf(handle, MAIL_SEND).sendMail(MESSAGE);
  if (capability === SITES_READ) return clientOf(handle, SITES_READ).readSite("site-1");
  return clientOf(handle, DYNAMICS_READ).read({ entity: "accounts" });
};

/** The bearer a handle presents downstream, and what the fake Entra endpoint issued it for. */
export const presentedCredential = async (w: World, handle: ScopedCapabilityHandle, capability: BrokeredCapability) => {
  const before = w.fakes.requests.graph.length;
  await invoke(handle, capability);
  const request = w.fakes.requests.graph[before];
  if (request === undefined) throw new Error(`${capability} made no downstream request`);
  const issued = w.issued.get(request.bearer);
  if (issued === undefined) throw new Error(`${capability} presented a bearer the Entra fake never issued`);
  return { ...issued, url: request.url };
};

type Egress = { readonly realm: number; readonly entra: number; readonly graph: number };

export const egressOf = (w: World): Egress => ({
  realm: w.calls.realm.length,
  entra: w.calls.entra.length,
  graph: w.fakes.requests.graph.length,
});

export const egressSince = (w: World, before: Egress): Egress => {
  const now = egressOf(w);
  return { realm: now.realm - before.realm, entra: now.entra - before.entra, graph: now.graph - before.graph };
};

export const NO_EGRESS: Egress = { realm: 0, entra: 0, graph: 0 };

/**
 * Script Entra to refuse every refresh redeem with invalid_grant AADSTS`code`.
 * With a `description`, the error_description is that text followed by the
 * presented refresh token, so the scans see a credential echoed in a refusal.
 * Every other request takes the default answer.
 */
export const refuseRefresh = (w: World, refusal: { readonly code: number; readonly description?: string }): void => {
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

export const authorityCause = (error: FrameworkError): unknown =>
  error.kind === "authority-unavailable" ? error.cause : { notAuthorityUnavailable: error.kind };

/**
 * composeRunAuthorityWiring (adapters/run-authority-wiring.ts): the ONLY
 * production composition of the identity subsystem.
 *
 * Every row composes the wiring from host env through the production config
 * parser and a catalog through the production catalog parser, over recording
 * transports and an in-memory Redis: the only fakes are the network and
 * storage edges. Adapters are observed by what they send, never by type: the
 * Entra adapter of each model by its request bodies, the custody store by the
 * keys it writes into the injected Redis, the establishment by its egress.
 * No mocks; a mint goes through a withEstablishedAuthority bracket of the
 * wiring's own lifecycle, its Invocation derived by invocationFor.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey, type JWK } from "jose";
import {
  dagId as makeDagId,
  err,
  invocationFor,
  noopTracer,
  nodeId as makeNodeId,
  ok,
  runId as makeRunId,
} from "@fuguejs/framework";
import type { FrameworkError, Result, RunId, ScopedCapabilityHandle } from "@fuguejs/framework";
import { canonicalTeam, type AgentClientId } from "../../domain/auth.js";
import { brokeringOf, planAuthorityLegs, unwiredLegsWarning } from "../../domain/authority-legs.js";
import { parseCapabilityCatalog, uncataloguedAssignmentsOf } from "../../domain/capability-catalog.js";
import { parseHostConfig } from "../../domain/config.js";
import { openDelegationWindow } from "../../domain/delegated-custody.js";
import { durationOfMs, durationOfSeconds, epochMsOf } from "../../domain/duration.js";
import { jwksUriFor } from "../../domain/entra-user-token.js";
import { redactSecret } from "../../domain/redacted-secret.js";
import type { RegisteredDag } from "../../domain/registry.js";
import { boundAuthorityOf } from "../../domain/bound-authority.js";
import { requirementsOf } from "../../domain/run-authority.js";
import type {
  AdmittedRun,
  BoundAuthority,
  CapabilityCatalog,
  DelegatedHeader,
  DelegatedScope,
  EntraClientId,
  EntraObjectId,
  EntraTenantId,
  IdentityTransports,
  RealmSubject,
  RunAuthorityIdentity,
  UserDelegatedAuthority,
} from "../../domain/run-authority-contract.js";
import { tenantId } from "../../domain/tenant-id.js";
import type { LogPort } from "../../ports.js";
import { composeRunAuthorityWiring, identityResolverOf, type RunAuthorityWiring } from "../run-authority-wiring.js";
import { collectLogs, type CapturedLog } from "./fixtures/log-capture.js";
import { createMemoryRedis, type MemoryRedis } from "./fixtures/memory-redis.js";

// ── The deployment ───────────────────────────────────────────────────────────

const ISSUER = "https://realm.unit.test/realms/fugue";
const REALM_TOKEN_URL = "https://realm.unit.test/realms/fugue/protocol/openid-connect/token";
const TENANT = "3f6c1a52-8d4e-4b7a-9c21-5e0d7f8a9b10";
const ENTRA_TOKEN_URL = `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`;
/** Each agent's own Agent ID blueprint (ENTRA_AGENT_BLUEPRINTS). */
const BLUEPRINT = "b1e2c3d4-5f60-4718-a9b0-c1d2e3f4a5b6";
const IDLE_BLUEPRINT = "b9e8c7d6-5a4b-4c3d-8e2f-1a0b9c8d7e6f";
const AGENT = "fugue-agent-mail";
const AGENT_APP = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const IDLE = "fugue-agent-idle";
const IDLE_APP = "e5d4c3b2-7a6f-4c8b-9d0e-2f3a4b5c6d7e";
const CLIENT_APP = "c0ffee00-1234-4abc-8def-0123456789ab";
const AGENT_SECRET = "agent-realm-secret";
const USER_SUB = "realm-user-7f3a";
const USER_OID = "0a1b2c3d-4e5f-4a6b-9c7d-8e9f0a1b2c3d";
const TEAM_A = canonicalTeam("team-a");
const ROUTED_TENANT = (() => {
  const parsed = tenantId("acme");
  if (!parsed.ok) throw new Error("tenant id fixture");
  return parsed.value;
})();
const KID = "entra-key-1";
const EXCHANGE_AUDIENCE = "api://AzureADTokenExchange";
const GRAPH_DEFAULT = "https://graph.microsoft.com/.default";

const MAIL_SEND = "msgraph:mail.send";
const SITES_READ = "msgraph:sites.read";
const DYNAMICS_READ = "dynamics:read";
const DYNAMICS_HOST = "acme.crm4.dynamics.com";

const unwrap = <T, E>(r: Result<T, E>, what: string): T => {
  if (!r.ok) throw new Error(`${what}: ${JSON.stringify(r.error)}`);
  return r.value;
};

/** The error of a refused Result, for comparison against a literal. */
const errorOf = <T, E>(r: Result<T, E>): unknown => (r.ok ? undefined : r.error);

const CATALOG: CapabilityCatalog = unwrap(
  parseCapabilityCatalog({
    [MAIL_SEND]: { authority: "app", resource: "graph" },
    [SITES_READ]: { authority: "delegated", resource: "graph", permissions: ["Sites.Read.All"] },
    [DYNAMICS_READ]: { authority: "delegated", resource: "dynamics", permissions: ["user_impersonation"] },
  }),
  "test catalog",
);

/** A registered single-node DAG of team A whose one fetch node requires `capability`: all admission reads. */
const singleNodeDag = (id: string, node: string, capability: string): RegisteredDag => {
  const dag = { id: makeDagId(id), nodes: [{ id: node, kind: "fetch", requires: [capability] }], edges: [] };
  return { id: dag.id, team: TEAM_A, dag } as unknown as RegisteredDag;
};

const DAGS = {
  app: singleNodeDag("wiring-app-dag", "send", MAIL_SEND),
  idle: singleNodeDag("wiring-idle-dag", "send", MAIL_SEND),
  delegated: singleNodeDag("wiring-delegated-dag", "read", SITES_READ),
  dynamics: singleNodeDag("wiring-dynamics-dag", "query", DYNAMICS_READ),
} as const;
type DagKey = keyof typeof DAGS;
const DAG_AGENT: Readonly<Record<DagKey, string>> = { app: AGENT, idle: IDLE, delegated: AGENT, dynamics: AGENT };

const TEAM: RunAuthorityIdentity = { kind: "team", team: TEAM_A, label: "team-a-ci" };
const USER: RunAuthorityIdentity = {
  kind: "user",
  sub: USER_SUB as RealmSubject,
  azp: "leaddesk-frontend",
  entra: { oid: USER_OID as EntraObjectId, tid: TENANT as EntraTenantId },
};

type Model = "agent-id" | "app-registration";
type Env = Readonly<Record<string, string>>;

const CUSTODY_KEYS = JSON.stringify({ active: "k1", keys: { k1: Buffer.from(new Uint8Array(32).fill(5)).toString("base64") } });
const DELEGATION_KEYS = { DELEGATED_CUSTODY_KEYS: CUSTODY_KEYS, DELEGATED_CLIENT_APPS: CLIENT_APP, DELEGATED_SCOPE: "access_agent" } as const;
type DelegationKey = keyof typeof DELEGATION_KEYS;

/** A brokered, delegating deployment of `model`: the realm, both agents, their Entra identities and the delegation leg. */
const envOf = (model: Model, overrides: Env = {}): Env => ({
  DAGS_REPO_URL: "https://example.com/dags.git",
  REDIS_URL: "redis://localhost:6379",
  ADMIN_TOKEN: "0123456789abcdef-admin-token",
  ANTHROPIC_API_KEY: "sk-ant-test",
  REALM_JWT_ISSUER: ISSUER,
  KEYCLOAK_TOKEN_URL: REALM_TOKEN_URL,
  KEYCLOAK_AGENT_CLIENT_CREDENTIALS: JSON.stringify({
    [AGENT]: { clientId: AGENT, clientSecret: AGENT_SECRET },
    [IDLE]: { clientId: IDLE, clientSecret: "idle-realm-secret" },
  }),
  AGENT_CLIENT_MAP: JSON.stringify(Object.fromEntries((Object.keys(DAGS) as DagKey[]).map((k) => [DAGS[k].id, DAG_AGENT[k]]))),
  AGENT_CLIENT_SCOPES: JSON.stringify({ [AGENT]: [MAIL_SEND, SITES_READ], [IDLE]: [] }),
  ENTRA_TENANT_ID: TENANT,
  ENTRA_IDENTITY_MODEL: model,
  ...(model === "agent-id" ? { ENTRA_AGENT_BLUEPRINTS: JSON.stringify({ [AGENT]: BLUEPRINT, [IDLE]: IDLE_BLUEPRINT }) } : {}),
  ENTRA_AGENT_IDENTITIES: JSON.stringify({ [AGENT]: AGENT_APP, [IDLE]: IDLE_APP }),
  ...DELEGATION_KEYS,
  ...overrides,
});

/** `env` without `keys`: an unset key is an absent one. */
const without = (env: Env, keys: readonly string[]): Env => Object.fromEntries(Object.entries(env).filter(([k]) => !keys.includes(k)));

// ── The network edges: recording token endpoints, keys and Graph ─────────────

type Form = Readonly<Record<string, string>>;
type Recorded = {
  readonly realm: { readonly url: string; readonly form: Form }[];
  readonly entra: { readonly url: string; readonly form: Form }[];
  readonly jwks: string[];
  readonly graph: { readonly url: string; readonly bearer: string }[];
};

const b64url = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

/** The realm's assertion: its audience and scope carry exactly what was asked for (AD-4); the mint inspects, never verifies, it. */
const realmAssertionFor = (form: Form, serial: number): string =>
  [
    b64url({ alg: "RS256", typ: "JWT" }),
    b64url({
      iss: ISSUER,
      sub: `service-account-${form.client_id ?? ""}`,
      aud: (form.scope ?? "").split(" ").includes("entra-exchange") ? [EXCHANGE_AUDIENCE] : ["account"],
      scope: form.scope ?? "",
      jti: `realm-assertion-${serial}`,
    }),
    "c2lnbmF0dXJl",
  ].join(".");

/** Entra's answer by grant: T1 for the blueprint exchange, an app token, an on-behalf-of pair or a redeemed pair, each distinct. */
const entraAnswerFor = (form: Form, serial: number): Record<string, unknown> => {
  const issued = (kind: string): string => `${kind}:${form.client_id ?? ""}:${serial}`;
  if (form.grant_type === "client_credentials") {
    return { access_token: issued(form.fmi_path === undefined ? "app-token" : "t1"), expires_in: 3600 };
  }
  if (form.requested_token_use === "on_behalf_of") return { access_token: issued("obo"), refresh_token: issued("refresh"), expires_in: 3600 };
  return { access_token: issued("redeemed"), refresh_token: issued("redeem-refresh"), expires_in: 3600 };
};

const formOf = (body: string): Form => Object.fromEntries(new URLSearchParams(body));

const recordingTransports = (signer: Signer): { readonly transports: IdentityTransports; readonly recorded: Recorded } => {
  const recorded: Recorded = { realm: [], entra: [], jwks: [], graph: [] };
  let serial = 0;
  return {
    recorded,
    transports: {
      realmToken: {
        post: async (url, body) => {
          const form = formOf(body);
          recorded.realm.push({ url, form });
          return { status: 200, json: { access_token: realmAssertionFor(form, ++serial), token_type: "Bearer", expires_in: 300 } };
        },
      },
      entraToken: {
        post: async (url, body) => {
          const form = formOf(body);
          recorded.entra.push({ url, form });
          return { status: 200, json: { token_type: "Bearer", ...entraAnswerFor(form, ++serial) } };
        },
      },
      entraJwks: async (url) => {
        recorded.jwks.push(url);
        return url === jwksUriFor(TENANT as EntraTenantId) ? { status: 200, json: { keys: [signer.jwk] } } : { status: 404, json: {} };
      },
      graph: {
        request: async (req) => {
          recorded.graph.push({ url: req.url, bearer: req.bearer });
          return { status: 200, json: {} };
        },
      },
    },
  };
};

// ── Signing keys for user tokens ─────────────────────────────────────────────

type Signer = { readonly jwk: JWK; readonly key: CryptoKey };
let signer: Signer;
beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  signer = { jwk: { ...(await exportJWK(publicKey)), kid: KID, alg: "RS256", use: "sig" }, key: privateKey };
});

const nowSec = (): number => Math.floor(Date.now() / 1000);

const userTokenFor = (audience: string): Promise<string> =>
  new SignJWT({
    iss: `https://login.microsoftonline.com/${TENANT}/v2.0`,
    tid: TENANT,
    aud: audience,
    azp: CLIENT_APP,
    oid: USER_OID,
    scp: "access_agent",
    ver: "2.0",
    nbf: nowSec() - 30,
    exp: nowSec() + 3600,
  })
    .setProtectedHeader({ alg: "RS256", typ: "JWT", kid: KID })
    .sign(signer.key);

const AUDIENCE_OF: Readonly<Record<Model, string>> = { "agent-id": BLUEPRINT, "app-registration": AGENT_APP };

// ── The world: one composed wiring over the edges ────────────────────────────

type World = {
  readonly composed: Result<RunAuthorityWiring, unknown>;
  readonly recorded: Recorded;
  readonly redis: MemoryRedis;
  readonly logs: readonly CapturedLog[];
  readonly audit: unknown[];
};

const worldOf = (env: Env): World => {
  const config = unwrap(parseHostConfig({ ...env }), "host config");
  const { transports, recorded } = recordingTransports(signer);
  const redis = createMemoryRedis();
  const { logger, logs } = collectLogs();
  const audit: unknown[] = [];
  // The audit channel keeps each record's data, whatever its level.
  const record = (_msg: string, data?: Record<string, unknown>): void => void audit.push(data);
  const auditChannel: LogPort = { info: record, warn: record, error: record };
  const composed = composeRunAuthorityWiring({
    config,
    catalog: CATALOG,
    redis: redis.port,
    routedTenant: ROUTED_TENANT,
    transports,
    logger,
    tracer: noopTracer,
    audit: auditChannel,
    now: () => epochMsOf(Date.now()),
  });
  return { composed, recorded, redis, logs, audit };
};

const wiringOf = (w: World): RunAuthorityWiring => unwrap(w.composed, "composeRunAuthorityWiring");

const NO_LLM_METER = (): never => {
  throw new Error("no LLM capability is minted through the wiring");
};

let runs = 0;
const nextRunId = (): RunId => makeRunId(`wiring-run-${++runs}`);

const headerFor = async (audience: string | undefined): Promise<DelegatedHeader> =>
  audience === undefined ? { kind: "absent" } : { kind: "present", token: redactSecret(await userTokenFor(audience)) };

const admit = async (w: World, dag: DagKey, identity: RunAuthorityIdentity, audience?: string): Promise<AdmittedRun> =>
  unwrap(await wiringOf(w).admitRunAuthority(identity, DAGS[dag], await headerFor(audience), nextRunId()), "admission");

type MintResult = Result<ScopedCapabilityHandle, FrameworkError>;

/** Mint `requires` for `node` inside one withEstablishedAuthority bracket of the wiring's lifecycle; `during` sees the open run. */
const mintInBracket = async (
  w: World,
  admitted: AdmittedRun,
  node: string,
  requires: readonly (typeof MAIL_SEND | typeof SITES_READ | typeof DYNAMICS_READ)[],
  during: (runId: RunId) => Promise<void> = async () => undefined,
): Promise<MintResult> =>
  unwrap(
    await wiringOf(w).lifecycle.withEstablishedAuthority(admitted, durationOfMs(60_000), async (authorized) => {
      if (authorized.kind !== "brokered") throw new Error(`expected a brokered run, got ${authorized.kind}`);
      const invocation = invocationFor(
        { ...authorized.minting, meterLlm: NO_LLM_METER },
        { runId: admitted.runId, dagId: admitted.dagId, nodeId: makeNodeId(node) },
      );
      const value = await authorized.minting.broker.mintFor(invocation, requires);
      await during(admitted.runId);
      return { ending: { outcome: "completed" }, value };
    }),
    "establishment",
  );

/** Invoke mail.send on a handle so its credential reaches the Graph transport; the bearer it presented. */
const sendMailBearer = async (w: World, handle: ScopedCapabilityHandle): Promise<string | undefined> => {
  const entry = (handle as Readonly<Record<string, { readonly client: { readonly sendMail: (m: unknown) => Promise<unknown> } }>>)[MAIL_SEND];
  await entry?.client.sendMail({ from: "a@acme.test", to: "b@acme.test", subject: "s", body: "b" });
  return w.recorded.graph.at(-1)?.bearer;
};

const custodyKeyOf = (runId: RunId): string => `fugue:${ROUTED_TENANT}:authority:custody:${runId}`;

const egress = (w: World) => ({ realm: w.recorded.realm.length, entra: w.recorded.entra.length, graph: w.recorded.graph.length });

// ── Adapters per EntraDirectory variant ──────────────────────────────────────

describe("composeRunAuthorityWiring: the mint path's adapters, selected from one mintLegsOf decision", () => {
  test("AS-011: under agent-id the realm mint asks for both grants and the Agent ID authority exchanges through the agent's own blueprint, then the agent identity", async () => {
    const w = worldOf(envOf("agent-id"));
    const minted = await mintInBracket(w, await admit(w, "app", TEAM), "send", [MAIL_SEND]);
    const handle = unwrap(minted, "mint");
    expect(w.recorded.realm).toHaveLength(1);
    expect(w.recorded.realm[0]).toEqual({
      url: REALM_TOKEN_URL,
      form: { grant_type: "client_credentials", client_id: AGENT, client_secret: AGENT_SECRET, scope: `entra-exchange ${MAIL_SEND}` },
    });
    const [blueprint, identity, ...rest] = w.recorded.entra;
    expect(rest).toEqual([]);
    expect(blueprint?.url).toBe(ENTRA_TOKEN_URL);
    expect(blueprint?.form).toMatchObject({ grant_type: "client_credentials", client_id: BLUEPRINT, fmi_path: AGENT_APP });
    expect(identity?.form).toMatchObject({ grant_type: "client_credentials", client_id: AGENT_APP, scope: GRAPH_DEFAULT });
    expect(identity?.form.client_assertion).toStartWith("t1:");
    for (const { form } of w.recorded.entra) expect(form.client_secret).toBeUndefined();
    expect(await sendMailBearer(w, handle)).toStartWith(`app-token:${AGENT_APP}:`);
  });

  test("NFR-011: under agent-id each agent's identity ref carries its own blueprint, so one agent's exchange never names another's", async () => {
    const { entra } = wiringOf(worldOf(envOf("agent-id"))).legs;
    if (entra.kind !== "wired") throw new Error("expected a wired Entra leg");
    const identityOf = identityResolverOf(entra.directory);
    expect<unknown>(identityOf(AGENT as AgentClientId)).toEqual({
      ok: true,
      value: { model: "agent-id", tenant: TENANT, blueprint: BLUEPRINT, identity: AGENT_APP },
    });
    expect<unknown>(identityOf(IDLE as AgentClientId)).toEqual({
      ok: true,
      value: { model: "agent-id", tenant: TENANT, blueprint: IDLE_BLUEPRINT, identity: IDLE_APP },
    });
    expect<unknown>(identityOf("fugue-agent-gone" as AgentClientId)).toEqual({
      ok: false,
      error: { kind: "unconfigured", why: "absent", keys: ["ENTRA_AGENT_IDENTITIES"] },
    });
  });

  test("AS-012: under app-registration the agent's own app is asked once, with its realm assertion, from the same catalog and DAG", async () => {
    const w = worldOf(envOf("app-registration"));
    const handle = unwrap(await mintInBracket(w, await admit(w, "app", TEAM), "send", [MAIL_SEND]), "mint");
    expect(w.recorded.entra).toHaveLength(1);
    const [only] = w.recorded.entra;
    expect(only?.url).toBe(ENTRA_TOKEN_URL);
    expect(only?.form).toMatchObject({ grant_type: "client_credentials", client_id: AGENT_APP, scope: GRAPH_DEFAULT });
    expect(only?.form.fmi_path).toBeUndefined();
    expect(only?.form.client_assertion?.split(".")).toHaveLength(3);
    expect(await sendMailBearer(w, handle)).toStartWith(`app-token:${AGENT_APP}:`);
  });

  test("AS-002: the scope gate reads the agent's own AGENT_CLIENT_SCOPES entry: an unassigned scope is policy-refusal before any egress", async () => {
    for (const model of ["agent-id", "app-registration"] as const) {
      const w = worldOf(envOf(model));
      expect(errorOf(await mintInBracket(w, await admit(w, "idle", TEAM), "send", [MAIL_SEND]))).toEqual({
        kind: "policy-refusal",
        scope: MAIL_SEND,
        agentClientId: IDLE,
      });
      expect(egress(w)).toEqual({ realm: 0, entra: 0, graph: 0 });
      expect(w.audit).toContainEqual(expect.objectContaining({ agentClientId: IDLE, scope: MAIL_SEND, result: "refusal" }));
    }
  });

  test("FR-015, NFR-010: with either mint leg dark every app acquisition fails authority-unconfigured naming every missing key, with zero realm and Entra requests", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({ credentials: fc.boolean(), tenant: fc.boolean(), identities: fc.boolean(), model: fc.constantFrom<Model>("agent-id", "app-registration") }),
        async ({ credentials, tenant, identities, model }) => {
          fc.pre(!(credentials && tenant && identities));
          const env = {
            ...without(envOf(model), [...(tenant ? [] : ["ENTRA_TENANT_ID"]), ...(identities ? [] : ["ENTRA_AGENT_IDENTITIES"])]),
            ...(credentials ? {} : { KEYCLOAK_AGENT_CLIENT_CREDENTIALS: "{}" }),
          };
          const missing = [
            ...(credentials ? [] : ["KEYCLOAK_AGENT_CLIENT_CREDENTIALS"]),
            ...(tenant && identities ? [] : [...(tenant ? [] : ["ENTRA_TENANT_ID"]), ...(identities ? [] : ["ENTRA_AGENT_IDENTITIES"])]),
          ];
          const w = worldOf(env);
          expect(errorOf(await mintInBracket(w, await admit(w, "app", TEAM), "send", [MAIL_SEND]))).toEqual({
            kind: "authority-unavailable",
            scope: MAIL_SEND,
            agentClientId: AGENT,
            cause: { kind: "authority-unconfigured", missing },
          });
          // The boot warning for these legs names that very answer, never a stale one.
          const warning = unwiredLegsWarning(wiringOf(w).legs);
          expect(warning).toContain("assigned scopes surface authority-unavailable{authority-unconfigured}");
          expect(warning).not.toContain("infra-unreachable");
          expect(egress(w)).toEqual({ realm: 0, entra: 0, graph: 0 });
        },
      ),
      { numRuns: 60 },
    );
  });

  test("a deployment whose Keycloak leg is unwired keeps its Entra leg wired for planning, but mints nothing: zero realm and Entra egress", async () => {
    const w = worldOf(envOf("agent-id", { KEYCLOAK_AGENT_CLIENT_CREDENTIALS: "{}" }));
    expect(wiringOf(w).legs.entra.kind).toBe("wired");
    expect(wiringOf(w).legs.keycloak.kind).toBe("unwired");
    const minted = await mintInBracket(w, await admit(w, "app", TEAM), "send", [MAIL_SEND]);
    expect(minted.ok).toBe(false);
    expect(egress(w)).toEqual({ realm: 0, entra: 0, graph: 0 });
  });
});

// ── Custody: always the Redis store over the injected port ───────────────────

describe("composeRunAuthorityWiring: delegated custody", () => {
  test("D2: a user-delegated run's custody is written to, redeemed from and released in the injected Redis, ciphertext only", async () => {
    for (const model of ["agent-id", "app-registration"] as const) {
      const w = worldOf(envOf(model));
      const admitted = await admit(w, "delegated", USER, AUDIENCE_OF[model]);
      let atRest: string | undefined;
      const minted = await mintInBracket(w, admitted, "read", [SITES_READ], async (runId) => {
        expect(w.redis.keys()).toEqual([custodyKeyOf(runId)]);
        atRest = w.redis.value(custodyKeyOf(runId));
      });
      expect(minted.ok).toBe(true);
      const refresh = w.recorded.entra.find((r) => r.form.requested_token_use === "on_behalf_of");
      expect(refresh?.form.client_id).toBe(AGENT_APP);
      const issuedRefresh = `refresh:${AGENT_APP}:`;
      const redeem = w.recorded.entra.find((r) => r.form.grant_type === "refresh_token");
      expect(redeem?.form.refresh_token).toStartWith(issuedRefresh);
      expect(atRest).toBeDefined();
      expect(atRest).not.toContain(issuedRefresh);
      expect(JSON.parse(atRest ?? "null")).toMatchObject({ kind: "held", sealed: { kid: "k1" } });
      // Released at the bracket's end.
      expect(w.redis.keys()).toEqual([]);
    }
  });

  test("FR-042: DYNAMICS_ORG_HOST reaches the establishment and the mint: a delegated dynamics:read run exchanges and redeems for the org host; unset, establishment refuses with zero egress", async () => {
    const scopes = JSON.stringify({ [AGENT]: [MAIL_SEND, SITES_READ, DYNAMICS_READ], [IDLE]: [] });
    // The org host's audience, for exactly the capability's permission (ADR-0106).
    const orgScope = `https://${DYNAMICS_HOST}/user_impersonation`;

    const hosted = worldOf(envOf("agent-id", { AGENT_CLIENT_SCOPES: scopes, DYNAMICS_ORG_HOST: DYNAMICS_HOST }));
    const minted = await mintInBracket(hosted, await admit(hosted, "dynamics", USER, BLUEPRINT), "query", [DYNAMICS_READ]);
    expect(minted.ok).toBe(true);
    const onBehalfOf = hosted.recorded.entra.find((r) => r.form.requested_token_use === "on_behalf_of");
    const redeem = hosted.recorded.entra.find((r) => r.form.grant_type === "refresh_token");
    expect(onBehalfOf?.form.scope?.split(" ")).toEqual([orgScope, "offline_access"]);
    expect(redeem?.form.scope).toBe(orgScope);

    const unhosted = worldOf(envOf("agent-id", { AGENT_CLIENT_SCOPES: scopes }));
    const admitted = await admit(unhosted, "dynamics", USER, BLUEPRINT);
    const established = await wiringOf(unhosted).lifecycle.withEstablishedAuthority(admitted, durationOfMs(60_000), async () => ({
      ending: { outcome: "completed" },
      value: undefined,
    }));
    expect(errorOf(established)).toEqual({ kind: "delegation-not-established", reason: "grant-missing" });
    expect(egress(unhosted)).toEqual({ realm: 0, entra: 0, graph: 0 });
    expect(unhosted.redis.writes()).toBe(0);
  });

  test("FR-008: a non-delegating leg refuses every delegated run delegation-unconfigured naming each unset key, and its establishment is unwired: zero egress, zero custody writes", async () => {
    const delegating = worldOf(envOf("agent-id"));
    await fc.assert(
      fc.asyncProperty(
        fc.subarray<DelegationKey>(["DELEGATED_CUSTODY_KEYS", "DELEGATED_CLIENT_APPS", "DELEGATED_SCOPE"], { minLength: 1 }),
        async (unset) => {
          const dark = worldOf(without(envOf("agent-id"), unset));
          expect(errorOf(await wiringOf(dark).admitRunAuthority(USER, DAGS.delegated, await headerFor(BLUEPRINT), nextRunId()))).toEqual({
            kind: "delegation-unconfigured",
            missing: unset,
          });
          // A run admitted where delegation was wired meets this host's unwired establishment.
          const admitted = await admit(delegating, "delegated", USER, BLUEPRINT);
          let ran = false;
          const established = await wiringOf(dark).lifecycle.withEstablishedAuthority(admitted, durationOfMs(60_000), async () => {
            ran = true;
            return { ending: { outcome: "completed" }, value: undefined };
          });
          expect(established).toEqual(err({ kind: "delegation-not-established", reason: "unconfigured" }));
          expect(ran).toBe(false);
          expect(egress(dark)).toEqual({ realm: 0, entra: 0, graph: 0 });
          expect(dark.redis.writes()).toBe(0);
          expect(delegating.recorded.realm).toHaveLength(0);
        },
      ),
      { numRuns: 7 },
    );
  });
});

// ── Configuration faults ─────────────────────────────────────────────────────

describe("composeRunAuthorityWiring: a refused identity topology is returned, never thrown", () => {
  test("AS-033, AS-013: a configured leg without ENTRA_IDENTITY_MODEL, an unmapped agent client, or the removed ENTRA_CLIENT_ID → Err naming the offenders", () => {
    const rows: readonly { readonly env: Env; readonly faults: readonly unknown[] }[] = [
      { env: without(envOf("agent-id"), ["ENTRA_IDENTITY_MODEL"]), faults: [{ kind: "identity-model-missing" }] },
      {
        env: envOf("app-registration", {
          AGENT_CLIENT_MAP: JSON.stringify({ [DAGS.app.id]: AGENT, [DAGS.idle.id]: IDLE, "ops-dag": "fugue-agent-ops" }),
        }),
        faults: [{ kind: "agent-identity-missing", agentClientIds: ["fugue-agent-ops"] }],
      },
      { env: envOf("agent-id", { ENTRA_CLIENT_ID: "fugue-agents" }), faults: [expect.objectContaining({ kind: "removed-key", key: "ENTRA_CLIENT_ID" })] },
    ];
    for (const row of rows) {
      let w: World | undefined;
      expect(() => {
        w = worldOf(row.env);
      }).not.toThrow();
      expect(w?.composed).toEqual({ ok: false, error: row.faults });
      expect(w === undefined ? undefined : egress(w)).toEqual({ realm: 0, entra: 0, graph: 0 });
    }
  });

  test("the wiring exposes run start, the lifecycle, the audience view and the re-authorization verifier, never the capability authority", () => {
    expect(Object.keys(wiringOf(worldOf(envOf("agent-id")))).sort()).toEqual(
      ["admitRunAuthority", "brokering", "delegatedAudience", "legs", "lifecycle", "verifyReauthorization"].sort(),
    );
  });
});

// ── IN-21: one BrokeringNow for the planner, the lifecycle and the wiring ────

describe("composeRunAuthorityWiring: IN-21, the boot BrokeringNow", () => {
  type Combination = { readonly issuer: boolean; readonly keycloak: boolean; readonly entra: boolean };
  const COMBINATIONS: readonly Combination[] = [false, true].flatMap((issuer) =>
    [false, true].flatMap((keycloak) => [false, true].map((entra) => ({ issuer, keycloak, entra }))),
  );
  const envFor = ({ issuer, keycloak, entra }: Combination): Env => ({
    ...without(envOf("agent-id"), [...(issuer ? [] : ["REALM_JWT_ISSUER"]), ...(entra ? [] : ["ENTRA_AGENT_IDENTITIES"])]),
    ...(keycloak ? {} : { KEYCLOAK_AGENT_CLIENT_CREDENTIALS: "{}" }),
  });

  test("for every issuer × Keycloak leg × Entra leg, the planner and the lifecycle read the one BrokeringNow brokeringOf built from the wiring's legs", async () => {
    for (const combination of COMBINATIONS) {
      const w = worldOf(envFor(combination));
      const wiring = wiringOf(w);
      expect(wiring.legs.keycloak.kind).toBe(combination.keycloak ? "wired" : "unwired");
      expect(wiring.legs.entra.kind).toBe(combination.entra ? "wired" : "dark");
      expect(wiring.brokering).toEqual(brokeringOf(combination.issuer ? ISSUER : undefined, wiring.legs, CATALOG));
      expect(wiring.brokering.kind).toBe(combination.issuer ? "brokered" : "unbrokered");

      // The planner: an unbrokered plan exactly when the wiring is unbrokered.
      const admitted = await admit(w, "app", TEAM);
      expect(admitted.plan.kind).toBe(combination.issuer ? "agent" : "unbrokered");
      if (admitted.plan.kind === "user-delegated-pending") throw new Error("a team run is never pending");
      const bound = boundAuthorityOf({ runId: admitted.runId, authority: admitted.plan });
      const requirements = requirementsOf(DAGS.app.dag);

      // The lifecycle's drift check: the admitted access matches its BrokeringNow, so the slice runs.
      const slice = await wiring.lifecycle.withRecordedAuthority(bound, requirements, async (run) => run.kind);
      expect(slice).toEqual(ok(combination.issuer ? "brokered" : "unbrokered"));

      // The check has teeth: the same access under the opposite issuer state is drift.
      const flipped = wiringOf(worldOf(envFor({ ...combination, issuer: !combination.issuer })));
      const drift = await flipped.lifecycle.withRecordedAuthority(bound, requirements, async () => "ran");
      expect(drift.ok).toBe(false);
      expect(egress(w)).toEqual({ realm: 0, entra: 0, graph: 0 });
    }
  });
});

// ── INV-5 sibling: delegatedAudience, and the re-authorization verifier ──────

describe("composeRunAuthorityWiring: delegatedAudience (INV-5) and verifyReauthorization", () => {
  /** The owner's named audience, with the deployment's tenant and delegated scope (DELEGATION_KEYS). */
  const audienceAnswer = (audience: string) =>
    ({ kind: "audience", audience: audience as EntraClientId, tenant: TENANT as EntraTenantId, scope: "access_agent" as DelegatedScope }) as const;

  test("INV-5: the audience is the owner's answer for the wired directory: the agent's own blueprint, its own app, agent-unmapped, or delegation-unconfigured", () => {
    const agentId = wiringOf(worldOf(envOf("agent-id")));
    expect(agentId.delegatedAudience(AGENT as AgentClientId)).toEqual(audienceAnswer(BLUEPRINT));
    expect(agentId.delegatedAudience(IDLE as AgentClientId)).toEqual(audienceAnswer(IDLE_BLUEPRINT));
    const appRegistration = wiringOf(worldOf(envOf("app-registration")));
    expect(appRegistration.delegatedAudience(AGENT as AgentClientId)).toEqual(audienceAnswer(AGENT_APP));
    expect(appRegistration.delegatedAudience(IDLE as AgentClientId)).toEqual(audienceAnswer(IDLE_APP));
    expect(appRegistration.delegatedAudience("fugue-agent-gone" as AgentClientId)).toEqual({
      kind: "agent-unmapped",
      agentClientId: "fugue-agent-gone" as AgentClientId,
    });
    expect(wiringOf(worldOf(without(envOf("agent-id"), ["DELEGATED_SCOPE"]))).delegatedAudience(AGENT as AgentClientId)).toEqual({
      kind: "delegation-unconfigured",
    });
    expect(wiringOf(worldOf(without(envOf("agent-id"), ["ENTRA_TENANT_ID"]))).delegatedAudience(AGENT as AgentClientId)).toEqual({
      kind: "delegation-unconfigured",
    });
  });

  test("a named audience carries the delegating leg's tenant and scope, the very values its manifest publishes, read from that leg", () => {
    const OTHER_TENANT = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a";
    const OTHER_SCOPE = "user_impersonation";
    for (const model of ["agent-id", "app-registration"] as const) {
      const wiring = wiringOf(worldOf(envOf(model, { ENTRA_TENANT_ID: OTHER_TENANT, DELEGATED_SCOPE: OTHER_SCOPE })));
      const { entra } = wiring.legs;
      if (entra.kind !== "wired" || entra.delegation.kind !== "wired") throw new Error("expected a delegating leg");
      expect(wiring.delegatedAudience(AGENT as AgentClientId)).toEqual({
        kind: "audience",
        audience: AUDIENCE_OF[model] as EntraClientId,
        tenant: OTHER_TENANT as EntraTenantId,
        scope: OTHER_SCOPE as DelegatedScope,
      });
      expect(wiring.delegatedAudience(AGENT as AgentClientId)).toMatchObject({ tenant: entra.directory.tenant, scope: entra.delegation.scope });
    }
  });

  test("AD-13: verifyReauthorization checks a parked run's fresh token over the wiring's own legs and signing keys", async () => {
    for (const model of ["agent-id", "app-registration"] as const) {
      const w = worldOf(envOf(model));
      const admitted = await admit(w, "delegated", USER, AUDIENCE_OF[model]);
      if (admitted.plan.kind !== "user-delegated-pending") throw new Error(`expected a pending plan, got ${admitted.plan.kind}`);
      const { entra } = wiringOf(w).legs;
      if (entra.kind !== "wired" || entra.delegation.kind !== "wired") throw new Error("expected a delegating leg");
      const { agentClientId, initiator, access } = admitted.plan;
      const delegation = openDelegationWindow(epochMsOf(Date.now()), durationOfSeconds(600), entra.delegation.maxSec);
      const bound: BoundAuthority<UserDelegatedAuthority> = boundAuthorityOf({
        runId: admitted.runId,
        authority: { kind: "user-delegated", agentClientId, initiator, access, delegation },
      });
      const fresh = await userTokenFor(AUDIENCE_OF[model]);
      const grant = unwrap(await wiringOf(w).verifyReauthorization(bound, USER, { kind: "present", token: redactSecret(fresh) }), "re-authorization");
      expect(grant.token).toEqual(redactSecret(fresh));
      const otherModel = model === "agent-id" ? "app-registration" : "agent-id";
      expect(
        await wiringOf(w).verifyReauthorization(bound, USER, { kind: "present", token: redactSecret(await userTokenFor(AUDIENCE_OF[otherModel])) }),
      ).toEqual(err({ kind: "delegated-token-invalid", reason: "audience" }));
      expect(new Set(w.recorded.jwks)).toEqual(new Set([jwksUriFor(TENANT as EntraTenantId)]));
      expect(egress(w)).toEqual({ realm: 0, entra: 0, graph: 0 });
    }
  });
});

// ── AGENT_CLIENT_SCOPES against the boot catalog ─────────────────────────────

describe("composeRunAuthorityWiring: assigned scopes the boot catalog does not define", () => {
  const scopeWarnings = (w: World): readonly string[] =>
    w.logs.filter((l) => l.level === "warn" && l.msg.includes("AGENT_CLIENT_SCOPES")).map((l) => l.msg);

  test("the wiring warns once at boot, naming each agent and each assigned scope the loaded catalog lacks, and still composes", () => {
    const w = worldOf(
      envOf("agent-id", {
        AGENT_CLIENT_SCOPES: JSON.stringify({
          [AGENT]: [MAIL_SEND, "msgraph:calendar.read", SITES_READ],
          [IDLE]: ["crm:contacts.read", "msgrpah:mail.send"],
        }),
      }),
    );
    expect(w.composed.ok).toBe(true);
    const warnings = scopeWarnings(w);
    expect(warnings).toHaveLength(1);
    const [warning] = warnings;
    expect(warning).toContain(`${AGENT} → "msgraph:calendar.read"`);
    expect(warning).toContain(`${IDLE} → "crm:contacts.read"`);
    expect(warning).toContain(`${IDLE} → "msgrpah:mail.send"`);
    // Catalogued assignments are never named.
    expect(warning).not.toContain(`"${MAIL_SEND}"`);
    expect(warning).not.toContain(`"${SITES_READ}"`);
    expect(egress(w)).toEqual({ realm: 0, entra: 0, graph: 0 });
  });

  test("a policy repeating an uncatalogued scope for one agent: the boot warning names that assignment once", () => {
    const w = worldOf(
      envOf("agent-id", {
        AGENT_CLIENT_SCOPES: JSON.stringify({ [AGENT]: ["crm:contacts.read", MAIL_SEND, "crm:contacts.read"] }),
      }),
    );
    expect(w.composed.ok).toBe(true);
    const [warning, ...rest] = scopeWarnings(w);
    expect(rest).toEqual([]);
    expect(warning?.split(`${AGENT} → "crm:contacts.read"`)).toHaveLength(2);
  });

  test("every assigned scope catalogued, or none assigned: no AGENT_CLIENT_SCOPES warning", () => {
    for (const env of [envOf("agent-id"), without(envOf("app-registration"), ["AGENT_CLIENT_SCOPES"])]) {
      const w = worldOf(env);
      expect(w.composed.ok).toBe(true);
      expect(scopeWarnings(w)).toEqual([]);
    }
  });

  test("the boot warning names exactly the catalog's uncataloguedAssignmentsOf pairs, in assignment order, or is absent", () => {
    const POOL = [MAIL_SEND, SITES_READ, DYNAMICS_READ, "msgraph:calendar.read", "crm:contacts.read"] as const;
    fc.assert(
      fc.property(fc.dictionary(fc.constantFrom(AGENT, IDLE, "fugue-agent-other"), fc.subarray([...POOL])), (raw) => {
        const env = envOf("agent-id", { AGENT_CLIENT_SCOPES: JSON.stringify(raw) });
        const w = worldOf(env);
        expect(w.composed.ok).toBe(true);
        // The parsed assignment the wiring was handed: each name the CapabilityName config minted.
        const assigned = unwrap(parseHostConfig({ ...env }), "host config").AGENT_CLIENT_SCOPES;
        const named = uncataloguedAssignmentsOf(assigned, CATALOG).map(({ agent, scope }) => `${agent} → ${JSON.stringify(scope)}`);
        const warnings = scopeWarnings(w);
        if (named.length === 0) expect(warnings).toEqual([]);
        else expect(warnings).toEqual([expect.stringContaining(`: ${named.join(", ")}`)]);
      }),
      { numRuns: 25 },
    );
  });

  test("a refused identity topology is not also warned about its scopes", () => {
    const w = worldOf(without(envOf("agent-id", { AGENT_CLIENT_SCOPES: JSON.stringify({ [AGENT]: ["crm:contacts.read"] }) }), ["ENTRA_IDENTITY_MODEL"]));
    expect(w.composed.ok).toBe(false);
    expect(scopeWarnings(w)).toEqual([]);
  });
});

// ── Planning reads the very legs the wiring composed ─────────────────────────

test("the wiring's legs are planAuthorityLegs over its config and the realm issuer", () => {
  const env = envOf("app-registration");
  const config = unwrap(parseHostConfig({ ...env }), "host config");
  expect(wiringOf(worldOf(env)).legs).toEqual(unwrap(planAuthorityLegs(config, ISSUER), "legs"));
});

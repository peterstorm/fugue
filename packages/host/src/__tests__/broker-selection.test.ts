/**
 * Boot-time run-authority composition (host.ts over `composeRunAuthorityWiring`).
 *
 * createHost composes the one run-authority wiring over
 * `HostDeps.identityTransports` (the only identity seam an embedder or test
 * substitutes) and reads its boot warnings from that wiring's own legs and
 * brokering. Every row boots a real host over recording transports, runs a
 * DAG requiring `msgraph:mail.send` as the admin, and reads what reached the
 * network edge. Pins:
 *   - `REALM_JWT_ISSUER` unset: no brokering, the static path; the node runs
 *     with zero identity egress, and the inert scope policy or the ignored
 *     identity keys are each warned once.
 *   - `REALM_JWT_ISSUER` set with a dark leg: one warning naming the keys
 *     that would wire it, and an assigned scope fails closed retriable with
 *     zero egress, never a silent success.
 *   - every mint leg wired, for each EntraDirectory model (app-registration
 *     and agent-id): an un-granted scope is refused at the local gate with
 *     zero egress (FR-012), and a granted one reaches the injected realm token
 *     transport at the leg's own token URL, never the global fetch; a realm
 *     answering a federated assertion carries the mint on to the injected
 *     Entra token transport at the tenant's v2.0 token URL, and no call
 *     leaves through anything but the injected edges.
 *   - an empty scope policy is warned once; secrets never reach a boot log.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { err, nodeId } from "@fuguejs/framework";
import type { AuthorityUnavailableCause, CapabilityHandle } from "@fuguejs/framework";
import type { MailSendHandle } from "../domain/capability-scope.js";
import type { IdentityTransports, TokenEndpointTransport } from "../domain/run-authority-contract.js";
import {
  bootHarness,
  ENTRA_BLUEPRINT as BLUEPRINT,
  hostOf,
  MAIL_AGENT as MAIL,
  MAIL_CAPABILITY,
  MAIL_DAG,
  MAIL_ENTRA,
  MAIL_INPUT,
  mailDagLoader,
  postAsAdmin,
  REALM_ISSUER as ISSUER,
  warningsOf,
} from "./fixtures/boot-harness.js";
import { federationRejectedCause } from "@fuguejs/framework";

const harness = bootHarness("fugue-run-authority");
afterEach(harness.teardown);

const TOKEN_URL = `${ISSUER}/protocol/openid-connect/token`;
const TENANT = "0f8fad5b-d9cb-469f-a165-70867728950e";
/** The tenant's Entra v2.0 token endpoint: the only URL the Entra hop may reach. */
const ENTRA_TOKEN_URL = `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`;
const SECRET = "sekret-value";

const MAPPED = { AGENT_CLIENT_MAP: JSON.stringify({ [MAIL_DAG]: MAIL }) };
const GRANTED = { AGENT_CLIENT_SCOPES: JSON.stringify({ [MAIL]: [MAIL_CAPABILITY] }) };
const UNGRANTED = { AGENT_CLIENT_SCOPES: JSON.stringify({ "fugue-agent-other": [MAIL_CAPABILITY] }) };
const KEYCLOAK = { KEYCLOAK_AGENT_CLIENT_CREDENTIALS: JSON.stringify({ [MAIL]: { clientId: MAIL, clientSecret: SECRET } }) };

/** The Entra leg's presence keys for the mail agent, shared by both models. */
const ENTRA_PRESENCE = { ENTRA_TENANT_ID: TENANT, ENTRA_AGENT_IDENTITIES: JSON.stringify({ [MAIL]: MAIL_ENTRA }) } as const;

/** The two EntraDirectory models, each a complete Entra leg for the mail agent: agent-id adds only the agent's own blueprint. */
const DIRECTORIES = [
  { model: "app-registration", env: { ...ENTRA_PRESENCE, ENTRA_IDENTITY_MODEL: "app-registration" } },
  { model: "agent-id", env: { ...ENTRA_PRESENCE, ENTRA_IDENTITY_MODEL: "agent-id", ENTRA_AGENT_BLUEPRINTS: JSON.stringify({ [MAIL]: BLUEPRINT }) } },
] as const;

type TokenAnswer = Awaited<ReturnType<TokenEndpointTransport["post"]>>;

/** A token endpoint refusing the client: no credential is ever issued. */
const REFUSED: TokenAnswer = { status: 400, json: { error: "invalid_client" } };

const base64url = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

/**
 * The realm's answer to the mail agent's mint: an assertion granting the Entra
 * exchange audience and scope and the mail capability, so the host proceeds to
 * the Entra hop. Its header and signature are opaque (Entra verifies them).
 */
const FEDERATED_ASSERTION: TokenAnswer = {
  status: 200,
  json: {
    access_token: [
      base64url({ alg: "RS256", typ: "JWT" }),
      base64url({ aud: "api://AzureADTokenExchange", scope: `entra-exchange ${MAIL_CAPABILITY}` }),
      "c2lnbmF0dXJl",
    ].join("."),
    token_type: "Bearer",
    expires_in: 300,
  },
};

/**
 * Every identity edge, recording each call. The realm answers the given answer
 * (a refusal unless told otherwise); Entra always refuses, so no mint ever
 * succeeds here.
 */
const recordingTransports = (realmAnswer: TokenAnswer) => {
  const calls: { readonly edge: string; readonly url: string }[] = [];
  const transports: IdentityTransports = {
    realmToken: {
      post: async (url) => {
        calls.push({ edge: "realmToken", url });
        return realmAnswer;
      },
    },
    entraToken: {
      post: async (url) => {
        calls.push({ edge: "entraToken", url });
        return REFUSED;
      },
    },
    entraJwks: async (url) => {
      calls.push({ edge: "entraJwks", url });
      return { status: 200, json: { keys: [] } };
    },
    graph: {
      request: async (req) => {
        calls.push({ edge: "graph", url: req.url });
        return { status: 500, json: {} };
      },
    },
  };
  return { transports, calls };
};

/**
 * The boot-scoped static `msgraph:mail.send` client an unbrokered host serves
 * the node from: without brokering, capabilities come only from this set.
 */
const UNSENT_MAIL: MailSendHandle = {
  sendMail: async () => err({ kind: "validation", nodeId: nodeId("send"), message: "no mail is sent in the composition tests" }),
};
const STATIC_MAIL_HANDLE: CapabilityHandle<"msgraph:mail.send"> = {
  name: "msgraph:mail.send",
  client: UNSENT_MAIL,
  connect: async () => {},
  close: async () => {},
};
const STATIC_MAIL: readonly CapabilityHandle[] = [STATIC_MAIL_HANDLE];

/**
 * Boot a host over `env` and recording transports (the realm answering the
 * given answer, and the given capabilities served statically), then run the
 * mail DAG once as the admin.
 */
const bootAndRun = async (
  env: Readonly<Record<string, string>>,
  { capabilities = [], realmAnswer = REFUSED }: { readonly capabilities?: readonly CapabilityHandle[]; readonly realmAnswer?: TokenAnswer } = {},
) => {
  const edge = recordingTransports(realmAnswer);
  const mail = mailDagLoader();
  const booted = await harness.boot({ env, capabilities, loader: mail.loader, identityTransports: edge.transports });
  hostOf(booted);
  const res = await postAsAdmin(booted, `/dags/${MAIL_DAG}/run`, MAIL_INPUT);
  const body: unknown = await res.json();
  return { status: res.status, body, calls: edge.calls, executions: mail.executions(), warnings: warningsOf(booted), logs: booted.logs };
};

/** The run's authority-unavailable answer for the mail agent's scope, over the given cause. */
const authorityUnavailable = (cause: AuthorityUnavailableCause) => ({
  ok: false,
  error: "authority-unavailable",
  dagId: MAIL_DAG,
  runId: expect.any(String),
  message: expect.stringContaining(`authority unavailable for scope '${MAIL_CAPABILITY}' (agent client '${MAIL}')`),
  details: { agentClientId: MAIL, scope: MAIL_CAPABILITY, cause },
});

const unwiredLegWarnings = (warnings: readonly string[]) => warnings.filter((msg) => msg.includes("authority leg(s) not wired"));

describe("createHost composes the run-authority wiring over HostDeps.identityTransports", () => {
  it("SC-001: no identity config → no brokering: the node runs with zero identity egress and no warning at all", async () => {
    const run = await bootAndRun({}, { capabilities: STATIC_MAIL });
    expect(run.status).toBe(200);
    expect(run.executions).toBe(1);
    expect(run.calls).toEqual([]);
    expect(run.warnings).toEqual([]);
  });

  it("an unbrokered host with an inert scope policy and an identity key warns each once, and still runs with zero egress", async () => {
    const run = await bootAndRun({ ...GRANTED, ENTRA_TENANT_ID: TENANT }, { capabilities: STATIC_MAIL });
    expect(run.status).toBe(200);
    expect(run.calls).toEqual([]);
    expect(run.warnings).toHaveLength(2);
    expect(run.warnings.filter((msg) => msg.includes("inert"))).toHaveLength(1);
    expect(run.warnings.filter((msg) => msg.includes("ignoring ENTRA_TENANT_ID"))).toHaveLength(1);
  });

  it("NFR-020: complete legs with no realm issuer broker nothing and warn ONCE naming every ENTRA_*/DELEGATED_* key ignored", async () => {
    const run = await bootAndRun({ ...KEYCLOAK, ...MAPPED, ...DIRECTORIES[0].env, DELEGATED_SCOPE: "access_agent" }, { capabilities: STATIC_MAIL });
    expect(run.status).toBe(200);
    expect(run.calls).toEqual([]);
    expect(run.warnings).toEqual([
      "REALM_JWT_ISSUER is unset, so this host brokers no capability authority: ignoring ENTRA_TENANT_ID, " +
        "ENTRA_AGENT_IDENTITIES, ENTRA_IDENTITY_MODEL, DELEGATED_SCOPE (set REALM_JWT_ISSUER to use them)",
    ]);
    expect(JSON.stringify(run.logs)).not.toContain(SECRET);
  });

  it("both mint legs dark (realm issuer only): ONE warning naming both legs, and a granted scope fails closed retriable with zero egress", async () => {
    const run = await bootAndRun({ REALM_JWT_ISSUER: ISSUER, ...MAPPED, ...GRANTED });
    const warnings = unwiredLegWarnings(run.warnings);
    expect(warnings).toHaveLength(1);
    for (const key of ["KEYCLOAK_AGENT_CLIENT_CREDENTIALS", "ENTRA_TENANT_ID", "ENTRA_AGENT_IDENTITIES"]) expect(warnings[0]).toContain(key);
    expect(run.status).toBe(503);
    expect(run.executions).toBe(0);
    expect(run.calls).toEqual([]);
  });

  it("a brokered host with an empty scope policy warns once that every mint fails closed", async () => {
    const run = await bootAndRun({ REALM_JWT_ISSUER: ISSUER, ...MAPPED });
    expect(run.warnings.filter((msg) => msg.includes("empty scope policy"))).toHaveLength(1);
    expect(run.executions).toBe(0);
    expect(run.calls).toEqual([]);
  });

  it("NFR-020: a partial Entra leg (tenant only) is dark: the one warning names the missing presence key, never the tenant", async () => {
    const run = await bootAndRun({ REALM_JWT_ISSUER: ISSUER, ...KEYCLOAK, ...MAPPED, ...GRANTED, ENTRA_TENANT_ID: TENANT });
    const warnings = unwiredLegWarnings(run.warnings);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("ENTRA_AGENT_IDENTITIES");
    expect(warnings[0]).not.toContain(TENANT);
    expect(run.calls).toEqual([]);
    expect(JSON.stringify(run.logs)).not.toContain(SECRET);
  });

  for (const directory of DIRECTORIES) {
    describe(`every mint leg wired, Entra ${directory.model}`, () => {
      const wired = { REALM_JWT_ISSUER: ISSUER, ...KEYCLOAK, ...MAPPED, ...directory.env };

      it("the delegation leg alone is warned dark, naming only its keys", async () => {
        const run = await bootAndRun({ ...wired, ...GRANTED });
        const warnings = unwiredLegWarnings(run.warnings);
        expect(warnings).toHaveLength(1);
        for (const key of ["DELEGATED_CUSTODY_KEYS", "DELEGATED_CLIENT_APPS", "DELEGATED_SCOPE"]) expect(warnings[0]).toContain(key);
        expect(warnings[0]).not.toContain("KEYCLOAK_AGENT_CLIENT_CREDENTIALS");
      });

      it("FR-012: an un-granted scope is refused at the local gate with zero egress", async () => {
        const run = await bootAndRun({ ...wired, ...UNGRANTED });
        expect(run.status).toBe(403);
        expect(run.executions).toBe(0);
        expect(run.calls).toEqual([]);
      });

      it("a granted scope reaches the injected realm token transport at the leg's own token URL, never the global fetch, and never runs the node on a refused mint", async () => {
        const run = await bootAndRun({ ...wired, ...GRANTED });
        expect(run.calls).toEqual([{ edge: "realmToken", url: TOKEN_URL }]);
        // The realm refusing the agent's client is its Keycloak credentials misconfigured: retriable, never a node run.
        expect(run.status).toBe(503);
        expect(run.body).toEqual(authorityUnavailable({ kind: "authority-unconfigured", missing: ["KEYCLOAK_AGENT_CLIENT_CREDENTIALS"] }));
        expect(run.executions).toBe(0);
        expect(JSON.stringify(run.logs)).not.toContain(SECRET);
      });

      it("a federated assertion from the realm carries the mint on to the injected Entra token transport at the tenant's token URL, and nothing bypasses the injected edges", async () => {
        const run = await bootAndRun({ ...wired, ...GRANTED }, { realmAnswer: FEDERATED_ASSERTION });
        expect(run.calls).toEqual([
          { edge: "realmToken", url: TOKEN_URL },
          { edge: "entraToken", url: ENTRA_TOKEN_URL },
        ]);
        // Entra refusing the federated client with no AADSTS code to name is a rejected federation: 502, never a node run.
        expect(run.status).toBe(502);
        expect(run.body).toEqual(authorityUnavailable(federationRejectedCause("unknown")));
        expect(run.executions).toBe(0);
        expect(JSON.stringify(run.logs)).not.toContain(SECRET);
      });
    });
  }

  it("every leg wired, delegation included → NO unwired-leg warning at all", async () => {
    const run = await bootAndRun({
      REALM_JWT_ISSUER: ISSUER,
      ...KEYCLOAK,
      ...MAPPED,
      ...GRANTED,
      ...DIRECTORIES[0].env,
      DELEGATED_CUSTODY_KEYS: JSON.stringify({ active: "k1", keys: { k1: Buffer.alloc(32, 7).toString("base64") } }),
      DELEGATED_CLIENT_APPS: "c0ffee00-1234-4abc-8def-0123456789ab",
      DELEGATED_SCOPE: "access_agent",
    });
    expect(unwiredLegWarnings(run.warnings)).toEqual([]);
  });
});

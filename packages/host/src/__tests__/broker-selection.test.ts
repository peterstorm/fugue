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
 *     transport at the leg's own token URL, never the global fetch.
 *   - an empty scope policy is warned once; secrets never reach a boot log.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createFetchNode, DAG_INPUT, defineDagFromArray, err, nodeId, ok } from "@fuguejs/framework";
import type { CapabilityHandle, DagId } from "@fuguejs/framework";
import { createHost, type HostInstance } from "../host.js";
import type { MailSendHandle } from "../domain/capability-scope.js";
import type { DagRegistration } from "../domain/dag-registration.js";
import type { IdentityTransports } from "../domain/run-authority-contract.js";
import type { BulkLoadResult, LoadResult, ModuleLoaderPort } from "../ports.js";
import { fakeGit, fakeInfra, fakeRedis, makeConfig, mkTenant, testLogger } from "./fixtures/host-boot-fakes.js";

let host: HostInstance | undefined;
let socketPath: string | undefined;

afterEach(async () => {
  if (host !== undefined) await host.shutdown();
  host = undefined;
  if (socketPath !== undefined && existsSync(socketPath)) rmSync(socketPath, { force: true });
  socketPath = undefined;
});

const ISSUER = "https://kc.example.test/realms/fugue-platform";
const TOKEN_URL = `${ISSUER}/protocol/openid-connect/token`;
const TENANT = "0f8fad5b-d9cb-469f-a165-70867728950e";
const BLUEPRINT = "b1e2c3d4-5f60-4718-a9b0-c1d2e3f4a5b6";
const MAIL_ENTRA = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const MAIL = "fugue-agent-mail";
const MAIL_DAG = "mail-dag";
const SECRET = "sekret-value";

const MAPPED = { AGENT_CLIENT_MAP: JSON.stringify({ [MAIL_DAG]: MAIL }) };
const GRANTED = { AGENT_CLIENT_SCOPES: JSON.stringify({ [MAIL]: ["msgraph:mail.send"] }) };
const UNGRANTED = { AGENT_CLIENT_SCOPES: JSON.stringify({ "fugue-agent-other": ["msgraph:mail.send"] }) };
const KEYCLOAK = { KEYCLOAK_AGENT_CLIENT_CREDENTIALS: JSON.stringify({ [MAIL]: { clientId: MAIL, clientSecret: SECRET } }) };

/** The two EntraDirectory models, each a complete Entra leg for the mail agent. */
const DIRECTORIES = [
  {
    model: "app-registration",
    env: { ENTRA_TENANT_ID: TENANT, ENTRA_AGENT_IDENTITIES: JSON.stringify({ [MAIL]: MAIL_ENTRA }), ENTRA_IDENTITY_MODEL: "app-registration" },
  },
  {
    model: "agent-id",
    env: {
      ENTRA_TENANT_ID: TENANT,
      ENTRA_AGENT_IDENTITIES: JSON.stringify({ [MAIL]: MAIL_ENTRA }),
      ENTRA_IDENTITY_MODEL: "agent-id",
      ENTRA_BLUEPRINT_CLIENT_ID: BLUEPRINT,
    },
  },
] as const;

/** Every identity edge, recording each call; a token endpoint refuses, so no mint ever succeeds here. */
const recordingTransports = () => {
  const calls: { readonly edge: string; readonly url: string }[] = [];
  const transports: IdentityTransports = {
    realmToken: {
      post: async (url) => {
        calls.push({ edge: "realmToken", url });
        return { status: 400, json: { error: "invalid_client" } };
      },
    },
    entraToken: {
      post: async (url) => {
        calls.push({ edge: "entraToken", url });
        return { status: 400, json: { error: "invalid_client" } };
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

/** One registered DAG whose only node requires `msgraph:mail.send`, counting its executions. */
const mailDagLoader = () => {
  let executions = 0;
  const node = createFetchNode({
    id: "send" as never,
    inputSchema: z.object({ query: z.string() }),
    outputSchema: z.object({ sent: z.boolean() }),
    requires: ["msgraph:mail.send"] as never,
    fetch: async () => {
      executions += 1;
      return ok({ sent: true });
    },
  });
  const dag = defineDagFromArray({ id: MAIL_DAG, nodes: [node], edges: [{ from: DAG_INPUT, to: "send" }], outputNodeId: "send" });
  const registration: DagRegistration = {
    dag,
    inputSchema: z.object({ query: z.string() }),
    config: { timeoutMs: 5_000, maxConcurrent: 2 },
    meta: { description: "mail", version: "1.0.0" },
  };
  const loaded: LoadResult = { id: dag.id as DagId, registration, modulePath: `/tmp/test-dags/dags/eng/${MAIL_DAG}/dag.ts`, prompts: new Map(), team: "eng" };
  const loader: ModuleLoaderPort = {
    loadDagModule: async () => ok(loaded),
    discoverDagPaths: async () => ok([loaded.modulePath]),
    loadAll: async (): Promise<BulkLoadResult> => ({ loaded: [loaded], errors: [] }),
  };
  return { loader, executions: () => executions };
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

/** Boot a host over `env` and recording transports (and `capabilities`), then run the mail DAG once as the admin. */
const bootAndRun = async (env: Readonly<Record<string, string>>, capabilities: readonly CapabilityHandle[] = []) => {
  const socket = join(tmpdir(), `fugue-run-authority-${crypto.randomUUID()}.sock`);
  socketPath = socket;
  const redis = fakeRedis();
  const logger = testLogger();
  const edge = recordingTransports();
  const mail = mailDagLoader();
  const config = makeConfig(env);
  const booted = await createHost({
    config,
    git: fakeGit(),
    loader: mail.loader,
    redis: redis.port,
    sharedInfra: { ...fakeInfra(redis.redis), capabilities: [...capabilities] },
    logger,
    tenant: mkTenant("acme"),
    bind: { unix: socket },
    identityTransports: edge.transports,
  });
  if (!booted.ok) throw new Error(`boot refused: ${booted.error.kind}`);
  host = booted.value;
  const res = await fetch(`http://uds.fugue.internal/dags/${MAIL_DAG}/run`, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.ADMIN_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query: "go" }),
    unix: socket,
  } as RequestInit & { unix: string });
  const body = (await res.json()) as Record<string, unknown>;
  const warnings = logger.logs.filter((l) => l.level === "warn").map((l) => l.msg);
  return { status: res.status, body, calls: edge.calls, executions: mail.executions(), warnings, logs: logger.logs };
};

const unwiredLegWarnings = (warnings: readonly string[]) => warnings.filter((msg) => msg.includes("authority leg(s) not wired"));

describe("createHost composes the run-authority wiring over HostDeps.identityTransports", () => {
  it("SC-001: no identity config → no brokering: the node runs with zero identity egress and no warning at all", async () => {
    const run = await bootAndRun({}, STATIC_MAIL);
    expect(run.status).toBe(200);
    expect(run.executions).toBe(1);
    expect(run.calls).toEqual([]);
    expect(run.warnings).toEqual([]);
  });

  it("an unbrokered host with an inert scope policy and an identity key warns each once, and still runs with zero egress", async () => {
    const run = await bootAndRun({ ...GRANTED, ENTRA_TENANT_ID: TENANT }, STATIC_MAIL);
    expect(run.status).toBe(200);
    expect(run.calls).toEqual([]);
    expect(run.warnings).toHaveLength(2);
    expect(run.warnings.filter((msg) => msg.includes("inert"))).toHaveLength(1);
    expect(run.warnings.filter((msg) => msg.includes("ignoring ENTRA_TENANT_ID"))).toHaveLength(1);
  });

  it("NFR-020: complete legs with no realm issuer broker nothing and warn ONCE naming every ENTRA_*/DELEGATED_* key ignored", async () => {
    const run = await bootAndRun({ ...KEYCLOAK, ...MAPPED, ...DIRECTORIES[0].env, DELEGATED_SCOPE: "access_agent" }, STATIC_MAIL);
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
        expect(run.calls[0]).toEqual({ edge: "realmToken", url: TOKEN_URL });
        expect(run.calls.every(({ edge }) => edge === "realmToken")).toBe(true);
        expect(run.status).not.toBe(200);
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

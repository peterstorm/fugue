/**
 * The manifest's authority block, per identity model (GET /dags/:id/manifest).
 *
 * Every DAG's manifest tells a run-starting caller what the run's authority
 * needs, read from the same boot values admission reads (IN-21): the
 * `BrokeringNow` the run-authority wiring built over the boot catalog and the
 * planned Entra leg, and `AGENT_CLIENT_MAP`. So the manifest publishes:
 *
 *   - what admission decides before it reads the caller
 *     (`describeRunAuthority`, pass 1's own decision order): a DAG with an
 *     unknown capability publishes the `capability-unknown` requirements it
 *     would be refused for, and a DAG absent from AGENT_CLIENT_MAP the
 *     `agent-client-unmapped` refusal, app-only or delegating; neither a mode;
 *   - otherwise each brokered requirement with the owner's mode
 *     (`authorityOf`, INV-2);
 *   - whether `X-Fugue-Delegated-Authorization` is required (some mode is
 *     delegated) or refused (none is, or the host brokers nothing);
 *   - when required: the Entra tenant, the audience (`delegatedAudienceFor`,
 *     INV-5: the blueprint under agent-id, the agent's own app id under
 *     app-registration, `agent-unmapped` in its place on the owner's Err) and
 *     the required `DELEGATED_SCOPE`. The client allowlist is never published.
 *
 * The rows run the pure block, the handler and a booted host (the router deps
 * `createHost` builds from its run-authority wiring).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { z } from "zod";
import { createFetchNode, DAG_INPUT, dagId, defineDagFromArray, err, gitSha, nodeId, ok } from "@fuguejs/framework";
import type { DagId } from "@fuguejs/framework";
import * as fc from "fast-check";
import { createHost, type HostInstance } from "../../host.js";
import {
  buildManifest,
  createManifestHandler,
  manifestAuthorityOf,
  publishedRefusalOf,
  type ManifestPublication,
} from "../../http/handlers/manifest.js";
import { brokeringOf, planAuthorityLegs } from "../../domain/authority-legs.js";
import { loadCapabilityCatalog } from "../../domain/capability-catalog.js";
import { parseHostConfig } from "../../domain/config.js";
import { agentClientIdForDag, type AuthIdentity } from "../../domain/auth.js";
import type { DagRegistration } from "../../domain/dag-registration.js";
import type { HostState } from "../../domain/host-state.js";
import { freeze, type RegisteredDag } from "../../domain/registry.js";
import { planRunAuthority } from "../../domain/run-authority.js";
import type {
  CapabilityCatalog,
  EntraObjectId,
  EntraTenantId,
  RawCapabilityRequirement,
  RealmSubject,
} from "../../domain/run-authority-contract.js";
import type { BulkLoadResult, LoadResult, ModuleLoaderPort } from "../../ports.js";
import { fakeGit, fakeInfra, fakeRedis, makeConfig, mkTenant, testLogger } from "../fixtures/host-boot-fakes.js";

const ISSUER = "https://kc.example.test/realms/fugue-platform";
const TENANT = "3f6c1a52-8d4e-4b7a-9c21-5e0d7f8a9b10";
const BLUEPRINT = "b1b1b1b1-0000-4000-8000-000000000001";
const AGENT = "fugue-agent-files";
const AGENT_OWN_APP = "a1a1a1a1-0000-4000-8000-000000000002";
const CLIENT = "c0ffee00-1234-4abc-8def-0123456789ab";
const DAG = "files-dag";
const DAG_ID = dagId(DAG);
const FILES_READ = "msgraph:files.read";
const MAIL_SEND = "msgraph:mail.send";

const BASE_ENV: Readonly<Record<string, string>> = {
  DAGS_REPO_URL: "https://example.com/dags.git",
  REDIS_URL: "redis://localhost:6379",
  ADMIN_TOKEN: "0123456789abcdef-admin-token",
  ANTHROPIC_API_KEY: "sk-ant-test",
};

const DIRECTORY = {
  "agent-id": {
    ENTRA_TENANT_ID: TENANT,
    ENTRA_AGENT_IDENTITIES: JSON.stringify({ [AGENT]: AGENT_OWN_APP }),
    ENTRA_IDENTITY_MODEL: "agent-id",
    ENTRA_BLUEPRINT_CLIENT_ID: BLUEPRINT,
  },
  "app-registration": {
    ENTRA_TENANT_ID: TENANT,
    ENTRA_AGENT_IDENTITIES: JSON.stringify({ [AGENT]: AGENT_OWN_APP }),
    ENTRA_IDENTITY_MODEL: "app-registration",
  },
} as const;

const DELEGATION = {
  DELEGATED_CUSTODY_KEYS: JSON.stringify({ active: "k1", keys: { k1: Buffer.alloc(32, 7).toString("base64") } }),
  DELEGATED_CLIENT_APPS: CLIENT,
  DELEGATED_SCOPE: "access_agent",
} as const;

const DATA_CATALOG = {
  [FILES_READ]: { authority: "delegated", resource: "graph" },
  [MAIL_SEND]: { authority: "app", resource: "graph" },
} as const;

const catalogOf = (raw: unknown): CapabilityCatalog => {
  const loaded = loadCapabilityCatalog(raw);
  if (!loaded.ok) throw new Error(`fixture catalog refused: ${JSON.stringify(loaded.error)}`);
  return loaded.value;
};

/** The publication a host would boot with over `env` (brokered unless `realmIssuer` is unset): brokeringOf over the planned legs, and AGENT_CLIENT_MAP. */
const publicationOf = (
  env: Readonly<Record<string, string>>,
  { realmIssuer }: { readonly realmIssuer: string | undefined } = { realmIssuer: ISSUER },
): ManifestPublication => {
  const config = parseHostConfig({ ...BASE_ENV, AGENT_CLIENT_MAP: JSON.stringify({ [DAG]: AGENT }), ...env });
  if (!config.ok) throw new Error(`fixture config invalid: ${JSON.stringify(config.error)}`);
  const legs = planAuthorityLegs(config.value, realmIssuer);
  if (!legs.ok) throw new Error(`fixture legs refused: ${JSON.stringify(legs.error)}`);
  return { brokering: brokeringOf(realmIssuer, legs.value, catalogOf(DATA_CATALOG)), agentClientMap: config.value.AGENT_CLIENT_MAP };
};

const UNMAPPED_DAG = dagId("unmapped-dag");

/** A user the realm and Entra both name: what a user-origin run's identity carries. */
const USER = {
  kind: "user",
  sub: "realm-user-1" as RealmSubject,
  azp: "fugue-portal",
  entra: { oid: "0b0b0b0b-0000-4000-8000-000000000004" as EntraObjectId, tid: TENANT as EntraTenantId },
} as const;

const requirements = (...names: readonly string[]): readonly RawCapabilityRequirement[] =>
  names.map((capability, i) => ({ nodeId: nodeId(`n${i}`), capability }));

const requiredHeader = (audience: unknown) => ({
  kind: "required",
  header: "X-Fugue-Delegated-Authorization",
  tenant: TENANT,
  audience,
  scope: "access_agent",
});

describe("manifestAuthorityOf — the authority block per identity model", () => {
  test("an unbrokered host publishes no mode and refuses the delegated header", () => {
    const publication = publicationOf({ ...DIRECTORY["agent-id"], ...DELEGATION }, { realmIssuer: undefined });
    expect(manifestAuthorityOf(publication, DAG_ID, requirements(FILES_READ, "http"))).toEqual({
      kind: "unbrokered",
      delegatedHeader: { kind: "refused" },
    });
  });

  test("an app-only DAG publishes each brokered capability's app mode and refuses the delegated header", () => {
    const publication = publicationOf({ ...DIRECTORY["agent-id"], ...DELEGATION });
    expect(manifestAuthorityOf(publication, DAG_ID, requirements(MAIL_SEND, "http", "mycorp:widget"))).toEqual({
      kind: "brokered",
      capabilities: [{ nodeId: "n0", capability: MAIL_SEND, mode: "app" }],
      delegatedHeader: { kind: "refused" },
    });
  });

  test("agent-id: a delegated capability requires the header audienced to the blueprint, with the tenant and the delegated scope", () => {
    const publication = publicationOf({ ...DIRECTORY["agent-id"], ...DELEGATION });
    expect(manifestAuthorityOf(publication, DAG_ID, requirements(FILES_READ, MAIL_SEND, "http"))).toEqual({
      kind: "brokered",
      capabilities: [
        { nodeId: "n0", capability: FILES_READ, mode: "delegated" },
        { nodeId: "n1", capability: MAIL_SEND, mode: "app" },
      ],
      delegatedHeader: requiredHeader({ kind: "audience", audience: BLUEPRINT }),
    });
  });

  test("app-registration: a delegated capability requires the header audienced to the agent's own app id", () => {
    const publication = publicationOf({ ...DIRECTORY["app-registration"], ...DELEGATION });
    expect(manifestAuthorityOf(publication, DAG_ID, requirements(FILES_READ))).toEqual({
      kind: "brokered",
      capabilities: [{ nodeId: "n0", capability: FILES_READ, mode: "delegated" }],
      delegatedHeader: requiredHeader({ kind: "audience", audience: AGENT_OWN_APP }),
    });
  });

  test("the delegated-token client allowlist is never published, under either model", () => {
    for (const model of ["agent-id", "app-registration"] as const) {
      const block = manifestAuthorityOf(publicationOf({ ...DIRECTORY[model], ...DELEGATION }), DAG_ID, requirements(FILES_READ));
      expect(JSON.stringify(block)).not.toContain(CLIENT);
      expect(JSON.stringify(block)).not.toContain("clients");
    }
  });

  test("an agent the directory does not hold publishes agent-unmapped in the audience's place", () => {
    for (const model of ["agent-id", "app-registration"] as const) {
      const booted = publicationOf({ ...DIRECTORY[model], ...DELEGATION });
      const publication: ManifestPublication = { ...booted, agentClientMap: { [DAG]: "fugue-agent-removed" } };
      const block = manifestAuthorityOf(publication, DAG_ID, requirements(FILES_READ));
      expect(block).toEqual({
        kind: "brokered",
        capabilities: [{ nodeId: "n0", capability: FILES_READ, mode: "delegated" }],
        delegatedHeader: requiredHeader({ kind: "agent-unmapped" }),
      });
      expect(JSON.stringify(block)).not.toContain(BLUEPRINT);
      expect(JSON.stringify(block)).not.toContain(AGENT_OWN_APP);
    }
  });

  test("a DAG absent from AGENT_CLIENT_MAP publishes the agent-client-unmapped refusal admission returns, app-only or delegating, never a mode", () => {
    const publication = publicationOf({ ...DIRECTORY["agent-id"], ...DELEGATION });
    for (const names of [[MAIL_SEND, "http"], [FILES_READ], [FILES_READ, MAIL_SEND]]) {
      const block = manifestAuthorityOf(publication, UNMAPPED_DAG, requirements(...names));
      expect(block).toEqual({ kind: "agent-client-unmapped", dagId: UNMAPPED_DAG });
      expect(JSON.stringify(block)).not.toContain(BLUEPRINT);
    }
  });

  test("an app-only brokered DAG whose agent is unmapped publishes exactly the refusal the real admission returns to every caller", () => {
    const publication = publicationOf({ ...DIRECTORY["app-registration"], ...DELEGATION });
    if (publication.brokering.kind !== "brokered") throw new Error("expected a brokered publication");
    const reqs = requirements(MAIL_SEND, "http");
    for (const identity of [{ kind: "admin" }, USER] as const) {
      const admitted = planRunAuthority({
        dagId: UNMAPPED_DAG,
        identity,
        agent: { kind: "unmapped" },
        requirements: reqs,
        brokering: publication.brokering,
        header: { kind: "absent" },
      });
      expect(admitted).toEqual(err(manifestAuthorityOf(publication, UNMAPPED_DAG, reqs)));
    }
  });

  test("a dark delegation leg publishes delegation-unconfigured for a delegated capability, never an audience", () => {
    for (const model of ["agent-id", "app-registration"] as const) {
      const block = manifestAuthorityOf(publicationOf(DIRECTORY[model]), DAG_ID, requirements(FILES_READ));
      expect(block).toEqual({
        kind: "brokered",
        capabilities: [{ nodeId: "n0", capability: FILES_READ, mode: "delegated" }],
        delegatedHeader: { kind: "delegation-unconfigured" },
      });
    }
  });

  test("a dark Entra leg publishes delegation-unconfigured for a delegated capability", () => {
    expect(manifestAuthorityOf(publicationOf({ ENTRA_TENANT_ID: TENANT }), DAG_ID, requirements(FILES_READ)).delegatedHeader).toEqual({
      kind: "delegation-unconfigured",
    });
  });

  test("a DAG with an unknown capability publishes the capability-unknown requirements it would be refused for, not a mode", () => {
    const publication = publicationOf({ ...DIRECTORY["agent-id"], ...DELEGATION });
    expect(manifestAuthorityOf(publication, DAG_ID, requirements(FILES_READ, "msgraph:calendar.read", "http", "MSGRAPH:mail.send"))).toEqual({
      kind: "capability-unknown",
      requirements: [
        { nodeId: "n1", capability: "msgraph:calendar.read" },
        { nodeId: "n3", capability: "MSGRAPH:mail.send" },
      ],
    });
  });
});

// ── The published refusal is admission's own ─────────────────────────────────

const REQUIREMENT_POOL = [FILES_READ, MAIL_SEND, "http", "mycorp:widget", "msgraph:calendar.read", "MSGRAPH:mail.send", "dynamics:accounts.read"];

describe("publishedRefusalOf — the manifest publishes the refusal admission decides before the caller", () => {
  test("capability-unknown is published under its own kind with the refused capabilities as requirements; agent-client-unmapped as admission returns it", () => {
    const refused = [{ nodeId: nodeId("n1"), capability: "msgraph:calendar.read" }] as const;
    expect(publishedRefusalOf({ kind: "capability-unknown", capabilities: refused })).toEqual({
      kind: "capability-unknown",
      requirements: refused,
    });
    expect(publishedRefusalOf({ kind: "agent-client-unmapped", dagId: UNMAPPED_DAG })).toEqual({
      kind: "agent-client-unmapped",
      dagId: UNMAPPED_DAG,
    });
  });

  test("over generated DAGs and both models, an admin's admission and the manifest agree: its pre-caller refusal is published, every other run publishes the brokered block", () => {
    const publications = {
      "agent-id": publicationOf({ ...DIRECTORY["agent-id"], ...DELEGATION }),
      "app-registration": publicationOf({ ...DIRECTORY["app-registration"], ...DELEGATION }),
    } as const;
    fc.assert(
      fc.property(
        fc.constantFrom("agent-id", "app-registration"),
        fc.boolean(),
        fc.array(fc.constantFrom(...REQUIREMENT_POOL), { maxLength: 6 }),
        (model, mapped, names) => {
          const publication = publications[model];
          if (publication.brokering.kind !== "brokered") throw new Error("expected a brokered publication");
          const dag = mapped ? DAG_ID : UNMAPPED_DAG;
          const reqs = requirements(...names);
          const agentClientId = agentClientIdForDag(publication.agentClientMap, dag);
          const admitted = planRunAuthority({
            dagId: dag,
            identity: { kind: "admin" },
            agent: agentClientId === undefined ? { kind: "unmapped" } : { kind: "mapped", agentClientId },
            requirements: reqs,
            brokering: publication.brokering,
            header: { kind: "absent" },
          });
          const block = manifestAuthorityOf(publication, dag, reqs);
          if (!admitted.ok && (admitted.error.kind === "capability-unknown" || admitted.error.kind === "agent-client-unmapped")) {
            expect(block).toEqual(publishedRefusalOf(admitted.error));
            return;
          }
          // Admitted, or refused only for the caller (an admin cannot delegate): the block names the modes.
          if (block.kind !== "brokered") throw new Error(`expected the brokered block, got ${block.kind}`);
          const delegates = !admitted.ok && admitted.error.kind === "delegated-capability-requires-user";
          expect(block.delegatedHeader.kind === "refused").toBe(!delegates);
        },
      ),
      { numRuns: 200 },
    );
  });
});

// ── Through the handler and a booted host ────────────────────────────────────

const filesDag = () => {
  const node = createFetchNode({
    id: "read" as never,
    inputSchema: z.object({ path: z.string() }),
    outputSchema: z.object({ bytes: z.number() }),
    requires: [FILES_READ, "http"] as const,
    fetch: async () => ok({ bytes: 1 }),
  } as never);
  return defineDagFromArray({ id: DAG, nodes: [node], edges: [{ from: DAG_INPUT, to: "read" }], outputNodeId: "read" });
};

const registeredFilesDag = (): RegisteredDag => ({
  id: dagId(DAG),
  team: "eng",
  route: `/dags/${DAG}/run`,
  dag: filesDag(),
  inputSchema: z.object({ path: z.string() }),
  config: { timeout: 30_000, maxConcurrency: 2 },
  meta: { description: "reads files", version: "1.0.0" },
  loadedAt: 1000,
  sha: gitSha("abc123"),
  status: { kind: "healthy" },
  prompts: new Map(),
  modulePath: `/tmp/dags/eng/${DAG}/dag.ts`,
});

const noopLogger = { info: () => {}, warn: () => {}, error: () => {} };

describe("buildManifest and the handler publish the authority block beside the describe payload", () => {
  test("buildManifest carries the block for the DAG's own requirements inventory", () => {
    const publication = publicationOf({ ...DIRECTORY["app-registration"], ...DELEGATION });
    const built = buildManifest(registeredFilesDag(), publication);
    if (!built.ok) throw new Error(`buildManifest failed: ${built.error.kind}`);
    expect(built.value.id).toBe(DAG);
    expect(built.value.authority).toEqual({
      kind: "brokered",
      capabilities: [{ nodeId: "read", capability: FILES_READ, mode: "delegated" }],
      delegatedHeader: requiredHeader({ kind: "audience", audience: AGENT_OWN_APP }),
    });
  });

  test("GET /dags/:id/manifest answers the block over its injected publication", async () => {
    const registered = registeredFilesDag();
    const state: HostState = { phase: "ready", registry: freeze([registered], gitSha("abc123"), 1000), lastSyncAt: 1000, lastSyncSha: gitSha("abc123") };
    const publication = publicationOf({ ...DIRECTORY["agent-id"], ...DELEGATION });
    const app = new Hono<{ Variables: { hostState: HostState; authIdentity: AuthIdentity } }>();
    app.use("*", async (c, next) => {
      c.set("hostState", state);
      c.set("authIdentity", { kind: "admin" });
      await next();
    });
    app.get("/dags/:id/manifest", createManifestHandler({ logger: noopLogger, ...publication }));
    const res = await app.request(`/dags/${DAG}/manifest`);
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      id: DAG,
      authority: {
        kind: "brokered",
        capabilities: [{ nodeId: "read", capability: FILES_READ, mode: "delegated" }],
        delegatedHeader: requiredHeader({ kind: "audience", audience: BLUEPRINT }),
      },
    });
  });
});

let host: HostInstance | undefined;
let socketPath: string | undefined;

afterEach(async () => {
  if (host !== undefined) await host.shutdown();
  host = undefined;
  if (socketPath !== undefined && existsSync(socketPath)) rmSync(socketPath, { force: true });
  socketPath = undefined;
});

const filesLoader = (): ModuleLoaderPort => {
  const dag = filesDag();
  const registration: DagRegistration = {
    dag,
    inputSchema: z.object({ path: z.string() }),
    config: { timeoutMs: 5_000, maxConcurrent: 2 },
    meta: { description: "reads files", version: "1.0.0" },
  };
  const loaded: LoadResult = { id: dag.id as DagId, registration, modulePath: `/tmp/test-dags/dags/eng/${DAG}/dag.ts`, prompts: new Map(), team: "eng" };
  return {
    loadDagModule: async () => ok(loaded),
    discoverDagPaths: async () => ok([loaded.modulePath]),
    loadAll: async (): Promise<BulkLoadResult> => ({ loaded: [loaded], errors: [] }),
  };
};

/** The boot warnings of the last host bootedManifest booted. */
let bootWarnings: readonly string[] = [];

/** Boot a host over `env` and the data catalog, then GET the DAG's manifest over its socket. */
const bootedManifest = async (env: Readonly<Record<string, string | undefined>>): Promise<unknown> => {
  const socket = join(tmpdir(), `fugue-manifest-authority-${crypto.randomUUID()}.sock`);
  socketPath = socket;
  const redis = fakeRedis();
  const config = makeConfig({ REALM_JWT_ISSUER: ISSUER, AGENT_CLIENT_MAP: JSON.stringify({ [DAG]: AGENT }), ...env });
  const logger = testLogger();
  const result = await createHost({
    config,
    git: fakeGit(),
    loader: filesLoader(),
    redis: redis.port,
    sharedInfra: fakeInfra(redis.redis),
    logger,
    tenant: mkTenant("acme"),
    bind: { unix: socket },
    capabilityCatalog: DATA_CATALOG,
  });
  if (!result.ok) throw new Error(`host refused to boot: ${JSON.stringify(result.error)}`);
  host = result.value;
  bootWarnings = logger.logs.filter((l) => l.level === "warn").map((l) => l.msg);
  bootedAdminToken = config.ADMIN_TOKEN;
  const res = await fetch(`http://uds.fugue.internal/dags/${DAG}/manifest`, {
    headers: { Authorization: `Bearer ${config.ADMIN_TOKEN}` },
    unix: socket,
  } as RequestInit & { unix: string });
  expect(res.status).toBe(200);
  return res.json();
};

/** The admin token of the last host bootedManifest booted. */
let bootedAdminToken = "";

/** POST a run of the DAG to the last host bootedManifest booted, as its admin. */
const postBootedRun = async (): Promise<{ readonly status: number; readonly body: unknown }> => {
  const res = await fetch(`http://uds.fugue.internal/dags/${DAG}/run`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bootedAdminToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ path: "/reports/q3.xlsx" }),
    unix: socketPath,
  } as RequestInit & { unix: string });
  return { status: res.status, body: await res.json() };
};

describe("createHost publishes the boot catalog's modes and the configured directory's audience", () => {
  test("agent-id: the booted manifest requires the header audienced to the blueprint, over the data catalog's delegated mode", async () => {
    const body = await bootedManifest({ ...DIRECTORY["agent-id"], ...DELEGATION });
    expect(body).toMatchObject({
      authority: {
        kind: "brokered",
        capabilities: [{ nodeId: "read", capability: FILES_READ, mode: "delegated" }],
        delegatedHeader: requiredHeader({ kind: "audience", audience: BLUEPRINT }),
      },
    });
    expect(JSON.stringify(body)).not.toContain(CLIENT);
  });

  test("a DAG absent from AGENT_CLIENT_MAP: the booted manifest publishes agent-client-unmapped and the booted route refuses its run with that very refusal", async () => {
    // AGENT stays mapped (by another DAG), so the identity topology is valid; this DAG has no agent.
    const body = await bootedManifest({ ...DIRECTORY["agent-id"], ...DELEGATION, AGENT_CLIENT_MAP: JSON.stringify({ "other-dag": AGENT }) });
    expect(body).toMatchObject({ authority: { kind: "agent-client-unmapped", dagId: DAG } });
    const run = await postBootedRun();
    expect(run.status).toBe(503);
    expect(run.body).toMatchObject({ ok: false, error: "run-authority-refused", details: { refusal: { kind: "agent-client-unmapped", dagId: DAG } } });
  });

  test("app-registration: the booted manifest names the agent's own app id", async () => {
    const body = await bootedManifest({ ...DIRECTORY["app-registration"], ...DELEGATION });
    expect(body).toMatchObject({ authority: { delegatedHeader: requiredHeader({ kind: "audience", audience: AGENT_OWN_APP }) } });
  });

  test("without a realm issuer the booted host brokers nothing, refuses the header and warns once about the identity keys it ignores", async () => {
    const body = await bootedManifest({ REALM_JWT_ISSUER: undefined, ...DIRECTORY["agent-id"], ...DELEGATION });
    expect(body).toMatchObject({ authority: { kind: "unbrokered", delegatedHeader: { kind: "refused" } } });
    const ignored = bootWarnings.filter((msg) => msg.startsWith("REALM_JWT_ISSUER is unset"));
    expect(ignored).toHaveLength(1);
    expect(ignored[0]).toContain("ENTRA_BLUEPRINT_CLIENT_ID");
    expect(ignored[0]).toContain("DELEGATED_SCOPE");
  });

  test("a failed startup is the boot's answer: no wiring, no router, no manifest served", async () => {
    const socket = join(tmpdir(), `fugue-manifest-authority-${crypto.randomUUID()}.sock`);
    socketPath = socket;
    const redis = fakeRedis();
    const unavailable = { kind: "redis-unavailable", operation: "ping" } as const;
    const result = await createHost({
      config: makeConfig({ REALM_JWT_ISSUER: ISSUER, AGENT_CLIENT_MAP: JSON.stringify({ [DAG]: AGENT }), ...DIRECTORY["agent-id"], ...DELEGATION }),
      git: fakeGit(),
      loader: filesLoader(),
      redis: { ping: async () => err(unavailable) },
      sharedInfra: fakeInfra(redis.redis),
      logger: testLogger(),
      tenant: mkTenant("acme"),
      bind: { unix: socket },
      capabilityCatalog: DATA_CATALOG,
    });
    if (result.ok) host = result.value;
    expect(result).toEqual({ ok: false, error: unavailable });
    expect(existsSync(socket)).toBe(false);
  });
});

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
 *   - otherwise each brokered requirement with the owner's grant (`grantOf`,
 *     INV-2): its mode and, when delegated, the exact permissions its
 *     credential is requested for (ADR-0106), which the agent must be consented for;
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
import { existsSync } from "node:fs";
import { Hono } from "hono";
import { z } from "zod";
import { dagId, err, nodeId, ok } from "@fuguejs/framework";
import * as fc from "fast-check";
import { buildManifest, createManifestHandler } from "../../http/handlers/manifest.js";
import { manifestAuthorityOf, publishedRefusalOf } from "../../domain/manifest-authority.js";
import { agentClientIdForDag, type AuthIdentity } from "../../domain/auth.js";
import type { DagRegistration } from "../../domain/dag-registration.js";
import type { HostState } from "../../domain/host-state.js";
import { freeze } from "../../domain/registry.js";
import { planRunAuthority } from "../../domain/run-authority.js";
import type { RawCapabilityRequirement } from "../../domain/run-authority-contract.js";
import type { BulkLoadResult, LoadResult, ModuleLoaderPort } from "../../ports.js";
import { bootHarness, getAsAdmin, hostOf, postAsAdmin, warningsOf } from "../fixtures/boot-harness.js";
import { initiatorOf } from "../fixtures/delegation-fixtures.js";
import { userIdentityOf } from "../../domain/__tests__/fixtures/user-identity.js";
import {
  FILES_AGENT as AGENT,
  FILES_AGENT_APP as AGENT_OWN_APP,
  FILES_AGENT_MAP as MAPPED,
  FILES_BLUEPRINT as BLUEPRINT,
  FILES_CATALOG as DATA_CATALOG,
  FILES_DAG as DAG,
  FILES_DIRECTORY as DIRECTORY,
  FILES_ISSUER,
  FILES_READ,
  FILES_READ_PERMISSIONS,
  FILES_SHA,
  FILES_TENANT as TENANT,
  filesDag,
  filesPublicationOf as publicationOf,
  MAIL_SEND,
  registeredFilesDag,
} from "../fixtures/files-deployment.js";
import {
  DELEGATED_CLIENT as CLIENT,
  DELEGATED_SCOPE,
  DELEGATION_ENV as DELEGATION,
  deploymentEnv,
} from "../fixtures/identity-deployment-env.js";

const DAG_ID = dagId(DAG);

const UNMAPPED_DAG = dagId("unmapped-dag");

/** A user the realm and Entra both name: what a user-origin run's identity carries. */
const USER = userIdentityOf(initiatorOf("realm-user-1", "0b0b0b0b-0000-4000-8000-000000000004", TENANT), { azp: "fugue-portal" });

const requirements = (...names: readonly string[]): readonly RawCapabilityRequirement[] =>
  names.map((capability, i) => ({ nodeId: nodeId(`n${i}`), capability }));

const requiredHeader = (audience: unknown) => ({
  kind: "required",
  header: "X-Fugue-Delegated-Authorization",
  tenant: TENANT,
  audience,
  scope: DELEGATED_SCOPE,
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
    expect<unknown>(manifestAuthorityOf(publication, DAG_ID, requirements(MAIL_SEND, "http", "mycorp:widget"))).toEqual({
      kind: "brokered",
      capabilities: [{ nodeId: "n0", capability: MAIL_SEND, mode: "app" }],
      delegatedHeader: { kind: "refused" },
    });
  });

  test("agent-id: a delegated capability requires the header audienced to the blueprint, with the tenant and the delegated scope", () => {
    const publication = publicationOf({ ...DIRECTORY["agent-id"], ...DELEGATION });
    expect<unknown>(manifestAuthorityOf(publication, DAG_ID, requirements(FILES_READ, MAIL_SEND, "http"))).toEqual({
      kind: "brokered",
      capabilities: [
        { nodeId: "n0", capability: FILES_READ, mode: "delegated", permissions: FILES_READ_PERMISSIONS },
        { nodeId: "n1", capability: MAIL_SEND, mode: "app" },
      ],
      delegatedHeader: requiredHeader({ kind: "audience", audience: BLUEPRINT }),
    });
  });

  test("app-registration: a delegated capability requires the header audienced to the agent's own app id", () => {
    const publication = publicationOf({ ...DIRECTORY["app-registration"], ...DELEGATION });
    expect<unknown>(manifestAuthorityOf(publication, DAG_ID, requirements(FILES_READ))).toEqual({
      kind: "brokered",
      capabilities: [{ nodeId: "n0", capability: FILES_READ, mode: "delegated", permissions: FILES_READ_PERMISSIONS }],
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
      const publication: typeof booted = { ...booted, agentClientMap: { [DAG]: "fugue-agent-removed" } };
      const block = manifestAuthorityOf(publication, DAG_ID, requirements(FILES_READ));
      expect<unknown>(block).toEqual({
        kind: "brokered",
        capabilities: [{ nodeId: "n0", capability: FILES_READ, mode: "delegated", permissions: FILES_READ_PERMISSIONS }],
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
      expect<unknown>(admitted).toEqual(err(manifestAuthorityOf(publication, UNMAPPED_DAG, reqs)));
    }
  });

  test("a dark delegation leg publishes delegation-unconfigured for a delegated capability, never an audience", () => {
    for (const model of ["agent-id", "app-registration"] as const) {
      const block = manifestAuthorityOf(publicationOf(DIRECTORY[model]), DAG_ID, requirements(FILES_READ));
      expect<unknown>(block).toEqual({
        kind: "brokered",
        capabilities: [{ nodeId: "n0", capability: FILES_READ, mode: "delegated", permissions: FILES_READ_PERMISSIONS }],
        delegatedHeader: { kind: "delegation-unconfigured" },
      });
    }
  });

  test("a dark Entra leg publishes delegation-unconfigured for a delegated capability", () => {
    const tenantOnly = publicationOf(deploymentEnv({ agentClientMap: MAPPED }, { ENTRA_TENANT_ID: TENANT }));
    expect(manifestAuthorityOf(tenantOnly, DAG_ID, requirements(FILES_READ))).toHaveProperty("delegatedHeader", {
      kind: "delegation-unconfigured",
    });
  });

  test("a DAG with an unknown capability publishes the capability-unknown requirements it would be refused for, not a mode", () => {
    const publication = publicationOf({ ...DIRECTORY["agent-id"], ...DELEGATION });
    expect<unknown>(manifestAuthorityOf(publication, DAG_ID, requirements(FILES_READ, "msgraph:calendar.read", "http", "MSGRAPH:mail.send"))).toEqual({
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

  test("over generated DAGs and both models, an admin's admission and the manifest agree: its pre-caller refusal is published, every other run publishes the brokered block", async () => {
    const publications = {
      "agent-id": publicationOf({ ...DIRECTORY["agent-id"], ...DELEGATION }),
      "app-registration": publicationOf({ ...DIRECTORY["app-registration"], ...DELEGATION }),
    } as const;
    await fc.assert(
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

const noopLogger = { info: () => {}, warn: () => {}, error: () => {} };

describe("buildManifest and the handler publish the authority block beside the describe payload", () => {
  test("buildManifest carries the block for the DAG's own requirements inventory", () => {
    const publication = publicationOf({ ...DIRECTORY["app-registration"], ...DELEGATION });
    const built = buildManifest(registeredFilesDag(), publication);
    if (!built.ok) throw new Error(`buildManifest failed: ${built.error.kind}`);
    expect(built.value.id).toBe(DAG);
    expect<unknown>(built.value.authority).toEqual({
      kind: "brokered",
      capabilities: [{ nodeId: "read", capability: FILES_READ, mode: "delegated", permissions: FILES_READ_PERMISSIONS }],
      delegatedHeader: requiredHeader({ kind: "audience", audience: AGENT_OWN_APP }),
    });
  });

  test("GET /dags/:id/manifest answers the block over its injected publication", async () => {
    const registered = registeredFilesDag();
    const state: HostState = { phase: "ready", registry: freeze([registered], FILES_SHA, 1000), lastSyncAt: 1000, lastSyncSha: FILES_SHA };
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
        capabilities: [{ nodeId: "read", capability: FILES_READ, mode: "delegated", permissions: FILES_READ_PERMISSIONS }],
        delegatedHeader: requiredHeader({ kind: "audience", audience: BLUEPRINT }),
      },
    });
  });
});

const harness = bootHarness("fugue-manifest-authority");
afterEach(harness.teardown);

const filesLoader = (): ModuleLoaderPort => {
  const dag = filesDag();
  const registration: DagRegistration = {
    dag,
    inputSchema: z.object({ path: z.string() }),
    config: { timeoutMs: 5_000, maxConcurrent: 2 },
    meta: { description: "reads files", version: "1.0.0" },
  };
  const loaded: LoadResult = { id: DAG_ID, registration, modulePath: `/tmp/test-dags/dags/eng/${DAG}/dag.ts`, prompts: new Map(), team: "eng" };
  return {
    loadDagModule: async () => ok(loaded),
    discoverDagPaths: async () => ok([loaded.modulePath]),
    loadAll: async (): Promise<BulkLoadResult> => ({ loaded: [loaded], errors: [] }),
  };
};

/** One booted host: the DAG's manifest as its admin reads it, the boot warnings, and a run of the DAG as its admin. */
type BootedHost = {
  readonly manifest: unknown;
  readonly warnings: readonly string[];
  readonly run: () => Promise<{ readonly status: number; readonly body: unknown }>;
};

/** The host env a booted row starts from: brokered over FILES_ISSUER and the files deployment; `env` overrides either. */
const bootEnv = (env: Readonly<Record<string, string | undefined>>) => ({ REALM_JWT_ISSUER: FILES_ISSUER, ...env });

/** Boot a host over `env` and the data catalog, then GET the DAG's manifest over its socket. */
const bootHost = async (env: Readonly<Record<string, string | undefined>>): Promise<BootedHost> => {
  const booted = await harness.boot({ env: bootEnv(env), loader: filesLoader(), capabilityCatalog: DATA_CATALOG });
  hostOf(booted);
  const res = await getAsAdmin(booted, `/dags/${DAG}/manifest`);
  expect(res.status).toBe(200);
  return {
    manifest: await res.json(),
    warnings: warningsOf(booted),
    run: async () => {
      const ran = await postAsAdmin(booted, `/dags/${DAG}/run`, { path: "/reports/q3.xlsx" });
      return { status: ran.status, body: await ran.json() };
    },
  };
};

describe("createHost publishes the boot catalog's modes and the configured directory's audience", () => {
  test("agent-id: the booted manifest requires the header audienced to the blueprint, over the data catalog's delegated mode", async () => {
    const { manifest: body } = await bootHost({ ...DIRECTORY["agent-id"], ...DELEGATION });
    expect(body).toMatchObject({
      authority: {
        kind: "brokered",
        capabilities: [{ nodeId: "read", capability: FILES_READ, mode: "delegated", permissions: FILES_READ_PERMISSIONS }],
        delegatedHeader: requiredHeader({ kind: "audience", audience: BLUEPRINT }),
      },
    });
    expect(JSON.stringify(body)).not.toContain(CLIENT);
  });

  test("a DAG absent from AGENT_CLIENT_MAP: the booted manifest publishes agent-client-unmapped and the booted route refuses its run with that very refusal", async () => {
    // AGENT stays mapped (by another DAG), so the identity topology is valid; this DAG has no agent.
    const booted = await bootHost({ ...DIRECTORY["agent-id"], ...DELEGATION, AGENT_CLIENT_MAP: JSON.stringify({ "other-dag": AGENT }) });
    expect(booted.manifest).toMatchObject({ authority: { kind: "agent-client-unmapped", dagId: DAG } });
    const run = await booted.run();
    expect(run.status).toBe(503);
    expect(run.body).toMatchObject({ ok: false, error: "run-authority-refused", details: { refusal: { kind: "agent-client-unmapped", dagId: DAG } } });
  });

  test("app-registration: the booted manifest names the agent's own app id", async () => {
    const { manifest: body } = await bootHost({ ...DIRECTORY["app-registration"], ...DELEGATION });
    expect(body).toMatchObject({ authority: { delegatedHeader: requiredHeader({ kind: "audience", audience: AGENT_OWN_APP }) } });
  });

  test("without a realm issuer the booted host brokers nothing, refuses the header and warns once about the identity keys it ignores", async () => {
    const booted = await bootHost({ REALM_JWT_ISSUER: undefined, ...DIRECTORY["agent-id"], ...DELEGATION });
    expect(booted.manifest).toMatchObject({ authority: { kind: "unbrokered", delegatedHeader: { kind: "refused" } } });
    const ignored = booted.warnings.filter((msg) => msg.startsWith("REALM_JWT_ISSUER is unset"));
    expect(ignored).toHaveLength(1);
    expect(ignored[0]).toContain("ENTRA_AGENT_BLUEPRINTS");
    expect(ignored[0]).toContain("DELEGATED_SCOPE");
  });

  test("a failed startup is the boot's answer: no wiring, no router, no manifest served", async () => {
    const unavailable = { kind: "redis-unavailable", operation: "ping" } as const;
    const booted = await harness.boot({
      env: bootEnv({ ...DIRECTORY["agent-id"], ...DELEGATION }),
      loader: filesLoader(),
      redis: { ping: async () => err(unavailable) },
      capabilityCatalog: DATA_CATALOG,
    });
    expect(booted.result).toEqual({ ok: false, error: unavailable });
    expect(existsSync(booted.socket)).toBe(false);
  });
});

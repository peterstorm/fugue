/**
 * The wire @fuguejs/delegation-client reads, as the host serves it (ADR-0110).
 *
 * The browser client may not import the host, so the contract between them is
 * a golden file of whole response bodies,
 * `packages/delegation-client/src/__tests__/fixtures/host-wire.json`. This test
 * serves each body through the real handlers over one fixed deployment (the
 * files DAG under agent-id) and requires it to equal the golden one. The
 * client's own tests parse the same file. So a change to what the host
 * publishes fails here until the golden file is regenerated
 * (`UPDATE_WIRE_GOLDEN=1 bun test delegation-client-wire`), and the client's
 * tests then judge whether the client still reads it.
 *
 *   - GET /dags/:id/manifest (createManifestHandler): delegation required with
 *     a named audience, required for an agent the directory lost
 *     (agent-unmapped), a dark delegation leg (delegation-unconfigured), and an
 *     unbrokered host (refused).
 *   - GET /runs/:runId (createGetRunHandler over the real HITL service, the
 *     audience from composeRunAuthorityWiring's delegatedAudience): a parked
 *     run whose window is open with a named audience, open with the claims
 *     challenge Entra asked for (ADR-0111), open with each gap, and closed.
 *   - A run start or re-authorization refused for a step-up: Entra's
 *     on-behalf-of answer with a claims challenge, through the classifier and
 *     the refusal projection, answered by runAuthorityRefusedResponse.
 *   - Parity: the open block names exactly the tenant, audience and scope the
 *     manifest's required header names for the same agent.
 *   - A gap names no tenant, scope or claims: a refusal's challenge rides only
 *     beside a named audience.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { dagId, nodeId, noopTracer, runId } from "@fuguejs/framework";
import { CA_CLAIMS } from "../domain/__tests__/fixtures/claims-challenge.js";
import { runAuthorityRefusalOf } from "../domain/acquisition-fault.js";
import { classifyTokenEndpointError } from "../domain/token-endpoint-error.js";
import { runAuthorityRefusedResponse } from "../http/run-authority-refused-response.js";
import { composeRunAuthorityWiring, type RunAuthorityWiring } from "../adapters/run-authority-wiring.js";
import { CAPABILITY_CATALOG } from "../domain/capability-catalog.js";
import { markTeam, type AuthIdentity } from "../domain/auth.js";
import { openDelegationWindow } from "../domain/delegated-custody.js";
import { parseCustodySeconds } from "../domain/__tests__/fixtures/custody-seconds.js";
import { durationOfSeconds, epochMsOf } from "../domain/duration.js";
import type { HostState } from "../domain/host-state.js";
import { freeze } from "../domain/registry.js";
import type { IdentityTransports, RunAuthority } from "../domain/run-authority-contract.js";

import type { ManifestPublication } from "../domain/manifest-authority.js";
import { tenantId } from "../domain/tenant-id.js";
import { createInMemoryRunLeaseAuthority, createInMemoryRunStore } from "../hitl/adapters/run-store.js";
import { createManifestHandler } from "../http/handlers/manifest.js";
import { createCapturingLogger } from "./acceptance/support/capturing-sinks.js";
import { createInMemoryRedis } from "./acceptance/support/in-memory-redis.js";
import { agentOf, delegatingAccessFor, initiatorOf, required } from "./fixtures/delegation-fixtures.js";
import {
  FILES_AGENT,
  FILES_DAG,
  FILES_DIRECTORY,
  FILES_ISSUER,
  FILES_SHA,
  FILES_TENANT,
  filesPublicationOf,
  registeredFilesDag,
} from "./fixtures/files-deployment.js";
import { catalogOf, configOf, DELEGATION_ENV } from "./fixtures/identity-deployment-env.js";
import { hitlServiceOf, parkRun, runsAppOver, type AwaitingReauthorization } from "./fixtures/parked-run.js";

const GOLDEN = join(import.meta.dir, "../../../delegation-client/src/__tests__/fixtures/host-wire.json");
const REMOVED_AGENT = "fugue-agent-removed";
const DELEGATING_ENV = { ...FILES_DIRECTORY["agent-id"], ...DELEGATION_ENV };
const DARK_ENV = FILES_DIRECTORY["agent-id"];

// ── GET /dags/:id/manifest ───────────────────────────────────────────────────

const noopLogger = { info: () => {}, warn: () => {}, error: () => {} };

const manifestBody = async (publication: ManifestPublication): Promise<unknown> => {
  const state: HostState = { phase: "ready", registry: freeze([registeredFilesDag()], FILES_SHA, 1000), lastSyncAt: 1000, lastSyncSha: FILES_SHA };
  const app = new Hono<{ Variables: { hostState: HostState; authIdentity: AuthIdentity } }>();
  app.use("*", async (c, next) => {
    c.set("hostState", state);
    c.set("authIdentity", { kind: "admin" });
    await next();
  });
  app.get("/dags/:id/manifest", createManifestHandler({ logger: noopLogger, ...publication }));
  const res = await app.request(`/dags/${FILES_DAG}/manifest`);
  if (res.status !== 200) throw new Error(`the manifest answered ${res.status}`);
  return res.json();
};

// ── GET /runs/:runId of a parked run ─────────────────────────────────────────

const T = 1_900_000_000_000;
const WINDOW_SEC = 600;
const DEADLINE = T + WINDOW_SEC * 1000;
const PARKED = { kind: "awaiting-reauthorization", nodeId: nodeId("read"), capability: "msgraph:files.read", reason: "refused" } as const;
const ROUTED = required(tenantId("acme"), "routed tenant");

/** The audience is a configuration answer: no network edge is ever reached. */
const unreachedEdge = async (): Promise<never> => {
  throw new Error("delegatedAudience reaches no network edge");
};
const TRANSPORTS: IdentityTransports = { realmToken: { post: unreachedEdge }, entraToken: { post: unreachedEdge }, entraJwks: unreachedEdge, graph: { request: unreachedEdge } };

/** The run-authority wiring a host booted over `env` composes. */
const wiringOf = (env: Readonly<Record<string, string>>): RunAuthorityWiring => {
  const composed = composeRunAuthorityWiring({
    config: configOf({ ...env, REALM_JWT_ISSUER: FILES_ISSUER, KEYCLOAK_AGENT_CLIENT_CREDENTIALS: JSON.stringify({ [FILES_AGENT]: { clientId: "kc", clientSecret: "s" } }) }),
    catalog: catalogOf(CAPABILITY_CATALOG),
    redis: createInMemoryRedis().redis,
    routedTenant: ROUTED,
    transports: TRANSPORTS,
    logger: createCapturingLogger(),
    tracer: noopTracer,
    audit: createCapturingLogger(),
    now: () => epochMsOf(T),
  });
  if (!composed.ok) throw new Error(`the deployment was refused: ${JSON.stringify(composed.error)}`);
  return composed.value;
};

/** A delegated run of `agent`, its custody window open until DEADLINE. */
const delegatedAuthorityOf = (agent: string): RunAuthority => ({
  kind: "user-delegated",
  agentClientId: agentOf(agent),
  initiator: initiatorOf("realm-user-wire", "0d0d0d0d-0000-4000-8000-000000000006", FILES_TENANT),
  access: delegatingAccessFor(catalogOf({ [PARKED.capability]: { authority: "delegated", resource: "graph", permissions: ["Files.Read"] } }), [
    { nodeId: PARKED.nodeId, capability: PARKED.capability },
  ]),
  delegation: openDelegationWindow(epochMsOf(T), durationOfSeconds(WINDOW_SEC), required(parseCustodySeconds(WINDOW_SEC, 3600), "custody max")),
});

/** GET /runs/:runId of a run of `agent` parked awaiting re-authorization, polled at `at`, its audience from `wiring`. */
const parkedRunBody = async (agent: string, wiring: RunAuthorityWiring, at: number, parked: AwaitingReauthorization = PARKED): Promise<unknown> => {
  const leases = createInMemoryRunLeaseAuthority();
  const runStore = createInMemoryRunStore(leases, () => T);
  const id = runId(`parked-${agent}`);
  await parkRun({
    runStore,
    create: { runId: id, dagId: dagId(FILES_DAG), ownerTeam: markTeam("eng"), authority: delegatedAuthorityOf(agent), atMs: T },
    lease: () => leases.acquire(id, "parking-worker"),
    parked,
  });
  const service = hitlServiceOf({ runStore, clock: () => at, runAuthority: { delegatedAudience: wiring.delegatedAudience }, runTtl: durationOfSeconds(WINDOW_SEC), tenant: ROUTED });
  const res = await runsAppOver(service, { kind: "admin" }).request(`/runs/${id}`);
  if (res.status !== 200) throw new Error(`the run status answered ${res.status}`);
  return res.json();
};

// ── A refusal that asks for a step-up ────────────────────────────────────────

/** Entra refusing on-behalf-of for a Conditional Access policy, classified and projected as the host does, then answered. */
const stepUpRefusalBody = async (): Promise<unknown> => {
  const fault = classifyTokenEndpointError({
    hop: "entra",
    grant: "on-behalf-of",
    failure: { kind: "status", status: 400, error: "interaction_required", errorCodes: [50076], claims: CA_CLAIMS },
  });
  if (fault.kind !== "reauthorization-required") throw new Error(`the step-up classified as ${fault.kind}`);
  const app = new Hono();
  app.post("/dags/:id/run", (c) => runAuthorityRefusedResponse(c, runAuthorityRefusalOf(fault), { dagId: dagId(FILES_DAG) }, undefined));
  const res = await app.request(`/dags/${FILES_DAG}/run`, { method: "POST" });
  if (res.status !== 403) throw new Error(`the step-up refusal answered ${res.status}`);
  return res.json();
};

// ── The bodies, and the golden file ──────────────────────────────────────────

const servedWire = async () => {
  const delegating = filesPublicationOf(DELEGATING_ENV);
  const wiring = wiringOf(DELEGATING_ENV);
  return {
    manifest: {
      required: await manifestBody(delegating),
      agentUnmapped: await manifestBody({ ...delegating, agentClientMap: { [FILES_DAG]: REMOVED_AGENT } }),
      delegationUnconfigured: await manifestBody(filesPublicationOf(DARK_ENV)),
      unbrokered: await manifestBody(filesPublicationOf(DELEGATING_ENV, { realmIssuer: undefined })),
    },
    runStatus: {
      open: await parkedRunBody(FILES_AGENT, wiring, T),
      openSteppedUp: await parkedRunBody(FILES_AGENT, wiring, T, { ...PARKED, claims: CA_CLAIMS }),
      // #73: a run whose custody record was present but could not be opened says so.
      openCustodyUnopenable: await parkedRunBody(FILES_AGENT, wiring, T, { ...PARKED, reason: "custody-unopenable" }),
      openAgentUnmapped: await parkedRunBody(REMOVED_AGENT, wiring, T),
      openDelegationUnconfigured: await parkedRunBody(FILES_AGENT, wiringOf(DARK_ENV), T),
      closed: await parkedRunBody(FILES_AGENT, wiring, DEADLINE),
      closedSteppedUp: await parkedRunBody(FILES_AGENT, wiring, DEADLINE, { ...PARKED, claims: CA_CLAIMS }),
    },
    refusal: {
      stepUp: await stepUpRefusalBody(),
    },
  };
};

describe("the wire @fuguejs/delegation-client reads is the wire the host serves", () => {
  test("every manifest and run-status body equals the golden one the client's tests parse", async () => {
    const served = await servedWire();
    if (process.env["UPDATE_WIRE_GOLDEN"] === "1") writeFileSync(GOLDEN, `${JSON.stringify(served, null, 2)}\n`);
    const golden: unknown = JSON.parse(readFileSync(GOLDEN, "utf8"));
    expect(served).toEqual(golden as typeof served);
  });

  test("parity: the open block names the tenant, audience and scope the manifest requires for the same agent", async () => {
    const served = await servedWire();
    expect(served.manifest.required).toMatchObject({ authority: { delegatedHeader: { kind: "required" } } });
    const header = (served.manifest.required as { authority: { delegatedHeader: { tenant: string; audience: { audience: string }; scope: string } } }).authority.delegatedHeader;
    expect(served.runStatus.open).toMatchObject({
      data: { reauthorization: { window: "open", tenant: header.tenant, audience: header.audience.audience, scope: header.scope } },
    });
  });

  test("a gap names neither tenant nor scope: the host states them exactly when it names the audience", async () => {
    const served = await servedWire();
    for (const gap of [served.runStatus.openAgentUnmapped, served.runStatus.openDelegationUnconfigured]) {
      expect(gap).toMatchObject({ data: { reauthorization: { window: "open", audience: { kind: expect.any(String) } } } });
      expect(gap).not.toMatchObject({ data: { reauthorization: { tenant: expect.anything() } } });
      expect(gap).not.toMatchObject({ data: { reauthorization: { scope: expect.anything() } } });
    }
  });

  test("a gap names no claims either: a run parked on a refusal that named a challenge presents it only beside a named audience", async () => {
    const wiring = wiringOf(DELEGATING_ENV);
    const steppedUp = { ...PARKED, claims: CA_CLAIMS };
    const named = await parkedRunBody(FILES_AGENT, wiring, T, steppedUp);
    expect(named).toMatchObject({ data: { reauthorization: { window: "open", audience: expect.any(String), claims: CA_CLAIMS } } });
    for (const gap of [
      await parkedRunBody(REMOVED_AGENT, wiring, T, steppedUp),
      await parkedRunBody(FILES_AGENT, wiringOf(DARK_ENV), T, steppedUp),
    ]) {
      expect(gap).toMatchObject({ data: { reauthorization: { window: "open", audience: { kind: expect.any(String) } } } });
      const block = (gap as { data: { reauthorization: Record<string, unknown> } }).data.reauthorization;
      expect(Object.hasOwn(block, "claims")).toBe(false);
      expect(JSON.stringify(gap)).not.toContain("capolids");
    }
  });
});

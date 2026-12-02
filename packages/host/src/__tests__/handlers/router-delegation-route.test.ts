/**
 * The real `createRouter` mounts the routes the agent identity redesign added:
 *
 *   - POST /runs/:runId/delegation (AD-13): the initiator's re-authorization of a
 *     parked run. Registered before the custom-route POST fallback, so a request
 *     reaches the run service's `reauthorizeRun` and is never swallowed as a
 *     custom DAG route (which would 404, or run a DAG registered at that path).
 *   - GET /dags/:id/manifest: published from the router's `brokering` and
 *     `agentClientMap` deps (IN-21), the same boot values admission reads.
 *
 * The handler-level tests mount the handlers on hand-built Hono apps; these rows
 * guard the router's own registration of them.
 */

import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { createFetchNode, DAG_INPUT, dagId, defineDagFromArray, err, gitSha, ok, runId as mkRunId } from "@fuguejs/framework";
import type { DagId, RunId } from "@fuguejs/framework";
import { createRouter, type RouterDeps } from "../../http/router.js";
import { createInMemoryTokenStore } from "../../adapters/token-store.js";
import { initConcurrency } from "../../domain/concurrency.js";
import { initCircuit } from "../../domain/circuit-breaker.js";
import type { CircuitState } from "../../domain/circuit-breaker.js";
import type { HostState } from "../../domain/host-state.js";
import { freeze, type RegisteredDag } from "../../domain/registry.js";
import { brokeringOf, planAuthorityLegs } from "../../domain/authority-legs.js";
import { loadCapabilityCatalog } from "../../domain/capability-catalog.js";
import { parseHostConfig } from "../../domain/config.js";
import type { AgentClientMap } from "../../domain/auth.js";
import type { BrokeringNow, CapabilityCatalog } from "../../domain/run-authority-contract.js";
import type { HitlRunService, ReauthorizationPresentation } from "../../hitl/service.js";
import { revealSecret } from "../../domain/redacted-secret.js";

const ADMIN_TOKEN = "admin-secret-token-long-enough";
const SHA = gitSha("a".repeat(40));
const noopLogger = { info: () => {}, warn: () => {}, error: () => {} };
const JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJlX2J5dGVz";
const RUN_ID = "run-parked-1";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const ISSUER = "https://kc.example.test/realms/fugue-platform";
const TENANT = "3f6c1a52-8d4e-4b7a-9c21-5e0d7f8a9b10";
const BLUEPRINT = "b1b1b1b1-0000-4000-8000-000000000001";
const AGENT = "fugue-agent-files";
const AGENT_OWN_APP = "a1a1a1a1-0000-4000-8000-000000000002";
const DAG = "files-dag";
const FILES_READ = "msgraph:files.read";

/** The host config a brokered agent-id host boots with: realm issuer, Entra directory and delegation leg. */
const brokeredPublication = (): { readonly brokering: BrokeringNow; readonly agentClientMap: AgentClientMap } => {
  const config = parseHostConfig({
    DAGS_REPO_URL: "https://example.com/dags.git",
    REDIS_URL: "redis://localhost:6379",
    ADMIN_TOKEN,
    ANTHROPIC_API_KEY: "sk-ant-test",
    AGENT_CLIENT_MAP: JSON.stringify({ [DAG]: AGENT }),
    ENTRA_TENANT_ID: TENANT,
    ENTRA_AGENT_IDENTITIES: JSON.stringify({ [AGENT]: AGENT_OWN_APP }),
    ENTRA_IDENTITY_MODEL: "agent-id",
    ENTRA_BLUEPRINT_CLIENT_ID: BLUEPRINT,
    DELEGATED_CUSTODY_KEYS: JSON.stringify({ active: "k1", keys: { k1: Buffer.alloc(32, 7).toString("base64") } }),
    DELEGATED_CLIENT_APPS: "c0ffee00-1234-4abc-8def-0123456789ab",
    DELEGATED_SCOPE: "access_agent",
  });
  if (!config.ok) throw new Error(`fixture config invalid: ${JSON.stringify(config.error)}`);
  const legs = planAuthorityLegs(config.value, ISSUER);
  if (!legs.ok) throw new Error(`fixture legs refused: ${JSON.stringify(legs.error)}`);
  const catalog: CapabilityCatalog = (() => {
    const loaded = loadCapabilityCatalog({ [FILES_READ]: { authority: "delegated", resource: "graph" } });
    if (!loaded.ok) throw new Error(`fixture catalog refused: ${JSON.stringify(loaded.error)}`);
    return loaded.value;
  })();
  return { brokering: brokeringOf(ISSUER, legs.value, catalog), agentClientMap: config.value.AGENT_CLIENT_MAP };
};

const filesDag = () =>
  defineDagFromArray({
    id: DAG,
    nodes: [
      createFetchNode({
        id: "read",
        inputSchema: z.object({ path: z.string() }),
        outputSchema: z.object({ bytes: z.number() }),
        requires: [FILES_READ, "http"] as const,
        fetch: async () => ok({ bytes: 1 }),
      }),
    ],
    edges: [{ from: DAG_INPUT, to: "read" }],
    outputNodeId: "read",
  });

/** A registered DAG; `route` overrides its custom route (the fallback resolves a POST to it). */
const registeredDag = (route: string): RegisteredDag => ({
  id: dagId(DAG),
  team: "eng",
  route,
  dag: filesDag(),
  inputSchema: z.object({ path: z.string() }),
  config: { timeout: 30_000, maxConcurrency: 2 },
  meta: { description: "reads files", version: "1.0.0" },
  loadedAt: 1000,
  sha: SHA,
  status: { kind: "healthy" },
  prompts: new Map(),
  modulePath: `/tmp/dags/eng/${DAG}/dag.ts`,
});

const readyState = (dags: readonly RegisteredDag[]): HostState => ({
  phase: "ready",
  registry: freeze(dags, SHA, Date.now()),
  lastSyncAt: Date.now(),
  lastSyncSha: SHA,
});

/** What reached the run seams: each re-authorization presentation, and each DAG run admission. */
type Recorded = {
  readonly reauthorizations: { readonly runId: RunId; readonly presentation: ReauthorizationPresentation }[];
  readonly admitted: DagId[];
};

const unexpected = (seam: string) => async (): Promise<never> => {
  throw new Error(`${seam} is not reached by these rows`);
};

/** A run service whose only live method is `reauthorizeRun`: it records the presentation and accepts it. */
const recordingHitl = (recorded: Recorded): HitlRunService => ({
  startRun: unexpected("startRun"),
  processRun: unexpected("processRun"),
  recordApproval: unexpected("recordApproval"),
  reauthorizeRun: async (runId, presentation) => {
    recorded.reauthorizations.push({ runId, presentation });
    return ok(undefined);
  },
  reconcileActiveRuns: unexpected("reconcileActiveRuns"),
  getRun: unexpected("getRun"),
});

const routerDeps = (
  dags: readonly RegisteredDag[],
  recorded: Recorded,
  publication: { readonly brokering: BrokeringNow; readonly agentClientMap: AgentClientMap } = {
    brokering: { kind: "unbrokered" },
    agentClientMap: {},
  },
): RouterDeps => {
  const tokenStore = createInMemoryTokenStore();
  let concurrency = initConcurrency(50, 10);
  const circuits = new Map<DagId, CircuitState>();
  return {
    getHostState: () => readyState(dags),
    hitl: recordingHitl(recorded),
    // A DAG run reaching admission is recorded and refused (400), so a request the
    // custom-route fallback swallowed is visible in both the record and the status.
    admitRunAuthority: async (_identity, registered) => {
      recorded.admitted.push(registered.id);
      return err({ kind: "delegated-token-unexpected" });
    },
    runAuthority: { withEstablishedAuthority: unexpected("withEstablishedAuthority") },
    createContext: unexpected("createContext"),
    executeDag: unexpected("executeDag"),
    getConcurrency: () => concurrency,
    setConcurrency: (s) => { concurrency = s; },
    circuit: {
      get: (id) => circuits.get(id) ?? initCircuit(Date.now()),
      set: (id, s) => { circuits.set(id, s); },
    },
    circuitConfig: { threshold: 5, windowMs: 60_000 },
    clock: Date.now,
    newRunId: () => mkRunId("run-new"),
    adminToken: ADMIN_TOKEN,
    tokenStore,
    adminHandlerDeps: { tokenStore, clock: Date.now, generateRandomBytes: () => new Uint8Array(32) },
    capabilityHealthDeps: { getHandles: () => [] },
    logger: noopLogger,
    ...publication,
  };
};

const newRecorded = (): Recorded => ({ reauthorizations: [], admitted: [] });

const postDelegation = (app: ReturnType<typeof createRouter>, headers: Readonly<Record<string, string>>) =>
  app.request(`/runs/${RUN_ID}/delegation`, { method: "POST", headers: { ...headers } });

// ── POST /runs/:runId/delegation ─────────────────────────────────────────────

describe("createRouter — POST /runs/:runId/delegation (AD-13)", () => {
  it("registers POST /runs/:runId/delegation before the custom-route fallback", async () => {
    const recorded = newRecorded();
    // A DAG whose custom route IS the delegation path: were the delegation route
    // missing or registered after the POST fallback, the fallback would resolve
    // the request to this DAG and run it through admission instead.
    const app = createRouter(routerDeps([registeredDag(`/runs/${RUN_ID}/delegation`)], recorded));

    const res = await postDelegation(app, {
      Authorization: `Bearer ${ADMIN_TOKEN}`,
      "X-Fugue-Delegated-Authorization": `Bearer ${JWT}`,
    });

    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, data: { runId: RUN_ID, status: "reauthorized" }, runId: RUN_ID });
    expect(recorded.admitted).toEqual([]);
    expect(recorded.reauthorizations).toHaveLength(1);
    const [call] = recorded.reauthorizations;
    expect(call?.runId).toBe(mkRunId(RUN_ID));
    expect(call?.presentation.identity).toEqual({ kind: "admin" });
    const header = call?.presentation.header;
    expect(header?.kind).toBe("present");
    expect(header?.kind === "present" ? revealSecret(header.token) : undefined).toBe(JWT);
  });

  it("reaches the run service, not the 404 custom-route answer, when no DAG claims the path", async () => {
    const recorded = newRecorded();
    const app = createRouter(routerDeps([], recorded));

    const res = await postDelegation(app, { Authorization: `Bearer ${ADMIN_TOKEN}` });

    expect(res.status).toBe(202);
    expect(recorded.reauthorizations).toHaveLength(1);
    expect(recorded.reauthorizations[0]?.presentation.header).toEqual({ kind: "absent" });
  });

  it("sits behind the auth middleware: an unauthenticated presentation is 401 and never reaches the service", async () => {
    const recorded = newRecorded();
    const app = createRouter(routerDeps([], recorded));

    const res = await postDelegation(app, { "X-Fugue-Delegated-Authorization": `Bearer ${JWT}` });

    expect(res.status).toBe(401);
    expect(recorded.reauthorizations).toEqual([]);
  });
});

// ── GET /dags/:id/manifest ───────────────────────────────────────────────────

describe("createRouter — GET /dags/:id/manifest publishes from the router's brokering and agentClientMap", () => {
  it("a brokered router publishes the DAG's modes and the delegated header audienced to its agent", async () => {
    const app = createRouter(routerDeps([registeredDag(`/dags/${DAG}/run`)], newRecorded(), brokeredPublication()));

    const res = await app.request(`/dags/${DAG}/manifest`, { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } });

    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      id: DAG,
      authority: {
        kind: "brokered",
        capabilities: [{ nodeId: "read", capability: FILES_READ, mode: "delegated" }],
        delegatedHeader: {
          kind: "required",
          header: "X-Fugue-Delegated-Authorization",
          tenant: TENANT,
          audience: { kind: "audience", audience: BLUEPRINT },
          scope: "access_agent",
        },
      },
    });
  });

  it("the same router over an agentClientMap without the DAG publishes the agent-client-unmapped refusal", async () => {
    const publication = { ...brokeredPublication(), agentClientMap: {} };
    const app = createRouter(routerDeps([registeredDag(`/dags/${DAG}/run`)], newRecorded(), publication));

    const res = await app.request(`/dags/${DAG}/manifest`, { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } });

    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ id: DAG, authority: { kind: "agent-client-unmapped", dagId: DAG } });
  });

  it("an unbrokered router publishes no mode and refuses the delegated header", async () => {
    const app = createRouter(routerDeps([registeredDag(`/dags/${DAG}/run`)], newRecorded()));

    const res = await app.request(`/dags/${DAG}/manifest`, { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } });

    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ id: DAG, authority: { kind: "unbrokered", delegatedHeader: { kind: "refused" } } });
  });
});

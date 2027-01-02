/**
 * The real `createRouter` mounts the routes the agent identity redesign added:
 *
 *   - POST /runs/:runId/delegation (AD-13): the initiator's re-authorization of a
 *     parked run. Registered before the custom-route POST fallback, so a request
 *     reaches the run service's `reauthorizeRun` and is never swallowed as a
 *     custom DAG route (which would 404, or run a DAG registered at that path).
 *   - GET /dags/:id/manifest: published from the router's `brokering` and
 *     `agentClientMap` deps (IN-21), the same boot values admission reads.
 *   - GET /reviews (ADR-0142): the open reviews, behind authentication.
 *   - GET /review (ADR-0124): the review page, before authentication.
 *
 * The handler-level tests mount the handlers on hand-built Hono apps; these rows
 * guard the router's own registration of them.
 */

import { describe, expect, it } from "bun:test";
import { err, ok, runId as mkRunId } from "@fuguejs/framework";
import type { DagId, RunId } from "@fuguejs/framework";
import { createRouter } from "../../http/router.js";
import type { RouterDeps } from "../../http/router.js";
import { reviewPageDocumentOf } from "../../http/review-page.js";
import { createInMemoryTokenStore } from "../../adapters/token-store.js";
import { initConcurrency } from "../../domain/concurrency.js";
import { initCircuit } from "../../domain/circuit-breaker.js";
import type { CircuitState } from "../../domain/circuit-breaker.js";
import type { HostState } from "../../domain/host-state.js";
import { freeze } from "../../domain/registry.js";
import type { RegisteredDag } from "../../domain/registry.js";
import type { ManifestPublication } from "../../domain/manifest-authority.js";
import type { HitlRunService } from "../../hitl/service.js";
import type { ReauthorizationPresentation } from "../../hitl/run-service-contract.js";
import { revealSecret } from "../../domain/redacted-secret.js";
import {
  FILES_BLUEPRINT,
  FILES_DAG as DAG,
  FILES_DIRECTORY,
  FILES_READ,
  FILES_SHA as SHA,
  FILES_TENANT,
  filesPublicationOf,
  registeredFilesDag as registeredDag,
} from "../fixtures/files-deployment.js";
import { DELEGATION_ENV } from "../fixtures/identity-deployment-env.js";

const ADMIN_TOKEN = "admin-secret-token-long-enough";
const noopLogger = { info: () => {}, warn: () => {}, error: () => {} };
const JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJlX2J5dGVz";
const RUN_ID = "run-parked-1";

// ── Fixtures ─────────────────────────────────────────────────────────────────

/** The publication a brokered agent-id host boots with: realm issuer, Entra directory and delegation leg. */
const brokeredPublication = (): ManifestPublication => filesPublicationOf({ ...FILES_DIRECTORY["agent-id"], ...DELEGATION_ENV });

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
  cancelRun: unexpected("cancelRun"),
  reauthorizeRun: async (runId, presentation) => {
    recorded.reauthorizations.push({ runId, presentation });
    return ok(undefined);
  },
  reconcileActiveRuns: unexpected("reconcileActiveRuns"),
  getRun: unexpected("getRun"),
  readReview: unexpected("readReview"),
  listOpenReviews: unexpected("listOpenReviews"),
});

const routerDeps = (
  dags: readonly RegisteredDag[],
  recorded: Recorded,
  publication: ManifestPublication = {
    brokering: { kind: "unbrokered" },
    agentClientMap: {},
  },
): RouterDeps => {
  const tokenStore = createInMemoryTokenStore();
  let concurrency = initConcurrency(50, 10);
  const circuits = new Map<DagId, CircuitState>();
  return {
    getHostState: () => readyState(dags),
    failedAuditWrites: () => 0,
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
  app.request(`/runs/${RUN_ID}/delegation`, { method: "POST", headers });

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

// ── GET /runs/:runId/review ──────────────────────────────────────────────────

describe("createRouter — GET /runs/:runId/review (ADR-0123)", () => {
  const reviewApp = (reads: RunId[]) => {
    const deps = routerDeps([], newRecorded());
    const readReview: HitlRunService["readReview"] = async (runId) => {
      reads.push(runId);
      return ok({ outcome: "run-unknown" });
    };
    return createRouter({ ...deps, hitl: { ...recordingHitl(newRecorded()), readReview } });
  };

  it("reaches the run service for an authenticated caller, and answers no-store", async () => {
    const reads: RunId[] = [];
    const res = await reviewApp(reads).request(`/runs/${RUN_ID}/review`, { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } });
    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    expect(reads).toEqual([mkRunId(RUN_ID)]);
  });

  it("an unauthenticated read is 401 and never reaches the service", async () => {
    const reads: RunId[] = [];
    expect((await reviewApp(reads).request(`/runs/${RUN_ID}/review`)).status).toBe(401);
    expect(reads).toEqual([]);
  });
});

// ── GET /reviews ─────────────────────────────────────────────────────────────

describe("createRouter — GET /reviews (ADR-0142)", () => {
  it("asks the run service as the caller, and never for one without a token", async () => {
    const asked: string[] = [];
    const listOpenReviews: HitlRunService["listOpenReviews"] = async (identity) => {
      asked.push(identity.kind);
      return ok([]);
    };
    const app = createRouter({ ...routerDeps([], newRecorded()), hitl: { ...recordingHitl(newRecorded()), listOpenReviews } });
    expect((await app.request("/reviews")).status).toBe(401);
    const res = await app.request("/reviews", { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } });
    expect(await res.json()).toEqual({ ok: true, data: { reviews: [] } });
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    expect(asked).toEqual(["admin"]);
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
          tenant: FILES_TENANT,
          audience: { kind: "audience", audience: FILES_BLUEPRINT },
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

describe("createRouter — GET /review (ADR-0124)", () => {
  it("answers the page without credentials, uncached and under its policy; an unconfigured host answers 401 as for any route", async () => {
    const reviewPage = reviewPageDocumentOf({ issuer: "https://kc.example/realms/r", clientId: "page" }, "void 0", "");
    const res = await createRouter({ ...routerDeps([], newRecorded()), reviewPage }).request("/review?run=run-1");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(reviewPage.html);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Content-Security-Policy")).toBe(reviewPage.headers["Content-Security-Policy"] ?? "");

    expect((await createRouter(routerDeps([], newRecorded())).request("/review")).status).toBe(401);
  });
});

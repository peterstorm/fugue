// hitl-http.test.ts — HTTP surface for durable HITL runs (ADR-0060):
// the run-dag async fork (202 vs inline 200 vs 501) and the /runs status +
// approval endpoints, over the shared run-route mount and the production run
// service holding one stored run.

import { describe, it, expect, mock } from "bun:test";
import type { Hono } from "hono";
import { dagId, err, frameworkError, gitSha, nonEmptyString, ok, runId as mkRunId, tryFromJson } from "@fuguejs/framework";
import type { FrameworkError, NodeId, NodeContext } from "@fuguejs/framework";
import { z } from "zod";
import type { HostEnv } from "../../http/env.js";
import type { RunDagDeps } from "../../http/handlers/run-dag.js";
import { createGetRunHandler, createApproveRunHandler, createCancelRunHandler, createListReviewsHandler, createReadReviewHandler } from "../../http/handlers/runs.js";
import type { RegisteredDag, Registry } from "../../domain/registry.js";
import { freeze } from "../../domain/registry.js";
import type { HostState } from "../../domain/host-state.js";
import { markTeam } from "../../domain/auth.js";
import type { AuthIdentity } from "../../domain/auth.js";
import { GENERIC_SERVER_FAULT_MESSAGE, internalInvariantViolated } from "../../domain/host-error.js";
import { runViewOf } from "../../hitl/run-view.js";
import type { RunPresenter } from "../../hitl/run-view.js";
import { describeActingPrincipal } from "../../hitl/approval-display.js";
import { decisionAnswerOf, decisionBodyOf, rejectionOf, reviewOf } from "../../review-page/answers.js";
import type { HostAnswer } from "../../review-page/answers.js";
import type { HitlRunService } from "../../hitl/service.js";
import type { HumanReviewNotifierPort } from "../../hitl/ports.js";
import { parseCapabilityCatalog } from "../../domain/capability-catalog.js";
import { openDelegationWindow } from "../../domain/delegated-custody.js";
import { parseCustodySeconds } from "../../domain/__tests__/fixtures/custody-seconds.js";
import { durationOfSeconds, epochMsOf } from "../../domain/duration.js";
import { approvalServiceOver } from "../../hitl/__tests__/fixtures/approval-service.js";
import type { ApprovalService } from "../../hitl/__tests__/fixtures/approval-service.js";
import type {
  ActingPrincipal,
  DecidedAction,
  RunMetadata,
  RunTimestampMs,
  RunView,
  RunMetadataFields,
} from "../../hitl/types.js";
import { parseReviewOpening, tryRunTimestampMs } from "../../hitl/types.js";
import type { RunStatus } from "../../hitl/run-status.js";
import { initConcurrency } from "../../domain/concurrency.js";
import { initCircuit } from "../../domain/circuit-breaker.js";
import type { AdmittedRun, RunAuthority } from "../../domain/run-authority-contract.js";
import { APPROVER, INITIATOR } from "../acceptance/support/hitl-fixtures.js";
import { buildHitlWorld } from "../acceptance/support/hitl-world.js";
import { useWorldScope } from "../acceptance/support/world-scope.js";
import { identityDeploymentOf } from "../acceptance/support/acceptance-world.js";
import { createCapturingAuditSink } from "../acceptance/support/capturing-sinks.js";
import { createInProcessUdsTransport } from "../acceptance/support/in-process-uds.js";
import { parseDelegatedScope } from "../../domain/delegated-scope.js";
import { agentOf, delegatingAccessFor, entraClientOf, entraTenantOf, initiatorOf, NO_APP_ACCESS, required } from "../fixtures/delegation-fixtures.js";
import { admittedOf, lifecycleFake, UNBROKERED_AUTHORITY, UNMETERED } from "../fixtures/run-authority-fakes.js";
import { runRouteApp } from "../fixtures/run-route.js";
import { CA_CLAIMS } from "../../domain/__tests__/fixtures/claims-challenge.js";
import { recordedAs } from "../../domain/__tests__/fixtures/admitted-run.js";

const sha = gitSha("a".repeat(40));
const OPENING = required(parseReviewOpening("opening-1"), "review opening");

const makeRegisteredDag = (id: string, hitl: boolean, team = "test-team"): RegisteredDag => ({
  id: dagId(id),
  team: markTeam(team),
  route: `/dags/${id}/run`,
  dag: {
    id: dagId(id),
    nodes: hitl ? [{ id: "review", humanReview: { prompt: "ok?" } }] : [{ id: "n1" }],
    edges: [],
  } as unknown as RegisteredDag["dag"],
  inputSchema: z.unknown(),
  config: { timeout: 5000, maxConcurrency: 10, cacheTtlMs: 60_000, checkpointTtlMs: 60_000 },
  meta: { description: "test", version: "1.0" },
  loadedAt: Date.now(),
  sha,
  status: { kind: "healthy" },
  prompts: new Map(),
  modulePath: `/tmp/dags/${team}/${id}/dag.ts`,
});

const readyState = (dags: RegisteredDag[]): HostState => {
  const registry: Registry = freeze(dags, sha, Date.now());
  return { phase: "ready", registry, lastSyncAt: Date.now(), lastSyncSha: sha };
};

/** Unbrokered admission: every run is admitted under UNBROKERED_AUTHORITY, the admin's run on an unbrokered host. */
const admitUnbrokered: RunDagDeps["admitRunAuthority"] = async (_identity, registered, _header, id) => ok(admittedOf(registered, id));

const baseRunDagDeps = (overrides?: Partial<RunDagDeps>): RunDagDeps => {
  let concurrency = initConcurrency(50, 10);
  return {
    getConcurrency: () => concurrency,
    setConcurrency: (s) => { concurrency = s; },
    circuit: { get: () => initCircuit(Date.now()), set: () => {} },
    circuitConfig: { threshold: 5, windowMs: 60_000 },
    admitRunAuthority: admitUnbrokered,
    runAuthority: lifecycleFake(),
    createContext: async (_registered, id, _signal) => ({ ctx: { runId: id } as unknown as NodeContext, meterMintedLlm: UNMETERED }),
    executeDag: (async () => ok({ result: "inline" })) as RunDagDeps["executeDag"],
    clock: () => Date.now(),
    ...overrides,
  };
};

const AT: RunTimestampMs = (() => {
  const parsed = tryRunTimestampMs(1);
  if (!parsed.ok) throw new Error("invalid test timestamp");
  return parsed.value;
})();

/** The agent every run here runs as. */
const AGENT = agentOf("agent-hitl");

/** An agent's own run on a brokering host: what the runs' records here carry, so their gated steps act as the agent. */
const AGENT_RUN: RunAuthority = { kind: "agent", agentClientId: AGENT, access: NO_APP_ACCESS };

const record = (overrides: Partial<Pick<RunMetadata, "authority" | "status">> = {}): RunMetadata => recordedAs<RunMetadataFields>({
  runId: mkRunId("run-1"),
  dagId: dagId("hitl-dag"),
  ownerTeam: markTeam("test-team"),
  input: {},
  authority: AGENT_RUN,
  status: { kind: "suspended", nodeId: "review" as NodeId, prompt: nonEmptyString("ok?") },
  createdAtMs: AT,
  updatedAtMs: AT,
  ...overrides,
});

/** The audience the owner names for every agent here: what an open re-authorization window tells its initiator to request. */
const AUDIENCE = entraClientOf("7a7a7a7a-0000-4000-8000-00000000007a");
/** The delegating leg's tenant (the initiator's own, see DELEGATED_OPEN) and delegated scope, named beside the audience. */
const ENTRA_TENANT = entraTenantOf("7c7c7c7c-0000-4000-8000-00000000007c");
const DELEGATED_SCOPE = required(parseDelegatedScope("access_agent"), "delegated scope");

/** The service's view clock: 1 ms, the instant every record here was last updated. */
const PRESENTER: RunPresenter = {
  audienceOf: () => ({ kind: "audience", audience: AUDIENCE, tenant: ENTRA_TENANT, scope: DELEGATED_SCOPE }),
  nowMs: epochMsOf(1),
  hostWindow: durationOfSeconds(3_600),
};

/** The service's view of a run, through its one issuer: its record, the principal its gated step acts as and, parked, what to present. */
const viewOf = (r: RunMetadata, presenter: RunPresenter = PRESENTER): RunView => {
  const view = runViewOf(r, presenter);
  if (!view.ok) throw new Error(`fixture has no view: ${view.error.kind}`);
  return view.value;
};

/** What the gated step acts as in the run views here: the agent, as itself. */
const EXECUTES_AS: ActingPrincipal = viewOf(record()).executesAs;

const AWAITING_REAUTHORIZATION: RunStatus = {
  kind: "awaiting-reauthorization",
  nodeId: "read-sites" as NodeId,
  capability: "msgraph:sites.read",
  reason: "custody-expired",
};

/** The run deadline of DELEGATED_OPEN: an hour after the view clock. */
const RUN_DEADLINE_MS = 1 + 3_600_000;

/** A delegated run's authority, its re-authorization window open at the view clock until RUN_DEADLINE_MS. */
const DELEGATED_OPEN: RunAuthority = {
  kind: "user-delegated",
  agentClientId: AGENT,
  initiator: initiatorOf("realm-initiator", "7b7b7b7b-0000-4000-8000-00000000007b", ENTRA_TENANT),
  access: delegatingAccessFor(
    required(parseCapabilityCatalog({ [AWAITING_REAUTHORIZATION.capability]: { authority: "delegated", resource: "graph", permissions: ["Sites.Read.All"] } }), "catalog"),
    [{ nodeId: AWAITING_REAUTHORIZATION.nodeId, capability: AWAITING_REAUTHORIZATION.capability }],
  ),
  delegation: openDelegationWindow(epochMsOf(1), durationOfSeconds(3_600), required(parseCustodySeconds(3_600, 3_600), "custody seconds")),
};

/**
 * The run service holding `run` (`null`: none), the gate it is suspended at
 * awaiting a decision. Only its startRun is a fake: the fork's rows ask that it
 * was handed the admitted run, not that one executes.
 */
const hitlHolding = (run: RunMetadata | null = record(), options: { readonly notifier?: HumanReviewNotifierPort } = {}): ApprovalService => ({
  ...approvalServiceOver(run, { delegatedAudience: PRESENTER.audienceOf, ...options }),
  startRun: mock(async () => ok({ runId: mkRunId("run-1") })),
});

/** The run route mounted beside the runs routes (GET /runs/:runId, POST /runs/:runId/approve), over one deps. */
const app = (deps: RunDagDeps, state: HostState, identity: AuthIdentity = { kind: "admin" }): Hono<HostEnv> =>
  runRouteApp(deps, state, identity, (mount) => {
    mount.get("/reviews", createListReviewsHandler(deps));
    mount.get("/runs/:runId", createGetRunHandler(deps));
    mount.get("/runs/:runId/review", createReadReviewHandler(deps));
    mount.post("/runs/:runId/approve", createApproveRunHandler(deps));
    mount.post("/runs/:runId/cancel", createCancelRunHandler(deps));
  });

const postJson = (a: Hono<HostEnv>, path: string, body: unknown) =>
  a.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

// ── run-dag async fork ───────────────────────────────────────────────────────

describe("POST /dags/:id/run — HITL fork (ADR-0060)", () => {
  it("a HITL DAG with the engine wired enqueues and returns 202 + runId", async () => {
    const hitl = hitlHolding();
    const state = readyState([makeRegisteredDag("hitl-dag", true)]);
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/dags/hitl-dag/run", {});
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.data.status).toBe("queued");
    expect(body.data.runId).toBe("run-1");
    expect(hitl.startRun).toHaveBeenCalledTimes(1);
    // The run is admitted before the fork: the service starts the admitted run, its authority decided.
    const [admitted] = (hitl.startRun as ReturnType<typeof mock>).mock.calls[0] as [AdmittedRun];
    expect(admitted.plan).toEqual(UNBROKERED_AUTHORITY);
    expect(admitted.dagId).toBe(dagId("hitl-dag"));
  });

  it("a HITL DAG with no engine wired is refused 501", async () => {
    const state = readyState([makeRegisteredDag("hitl-dag", true)]);
    const res = await postJson(app(baseRunDagDeps(), state), "/dags/hitl-dag/run", {});
    expect(res.status).toBe(501);
    const body = await res.json();
    expect(body.error).toBe("hitl-not-configured");
  });

  it("a non-HITL DAG still runs inline (200), even with the engine wired", async () => {
    const hitl = hitlHolding();
    const state = readyState([makeRegisteredDag("plain", false)]);
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/dags/plain/run", {});
    expect(res.status).toBe(200);
    expect(hitl.startRun).toHaveBeenCalledTimes(0);
  });
});

// ── GET /runs/:runId ─────────────────────────────────────────────────────────

describe("GET /runs/:runId", () => {
  const state = readyState([makeRegisteredDag("hitl-dag", true)]);

  it("AS-043: returns the suspended status view with the review gate and the principal the gated step acts as", async () => {
    const res = await app(baseRunDagDeps({ hitl: hitlHolding() }), state).request("/runs/run-1");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.status).toBe("suspended");
    expect(body.data.review).toEqual({ nodeId: "review", prompt: "ok?", executesAs: EXECUTES_AS, openUntil: 3_600_001 });
  });

  it("LC-2: a run awaiting re-authorization prints its state, the node it parked at, the capability and the reason", async () => {
    // Viewed at its run deadline, a delegated run's window is closed: until
    // the deadline, naming nothing to present.
    const run = record({ authority: DELEGATED_OPEN, status: AWAITING_REAUTHORIZATION });
    const closed = viewOf(run, { ...PRESENTER, nowMs: epochMsOf(RUN_DEADLINE_MS) });
    const hitl: HitlRunService = { ...hitlHolding(run), getRun: async () => ok(closed) };
    const res = await app(baseRunDagDeps({ hitl }), state).request("/runs/run-1");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({
      runId: "run-1",
      dagId: "hitl-dag",
      status: "awaiting-reauthorization",
      reauthorization: { nodeId: "read-sites", capability: "msgraph:sites.read", reason: "custody-expired", until: RUN_DEADLINE_MS, window: "closed" },
    });
  });

  it("AS-034: a delegated run awaiting re-authorization with its window open prints what to present and until when", async () => {
    const hitl = hitlHolding(record({ authority: DELEGATED_OPEN, status: AWAITING_REAUTHORIZATION }));
    const res = await app(baseRunDagDeps({ hitl }), state).request("/runs/run-1");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({
      runId: "run-1",
      dagId: "hitl-dag",
      status: "awaiting-reauthorization",
      reauthorization: {
        nodeId: "read-sites",
        capability: "msgraph:sites.read",
        reason: "custody-expired",
        until: RUN_DEADLINE_MS,
        window: "open",
        audience: AUDIENCE,
        tenant: ENTRA_TENANT,
        scope: DELEGATED_SCOPE,
        header: "X-Fugue-Delegated-Authorization",
        endpoint: "/runs/run-1/delegation",
      },
    });
  });

  it("an open window names the delegating leg's tenant and scope beside the audience GUID: everything a browser client needs to request the token", async () => {
    const hitl = hitlHolding(record({ authority: DELEGATED_OPEN, status: AWAITING_REAUTHORIZATION }));
    const body = await (await app(baseRunDagDeps({ hitl }), state).request("/runs/run-1")).json();
    const { audience, tenant, scope } = body.data.reauthorization;
    expect({ audience, tenant, scope }).toEqual({ audience: "7a7a7a7a-0000-4000-8000-00000000007a", tenant: "7c7c7c7c-0000-4000-8000-00000000007c", scope: "access_agent" });
  });

  it("AS-034: an open window whose agent the directory no longer maps prints the gap as the audience, naming no tenant or scope", async () => {
    const run = record({ authority: DELEGATED_OPEN, status: AWAITING_REAUTHORIZATION });
    const unmapped = viewOf(run, { ...PRESENTER, audienceOf: (agent) => ({ kind: "agent-unmapped", agentClientId: agent }) });
    const hitl: HitlRunService = { ...hitlHolding(run), getRun: async () => ok(unmapped) };
    const res = await app(baseRunDagDeps({ hitl }), state).request("/runs/run-1");
    const body = await res.json();
    expect(body.data.reauthorization).toEqual({
      nodeId: "read-sites",
      capability: "msgraph:sites.read",
      reason: "custody-expired",
      until: RUN_DEADLINE_MS,
      window: "open",
      audience: { kind: "agent-unmapped", agentClientId: "agent-hitl" },
      header: "X-Fugue-Delegated-Authorization",
      endpoint: "/runs/run-1/delegation",
    });
  });

  it("an open window on a host whose delegation leg is dark prints the delegation-unconfigured gap, naming no tenant or scope", async () => {
    const run = record({ authority: DELEGATED_OPEN, status: AWAITING_REAUTHORIZATION });
    const dark = viewOf(run, { ...PRESENTER, audienceOf: () => ({ kind: "delegation-unconfigured" }) });
    const hitl: HitlRunService = { ...hitlHolding(run), getRun: async () => ok(dark) };
    const body = await (await app(baseRunDagDeps({ hitl }), state).request("/runs/run-1")).json();
    expect(body.data.reauthorization.audience).toEqual({ kind: "delegation-unconfigured" });
    expect(body.data.reauthorization).not.toHaveProperty("tenant");
    expect(body.data.reauthorization).not.toHaveProperty("scope");
  });

  it("a closed window names no audience, tenant or scope, even when the owner could name them", async () => {
    const run = record({ authority: DELEGATED_OPEN, status: AWAITING_REAUTHORIZATION });
    const closed = viewOf(run, { ...PRESENTER, nowMs: epochMsOf(RUN_DEADLINE_MS) });
    const hitl: HitlRunService = { ...hitlHolding(run), getRun: async () => ok(closed) };
    const body = await (await app(baseRunDagDeps({ hitl }), state).request("/runs/run-1")).json();
    for (const field of ["audience", "tenant", "scope", "header", "endpoint"]) expect(body.data.reauthorization).not.toHaveProperty(field);
  });

  it("ADR-0111: an open window on a run Entra refused under a claims challenge names the challenge beside the audience", async () => {
    const hitl = hitlHolding(record({ authority: DELEGATED_OPEN, status: { ...AWAITING_REAUTHORIZATION, reason: "refused", claims: CA_CLAIMS } }));
    const body = await (await app(baseRunDagDeps({ hitl }), state).request("/runs/run-1")).json();
    expect(body.data.reauthorization).toEqual({
      nodeId: "read-sites",
      capability: "msgraph:sites.read",
      reason: "refused",
      until: RUN_DEADLINE_MS,
      window: "open",
      audience: AUDIENCE,
      tenant: ENTRA_TENANT,
      scope: DELEGATED_SCOPE,
      claims: CA_CLAIMS,
      header: "X-Fugue-Delegated-Authorization",
      endpoint: "/runs/run-1/delegation",
    });
  });

  it("ADR-0111: a closed window names no claims challenge, even for a run parked under one", async () => {
    const run = record({ authority: DELEGATED_OPEN, status: { ...AWAITING_REAUTHORIZATION, reason: "refused", claims: CA_CLAIMS } });
    const closed = viewOf(run, { ...PRESENTER, nowMs: epochMsOf(RUN_DEADLINE_MS) });
    const hitl: HitlRunService = { ...hitlHolding(run), getRun: async () => ok(closed) };
    const body = await (await app(baseRunDagDeps({ hitl }), state).request("/runs/run-1")).json();
    expect(body.data.reauthorization).toEqual({
      nodeId: "read-sites",
      capability: "msgraph:sites.read",
      reason: "refused",
      until: RUN_DEADLINE_MS,
      window: "closed",
    });
  });

  it("ADR-0111: an open window on a refusal that named no challenge, or on a custody reason, names no claims", async () => {
    for (const status of [{ ...AWAITING_REAUTHORIZATION, reason: "refused" } as const, AWAITING_REAUTHORIZATION]) {
      const hitl = hitlHolding(record({ authority: DELEGATED_OPEN, status }));
      const body = await (await app(baseRunDagDeps({ hitl }), state).request("/runs/run-1")).json();
      expect(body.data.reauthorization.window).toBe("open");
      expect(body.data.reauthorization).not.toHaveProperty("claims");
    }
  });

  it("LC-2: a reauthorized run prints its state and the node it resumes at", async () => {
    const hitl = hitlHolding(record({ status: { kind: "reauthorized", nodeId: "read-sites" as NodeId } }));
    const res = await app(baseRunDagDeps({ hitl }), state).request("/runs/run-1");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({
      runId: "run-1",
      dagId: "hitl-dag",
      status: "reauthorized",
      reauthorization: { nodeId: "read-sites" },
    });
  });

  // A failed run's error block says what the sync run response would (#59):
  // a server fault polls the generic message under its kind, a settled answer
  // its caller-facing line and details.

  /** GET /runs/run-1 of a run settled failed with `error`: the status, the body text and the parsed view. */
  const pollFailed = async (error: FrameworkError) => {
    const res = await app(baseRunDagDeps({ hitl: hitlHolding(record({ status: { kind: "failed", error } })) }), state).request("/runs/run-1");
    const text = await res.text();
    return { status: res.status, text, data: JSON.parse(text).data };
  };

  it("#59: a run failed with a node-crash polls the generic message under its kind, its node and internal text never disclosed", async () => {
    const polled = await pollFailed(frameworkError.nodeCrash("internal-step", "upstream answered SECRET-CANARY-7f3a", { retriability: "non-retriable" }));

    expect(polled.status).toBe(200);
    expect(polled.data).toEqual({ runId: "run-1", dagId: "hitl-dag", status: "failed", error: { kind: "node-crash", message: GENERIC_SERVER_FAULT_MESSAGE }, endedAtMs: 1 });
    expect(polled.data).not.toHaveProperty("rejectionReason");
    expect(polled.text).not.toContain("SECRET-CANARY");
    expect(polled.text).not.toContain("internal-step");
  });

  it("#59: a run failed with a request-rejected polls the DAG's message and the field at fault", async () => {
    const polled = await pollFailed(frameworkError.requestRejected("lookup-company", "cvr", "CVR 12345678 was not found"));

    expect(polled.status).toBe(200);
    expect(polled.data.error).toMatchObject({ kind: "request-rejected", details: { field: "cvr" } });
    expect(polled.data.error.message).toBe("CVR 12345678 was not found");
  });

  it("ADR-0131: a rejected run polls the reviewer's reason both in the prose error and structured, with endedAtMs", async () => {
    const polled = await pollFailed({ kind: "rejected", nodeId: "review" as NodeId, reason: "wrong customer" });

    expect(polled.data).toEqual({
      runId: "run-1",
      dagId: "hitl-dag",
      status: "failed",
      error: { kind: "rejected", message: "A reviewer rejected this run: wrong customer" },
      endedAtMs: 1,
      rejectionReason: "wrong customer",
    });
  });

  it("a reject recorded without a reason polls rejectionReason as null", async () => {
    const polled = await pollFailed({ kind: "rejected", nodeId: "review" as NodeId, reason: "" });

    expect(polled.data.rejectionReason).toBeNull();
    expect(polled.data.endedAtMs).toBe(1);
  });

  it("endedAtMs appears on completed, failed and cancelled runs, and on no run still moving", async () => {
    for (const [status, expected] of [
      [{ kind: "completed", output: 1 }, { status: "completed", output: 1, endedAtMs: 1 }],
      [{ kind: "cancelled" }, { status: "cancelled", endedAtMs: 1 }],
      [{ kind: "queued" }, { status: "queued" }],
      [{ kind: "running" }, { status: "running" }],
    ] as const) {
      const hitl = hitlHolding(record({ status: status as RunStatus }));
      const res = await app(baseRunDagDeps({ hitl }), state).request("/runs/run-1");
      const body = await res.json();
      expect(body.data).toEqual({ runId: "run-1", dagId: "hitl-dag", ...expected });
    }
  });

  it("404 for an unknown run", async () => {
    const hitl = hitlHolding(null);
    const res = await app(baseRunDagDeps({ hitl }), state).request("/runs/ghost");
    expect(res.status).toBe(404);
  });

  it("a getRun failure is answered with the store's error, never a view, its internal text never disclosed", async () => {
    const hitl: HitlRunService = { ...hitlHolding(), getRun: async () => err({ kind: "redis-unavailable", operation: "GET" }) };
    const res = await app(baseRunDagDeps({ hitl }), state).request("/runs/run-1");
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toBe("redis-unavailable");
    expect(body.message).toBe(GENERIC_SERVER_FAULT_MESSAGE);
  });

  it("a getRun internal invariant breach answers 500 with the generic message, never the breach's internal text", async () => {
    const breach = internalInvariantViolated("a run awaiting re-authorization holds no delegated authority", { runId: "run-1" });
    const hitl: HitlRunService = { ...hitlHolding(), getRun: async () => err(breach) };
    const res = await app(baseRunDagDeps({ hitl }), state).request("/runs/run-1");
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ ok: false, error: "internal-invariant-violated", message: GENERIC_SERVER_FAULT_MESSAGE, runId: "run-1" });
    expect(text).not.toContain("delegated authority");
  });

  it("403 when the caller cannot access the run's immutable owner team", async () => {
    const hitl = hitlHolding();
    const teamState = readyState([makeRegisteredDag("hitl-dag", true, "other-team")]);
    const res = await app(baseRunDagDeps({ hitl }), teamState, { kind: "team", team: markTeam("mine"), label: "Mine" }).request("/runs/run-1");
    expect(res.status).toBe(403);
  });

  it("keeps historical access with the persisted owner after the live DAG is reassigned", async () => {
    const hitl = hitlHolding();
    const reassigned = readyState([makeRegisteredDag("hitl-dag", true, "replacement-team")]);

    const originalOwner = await app(
      baseRunDagDeps({ hitl }),
      reassigned,
      { kind: "team", team: markTeam("test-team"), label: "Original" },
    ).request("/runs/run-1");
    const replacementOwner = await app(
      baseRunDagDeps({ hitl }),
      reassigned,
      { kind: "team", team: markTeam("replacement-team"), label: "Replacement" },
    ).request("/runs/run-1");

    expect(originalOwner.status).toBe(200);
    expect(replacementOwner.status).toBe(403);
  });

  it("keeps historical access when the live DAG is removed", async () => {
    const res = await app(
      baseRunDagDeps({ hitl: hitlHolding() }),
      readyState([]),
      { kind: "team", team: markTeam("test-team"), label: "Original" },
    ).request("/runs/run-1");
    expect(res.status).toBe(200);
  });
});

// ── GET /runs/:runId/review ──────────────────────────────────────────────────

describe("GET /runs/:runId/review (ADR-0123)", () => {
  const state = readyState([makeRegisteredDag("hitl-dag", true)]);
  const read = (answer: Awaited<ReturnType<HitlRunService["readReview"]>>, path = "/runs/run-1/review") =>
    app(baseRunDagDeps({ hitl: { ...hitlHolding(), readReview: async () => answer } }), state).request(path);

  it("answers the whole output, however long, with a Map or Date tagged instead of dropped", async () => {
    const long = "x".repeat(50_000);
    const res = await read(ok({
      outcome: "shown",
      review: {
        runId: mkRunId("run-1"), dagId: dagId("hitl-dag"), nodeId: "review" as NodeId, opening: OPENING, prompt: nonEmptyString("ok?"), openUntil: epochMsOf(9), executesAs: EXECUTES_AS,
        output: { long, counts: new Map([["a", 1]]), at: new Date(0) },
      },
    }));
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data).toEqual({ runId: "run-1", dagId: "hitl-dag", nodeId: "review", opening: OPENING, prompt: "ok?", openUntil: 9, executesAs: EXECUTES_AS, actsAs: describeActingPrincipal(EXECUTES_AS), output: { long, counts: expect.anything(), at: expect.anything() } });
    expect(tryFromJson(JSON.stringify(data.output))).toEqual(ok({ long, counts: new Map([["a", 1]]), at: new Date(0) }));
  });

  it("answers 409 with the status when nothing is pending, 403 for another team's caller, 404 for an unknown run", async () => {
    const running = await read(ok({ outcome: "not-pending", view: viewOf(record({ status: { kind: "running" } })) }));
    expect(running.status).toBe(409);
    expect(await running.json()).toMatchObject({ error: "run-not-suspended", message: "Run 'run-1' has no pending review to decide (status 'running')", details: { status: "running" } });
    expect((await read(ok({ outcome: "unauthorized", view: viewOf(record()) }))).status).toBe(403);
    expect((await read(ok({ outcome: "run-unknown" }))).status).toBe(404);
  });

  it("a read failure is answered generically, and a host without HITL answers 501", async () => {
    const failed = await read(err(internalInvariantViolated("torn checkpoint", { runId: "run-1" })));
    expect(failed.status).toBe(500);
    expect(await failed.json()).toMatchObject({ message: GENERIC_SERVER_FAULT_MESSAGE });
    expect((await app(baseRunDagDeps(), state).request("/runs/run-1/review")).status).toBe(501);
  });
});

// ── GET /reviews ─────────────────────────────────────────────────────────────

describe("GET /reviews (ADR-0142)", () => {
  const state = readyState([makeRegisteredDag("hitl-dag", true)]);
  const list = (answer: Awaited<ReturnType<HitlRunService["listOpenReviews"]>>) =>
    app(baseRunDagDeps({ hitl: { ...hitlHolding(), listOpenReviews: async () => answer } }), state).request("/reviews");

  it("answers what is open", async () => {
    const review = { runId: mkRunId("run-1"), dagId: dagId("hitl-dag"), nodeId: "review" as NodeId, opening: OPENING, prompt: nonEmptyString("ok?"), openUntil: epochMsOf(9) };
    const res = await list(ok([review]));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { reviews: [review] } });
  });

  it("a failure is answered as one, never as an empty list, and a host without HITL answers 501", async () => {
    const failed = await list(err({ kind: "redis-unavailable", operation: "SMEMBERS secret-key" }));
    expect(failed.status).toBe(503);
    expect(JSON.stringify(await failed.json())).not.toContain("secret-key");
    expect((await app(baseRunDagDeps(), state).request("/reviews")).status).toBe(501);
  });
});

// ── the review page's reading of these routes ────────────────────────────────

describe("the review page against the real routes (ADR-0124)", () => {
  const state = readyState([makeRegisteredDag("hitl-dag", true)]);
  const answered = async (res: Response): Promise<HostAnswer> => ({ kind: "answered", status: res.status, body: await res.json() });

  it("ADR-0139: reads what the review route answers, and decides the review it read, not one opened after it", async () => {
    for (const decision of [{ kind: "approve" } as const, rejectionOf("no")!]) {
      // One gate takes one decision, so each is made on a run of its own.
      const hitl = hitlHolding();
      const opening = await hitl.openingAt("review");
      const routes = app(baseRunDagDeps({ hitl: { ...hitl, readReview: async () => ok({
        outcome: "shown",
        review: { runId: mkRunId("run-1"), dagId: dagId("hitl-dag"), nodeId: "review" as NodeId, opening, prompt: nonEmptyString("ok?"), openUntil: epochMsOf(9), executesAs: EXECUTES_AS, output: { a: 1 } },
      }) } }), state);

      const read = reviewOf(await answered(await routes.request("/runs/run-1/review")));
      if (read.kind !== "shown") throw new Error(`the page read ${read.kind}`);
      expect(read.review).toEqual({ runId: "run-1", dagId: "hitl-dag", nodeId: "review", opening, prompt: "ok?", openUntil: 9, actsAs: describeActingPrincipal(EXECUTES_AS), output: { a: 1 } });

      const res = await postJson(routes, "/runs/run-1/approve", decisionBodyOf(read.review, decision));
      expect(decisionAnswerOf(await answered(res))).toEqual({ kind: "recorded" });
      expect(hitl.requests.map((r) => r.gate)).toEqual([{ kind: "opening", nodeId: "review" as NodeId, opening }]);
      expect((await hitl.decisionAt("review"))?.action).toEqual(decision);

      await hitl.reopen("review");
      const late = await postJson(routes, "/runs/run-1/approve", decisionBodyOf(read.review, decision));
      const refused = await answered(late);
      expect(decisionAnswerOf(refused)).toEqual({ kind: "not-pending" });
      expect(refused).toMatchObject({ status: 409, body: { error: "run-not-suspended", details: { status: "suspended" }, message: expect.stringContaining("has a new one at GET /runs/run-1/review") } });
      expect(await hitl.decisionAt("review")).toBeNull();
    }
  });

  it("tells a refused caller, an unknown run and a decided one apart", async () => {
    const reading = async (answer: Awaited<ReturnType<HitlRunService["readReview"]>>) =>
      reviewOf(await answered(await app(baseRunDagDeps({ hitl: { ...hitlHolding(), readReview: async () => answer } }), state).request("/runs/run-1/review"))).kind;
    expect(await reading(ok({ outcome: "unauthorized", view: viewOf(record()) }))).toBe("not-allowed");
    expect(await reading(ok({ outcome: "run-unknown" }))).toBe("run-unknown");
    expect(await reading(ok({ outcome: "not-pending", view: viewOf(record({ status: { kind: "running" } })) }))).toBe("not-pending");
  });
});

// ── POST /runs/:runId/approve ────────────────────────────────────────────────

describe("POST /runs/:runId/approve", () => {
  /** A caller outside the run's owning team (test-team). */
  const OTHER_TEAM: AuthIdentity = { kind: "team", team: markTeam("other-team"), label: "Other" };

  const state = readyState([makeRegisteredDag("hitl-dag", true)]);

  it("AS-043: an approve decides the current gate as the authenticated approver; accepted answers 200 with the outcome and the acting principal", async () => {
    const hitl = hitlHolding();
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "approve" });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ runId: "run-1", status: "resuming", outcome: "accepted", executesAs: EXECUTES_AS });
    expect<unknown>(await hitl.decisionAt("review")).toEqual({ action: { kind: "approve" }, channel: "http", approver: { kind: "admin" }, decidedAtMs: 1 });
  });

  it("ADR-0124: a decision naming the gate it was read at is an attempt at that gate, never the current one", async () => {
    const hitl = hitlHolding();
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "approve", nodeId: "first" });
    expect(res.status).toBe(409);
    expect<unknown>(hitl.audited).toMatchObject([{ outcome: "not-pending", nodeId: "first" }]);
    expect(await hitl.decisionAt("review")).toBeNull();
  });

  it.each([7, "", "not a node", null])("a gate that is no node id (%j) is refused 400, attempting nothing", async (nodeId) => {
    const hitl = hitlHolding();
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "approve", nodeId });
    expect(res.status).toBe(400);
    expect(hitl.requests).toEqual([]);
  });

  it.each([[{ nodeId: "review", opening: 7 }], [{ nodeId: "review", opening: "" }], [{ nodeId: "review", opening: null }], [{ opening: "opening-1" }]])(
    "ADR-0139: an opening that is no opening, or that comes without its gate (%j), is refused 400, attempting nothing",
    async (gate) => {
      const hitl = hitlHolding();
      const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "approve", ...gate });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid-decision", message: expect.stringContaining("opening") });
      expect(hitl.requests).toEqual([]);
    },
  );

  it("ADR-0139: a decision that names the gate alone counts at whichever review is open there", async () => {
    const hitl = hitlHolding();
    await hitl.reopen("review");
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "approve", nodeId: "review" });
    expect(res.status).toBe(200);
    expect(hitl.requests.map((r) => r.gate)).toEqual([{ kind: "named", nodeId: "review" as NodeId }]);
  });

  it("AS-043: a duplicate (the same approver's retried request) answers 200 with outcome duplicate", async () => {
    const hitl = hitlHolding();
    await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "approve" });
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "approve" });
    expect(res.status).toBe(200);
    expect((await res.json()).data.outcome).toBe("duplicate");
  });

  it("SC-006 / AS-043: a cross-team approval is handed to the service, which refuses it: an unauthorized attempt naming the caller, 403 naming the caller's team and the run's owner", async () => {
    const hitl = hitlHolding();
    const res = await postJson(
      app(baseRunDagDeps({ hitl }), state, OTHER_TEAM),
      "/runs/run-1/approve",
      { decision: "approve" },
    );

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe("forbidden");
    expect(body.message).toBe("Token for 'other-team' cannot access run 'run-1' (run owned by 'test-team')");
    expect<unknown>(hitl.audited).toEqual([{ runId: "run-1", atMs: 1, outcome: "unauthorized", channel: "http", approver: { kind: "team", team: markTeam("other-team") } }]);
    expect(await hitl.decisionAt("review")).toBeNull();
  });

  it("AS-043: the approve route reads no run itself: authorization is the service's, against the run it loads", async () => {
    const hitl: ApprovalService = { ...hitlHolding(), getRun: async () => { throw new Error("the approve route must not read the run"); } };
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "approve" });
    expect(res.status).toBe(200);
    expect(hitl.requests).toEqual([
      { channel: "http", identity: { kind: "admin" }, gate: { kind: "current" }, action: { kind: "approve" } },
    ]);
  });

  it("a cross-team caller's malformed body is refused 400 like anyone's, attempting nothing", async () => {
    const hitl = hitlHolding();
    const res = await postJson(
      app(baseRunDagDeps({ hitl }), state, OTHER_TEAM),
      "/runs/run-1/approve",
      { decision: "maybe" },
    );
    expect(res.status).toBe(400);
    expect(hitl.requests).toEqual([]);
  });

  it("AS-043: an unauthorized attempt the service cannot record answers the service's error", async () => {
    const hitl: HitlRunService = {
      ...hitlHolding(),
      recordApproval: async () => err({ kind: "redis-unavailable", operation: "audit" }),
    };
    const res = await postJson(
      app(baseRunDagDeps({ hitl }), state, OTHER_TEAM),
      "/runs/run-1/approve",
      { decision: "approve" },
    );
    expect(res.status).toBe(503);
  });

  it("maps reject body to a reject HumanAction", async () => {
    const hitl = hitlHolding();
    await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "reject", reason: "no" });
    expect((await hitl.decisionAt("review"))?.action).toEqual({ kind: "reject", reason: "no" });
  });

  const ACTION_BODIES: readonly (readonly [unknown, DecidedAction])[] = [
    [{ decision: "approve-with-edit", newOutput: { a: 1 } }, { kind: "approve-with-edit", newOutput: { a: 1 } }],
    [{ decision: "reroute", targetNodeId: "draft", reason: "redo" }, { kind: "reroute", targetNodeId: "draft" as NodeId, reason: "redo" }],
    [{ decision: "reroute", targetNodeId: "draft" }, { kind: "reroute", targetNodeId: "draft" as NodeId }],
  ];

  it.each(ACTION_BODIES)("maps %j to its HumanAction", async (body, action) => {
    const hitl = hitlHolding();
    await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", body);
    expect((await hitl.decisionAt("review"))?.action).toEqual(action);
  });

  it("carries a trimmed actedBy on the HTTP decision and audit beside the authenticated approver, never in its place", async () => {
    const hitl = hitlHolding();
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "approve", actedBy: "  Alice in the bridge  " });
    expect(res.status).toBe(200);
    expect<unknown>(await hitl.decisionAt("review")).toEqual({
      action: { kind: "approve" },
      channel: "http",
      approver: { kind: "admin" },
      actedBy: "Alice in the bridge",
      decidedAtMs: 1,
    });
    expect<unknown>(hitl.audited).toEqual([{
      runId: "run-1",
      atMs: 1,
      channel: "http",
      approver: { kind: "admin" },
      actedBy: "Alice in the bridge",
      outcome: "accepted",
      nodeId: "review",
      executesAs: EXECUTES_AS,
    }]);
  });

  it.each([[7], [null], [""], ["   "], ["a".repeat(257)], ["line\nbreak"], ["nul\u0000"]])(
    "400 on invalid actedBy %j, attempting nothing",
    async (actedBy) => {
      const hitl = hitlHolding();
      const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "approve", actedBy });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("invalid-decision");
      expect(await hitl.decisionAt("review")).toBeNull();
      expect(hitl.audited).toEqual([]);
    },
  );

  it("AS-043: ignores a client-forged actor: the approver is the authenticated principal, and the action carries no actor", async () => {
    const hitl = hitlHolding();
    await postJson(
      app(baseRunDagDeps({ hitl }), state, { kind: "team", team: markTeam("test-team"), label: "Trusted label" }),
      "/runs/run-1/approve",
      { decision: "approve", actor: "forged-admin" },
    );
    expect<unknown>(await hitl.decisionAt("review")).toEqual({ action: { kind: "approve" }, channel: "http", approver: { kind: "team", team: markTeam("test-team") }, decidedAtMs: 1 });
  });

  it("AS-043: not-pending for a known run is 409 naming its status", async () => {
    const hitl = hitlHolding(record({ status: { kind: "running" } }));
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "approve" });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe("run-not-suspended");
    expect(body.details).toEqual({ status: "running" });
  });

  it("AS-043: an approval for an unknown run is attempted, answered run-unknown, and refused 404", async () => {
    const hitl = hitlHolding(null);
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/ghost/approve", { decision: "approve" });
    expect(res.status).toBe(404);
    expect<unknown>(hitl.audited).toEqual([{ runId: "ghost", atMs: 1, outcome: "not-pending", channel: "http", approver: { kind: "admin" } }]);
  });

  it("a decide attempt the service cannot record answers the service's error, its internal text never disclosed", async () => {
    const hitl: HitlRunService = { ...hitlHolding(), recordApproval: async () => err({ kind: "redis-unavailable", operation: "SET NX" }) };
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "approve" });
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toBe("redis-unavailable");
    expect(body.message).toBe(GENERIC_SERVER_FAULT_MESSAGE);
  });

  it("LC-2: a run awaiting re-authorization is not awaiting review — 409 naming its status", async () => {
    const hitl = hitlHolding(record({ authority: DELEGATED_OPEN, status: AWAITING_REAUTHORIZATION }));
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "approve" });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe("run-not-suspended");
    expect(body.details).toEqual({ status: "awaiting-reauthorization" });
  });

  it("400 on a body that is not JSON, attempting nothing", async () => {
    const hitl = hitlHolding();
    const res = await app(baseRunDagDeps({ hitl }), state).request("/runs/run-1/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("body-parse-failed");
    expect(hitl.requests).toEqual([]);
  });

  it("AS-043: 400 on a JSON array body (parsed as a JSON object, never cast), attempting nothing", async () => {
    const hitl = hitlHolding();
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", [{ decision: "approve" }]);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("invalid-decision");
    expect(body.message).toBe("body must be a JSON object");
    expect(hitl.requests).toEqual([]);
  });

  it("400 on an invalid decision", async () => {
    const hitl = hitlHolding();
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "maybe" });
    expect(res.status).toBe(400);
    expect(hitl.requests).toEqual([]);
  });

  it("maps a reject without a reason to a reject with an empty reason", async () => {
    const hitl = hitlHolding();
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "reject" });
    expect(res.status).toBe(200);
    expect((await hitl.decisionAt("review"))?.action).toEqual({ kind: "reject", reason: "" });
  });

  it("400 when reject carries a reason that is not a string", async () => {
    const hitl = hitlHolding();
    for (const reason of [7, {}]) {
      const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "reject", reason });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("invalid-decision");
    }
    expect(await hitl.decisionAt("review")).toBeNull();
  });

  it("400 when reroute carries a malformed targetNodeId (parsed, not cast)", async () => {
    const hitl = hitlHolding();
    // "../evil" has '/' and '.', neither permitted by the id grammar.
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "reroute", targetNodeId: "../evil" });
    expect(res.status).toBe(400);
    expect(hitl.requests).toEqual([]);
  });

  it("404 on a malformed runId in the path, attempting nothing", async () => {
    const hitl = hitlHolding();
    // "bad.id" routes (period is path-safe) but is not a valid runId.
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/bad.id/approve", { decision: "approve" });
    expect(res.status).toBe(404);
    expect(hitl.requests).toEqual([]);
  });
});

// ── POST /runs/:runId/cancel (#237) ─────────────────────────────────────────

describe("POST /runs/:runId/cancel (#237)", () => {
  /** A caller outside the run's owning team (test-team). */
  const OTHER_TEAM: AuthIdentity = { kind: "team", team: markTeam("other-team"), label: "Other" };
  const state = readyState([makeRegisteredDag("hitl-dag", true)]);

  it("accepted: withdraws a suspended run, closes its review card, audits actedBy beside the approver, and answers 200 with endedAtMs", async () => {
    const closed: unknown[] = [];
    const hitl = hitlHolding(record(), {
      notifier: {
        notify: async () => ok(undefined),
        showCancelled: async (gate) => { closed.push(gate); },
      },
    });
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/cancel", { actedBy: "  Alice in the bridge  " });

    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ runId: "run-1", status: "cancelled", outcome: "accepted", endedAtMs: 1 });
    expect(closed).toEqual([{ runId: "run-1", nodeId: "review" }]);
    expect<unknown>(hitl.cancelAudited).toEqual([{
      runId: "run-1",
      atMs: 1,
      channel: "http",
      approver: { kind: "admin" },
      actedBy: "Alice in the bridge",
      outcome: "accepted",
    }]);

    const polled = await app(baseRunDagDeps({ hitl }), state).request("/runs/run-1");
    expect((await polled.json()).data).toEqual({ runId: "run-1", dagId: "hitl-dag", status: "cancelled", endedAtMs: 1 });
    const listed = await app(baseRunDagDeps({ hitl }), state).request("/reviews");
    expect(await listed.json()).toEqual({ ok: true, data: { reviews: [] } });
    const refused = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "approve" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: "run-not-suspended", details: { status: "cancelled" } });
  });

  it("a second cancel is a duplicate 200 with the same endedAtMs, and audits both attempts once", async () => {
    const hitl = hitlHolding();
    const routes = app(baseRunDagDeps({ hitl }), state);
    const first = await postJson(routes, "/runs/run-1/cancel", { actedBy: "first" });
    const second = await postJson(routes, "/runs/run-1/cancel", { actedBy: "second" });

    expect((await first.json()).data.outcome).toBe("accepted");
    expect(second.status).toBe(200);
    expect((await second.json()).data).toEqual({ runId: "run-1", status: "cancelled", outcome: "duplicate", endedAtMs: 1 });
    expect<unknown>(hitl.cancelAudited.map((record) => [record.outcome, record.actedBy])).toEqual([["accepted", "first"], ["duplicate", "second"]]);
  });

  it("a run already completed or failed is answered 409 run-already-ended and never rewritten", async () => {
    for (const status of [{ kind: "completed", output: 1 } as const, { kind: "failed", error: frameworkError.aborted("no") } as const]) {
      const hitl = hitlHolding(record({ status }));
      const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/cancel", {});
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        error: "run-already-ended",
        message: `Run 'run-1' has already ended (status '${status.kind}')`,
        details: { status: status.kind },
      });
      expect<unknown>(hitl.cancelAudited).toMatchObject([{ outcome: "already-ended" }]);
      const polled = await app(baseRunDagDeps({ hitl }), state).request("/runs/run-1");
      expect((await polled.json()).data.status).toBe(status.kind);
    }
  });

  it("unauthorized: 403 forbidden naming the caller and owner, audits the refusal, and leaves the run untouched", async () => {
    const hitl = hitlHolding();
    const res = await postJson(app(baseRunDagDeps({ hitl }), state, OTHER_TEAM), "/runs/run-1/cancel", { actedBy: "other" });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("forbidden");
    expect<unknown>(hitl.cancelAudited).toEqual([{
      runId: "run-1",
      atMs: 1,
      channel: "http",
      approver: { kind: "team", team: markTeam("other-team") },
      actedBy: "other",
      outcome: "unauthorized",
    }]);
    const polled = await app(baseRunDagDeps({ hitl }), state).request("/runs/run-1");
    expect((await polled.json()).data.status).toBe("suspended");
  });

  it("an unknown run answers 404 run-not-found and audits the attempt", async () => {
    const hitl = hitlHolding(null);
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/ghost/cancel", {});
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("run-not-found");
    expect<unknown>(hitl.cancelAudited).toEqual([{ runId: "ghost", atMs: 1, channel: "http", approver: { kind: "admin" }, outcome: "run-unknown" }]);
  });

  it("accepts an empty body, and a JSON object carrying only actedBy", async () => {
    const emptyHitl = hitlHolding();
    const empty = await app(baseRunDagDeps({ hitl: emptyHitl }), state).request("/runs/run-1/cancel", { method: "POST" });
    expect(empty.status).toBe(200);
    expect((await empty.json()).data.outcome).toBe("accepted");

    const bodyHitl = hitlHolding();
    const res = await postJson(app(baseRunDagDeps({ hitl: bodyHitl }), state), "/runs/run-1/cancel", { actedBy: "bridge" });
    expect(res.status).toBe(200);
    expect<string | undefined>(bodyHitl.cancelAudited[0]?.actedBy).toBe("bridge");
  });

  it("400 invalid-cancel on a body carrying an unknown field, deciding nothing", async () => {
    const hitl = hitlHolding();
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/cancel", { decision: "reject", reason: "not a cancellation" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid-cancel");
    expect<unknown>(hitl.cancelAudited).toEqual([]);
    const polled = await app(baseRunDagDeps({ hitl }), state).request("/runs/run-1");
    expect((await polled.json()).data.status).toBe("suspended");
  });

  it.each([[7], [null], [""], ["   "], ["a".repeat(257)], ["line\nbreak"], ["nul\u0000"]])(
    "400 invalid-cancel on invalid actedBy %j, attempting nothing",
    async (actedBy) => {
      const hitl = hitlHolding();
      const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/cancel", { actedBy });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("invalid-cancel");
      expect<unknown>(hitl.cancelAudited).toEqual([]);
      const polled = await app(baseRunDagDeps({ hitl }), state).request("/runs/run-1");
      expect((await polled.json()).data.status).toBe("suspended");
    },
  );

  it("400 on a non-object JSON body and on malformed JSON, attempting nothing", async () => {
    const hitl = hitlHolding();
    const routes = app(baseRunDagDeps({ hitl }), state);
    const array = await postJson(routes, "/runs/run-1/cancel", ["no"]);
    expect(array.status).toBe(400);
    expect((await array.json()).error).toBe("invalid-cancel");
    const malformed = await routes.request("/runs/run-1/cancel", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" });
    expect(malformed.status).toBe(400);
    expect((await malformed.json()).error).toBe("body-parse-failed");
    expect<unknown>(hitl.cancelAudited).toEqual([]);
  });

  it("answers 501 hitl-not-configured when the host has no HITL service", async () => {
    const res = await postJson(app(baseRunDagDeps(), state), "/runs/run-1/cancel", {});
    expect(res.status).toBe(501);
    expect((await res.json()).error).toBe("hitl-not-configured");
  });
});

// ── Through the composed worker ──────────────────────────────────────────────
//
// The same routes, mounted in the worker behind its signed-tenant-header check
// and the auth middleware, over one composeHitlRunService and one
// composeRunAuthorityWiring: what a realm user's request actually reaches.

describe("runs routes behind the worker (composed world)", () => {
  const scope = useWorldScope();

  it("AS-043: an approval of an unknown run through the worker is answered 404, audited once as not-pending on the audit channel, and its GET is 404", async () => {
    const audit = createCapturingAuditSink();
    const world = await buildHitlWorld(scope, {
      dags: [],
      catalog: {},
      // The deployment's agent identity is mapped to a DAG (an unmapped identity is a boot fault); no run of it starts here.
      deployment: identityDeploymentOf({ mappedDags: ["hitl-http-dag"] }),
      audit: audit.sink,
      syncPath: "unreached",
      runIdPrefix: "hitl-http-run",
    });

    const approved = await world.approve("hitl-http-unknown", APPROVER);
    expect(approved.status).toBe(404);
    const decisionAudits = audit.records.filter((r) => r.args[0] === "hitl-decision");
    expect(decisionAudits).toHaveLength(1);
    expect(decisionAudits[0]?.args[1]).toMatchObject({ outcome: "not-pending", runId: "hitl-http-unknown", channel: "http" });

    expect((await world.getRun("hitl-http-unknown", APPROVER)).status).toBe(404);
  });

  it("FR-027: POST /runs/:runId/delegation is mounted behind the worker: a presentation for a run not parked awaiting re-authorization is answered 409 run-not-awaiting-reauthorization through errorResponse and audited refused once", async () => {
    const audit = createCapturingAuditSink();
    const world = await buildHitlWorld(scope, {
      dags: [],
      catalog: {},
      deployment: identityDeploymentOf({ mappedDags: ["hitl-http-dag"] }),
      audit: audit.sink,
      syncPath: "unreached",
      runIdPrefix: "hitl-http-reauth",
      reauthorization: true,
    });

    const presented = await world.reauthorize("hitl-http-unparked", { as: INITIATOR });

    expect(presented.status).toBe(409);
    expect(presented.json).toMatchObject({ ok: false, error: "run-not-awaiting-reauthorization" });
    const reauthorizationAudits = audit.records.filter((r) => r.args[0] === "delegation-reauthorization");
    expect(reauthorizationAudits.map((r) => r.args[1])).toEqual([
      { runId: "hitl-http-unparked", outcome: "refused", refusal: { kind: "run-not-awaiting-reauthorization" } },
    ]);
  });
});

// The CT-3 worlds reach `POST /runs/:runId/delegation` and `GET /runs/:runId`
// through this in-process UDS transport; their AS-038 sweeps read what it
// recorded, so a forwarded exchange it fails to record would hide a leak.
describe("in-process UDS transport (CT-3 world forwarding)", () => {
  it("AS-038: records every forwarded exchange, request headers and response as the worker answered, and none while the worker is unreachable", async () => {
    const uds = createInProcessUdsTransport((request) =>
      Response.json({ seen: request.method }, { status: 202, headers: { "x-run": "run-1" } }));

    const forwarded = await uds.transport("/tmp/worker.sock", new Request("http://worker/runs/run-1/delegation", {
      method: "POST",
      headers: { authorization: "Bearer realm" },
    }));
    uds.setReachable(false);
    const refused = await uds.transport("/tmp/worker.sock", new Request("http://worker/runs/run-1"));

    expect(forwarded.ok && forwarded.value.status).toBe(202);
    expect(refused.ok ? "ok" : refused.error.reason).toBe("connect ECONNREFUSED /tmp/worker.sock");
    expect(uds.exchanges).toHaveLength(1);
    expect(uds.exchanges[0]).toMatchObject({
      socketPath: "/tmp/worker.sock",
      method: "POST",
      path: "/runs/run-1/delegation",
      headers: { authorization: "Bearer realm" },
      status: 202,
      responseHeaders: { "x-run": "run-1" },
      body: JSON.stringify({ seen: "POST" }),
    });
  });
});

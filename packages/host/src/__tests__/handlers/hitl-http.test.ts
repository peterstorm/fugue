// hitl-http.test.ts — HTTP surface for durable HITL runs (ADR-0060):
// the run-dag async fork (202 vs inline 200 vs 501) and the /runs status +
// approval endpoints. Uses a fake HitlRunService + a minimal Hono app.

import { describe, it, expect, mock } from "bun:test";
import { Hono } from "hono";
import { dagId, err, gitSha, nonEmptyString, ok, runId as mkRunId } from "@fuguejs/framework";
import type { HumanAction, NodeId, NodeContext, RunId, ScopedLlmMeter } from "@fuguejs/framework";
import { z } from "zod";
import { createRunDagHandler } from "../../http/handlers/run-dag.js";
import type { RunDagDeps } from "../../http/handlers/run-dag.js";
import { createGetRunHandler, createApproveRunHandler } from "../../http/handlers/runs.js";
import type { RegisteredDag, Registry } from "../../domain/registry.js";
import { freeze } from "../../domain/registry.js";
import type { HostState } from "../../domain/host-state.js";
import { markTeam } from "../../domain/auth.js";
import type { AgentClientId, AuthIdentity } from "../../domain/auth.js";
import { runViewOf } from "../../hitl/service.js";
import type { ApprovalAnswer, HitlRunService, ReauthorizationPresenter } from "../../hitl/service.js";
import { classifyCapabilities, parseCapabilityCatalog } from "../../domain/capability-catalog.js";
import { openDelegationWindow, parseCustodySeconds } from "../../domain/delegated-custody.js";
import { durationOfSeconds } from "../../domain/duration.js";
import { approvalAttemptOf } from "../../hitl/decision.js";
import type { ActingPrincipal, ApprovalAttempt, ApprovalRequest, RunMetadata, RunTimestampMs, RunView } from "../../hitl/types.js";
import { tryRunTimestampMs } from "../../hitl/types.js";
import type { RunStatus } from "../../hitl/run-status.js";
import { initConcurrency } from "../../domain/concurrency.js";
import { initCircuit } from "../../domain/circuit-breaker.js";
import { epochMsOf } from "../../domain/duration.js";
import { accessOf, unbrokeredAccessOf } from "../../domain/run-authority.js";
import type {
  AdmittedRun,
  EntraClientId,
  EntraObjectId,
  EntraTenantId,
  RealmSubject,
  RunAuthority,
} from "../../domain/run-authority-contract.js";
import { createRunAuthorityLifecycle } from "../../adapters/run-authority-lifecycle.js";
import { APPROVER, INITIATOR, buildHitlWorld, useWorldScope } from "../acceptance/support/hitl-world.js";
import { identityDeploymentOf } from "../acceptance/support/acceptance-world.js";
import { createCapturingAuditSink, createInProcessUdsTransport } from "../acceptance/support/identity-fakes.js";

const sha = gitSha("a".repeat(40));

const makeRegisteredDag = (id: string, hitl: boolean, team = "test-team"): RegisteredDag => ({
  id: dagId(id),
  team,
  route: `/dags/${id}/run`,
  dag: {
    id: dagId(id),
    nodes: hitl ? [{ id: "review", humanReview: { prompt: "ok?" } }] : [{ id: "n1" }],
    edges: [],
  } as unknown as RegisteredDag["dag"],
  inputSchema: z.unknown(),
  config: { timeout: 5000, maxConcurrency: 10 },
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

/** The admin's run on an unbrokered host: the authority admission decides here and every record carries. */
const UNBROKERED: RunAuthority = { kind: "unbrokered", principal: { kind: "agent" }, access: unbrokeredAccessOf([]) };

/** Unbrokered admission: every run is admitted under UNBROKERED. */
const admitUnbrokered: RunDagDeps["admitRunAuthority"] = async (_identity, registered, _header, id) =>
  ok({ runId: id, dagId: registered.id, ownerTeam: registered.team, plan: UNBROKERED } as unknown as AdmittedRun);

/** The real run-authority lifecycle of an unbrokered host: a decided plan never establishes, and nothing is brokered. */
const UNBROKERED_OWNER = createRunAuthorityLifecycle({
  establish: async () => {
    throw new Error("a decided plan never establishes");
  },
  reestablish: async () => {
    throw new Error("a sync run never re-establishes");
  },
  brokering: { kind: "unbrokered" },
  capabilityAuthority: {
    forRun: () => {
      throw new Error("an unbrokered run has no capability authority");
    },
  },
  custody: { delete: async () => ok(undefined) },
  logger: { info: () => {}, warn: () => {}, error: () => {} },
  now: () => epochMsOf(Date.now()),
});

/** The context's minted-LLM meter: the inline executor here mints nothing. */
const UNMETERED: ScopedLlmMeter = (_capability, _binding, nodeId) =>
  err({ kind: "validation", nodeId, message: "no LLM is minted in the HITL HTTP tests" });

const baseRunDagDeps = (overrides?: Partial<RunDagDeps>): RunDagDeps => {
  let concurrency = initConcurrency(50, 10);
  return {
    getConcurrency: () => concurrency,
    setConcurrency: (s) => { concurrency = s; },
    circuit: { get: () => initCircuit(Date.now()), set: () => {} },
    circuitConfig: { threshold: 5, windowMs: 60_000 },
    admitRunAuthority: admitUnbrokered,
    runAuthority: UNBROKERED_OWNER,
    createContext: async (_registered, id, _signal, authority) => ({ ctx: { runId: id } as unknown as NodeContext, authority, meterMintedLlm: UNMETERED }),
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

/** An agent's own run on a brokering host: what the runs' records here carry, so their gated steps act as the agent. */
const AGENT_RUN: RunAuthority = (() => {
  const access = accessOf([]);
  if (access.kind !== "app") throw new Error("an agent run with no requirements has app access");
  return { kind: "agent", agentClientId: "agent-hitl" as AgentClientId, access };
})();

const record = (overrides: Partial<RunMetadata> = {}): RunMetadata => ({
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
const AUDIENCE = "7a7a7a7a-0000-4000-8000-00000000007a" as EntraClientId;

/** The service's view clock: 1 ms, the instant every record here was last updated. */
const PRESENTER: ReauthorizationPresenter = { audienceOf: () => ({ kind: "audience", audience: AUDIENCE }), nowMs: epochMsOf(1) };

/** The service's view of a run, through its one issuer: its record, the principal its gated step acts as and, parked, what to present. */
const viewOf = (r: RunMetadata): RunView => runViewOf(r, PRESENTER);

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
const DELEGATED_OPEN: RunAuthority = (() => {
  const catalog = parseCapabilityCatalog({ [AWAITING_REAUTHORIZATION.capability]: { authority: "delegated", resource: "graph" } });
  if (!catalog.ok) throw new Error("catalog");
  const classified = classifyCapabilities(catalog.value, [{ nodeId: AWAITING_REAUTHORIZATION.nodeId, capability: AWAITING_REAUTHORIZATION.capability }]);
  const access = classified.ok ? accessOf(classified.value) : undefined;
  if (access?.kind !== "delegating") throw new Error("a delegated capability's access is delegating");
  const max = parseCustodySeconds(3_600, 3_600);
  if (!max.ok) throw new Error("custody seconds");
  return {
    kind: "user-delegated",
    agentClientId: "agent-hitl" as AgentClientId,
    initiator: {
      realmSub: "realm-initiator" as RealmSubject,
      entra: { oid: "7b7b7b7b-0000-4000-8000-00000000007b" as EntraObjectId, tid: "7c7c7c7c-0000-4000-8000-00000000007c" as EntraTenantId },
    },
    access,
    delegation: openDelegationWindow(epochMsOf(1), durationOfSeconds(3_600), max.value),
  };
})();

/** The attempts each fake service classified, in order. */
const attemptsMade = new WeakMap<HitlRunService, ApprovalAttempt[]>();

/**
 * A fake service over one run (`null`: unknown). Its recordApproval
 * authorizes each request exactly as the service does (the real
 * `approvalAttemptOf`, against the run's owning team), answers an
 * unauthorized attempt as such, and a decide attempt with `answer` (accepted
 * by default).
 */
const fakeHitl = (
  run: RunMetadata | null = record(),
  answer: (view: RunView | undefined) => ApprovalAnswer = (view) =>
    view === undefined ? { outcome: "not-pending", view } : { outcome: "accepted", view },
): HitlRunService => {
  const view = run === null ? undefined : viewOf(run);
  const attempts: ApprovalAttempt[] = [];
  const hitl: HitlRunService = {
    startRun: mock(async () => ok({ runId: mkRunId("run-1") })),
    processRun: async () => ok(undefined),
    recordApproval: mock(async (_runId: RunId, request: ApprovalRequest) => {
      const attempt = approvalAttemptOf(request, run?.ownerTeam);
      attempts.push(attempt);
      return ok(attempt.kind === "unauthorized" ? { outcome: "unauthorized" as const, view } : answer(view));
    }),
    // No route here posts a re-authorization (POST /runs/:runId/delegation is the matrices' and CT-3's).
    reauthorizeRun: async () => { throw new Error("no route here re-authorizes a run"); },
    reconcileActiveRuns: async () => ok([]),
    getRun: mock(async () => ok(view ?? null)),
  };
  attemptsMade.set(hitl, attempts);
  return hitl;
};

/** Every attempt the fake service classified the handler's requests as, in order. */
const attemptsOf = (hitl: HitlRunService): readonly ApprovalAttempt[] => attemptsMade.get(hitl) ?? [];

const app = (deps: RunDagDeps, state: HostState, identity: AuthIdentity = { kind: "admin" }) => {
  const a = new Hono();
  a.use("*", async (c, next) => {
    (c as unknown as { set: (k: string, v: unknown) => void }).set("hostState", state);
    (c as unknown as { set: (k: string, v: unknown) => void }).set("authIdentity", identity);
    await next();
  });
  a.post("/dags/:id/run", createRunDagHandler(deps) as unknown as (c: never) => Promise<Response>);
  a.get("/runs/:runId", createGetRunHandler(deps) as unknown as (c: never) => Promise<Response>);
  a.post("/runs/:runId/approve", createApproveRunHandler(deps) as unknown as (c: never) => Promise<Response>);
  return a;
};

const postJson = (a: ReturnType<typeof app>, path: string, body: unknown) =>
  a.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

// ── run-dag async fork ───────────────────────────────────────────────────────

describe("POST /dags/:id/run — HITL fork (ADR-0060)", () => {
  it("a HITL DAG with the engine wired enqueues and returns 202 + runId", async () => {
    const hitl = fakeHitl();
    const state = readyState([makeRegisteredDag("hitl-dag", true)]);
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/dags/hitl-dag/run", {});
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.data.status).toBe("queued");
    expect(body.data.runId).toBe("run-1");
    expect(hitl.startRun).toHaveBeenCalledTimes(1);
    // The run is admitted before the fork: the service starts the admitted run, its authority decided.
    const [admitted] = (hitl.startRun as ReturnType<typeof mock>).mock.calls[0] as [AdmittedRun];
    expect(admitted.plan).toEqual(UNBROKERED);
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
    const hitl = fakeHitl();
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
    const res = await app(baseRunDagDeps({ hitl: fakeHitl() }), state).request("/runs/run-1");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.status).toBe("suspended");
    expect(body.data.review).toEqual({ nodeId: "review", prompt: "ok?", executesAs: EXECUTES_AS });
  });

  it("LC-2: a run awaiting re-authorization prints its state, the node it parked at, the capability and the reason", async () => {
    // An agent's own run holds no delegated authority, so it can never be
    // re-authorized: its window is closed, until its last update, naming nothing to present.
    const hitl = fakeHitl(record({ status: AWAITING_REAUTHORIZATION }));
    const res = await app(baseRunDagDeps({ hitl }), state).request("/runs/run-1");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({
      runId: "run-1",
      dagId: "hitl-dag",
      status: "awaiting-reauthorization",
      reauthorization: { nodeId: "read-sites", capability: "msgraph:sites.read", reason: "custody-expired", until: 1, window: "closed" },
    });
  });

  it("AS-034: a delegated run awaiting re-authorization with its window open prints what to present and until when", async () => {
    const hitl = fakeHitl(record({ authority: DELEGATED_OPEN, status: AWAITING_REAUTHORIZATION }));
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
        header: "X-Fugue-Delegated-Authorization",
        endpoint: "/runs/run-1/delegation",
      },
    });
  });

  it("AS-034: an open window whose agent the directory no longer maps prints the gap as the audience", async () => {
    const run = record({ authority: DELEGATED_OPEN, status: AWAITING_REAUTHORIZATION });
    const unmapped = runViewOf(run, { ...PRESENTER, audienceOf: (agent) => ({ kind: "agent-unmapped", agentClientId: agent }) });
    const hitl: HitlRunService = { ...fakeHitl(run), getRun: async () => ok(unmapped) };
    const res = await app(baseRunDagDeps({ hitl }), state).request("/runs/run-1");
    const body = await res.json();
    expect(body.data.reauthorization).toMatchObject({ window: "open", audience: { kind: "agent-unmapped", agentClientId: "agent-hitl" } });
  });

  it("LC-2: a reauthorized run prints its state and the node it resumes at", async () => {
    const hitl = fakeHitl(record({ status: { kind: "reauthorized", nodeId: "read-sites" as NodeId } }));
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

  it("404 for an unknown run", async () => {
    const hitl = fakeHitl(null);
    const res = await app(baseRunDagDeps({ hitl }), state).request("/runs/ghost");
    expect(res.status).toBe(404);
  });

  it("a getRun failure is answered with the store's error, never a view", async () => {
    const hitl: HitlRunService = { ...fakeHitl(), getRun: async () => err({ kind: "redis-unavailable", operation: "GET" }) };
    const res = await app(baseRunDagDeps({ hitl }), state).request("/runs/run-1");
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("redis-unavailable");
  });

  it("403 when the caller cannot access the run's immutable owner team", async () => {
    const hitl = fakeHitl();
    const teamState = readyState([makeRegisteredDag("hitl-dag", true, "other-team")]);
    const res = await app(baseRunDagDeps({ hitl }), teamState, { kind: "team", team: markTeam("mine"), label: "Mine" }).request("/runs/run-1");
    expect(res.status).toBe(403);
  });

  it("keeps historical access with the persisted owner after the live DAG is reassigned", async () => {
    const hitl = fakeHitl();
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
      baseRunDagDeps({ hitl: fakeHitl() }),
      readyState([]),
      { kind: "team", team: markTeam("test-team"), label: "Original" },
    ).request("/runs/run-1");
    expect(res.status).toBe(200);
  });
});

// ── POST /runs/:runId/approve ────────────────────────────────────────────────

describe("POST /runs/:runId/approve", () => {
  const state = readyState([makeRegisteredDag("hitl-dag", true)]);

  it("AS-043: an approve is one decide attempt at the current gate by the authenticated approver; accepted answers 200 with the outcome and the acting principal", async () => {
    const hitl = fakeHitl();
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "approve" });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ runId: "run-1", status: "resuming", outcome: "accepted", executesAs: EXECUTES_AS });
    expect(attemptsOf(hitl)).toEqual([
      { kind: "decide", gate: { kind: "current" }, action: { kind: "approve" }, channel: "http", approver: { kind: "admin" } },
    ]);
  });

  it("AS-043: a duplicate (the same approver's retried request) answers 200 with outcome duplicate", async () => {
    const hitl = fakeHitl(record(), (view) => (view === undefined ? { outcome: "not-pending", view } : { outcome: "duplicate", view }));
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "approve" });
    expect(res.status).toBe(200);
    expect((await res.json()).data.outcome).toBe("duplicate");
  });

  it("SC-006 / AS-043: a cross-team approval is handed to the service, which refuses it: an unauthorized attempt naming the caller, 403 naming the caller's team and the run's owner", async () => {
    const hitl = fakeHitl();
    const res = await postJson(
      app(
        baseRunDagDeps({ hitl }),
        state,
        { kind: "team", team: markTeam("other-team"), label: "Other" },
      ),
      "/runs/run-1/approve",
      { decision: "approve" },
    );

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe("forbidden");
    expect(body.message).toBe("Token for 'other-team' cannot access run 'run-1' (run owned by 'test-team')");
    expect(attemptsOf(hitl)).toEqual([{ kind: "unauthorized", channel: "http", approver: { kind: "team", team: markTeam("other-team") } }]);
  });

  it("AS-043: the approve route reads no run itself: authorization is the service's, against the run it loads", async () => {
    const hitl: HitlRunService = { ...fakeHitl(), getRun: async () => { throw new Error("the approve route must not read the run"); } };
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "approve" });
    expect(res.status).toBe(200);
    expect((hitl.recordApproval as ReturnType<typeof mock>).mock.calls.map((call) => call[1])).toEqual([
      { channel: "http", identity: { kind: "admin" }, gate: { kind: "current" }, action: { kind: "approve" } },
    ]);
  });

  it("a cross-team caller's malformed body is refused 400 like anyone's, attempting nothing", async () => {
    const hitl = fakeHitl();
    const res = await postJson(
      app(baseRunDagDeps({ hitl }), state, { kind: "team", team: markTeam("other-team"), label: "Other" }),
      "/runs/run-1/approve",
      { decision: "maybe" },
    );
    expect(res.status).toBe(400);
    expect(attemptsOf(hitl)).toEqual([]);
  });

  it("AS-043: an unauthorized attempt the service cannot record answers the service's error", async () => {
    const hitl: HitlRunService = {
      ...fakeHitl(),
      recordApproval: async () => err({ kind: "redis-unavailable", operation: "audit" }),
    };
    const res = await postJson(
      app(baseRunDagDeps({ hitl }), state, { kind: "team", team: markTeam("other-team"), label: "Other" }),
      "/runs/run-1/approve",
      { decision: "approve" },
    );
    expect(res.status).toBe(503);
  });

  it("maps reject body to a reject HumanAction", async () => {
    const hitl = fakeHitl();
    await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "reject", reason: "no" });
    expect(attemptsOf(hitl).map((a) => a.kind === "decide" && a.action)).toEqual([{ kind: "reject", reason: "no" }]);
  });

  const ACTION_BODIES: readonly (readonly [unknown, HumanAction])[] = [
    [{ decision: "approve-with-edit", newOutput: { a: 1 } }, { kind: "approve-with-edit", newOutput: { a: 1 } }],
    [{ decision: "reroute", targetNodeId: "draft", reason: "redo" }, { kind: "reroute", targetNodeId: "draft" as NodeId, reason: "redo" }],
    [{ decision: "reroute", targetNodeId: "draft" }, { kind: "reroute", targetNodeId: "draft" as NodeId }],
  ];

  it.each(ACTION_BODIES)("maps %j to its HumanAction", async (body, action) => {
    const hitl = fakeHitl();
    await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", body);
    expect(attemptsOf(hitl).map((a) => a.kind === "decide" && a.action)).toEqual([action]);
  });

  it("AS-043: ignores a client-forged actor: the approver is the authenticated principal, and the action carries no actor", async () => {
    const hitl = fakeHitl();
    await postJson(
      app(baseRunDagDeps({ hitl }), state, { kind: "team", team: markTeam("test-team"), label: "Trusted label" }),
      "/runs/run-1/approve",
      { decision: "approve", actor: "forged-admin" },
    );
    expect(attemptsOf(hitl)).toEqual([
      { kind: "decide", gate: { kind: "current" }, action: { kind: "approve" }, channel: "http", approver: { kind: "team", team: markTeam("test-team") } },
    ]);
  });

  it("AS-043: not-pending for a known run is 409 naming its status", async () => {
    const hitl = fakeHitl(record({ status: { kind: "running" } }), (view) => ({ outcome: "not-pending", view }));
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "approve" });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe("run-not-suspended");
    expect(body.details).toEqual({ status: "running" });
  });

  it("AS-043: an approval for an unknown run is attempted, answered not-pending, and refused 404", async () => {
    const hitl = fakeHitl(null);
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/ghost/approve", { decision: "approve" });
    expect(res.status).toBe(404);
    expect(attemptsOf(hitl).map((a) => a.kind)).toEqual(["decide"]);
  });

  it("a decide attempt the service cannot record answers the service's error", async () => {
    const hitl: HitlRunService = { ...fakeHitl(), recordApproval: async () => err({ kind: "redis-unavailable", operation: "SET NX" }) };
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "approve" });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("redis-unavailable");
  });

  it("LC-2: a run awaiting re-authorization is not awaiting review — 409 naming its status", async () => {
    const hitl = fakeHitl(record({ status: AWAITING_REAUTHORIZATION }), (view) => ({ outcome: "not-pending", view }));
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "approve" });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe("run-not-suspended");
    expect(body.details).toEqual({ status: "awaiting-reauthorization" });
  });

  it("400 on a body that is not JSON, attempting nothing", async () => {
    const hitl = fakeHitl();
    const res = await app(baseRunDagDeps({ hitl }), state).request("/runs/run-1/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("body-parse-failed");
    expect(attemptsOf(hitl)).toEqual([]);
  });

  it("AS-043: 400 on a JSON array body (parsed as a JSON object, never cast), attempting nothing", async () => {
    const hitl = fakeHitl();
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", [{ decision: "approve" }]);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("invalid-decision");
    expect(body.message).toBe("body must be a JSON object");
    expect(attemptsOf(hitl)).toEqual([]);
  });

  it("400 on an invalid decision", async () => {
    const hitl = fakeHitl();
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "maybe" });
    expect(res.status).toBe(400);
    expect(attemptsOf(hitl)).toEqual([]);
  });

  it("400 when reject is missing a reason", async () => {
    const hitl = fakeHitl();
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "reject" });
    expect(res.status).toBe(400);
  });

  it("400 when reroute carries a malformed targetNodeId (parsed, not cast)", async () => {
    const hitl = fakeHitl();
    // "../evil" has '/' and '.', neither permitted by the id grammar.
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/run-1/approve", { decision: "reroute", targetNodeId: "../evil" });
    expect(res.status).toBe(400);
    expect(attemptsOf(hitl)).toEqual([]);
  });

  it("404 on a malformed runId in the path without touching the store", async () => {
    const hitl = fakeHitl();
    // "bad.id" routes (period is path-safe) but is not a valid runId.
    const res = await postJson(app(baseRunDagDeps({ hitl }), state), "/runs/bad.id/approve", { decision: "approve" });
    expect(res.status).toBe(404);
    expect(hitl.getRun).toHaveBeenCalledTimes(0);
    expect(attemptsOf(hitl)).toEqual([]);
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

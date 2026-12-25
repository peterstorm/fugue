import { describe, it, expect } from "bun:test";
import {
  dagId,
  gitSha,
  ok,
  err,
  frameworkError,
  runId,
  defineDagFromArray,
  createFetchNode,
  makeNodeContext,
  mapIndex,
  DAG_INPUT,
} from "@fuguejs/framework";
import type { AuthorityUnavailableCause, NodeContext, FrameworkError, DagId, Capability, CapabilityBroker } from "@fuguejs/framework";
import { z } from "zod";
import { settleBeforeDeadline } from "../../domain/settle-before-deadline.js";
import type { RunDagDeps } from "../../http/handlers/run-dag.js";
import type { RegisteredDag } from "../../domain/registry.js";
import type { HostState } from "../../domain/host-state.js";
import type { Registry } from "../../domain/registry.js";
import { freeze } from "../../domain/registry.js";
import { initConcurrency, acquire, withDagLimit } from "../../domain/concurrency.js";
import type { ConcurrencyState } from "../../domain/concurrency.js";
import { initCircuit } from "../../domain/circuit-breaker.js";
import type { CircuitState } from "../../domain/circuit-breaker.js";
import type { AuthIdentity } from "../../domain/auth.js";
import type {
  BrokeringNow,
  EntraPrincipal,
  RunAuthority,
  RunAuthorityIdentity,
} from "../../domain/run-authority-contract.js";
import { createDagExecutor } from "../../adapters/run-composition.js";
import { unbrokeredAccessOf } from "../../domain/run-authority.js";
import { epochMsOf } from "../../domain/duration.js";
import type { HitlRunService } from "../../hitl/service.js";
import type { HostError } from "../../domain/host-error.js";
import { GENERIC_SERVER_FAULT_MESSAGE } from "../../domain/host-error.js";
import {
  agentOf,
  DARK_ENTRA_LEG,
  entraObjectOf,
  entraTenantOf,
  NO_APP_ACCESS,
  realmSubjectOf,
} from "../fixtures/delegation-fixtures.js";
import { userIdentityOf } from "../../domain/__tests__/fixtures/user-identity.js";
import { BASE_ENV, catalogOf, configOf } from "../fixtures/identity-deployment-env.js";
import { admittedOf, handlesThrough, lifecycleFake, UNMETERED } from "../fixtures/run-authority-fakes.js";
import { runRouteApp } from "../fixtures/run-route.js";
import { markTeam } from "../../domain/auth.js";

// ── Helpers ────────────────────────────────────────────────────────────────

const sha = gitSha("a".repeat(40));

/** The realm Entra principal every user identity carries (FR-020). */
const USER_ENTRA: EntraPrincipal = {
  oid: entraObjectOf("6f1c1d2e-3b4a-4c5d-8e6f-7a8b9c0d1e2f"),
  tid: entraTenantOf("0a1b2c3d-4e5f-4061-8273-94a5b6c7d8e9"),
};

const makeDag = (id: string, team = "test-team"): RegisteredDag => ({
  id: dagId(id),
  team: markTeam(team),
  route: `/dags/${id}/run`,
  dag: { id: dagId(id), nodes: [], edges: [] } as unknown as RegisteredDag["dag"],
  inputSchema: z.object({ query: z.string() }),
  config: { timeout: 5000, maxConcurrency: 10, cacheTtlMs: 60_000, checkpointTtlMs: 60_000 },
  meta: { description: "test", version: "1.0" },
  loadedAt: Date.now(),
  sha,
  status: { kind: "healthy" },
  prompts: new Map(),
  modulePath: `/tmp/dags/test-team/${id}/dag.ts`,
});

const makeDisabledDag = (id: string): RegisteredDag => ({
  ...makeDag(id),
  status: { kind: "disabled", reason: "circuit open" },
});

const makeHitlDag = (id: string): RegisteredDag => ({
  ...makeDag(id),
  dag: {
    id: dagId(id),
    nodes: [{ humanReview: { prompt: "Approve?" } }],
    edges: [],
  } as unknown as RegisteredDag["dag"],
});

const makeReadyState = (registry: Registry): HostState => ({
  phase: "ready",
  registry,
  lastSyncAt: Date.now(),
  lastSyncSha: sha,
});

const makeBootingState = (): HostState => ({ phase: "booting", startedAt: Date.now() });

// ── The run-authority seams: admission and the real sync bracket ─────────────

/** The plan admission decides for `identity` on an unbrokered host: a user's run names its initiator. */
const unbrokeredPlanFor = (identity: RunAuthorityIdentity): Extract<RunAuthority, { readonly kind: "unbrokered" }> => ({
  kind: "unbrokered",
  principal: identity.kind === "user" ? { kind: "user", initiator: { realmSub: identity.sub, entra: identity.entra } } : { kind: "agent" },
  access: unbrokeredAccessOf([]),
});

/** Unbrokered admission: every run is admitted, deciding `unbrokeredPlanFor` its identity. */
const unbrokeredAdmission: RunDagDeps["admitRunAuthority"] = async (identity, registered, _header, id) =>
  ok(admittedOf(registered, id, unbrokeredPlanFor(identity)));

/**
 * The real run-authority lifecycle under `brokering`, every handle carrying
 * `broker`. A decided plan never establishes, and a sync run's release is a
 * no-op delete here: the custody rows live in custody-release.matrix.test.ts.
 */
const ownerOver = (brokering: BrokeringNow, broker: CapabilityBroker) => lifecycleFake({ brokering, capabilityAuthority: handlesThrough(broker) });

const UNBROKERED_OWNER = lifecycleFake();

const successExecuteDag = (async () => ok({ result: "success" })) as RunDagDeps["executeDag"];
const failExecuteDag = (async () => err(frameworkError.nodeCrash("n", "boom", { retriability: "non-retriable" }))) as RunDagDeps["executeDag"];

const defaultDeps = (overrides?: Partial<RunDagDeps>): RunDagDeps => {
  let concurrency = initConcurrency(50, 10);
  const circuits = new Map<DagId, CircuitState>();

  return {
    getConcurrency: () => concurrency,
    setConcurrency: (s) => { concurrency = s; },
    circuit: {
      get: (id) => circuits.get(id) ?? initCircuit(Date.now()),
      set: (id, s) => { circuits.set(id, s); },
    },
    circuitConfig: { threshold: 5, windowMs: 60_000 },
    admitRunAuthority: unbrokeredAdmission,
    runAuthority: UNBROKERED_OWNER,
    createContext: async (_registered, requestedRunId, _signal, authority) => ({
      ctx: { runId: requestedRunId } as unknown as NodeContext,
      authority,
      meterMintedLlm: UNMETERED,
    }),
    executeDag: successExecuteDag,
    clock: () => Date.now(),
    newRunId: () => runId("test-run-id"),
    ...overrides,
  };
};

/**
 * One instant for BOTH clocks on the deadline path: the lifecycle fixes the
 * deadline (`now + window`) and the route recomputes `remaining` from
 * `deps.clock`. On wall clocks a millisecond can pass between those reads, so a
 * 1 ms timeout answered 408 through `remaining === 0` WITHOUT ever starting the
 * pipeline (measured at ~2-3% of requests, idle) — and any late-settlement
 * diagnostic or hang the row meant to exercise was unreachable. Frozen,
 * `remaining` is exactly the DAG's timeout, the pipeline always starts, and only
 * the route's own deadline timer decides the 408.
 */
const FROZEN_NOW = 1_750_000_000_000;
const frozenClockDeps = (overrides?: Partial<RunDagDeps>): RunDagDeps =>
  defaultDeps({
    clock: () => FROZEN_NOW,
    runAuthority: lifecycleFake({ now: () => epochMsOf(FROZEN_NOW) }),
    ...overrides,
  });

interface LoggedLine {
  readonly level: "info" | "warn" | "error";
  readonly message: string;
  readonly data?: Record<string, unknown> | undefined;
}

/**
 * A logger recording every line, and `logged(message)`: a promise of the first
 * line carrying `message`, whether it already landed or lands later. A row
 * awaits the diagnostic itself instead of sleeping and hoping it arrived; if it
 * never arrives the row fails on the test timeout, never passes by luck.
 */
const awaitableLogger = () => {
  const lines: LoggedLine[] = [];
  const waiters: Array<{ readonly message: string; readonly resolve: (line: LoggedLine) => void }> = [];
  const record = (level: LoggedLine["level"]) => (message: string, data?: Record<string, unknown>): void => {
    const line: LoggedLine = { level, message, data };
    lines.push(line);
    for (const waiter of waiters) if (waiter.message === message) waiter.resolve(line);
  };
  const logger: NonNullable<RunDagDeps["logger"]> = { info: record("info"), warn: record("warn"), error: record("error") };
  const logged = (message: string): Promise<LoggedLine> => {
    const landed = lines.find((line) => line.message === message);
    return landed !== undefined ? Promise.resolve(landed) : new Promise((resolve) => waiters.push({ message, resolve }));
  };
  return { logger, logged };
};

const post = (app: ReturnType<typeof runRouteApp>, id: string, body: unknown) =>
  app.request(`/dags/${id}/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

// ── Tests ──────────────────────────────────────────────────────────────────

describe("run-dag handler", () => {
  const dag = makeDag("test-dag");
  const registry = freeze([dag], sha, Date.now());
  const readyState = makeReadyState(registry);

  it("returns 400 for invalid DagId format", async () => {
    const app = runRouteApp(defaultDeps(), readyState);
    const res = await post(app, "invalid:id:with:colons", { query: "hi" });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("invalid-dag-id");
  });

  it("returns 503 when host is booting", async () => {
    const app = runRouteApp(defaultDeps(), makeBootingState());
    const res = await post(app, "test-dag", { query: "hi" });
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toBe("host-unavailable");
  });

  it("returns 404 when DAG not found", async () => {
    const app = runRouteApp(defaultDeps(), readyState);
    const res = await post(app, "nonexistent-dag", { query: "hi" });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toBe("dag-not-found");
  });

  it("returns 503 when DAG is disabled", async () => {
    const disabledDag = makeDisabledDag("disabled-dag");
    const reg = freeze([disabledDag], sha, Date.now());
    const app = runRouteApp(defaultDeps(), makeReadyState(reg));
    const res = await post(app, "disabled-dag", { query: "hi" });
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toBe("dag-disabled");
  });

  it("returns 401 when authIdentity is missing", async () => {
    const app = runRouteApp(defaultDeps(), readyState, null);
    const res = await post(app, "test-dag", { query: "hi" });
    expect(res.status).toBe(401);
  });

  it("returns 403 before invoking either synchronous or HITL execution for another team", async () => {
    const identity: AuthIdentity = { kind: "team", team: markTeam("other-team"), label: "other" };

    for (const candidate of [makeDag("sync-denied"), makeHitlDag("hitl-denied")]) {
      let executeCalls = 0;
      let startRunCalls = 0;
      let concurrencyWrites = 0;
      const hitl = {
        async startRun() {
          startRunCalls++;
          return ok({ runId: "should-not-run" as never });
        },
      } as unknown as HitlRunService;
      const deps = defaultDeps({
        hitl,
        executeDag: (async () => {
          executeCalls++;
          return ok({ unreachable: true });
        }) as RunDagDeps["executeDag"],
        setConcurrency: () => { concurrencyWrites++; },
      });
      const deniedState = makeReadyState(freeze([candidate], sha, Date.now()));
      const res = await post(runRouteApp(deps, deniedState, identity), candidate.id, { query: "hi" });

      expect(res.status).toBe(403);
      expect((await res.json()).error).toBe("forbidden");
      expect(executeCalls).toBe(0);
      expect(startRunCalls).toBe(0);
      expect(concurrencyWrites).toBe(0);
    }
  });

  it("maps HITL start failures through httpStatusFor without synchronous fallback", async () => {
    const hitlDag = makeHitlDag("hitl-start-failure");
    const hitlState = makeReadyState(freeze([hitlDag], sha, Date.now()));
    let executeCalls = 0;
    const hitl = {
      async startRun() {
        return err({ kind: "redis-unavailable" as const, operation: "create-hitl-run" });
      },
    } as unknown as HitlRunService;
    const deps = defaultDeps({
      hitl,
      executeDag: (async () => {
        executeCalls += 1;
        return ok({ unreachable: true });
      }) as RunDagDeps["executeDag"],
    });

    const res = await post(
      runRouteApp(deps, hitlState),
      "hitl-start-failure",
      { query: "hi" },
    );
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body.error).toBe("redis-unavailable");
    expect(body.ok).toBe(false);
    expect(executeCalls).toBe(0);
  });

  // ── The two HITL fork branches with no coverage before round 15 ────────────
  // `defaultDeps()` leaves `hitl` undefined, which is exactly the
  // not-configured host: without this test, inverting or dropping the guard
  // would silently let a humanReview DAG fall through to the SYNCHRONOUS path,
  // where it can park for a human while holding a request open.
  it("refuses a humanReview DAG with 501 when the host has no HITL wired", async () => {
    let executeCalls = 0;
    const deps = defaultDeps({
      executeDag: (async () => {
        executeCalls += 1;
        return ok({ unreachable: true });
      }) as RunDagDeps["executeDag"],
    });
    expect(deps.hitl).toBeUndefined();

    const res = await post(
      runRouteApp(deps, makeReadyState(freeze([makeHitlDag("hitl-unwired")], sha, Date.now()))),
      "hitl-unwired",
      { query: "hi" },
    );
    const body = await res.json();

    expect(res.status).toBe(501);
    expect(body.ok).toBe(false);
    expect(body.error).toBe("hitl-not-configured");
    // The refusal must be terminal, not a fallback: the synchronous executor
    // is the thing this branch exists to keep a HITL DAG away from.
    expect(executeCalls).toBe(0);
  });

  it("enqueues a humanReview DAG and answers 202 queued with the engine's runId", async () => {
    let executeCalls = 0;
    let startRunCalls = 0;
    const hitl = {
      async startRun() {
        startRunCalls += 1;
        return ok({ runId: runId("hitl-queued-run") });
      },
    } as unknown as HitlRunService;
    const deps = defaultDeps({
      hitl,
      executeDag: (async () => {
        executeCalls += 1;
        return ok({ unreachable: true });
      }) as RunDagDeps["executeDag"],
    });

    const res = await post(
      runRouteApp(deps, makeReadyState(freeze([makeHitlDag("hitl-queued")], sha, Date.now()))),
      "hitl-queued",
      { query: "hi" },
    );
    const body = await res.json();

    expect(res.status).toBe(202);
    expect(body.ok).toBe(true);
    expect(body.data).toEqual({ runId: "hitl-queued-run", status: "queued" });
    // The runId is mirrored at the top level too — clients poll GET /runs/:id
    // with it, so both spellings are part of the contract.
    expect(body.runId).toBe("hitl-queued-run");
    expect(startRunCalls).toBe(1);
    expect(executeCalls).toBe(0);
  });

  // ── 5xx disclosure discipline on the HITL path (round-13 C2) ───────────────
  // This handler renders HITL `startRun` failures itself — they never reach the
  // error-handler middleware that owns the 4xx/5xx discipline. A 5xx HostError's
  // formatted text splices raw internal state (`internal-invariant-violated`
  // carries the caught error's own message), so rendering it verbatim leaked it.

  const INTERNAL_DETAIL = "HITL clock threw outside its port contract: EBADF /var/secrets/token";

  const hitlFailingWith = (error: HostError): HitlRunService =>
    ({ async startRun() { return err(error); } }) as unknown as HitlRunService;

  it("does not echo a 5xx HostError's internal detail to the caller", async () => {
    const logged: Array<{ message: string; data: Record<string, unknown> }> = [];
    const deps = defaultDeps({
      hitl: hitlFailingWith({ kind: "internal-invariant-violated", message: INTERNAL_DETAIL, context: {} }),
      logger: {
        info: () => {},
        warn: () => {},
        error: (message: string, data?: Record<string, unknown>) => {
          logged.push({ message, data: data ?? {} });
        },
      } as RunDagDeps["logger"],
    });

    const res = await post(
      runRouteApp(deps, makeReadyState(freeze([makeHitlDag("hitl-5xx")], sha, Date.now()))),
      "hitl-5xx",
      { query: "hi" },
    );
    const body = await res.json();
    const wire = JSON.stringify(body);

    expect(res.status).toBe(500);
    // The kind stays — it is the caller's stable handle on the failure class.
    expect(body.error).toBe("internal-invariant-violated");
    // The internal state does NOT, on any field of the body.
    expect(wire).not.toContain(INTERNAL_DETAIL);
    expect(wire).not.toContain("EBADF");
    expect(body.message).toBe("An unexpected error occurred");
    expect(body.details).toBeUndefined();

    // …and it is not simply dropped: the operator still gets it server-side.
    expect(logged.some((entry) => JSON.stringify(entry.data).includes(INTERNAL_DETAIL))).toBe(true);
  });

  it("suppresses the 5xx body detail even with no logger wired", async () => {
    const deps = defaultDeps({
      hitl: hitlFailingWith({ kind: "internal-invariant-violated", message: INTERNAL_DETAIL, context: {} }),
    });

    const res = await post(
      runRouteApp(deps, makeReadyState(freeze([makeHitlDag("hitl-5xx-nolog")], sha, Date.now()))),
      "hitl-5xx-nolog",
      { query: "hi" },
    );

    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain(INTERNAL_DETAIL);
  });

  // ── Every server fault reaches an operator (round-14 A1) ──────────────────
  // `hostErrorResponse` withholds a 5xx's detail from the body and logs it
  // instead — but `logger` is an optional parameter, and only the HITL call
  // site passed it. `dag-disabled` and `circuit-open` are BOTH 503, and
  // `logWithoutThrowingTo` calls `logger?.[level]?.(…)`, so an absent logger is
  // a silent no-op: the reason a request was refused reached nobody, on either
  // channel. `circuit-breaker.ts` is a pure domain module with no logging of
  // its own, so this handler was the only place it could ever have surfaced.

  const capturingLogger = () => {
    const logs: Array<{ message: string; data: Record<string, unknown> }> = [];
    return {
      logs,
      logger: {
        info: () => {},
        warn: () => {},
        error: (message: string, data?: Record<string, unknown>) => {
          logs.push({ message, data: data ?? {} });
        },
      } as RunDagDeps["logger"],
    };
  };

  it("logs the withheld detail when a disabled DAG is refused", async () => {
    const { logs, logger } = capturingLogger();
    const disabled = makeDisabledDag("disabled-logging");

    const res = await post(
      runRouteApp(defaultDeps({ logger }), makeReadyState(freeze([disabled], sha, Date.now()))),
      "disabled-logging",
      { query: "hi" },
    );
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body.error).toBe("dag-disabled");
    // Withheld from the caller…
    expect(JSON.stringify(body)).not.toContain("circuit open");
    expect(body.details).toBeUndefined();
    // …but not lost: the operator still gets the reason.
    expect(logs.some((entry) => JSON.stringify(entry.data).includes("circuit open"))).toBe(true);
  });

  it("logs the withheld detail when an open circuit refuses a run", async () => {
    const { logs, logger } = capturingLogger();
    const base = makeDag("circuit-logging");
    const cbDag: RegisteredDag = {
      ...base,
      config: { ...base.config, circuitBreaker: { failureThreshold: 1 } },
    };
    const app = runRouteApp(
      defaultDeps({
        logger,
        createContext: () => { throw new Error("ctx init failed"); },
      }),
      makeReadyState(freeze([cbDag], sha, Date.now())),
    );

    await post(app, "circuit-logging", { query: "x" });
    await post(app, "circuit-logging", { query: "x" });
    const refused = await post(app, "circuit-logging", { query: "x" });
    const body = await refused.json();

    expect(refused.status).toBe(503);
    expect(body.error).toBe("circuit-open");
    expect(body.details).toBeUndefined();
    // The breaker state is unobservable anywhere else — this log is the only
    // place an operator can learn the run was refused by an open circuit.
    expect(logs.some((entry) => String(entry.data["kind"]) === "circuit-open")).toBe(true);
  });

  it("still refuses safely when no logger is wired at either 503 site", async () => {
    // The logger is optional; losing the diagnostic must never cost the refusal.
    const disabled = await post(
      runRouteApp(defaultDeps(), makeReadyState(freeze([makeDisabledDag("no-logger")], sha, Date.now()))),
      "no-logger",
      { query: "hi" },
    );

    expect(disabled.status).toBe(503);
    expect(JSON.stringify(await disabled.json())).not.toContain("circuit open");
  });

  it("keeps 4xx HostErrors precise — the discipline is status-driven, not blanket", async () => {
    // A curated caller-facing 4xx keeps its exact message and details.
    const res = await post(
      runRouteApp(defaultDeps(), makeReadyState(freeze([makeDag("present")], sha, Date.now()))),
      "absent-dag",
      { query: "hi" },
    );
    const body = await res.json();

    expect(res.status).toBe(404);
    expect(body.error).toBe("dag-not-found");
    expect(body.message).not.toBe("An unexpected error occurred");
    expect(body.details).toBeDefined();
  });

  describe("identity threading into the run (FR-307, AS-039)", () => {
    // The caller's identity reaches admission, which decides the run's
    // authority; the context is built under the bracket's authority itself,
    // handed through by identity, never re-derived from the caller.
    const runWith = async (identity: AuthIdentity) => {
      const admitted: RunAuthorityIdentity[] = [];
      const contexts: RunAuthority[] = [];
      const deps = defaultDeps({
        admitRunAuthority: async (who, registered, header, id) => {
          admitted.push(who);
          return unbrokeredAdmission(who, registered, header, id);
        },
        createContext: async (_reg, id, _sig, authority) => {
          contexts.push(authority);
          return { ctx: { runId: id } as unknown as NodeContext, authority, meterMintedLlm: UNMETERED };
        },
      });
      const app = runRouteApp(deps, readyState, identity);
      const res = await post(app, "test-dag", { query: "hi" });
      return { res, admitted, contexts };
    };

    it("admits a user-initiated run under its identity, and builds the context under the authority naming that initiator", async () => {
      const identity = userIdentityOf({ realmSub: realmSubjectOf("user-abc"), entra: USER_ENTRA }, { azp: "fugue-frontend" });
      const { res, admitted, contexts } = await runWith(identity);
      expect(res.status).toBe(200);
      expect(admitted).toEqual([identity]);
      expect(contexts).toEqual([unbrokeredPlanFor(identity)]);
    });

    it("admits the admin's run under its identity, its context under an agent-principal authority", async () => {
      const identity: AuthIdentity = { kind: "admin" };
      const { res, admitted, contexts } = await runWith(identity);
      expect(res.status).toBe(200);
      expect(admitted).toEqual([{ kind: "admin" }]);
      expect(contexts).toEqual([unbrokeredPlanFor(identity)]);
    });

    it("admits a team's run under its identity unchanged", async () => {
      const identity: AuthIdentity = { kind: "team", team: markTeam("test-team"), label: "Test" };
      const { res, admitted, contexts } = await runWith(identity);
      expect(res.status).toBe(200);
      expect(admitted).toEqual([identity]);
      expect(contexts).toEqual([unbrokeredPlanFor(identity)]);
    });
  });

  // ── SC-005: authorization runs BEFORE concurrency acquisition ─────────────
  // A user whose run-authorization policy denies the DAG's team must be refused
  // (403) and must NOT have a concurrency slot acquired — the auth gate
  // short-circuits before `acquire`. We prove the ORDERING by exhausting global
  // concurrency (so the acquire branch would 429 if it were reached) and
  // asserting the response is 403, not 429: the only way to get 403 is for
  // `canAccessDag` to run first. We also assert `setConcurrency` was never
  // called (no slot mutation happened).
  describe("SC-005 — user denial precedes concurrency acquisition", () => {
    it("returns 403 (not 429) for a denied user even when concurrency is exhausted, and never touches the slot counter", async () => {
      const denied = userIdentityOf(
        { realmSub: realmSubjectOf("outsider"), entra: USER_ENTRA },
        // Not a member of the DAG's team ("test-team") → denied.
        { azp: "fugue-frontend", canRunDag: (dagTeam) => ["some-other-team"].includes(dagTeam) },
      );
      let setCalls = 0;
      const deps = defaultDeps({
        // Zero global slots: if acquire were reached, this would be a 429.
        getConcurrency: () => initConcurrency(0, 10),
        setConcurrency: () => { setCalls += 1; },
      });
      const app = runRouteApp(deps, readyState, denied);
      const res = await post(app, "test-dag", { query: "hi" });

      // 403 proves the auth gate ran FIRST — a 429 would mean acquire ran before it.
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toBe("forbidden");
      // No slot was acquired or released — the counter was never mutated.
      expect(setCalls).toBe(0);
    });

    it("returns 200 for a member user (positive control — the gate admits members)", async () => {
      const member = userIdentityOf(
        { realmSub: realmSubjectOf("insider"), entra: USER_ENTRA },
        { azp: "fugue-frontend", canRunDag: (dagTeam) => ["test-team"].includes(dagTeam) },
      );
      const app = runRouteApp(defaultDeps(), readyState, member);
      const res = await post(app, "test-dag", { query: "hi" });
      expect(res.status).toBe(200);
    });
  });

  it("returns 400 for non-JSON body", async () => {
    const app = runRouteApp(defaultDeps(), readyState);
    const res = await app.request("/dags/test-dag/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not json {{{",
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("body-parse-failed");
  });

  it("returns 400 when request JSON parsing throws a hostile non-Error", async () => {
    const hostile = { toString: () => { throw new Error("coercion must not run"); } };
    const app = runRouteApp(defaultDeps(), readyState, { kind: "admin" }, (mount) =>
      mount.use("*", async (c, next) => {
        Object.defineProperty(c.req, "json", {
          value: async () => { throw hostile; },
        });
        await next();
      }),
    );

    const response = await post(app, "test-dag", { query: "hi" });

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe("body-parse-failed");
    expect(typeof body.details.message).toBe("string");
  });

  it("returns 400 for input validation failure", async () => {
    const app = runRouteApp(defaultDeps(), readyState);
    const res = await post(app, "test-dag", { wrong: "field" });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("input-validation-failed");
  });

  it("returns 429 when global concurrency exceeded", async () => {
    const deps = defaultDeps({
      getConcurrency: () => initConcurrency(0, 10),
    });
    const app = runRouteApp(deps, readyState);
    const res = await post(app, "test-dag", { query: "hi" });
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error).toBe("global-concurrency-exceeded");
    expect(res.headers.get("Retry-After")).toBe("5");
  });

  it("returns 429 with scope=dag when the per-DAG limit is exhausted (global has headroom)", async () => {
    // Per-DAG limit of 1, already occupied — global (50) still has plenty of room, so the
    // rejection MUST be the per-DAG branch (scope=dag), not the global one tested above.
    let concurrency = withDagLimit(initConcurrency(50, 10), dagId("test-dag"), 1);
    const acq = acquire(concurrency, dagId("test-dag"), Date.now());
    expect(acq.ok).toBe(true);
    if (acq.ok) concurrency = acq.value.state;

    const deps = defaultDeps({
      getConcurrency: () => concurrency,
      setConcurrency: (s) => { concurrency = s; },
    });
    const app = runRouteApp(deps, readyState);
    const res = await post(app, "test-dag", { query: "hi" });

    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error).toBe("dag-concurrency-exceeded");
    expect(body.details.scope).toBe("dag");
    expect(res.headers.get("Retry-After")).toBe("5");
    // Global headroom was never touched on the per-DAG rejection.
    expect(concurrency.global.current).toBe(1);
  });

  it("returns 500 and releases the concurrency token when createContext throws", async () => {
    // Exercises the setup-guard branch: createContext throwing must mark the
    // circuit, rethrow → 500, and still release the slot in the outer finally.
    let concurrency = initConcurrency(50, 10);
    const deps = defaultDeps({
      getConcurrency: () => concurrency,
      setConcurrency: (s) => { concurrency = s; },
      createContext: () => { throw new Error("context init blew up"); },
    });
    const app = runRouteApp(deps, readyState);
    const res = await post(app, "test-dag", { query: "hi" });

    expect(res.status).toBe(500);
    // The slot acquired before execution must be released — no leak on the setup-throw path.
    expect(concurrency.global.current).toBe(0);
  });

  it("records a circuit failure on the createContext-throws path (opens per-DAG breaker at threshold)", async () => {
    // failureThreshold 1 → breaker opens after the 2nd failure. If the setup-throw branch did
    // NOT call markFailure, the breaker would never open and request 3 would 500 like the rest.
    const base = makeDag("ctx-throw-dag");
    const cbDag: RegisteredDag = { ...base, config: { ...base.config, circuitBreaker: { failureThreshold: 1 } } };
    const reg = freeze([cbDag], sha, Date.now());
    const deps = defaultDeps({ createContext: () => { throw new Error("ctx init failed"); } });
    const app = runRouteApp(deps, makeReadyState(reg));

    expect((await post(app, "ctx-throw-dag", { query: "x" })).status).toBe(500); // failure 1
    expect((await post(app, "ctx-throw-dag", { query: "x" })).status).toBe(500); // failure 2 → opens
    const r3 = await post(app, "ctx-throw-dag", { query: "x" });
    expect(r3.status).toBe(503);                                                  // circuit now open
    // Its own kind — NOT `dag-disabled`, which is the administrative state a
    // client cannot wait out. An open circuit clears after the cooldown, so it
    // also advertises a Retry-After derived from that cooldown.
    expect((await r3.json()).error).toBe("circuit-open");
    expect(r3.headers.get("Retry-After")).toBe("30");
  });

  it("returns 500 and releases the concurrency token when createContext rejects (async)", async () => {
    // Async sibling of the sync-throw setup-guard test above. The async migration introduced
    // a new failure mode: `await deps.createContext(...)` resolving to a REJECTED promise (how a
    // failing broker surfaces in Wave 4). The setup-guard catch must handle it identically to a
    // sync throw — mark the circuit, return 500, and release the slot.
    let concurrency = initConcurrency(50, 10);
    const deps = defaultDeps({
      getConcurrency: () => concurrency,
      setConcurrency: (s) => { concurrency = s; },
      createContext: () => Promise.reject(new Error("async context init failed")),
    });
    const app = runRouteApp(deps, readyState);
    const res = await post(app, "test-dag", { query: "hi" });

    expect(res.status).toBe(500);
    // The slot acquired before execution must be released — no leak on the async-reject path.
    expect(concurrency.global.current).toBe(0);
  });

  it("records a circuit failure on the createContext-rejects (async) path (opens per-DAG breaker at threshold)", async () => {
    // Async sibling of the sync-throw circuit-failure test. A rejected createContext promise must
    // call markFailure exactly like a sync throw, so the breaker opens at the threshold.
    const base = makeDag("ctx-reject-dag");
    const cbDag: RegisteredDag = { ...base, config: { ...base.config, circuitBreaker: { failureThreshold: 1 } } };
    const reg = freeze([cbDag], sha, Date.now());
    const deps = defaultDeps({ createContext: () => Promise.reject(new Error("async ctx init failed")) });
    const app = runRouteApp(deps, makeReadyState(reg));

    expect((await post(app, "ctx-reject-dag", { query: "x" })).status).toBe(500); // failure 1
    expect((await post(app, "ctx-reject-dag", { query: "x" })).status).toBe(500); // failure 2 → opens
    const r3 = await post(app, "ctx-reject-dag", { query: "x" });
    expect(r3.status).toBe(503);                                                  // circuit now open
    // Its own kind — NOT `dag-disabled`, which is the administrative state a
    // client cannot wait out. An open circuit clears after the cooldown, so it
    // also advertises a Retry-After derived from that cooldown.
    expect((await r3.json()).error).toBe("circuit-open");
    expect(r3.headers.get("Retry-After")).toBe("30");
  });

  /** The default deps over test-dag's circuit seeded `circuit` and the host's concurrency at `concurrency`, both read back by the row. */
  const observedDeps = (circuit: CircuitState, concurrency: ConcurrencyState) => {
    const circuits = new Map<DagId, CircuitState>([[dagId("test-dag"), circuit]]);
    let current = concurrency;
    const deps: RunDagDeps = {
      ...defaultDeps(),
      getConcurrency: () => current,
      setConcurrency: (s) => { current = s; },
      circuit: {
        get: (id) => circuits.get(id) ?? initCircuit(Date.now()),
        set: (id, s) => { circuits.set(id, s); },
      },
    };
    return { deps, circuits, concurrency: () => current };
  };

  it("does not consume the half-open circuit probe when concurrency rejects (no wedge)", async () => {
    // Circuit is half-open with a single probe available; global capacity is exhausted (global max 0).
    const { deps, circuits, concurrency } = observedDeps({ state: "half-open", testRequestAllowed: true }, initConcurrency(0, 10));
    const app = runRouteApp(deps, readyState);
    const res = await post(app, "test-dag", { query: "hi" });

    // Rejected for capacity, not the circuit.
    expect(res.status).toBe(429);
    expect((await res.json()).error).toBe("global-concurrency-exceeded");

    // The probe must be intact — breaker still half-open and willing to test.
    // Before the fix, the probe was consumed here, wedging the breaker forever.
    expect(circuits.get(dagId("test-dag"))).toEqual({ state: "half-open", testRequestAllowed: true });

    // And the concurrency counters are untouched on the 429 path.
    expect(concurrency().global.current).toBe(0);
  });

  it("releases the concurrency token when the circuit denies the request", async () => {
    const { deps, concurrency } = observedDeps(
      { state: "open", openedAt: Date.now(), reason: { kind: "half-open-test-failed" } },
      initConcurrency(50, 10),
    );
    const app = runRouteApp(deps, readyState);
    const res = await post(app, "test-dag", { query: "hi" });

    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("circuit-open");
    // The slot acquired before the circuit check must be released — no leak.
    expect(concurrency().global.current).toBe(0);
  });

  it("returns 500 when DAG execution returns error", async () => {
    const deps = defaultDeps({ executeDag: failExecuteDag });
    const app = runRouteApp(deps, readyState);
    const res = await post(app, "test-dag", { query: "hi" });
    expect(res.status).toBe(500);
  });

  // ── Framework-error → HTTP status mapping (review I4) ──────────────────────
  const failWith = (error: FrameworkError) =>
    (async () => err(error)) as RunDagDeps["executeDag"];

  it("maps a policy-refusal to 403 (not 500) and does NOT open the circuit", async () => {
    const circuits = new Map<DagId, CircuitState>();
    const deps = defaultDeps({
      executeDag: failWith({ kind: "policy-refusal", scope: "msgraph:mail.send", agentClientId: "agent-x" }),
      circuit: { get: (id) => circuits.get(id) ?? initCircuit(Date.now()), set: (id, s) => { circuits.set(id, s); } },
      circuitConfig: { threshold: 1, windowMs: 60_000 },
    });
    const app = runRouteApp(deps, readyState);
    // Fire several refusals — a settled "no" must never accumulate toward opening
    // the breaker (which would deny the DAG to EVERY caller).
    for (let i = 0; i < 5; i++) {
      const res = await post(app, "test-dag", { query: "hi" });
      expect(res.status).toBe(403);
    }
    const sixth = await post(app, "test-dag", { query: "hi" });
    expect(sixth.status).toBe(403); // still 403 — circuit never opened (would be 503)
  });

  it("maps a downstream-denied to 403", async () => {
    const deps = defaultDeps({
      executeDag: failWith({ kind: "downstream-denied", resource: "https://graph.microsoft.com", reason: "FIC mismatch" }),
    });
    const res = await post(runRouteApp(deps, readyState), "test-dag", { query: "hi" });
    expect(res.status).toBe(403);
  });

  it("maps an llm-budget-exceeded to 429 with Retry-After", async () => {
    const deps = defaultDeps({
      executeDag: failWith({ kind: "llm-budget-exceeded", runId: "r" as never, nodeId: "n" as never, cause: { kind: "reached", ceiling: { kind: "tokens", limit: 5 }, basis: "settled", observed: 10 } }),
    });
    const res = await post(runRouteApp(deps, readyState), "test-dag", { query: "hi" });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBeTruthy();
  });

  it("maps an infra-unreachable to 503", async () => {
    const deps = defaultDeps({
      executeDag: failWith({ kind: "infra-unreachable", operation: "federation", hop: "entra-wif", message: "down" }),
    });
    const res = await post(runRouteApp(deps, readyState), "test-dag", { query: "hi" });
    expect(res.status).toBe(503);
  });

  // ── Run-failure disclosure (#59) ───────────────────────────────────────────
  // A failed sync run's body says what `discloseFrameworkError` allows. A
  // server fault (500, 503) answers the generic message with no details: its
  // formatted line names internal nodes and splices internal and downstream
  // state, so it goes to the operator log with the run id the body carries. A
  // settled answer (a refusal, a rejected request, an identity cause) keeps its
  // caller-facing line and details.

  /** Internal state a server fault's formatted line carries, and the node it names: neither may reach the caller. */
  const CANARY = "SECRET-CANARY-7f3a";
  const INTERNAL_NODE = "internal-step";
  const RUN_FAILED = "host: DAG run failed";
  const CRASHED = frameworkError.nodeCrash(INTERNAL_NODE, `upstream answered ${CANARY}`, { retriability: "non-retriable" });

  /**
   * One sync run of test-dag ending in `error`, its circuit seeded closed at two
   * failures so a failure (3) and a success (0) read apart: the response, its
   * body text and JSON, the RUN_FAILED lines logged and the circuit after.
   */
  const failedRun = async (error: FrameworkError) => {
    const { deps, circuits } = observedDeps({ state: "closed", failureCount: 2, windowStart: Date.now() }, initConcurrency(50, 10));
    const { logs, logger } = capturingLogger();
    const res = await post(runRouteApp({ ...deps, logger, executeDag: failWith(error) }, readyState), "test-dag", { query: "hi" });
    const text = await res.text();
    return {
      res,
      text,
      body: JSON.parse(text),
      runFailedLogs: logs.filter((entry) => entry.message === RUN_FAILED),
      circuit: circuits.get(dagId("test-dag")),
    };
  };

  const SERVER_FAULTS: readonly (readonly [FrameworkError["kind"], FrameworkError, number, string | null])[] = [
    ["node-crash", CRASHED, 500, null],
    ["infra-unreachable", { kind: "infra-unreachable", operation: "downstream", hop: `graph-${CANARY}`, message: `connect refused: ${CANARY}` }, 503, "5"],
  ];

  it.each(SERVER_FAULTS)(
    "#59: a %s answers the generic message with no details, its detail logged with the run id, a circuit failure",
    async (kind, error, status, retryAfter) => {
      const run = await failedRun(error);

      expect(run.res.status).toBe(status);
      expect(run.res.headers.get("Retry-After")).toBe(retryAfter);
      // Exactly these fields: no `details`, the kind kept as the caller's handle, the run id to report.
      expect(run.body).toEqual({ ok: false, error: kind, message: GENERIC_SERVER_FAULT_MESSAGE, dagId: "test-dag", runId: "test-run-id" });
      expect(run.text).not.toContain(CANARY);
      expect(run.text).not.toContain(INTERNAL_NODE);
      // Withheld from the caller, not lost: the operator finds it by the run id the body carries.
      expect(run.runFailedLogs).toEqual([
        { message: RUN_FAILED, data: { dagId: "test-dag", runId: "test-run-id", kind, detail: expect.stringContaining(CANARY) } },
      ]);
      expect(run.circuit).toMatchObject({ state: "closed", failureCount: 3 });
    },
  );

  it("#59: a request-rejected answers 422 with the DAG's message and the field at fault: a circuit success, no Retry-After, not logged as a run failure", async () => {
    const run = await failedRun(frameworkError.requestRejected("lookup-company", "cvr", "CVR 12345678 was not found"));

    expect(run.res.status).toBe(422);
    expect(run.res.headers.get("Retry-After")).toBeNull();
    expect(run.body).toMatchObject({ ok: false, error: "request-rejected", dagId: "test-dag", runId: "test-run-id" });
    // The author's caller-facing message alone: the DAG's internal node is never named.
    expect(run.body.message).toBe("CVR 12345678 was not found");
    expect(run.text).not.toContain("lookup-company");
    expect(run.body.details).toEqual({ field: "cvr" });
    expect(run.runFailedLogs).toEqual([]);
    // The caller's fault: the host did its job, so the breaker counts a success.
    expect(run.circuit).toMatchObject({ state: "closed", failureCount: 0 });
  });

  it("#59: a fan whose primary child was refused answers 403 through that primary: a crashed secondary's internal text never reaches the body", async () => {
    const refusal: FrameworkError = { kind: "policy-refusal", scope: "msgraph:mail.send", agentClientId: "agent-x" };
    const fan = frameworkError.fanChildFailed("fan", { index: mapIndex(0), error: refusal }, { kind: "secondaries", secondary: [{ index: mapIndex(1), error: CRASHED }] });

    const run = await failedRun(fan);

    expect(run.res.status).toBe(403);
    expect(run.body.error).toBe("fan-child-failed");
    // The fan says exactly what its primary alone would: its secondaries are operator context.
    expect(run.body.message).toBe((await failedRun(refusal)).body.message);
    expect(run.text).not.toContain(CANARY);
    expect(run.text).not.toContain(INTERNAL_NODE);
    expect(run.runFailedLogs).toEqual([]);
    expect(run.circuit).toMatchObject({ state: "closed", failureCount: 0 });
  });

  const AUTHORITY_CAUSES: readonly (readonly [AuthorityUnavailableCause, number])[] = [
    [{ kind: "reauthorization-required", reason: "custody-expired" }, 401],
    // A 503 that is a settled identity answer, not a server fault: it keeps its line and details.
    [{ kind: "authority-unconfigured", missing: ["ENTRA_AGENT_SECRET"] }, 503],
  ];

  it.each(AUTHORITY_CAUSES)(
    "#59: an authority-unavailable %j keeps its caller-facing line and its scope, agent client and cause as details",
    async (cause, status) => {
      const run = await failedRun({ kind: "authority-unavailable", scope: "msgraph:sites.read", agentClientId: "agent-x", cause } as FrameworkError);

      expect(run.res.status).toBe(status);
      expect(run.body.details).toEqual({ scope: "msgraph:sites.read", agentClientId: "agent-x", cause });
      expect(run.body.message).not.toBe(GENERIC_SERVER_FAULT_MESSAGE);
      expect(run.runFailedLogs).toEqual([]);
    },
  );

  it("maps a broker refusal through the REAL runDag to 403 and never opens the circuit (I4 end-to-end)", async () => {
    // The handler-level I4 tests above inject bare error kinds via an executeDag
    // fake. This test closes the seam they bypass: a refusing broker driven
    // through the real framework executor (retry machinery included) must still
    // surface 403 + breaker exemption. Before the retry-policy fast-fail fix,
    // the refusal was retried and rewrapped as `retry-exhausted` → 500 + breaker
    // trip, with this exact composition green-tested nowhere.
    const SCOPE = "svc:opA" as Capability;
    const mintCalls: string[] = [];
    const refusingBroker: CapabilityBroker = {
      mintFor: async (inv, requires) => {
        mintCalls.push(inv.nodeId as string);
        return err({ kind: "policy-refusal", scope: requires[0] as string, agentClientId: inv.origin.agentClientId });
      },
      provides: (c) => (c as string).includes(":"),
    };

    const gated = createFetchNode({
      id: "gated" as never,
      inputSchema: z.object({ query: z.string() }),
      outputSchema: z.object({ ok: z.boolean() }),
      requires: [SCOPE] as unknown as readonly Capability[],
      fetch: async () => ok({ ok: true }), // never reached
    });
    const realDag = defineDagFromArray({
      id: "minting-dag",
      nodes: [gated],
      edges: [{ from: DAG_INPUT, to: "gated" }],
      // Retry budget present — proves the settled refusal is NOT retried even
      // when retries are available (one mintFor call per request, below).
      defaultRetryLimit: 2,
    });

    const registered: RegisteredDag = {
      ...makeDag("minting-dag"),
      dag: realDag as unknown as RegisteredDag["dag"],
    };
    const reg = freeze([registered], sha, Date.now());

    // The agent's app run on a brokered host: the real sync bracket hands the
    // body the one handle carrying the refusing broker.
    const brokering: BrokeringNow = { kind: "brokered", catalog: catalogOf({}), entra: DARK_ENTRA_LEG };
    const deps = defaultDeps({
      admitRunAuthority: async (_identity, admittedDag, _header, id) =>
        ok(admittedOf(admittedDag, id, { kind: "agent", agentClientId: agentOf("minting-dag"), access: NO_APP_ACCESS })),
      runAuthority: ownerOver(brokering, refusingBroker),
      createContext: async (_registered, id, _signal, authority) => ({
        ctx: makeNodeContext({ runId: id, dagId: "minting-dag" }),
        authority,
        meterMintedLlm: UNMETERED,
      }),
      // host.ts's executeDag itself: the real runDag minting through the bracket's handle.
      executeDag: createDagExecutor(configOf(BASE_ENV)),
      circuitConfig: { threshold: 1, windowMs: 60_000 },
    });
    const app = runRouteApp(deps, makeReadyState(reg));

    // Repeated refusals: every one must be a 403 (a settled "no", not a host
    // fault) and must never accumulate toward opening the breaker (would be 503).
    for (let i = 0; i < 4; i++) {
      const res = await post(app, "minting-dag", { query: "hi" });
      expect(res.status).toBe(403);
    }
    // One mintFor call per request — the settled refusal consumed no retries.
    expect(mintCalls).toHaveLength(4);
  });

  it("hard-bounds a context-construction hang and releases concurrency", async () => {
    const base = makeDag("setup-wedged-dag");
    const timedDag: RegisteredDag = { ...base, config: { ...base.config, timeout: 5 } };
    const reg = freeze([timedDag], sha, Date.now());
    let concurrency = initConcurrency(50, 10);
    // Frozen clocks: the context hang is always reached (see `frozenClockDeps`).
    const deps = frozenClockDeps({
      getConcurrency: () => concurrency,
      setConcurrency: (next) => { concurrency = next; },
      createContext: (() => new Promise(() => {})) as RunDagDeps["createContext"],
    });

    const response = await Promise.race([
      post(runRouteApp(deps, makeReadyState(reg)), "setup-wedged-dag", { query: "hi" }),
      Bun.sleep(250).then(() => { throw new Error("context setup remained wedged"); }),
    ]);

    expect(response.status).toBe(408);
    expect((await response.json()).runId).toBe("test-run-id");
    expect(concurrency.global.current).toBe(0);
  });

  it("warns when successful effects complete after the terminal 408", async () => {
    const base = makeDag("late-success-dag");
    const timedDag: RegisteredDag = { ...base, config: { ...base.config, timeout: 1 } };
    const reg = freeze([timedDag], sha, Date.now());
    let resolveExecution!: (value: ReturnType<typeof ok<{ done: boolean }>>) => void;
    const pending = new Promise<ReturnType<typeof ok<{ done: boolean }>>>((resolve) => {
      resolveExecution = resolve;
    });
    const { logger, logged } = awaitableLogger();
    // Frozen clocks: the pipeline always starts, so `pending` is what the route waits on.
    const deps = frozenClockDeps({
      executeDag: (() => pending) as RunDagDeps["executeDag"],
      logger,
    });

    const response = await post(
      runRouteApp(deps, makeReadyState(reg)),
      "late-success-dag",
      { query: "hi" },
    );
    expect(response.status).toBe(408);
    resolveExecution(ok({ done: true }));

    expect(await logged("host: DAG execution completed after request deadline")).toEqual({
      level: "warn",
      message: "host: DAG execution completed after request deadline",
      data: {
        dagId: "late-success-dag",
        runId: "test-run-id",
        consequence: "effects completed after HTTP 408; client retry may duplicate work",
      },
    });
  });

  it("returns 408 when execution exceeds the host timeout (cooperative abort surfaces)", async () => {
    // Tiny per-DAG timeout; execution runs until the route's deadline aborts its
    // signal, then surfaces that abort the way the framework would (a thrown
    // AbortError once ctx.signal fires). Confirms the 408 branch is reachable
    // end-to-end, and that the post-deadline rejection is logged, not lost.
    const base = makeDag("slow-dag");
    const slowDag: RegisteredDag = { ...base, config: { ...base.config, timeout: 1 } };
    const reg = freeze([slowDag], sha, Date.now());
    const abortError = (): Error => Object.assign(new Error("aborted"), { name: "AbortError" });
    const abortSurfacingExecute = ((_dag: unknown, _input: unknown, ctx: NodeContext) =>
      new Promise((_resolve, reject) => {
        if (ctx.signal?.aborted) return reject(abortError());
        ctx.signal?.addEventListener("abort", () => reject(abortError()), { once: true });
      })) as RunDagDeps["executeDag"];
    const { logger, logged } = awaitableLogger();
    // Frozen clocks: the pipeline always starts and only the route's deadline aborts it.
    const app = runRouteApp(frozenClockDeps({
      createContext: async (_registered, id, signal, authority) => ({
        ctx: { runId: id, signal } as unknown as NodeContext,
        authority,
        meterMintedLlm: UNMETERED,
      }),
      executeDag: abortSurfacingExecute,
      logger,
    }), makeReadyState(reg));
    const res = await post(app, "slow-dag", { query: "hi" });
    expect(res.status).toBe(408);
    expect((await res.json()).error).toBe("timeout");

    expect(await logged("host: DAG pipeline rejected after request deadline")).toEqual({
      level: "error",
      message: "host: DAG pipeline rejected after request deadline",
      data: { dagId: "slow-dag", runId: "test-run-id", error: "aborted" },
    });
  });

  it("maps the framework's typed aborted Result to 408 when the host deadline fires", async () => {
    const base = makeDag("typed-timeout-dag");
    const timedDag: RegisteredDag = { ...base, config: { ...base.config, timeout: 5 } };
    const reg = freeze([timedDag], sha, Date.now());
    const executeDag = (async (_dag: unknown, _input: unknown, ctx: NodeContext) => {
      await new Promise<void>((resolve) => {
        if (ctx.signal?.aborted) return resolve();
        ctx.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return err({ kind: "aborted", reason: "signal" });
    }) as RunDagDeps["executeDag"];

    const response = await post(
      runRouteApp(defaultDeps({ executeDag }), makeReadyState(reg)),
      "typed-timeout-dag",
      { query: "hi" },
    );

    expect(response.status).toBe(408);
    expect((await response.json()).error).toBe("timeout");
  });

  it("hard-bounds abort-insensitive execution and releases its concurrency token", async () => {
    const base = makeDag("wedged-dag");
    const timedDag: RegisteredDag = { ...base, config: { ...base.config, timeout: 5 } };
    const reg = freeze([timedDag], sha, Date.now());
    let concurrency = initConcurrency(50, 10);
    // Frozen clocks: the abort-insensitive execution is always reached (see `frozenClockDeps`).
    const deps = frozenClockDeps({
      getConcurrency: () => concurrency,
      setConcurrency: (next) => { concurrency = next; },
      executeDag: (() => new Promise(() => {})) as RunDagDeps["executeDag"],
    });

    const response = await Promise.race([
      post(runRouteApp(deps, makeReadyState(reg)), "wedged-dag", { query: "hi" }),
      Bun.sleep(250).then(() => { throw new Error("host request remained wedged"); }),
    ]);

    expect(response.status).toBe(408);
    expect(concurrency.global.current).toBe(0);
  });

  // The heart of the circuit-open fix: the advertised Retry-After is DERIVED
  // from the breaker's effective cooldown, not a hardcoded constant. A DAG that
  // overrides `resetTimeoutMs` must see its own value in the header.
  it("derives Retry-After from the DAG's configured circuit-breaker cooldown", async () => {
    const base = makeDag("cb-cooldown-dag");
    const cbDag: RegisteredDag = {
      ...base,
      config: {
        ...base.config,
        circuitBreaker: { failureThreshold: 1, resetTimeoutMs: 90_000 },
      },
    };
    const reg = freeze([cbDag], sha, Date.now());
    const app = runRouteApp(defaultDeps({ executeDag: failExecuteDag }), makeReadyState(reg));

    expect((await post(app, "cb-cooldown-dag", { query: "x" })).status).toBe(500);
    expect((await post(app, "cb-cooldown-dag", { query: "x" })).status).toBe(500);
    const denied = await post(app, "cb-cooldown-dag", { query: "x" });

    expect(denied.status).toBe(503);
    expect((await denied.json()).error).toBe("circuit-open");
    // 90s, not the 30s default — proves the value is read from config.
    expect(denied.headers.get("Retry-After")).toBe("90");
  });

  // Sub-second cooldowns must still round UP to a whole second: advertising 0
  // would tell the client to retry immediately, before the breaker resets.
  it("rounds a sub-second circuit cooldown up to a 1s Retry-After", async () => {
    const base = makeDag("cb-fast-dag");
    const cbDag: RegisteredDag = {
      ...base,
      config: {
        ...base.config,
        circuitBreaker: { failureThreshold: 1, resetTimeoutMs: 250 },
      },
    };
    const reg = freeze([cbDag], sha, Date.now());
    const app = runRouteApp(defaultDeps({ executeDag: failExecuteDag }), makeReadyState(reg));

    expect((await post(app, "cb-fast-dag", { query: "x" })).status).toBe(500);
    expect((await post(app, "cb-fast-dag", { query: "x" })).status).toBe(500);
    const denied = await post(app, "cb-fast-dag", { query: "x" });

    expect(denied.status).toBe(503);
    expect(denied.headers.get("Retry-After")).toBe("1");
  });

  it("honors a per-DAG circuitBreaker.failureThreshold (opens sooner than the host default)", async () => {
    // threshold 1 → recordFailure opens once count > 1, i.e. after the 2nd failure.
    const base = makeDag("cb-dag");
    const cbDag: RegisteredDag = { ...base, config: { ...base.config, circuitBreaker: { failureThreshold: 1 } } };
    const reg = freeze([cbDag], sha, Date.now());
    const deps = defaultDeps({ executeDag: failExecuteDag }); // host circuitConfig threshold = 5
    const app = runRouteApp(deps, makeReadyState(reg));

    expect((await post(app, "cb-dag", { query: "x" })).status).toBe(500); // failure 1
    expect((await post(app, "cb-dag", { query: "x" })).status).toBe(500); // failure 2 → opens
    const r3 = await post(app, "cb-dag", { query: "x" });
    expect(r3.status).toBe(503);                                          // circuit now open
    expect((await r3.json()).error).toBe("circuit-open");
  });

  it("uses the host default threshold when the DAG declares no circuitBreaker (no early open)", async () => {
    const reg = freeze([makeDag("plain-dag")], sha, Date.now());
    const deps = defaultDeps({ executeDag: failExecuteDag }); // threshold 5
    const app = runRouteApp(deps, makeReadyState(reg));
    // 3 failures < threshold 5 → still 500 each, breaker stays closed.
    for (let i = 0; i < 3; i++) {
      expect((await post(app, "plain-dag", { query: "x" })).status).toBe(500);
    }
  });

  it("returns 200 on successful execution", async () => {
    const okDag = (async () => ok({ answer: "42" })) as RunDagDeps["executeDag"];
    const deps = defaultDeps({ executeDag: okDag });
    const app = runRouteApp(deps, readyState);
    const res = await post(app, "test-dag", { query: "hi" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.answer).toBe("42");
  });

  it("releases concurrency token even on failure", async () => {
    let finalConcurrency: ConcurrencyState | undefined;
    const deps = defaultDeps({
      executeDag: failExecuteDag,
      setConcurrency: (s) => { finalConcurrency = s; },
    });
    const app = runRouteApp(deps, readyState);
    await post(app, "test-dag", { query: "hi" });
    expect(finalConcurrency!.global.current).toBe(0);
  });

  it("admin identity can access any team's DAG", async () => {
    const identity: AuthIdentity = { kind: "admin" };
    const okDag = (async () => ok({ r: 1 })) as RunDagDeps["executeDag"];
    const app = runRouteApp(defaultDeps({ executeDag: okDag }), readyState, identity);
    const res = await post(app, "test-dag", { query: "hi" });
    expect(res.status).toBe(200);
  });

  it("team identity can access own team's DAG", async () => {
    const identity: AuthIdentity = { kind: "team", team: markTeam("test-team"), label: "t" };
    const okDag = (async () => ok({ r: 1 })) as RunDagDeps["executeDag"];
    const app = runRouteApp(defaultDeps({ executeDag: okDag }), readyState, identity);
    const res = await post(app, "test-dag", { query: "hi" });
    expect(res.status).toBe(200);
  });
});

describe("settleBeforeDeadline diagnostics", () => {
  it("reports timeout-cancellation failure without replacing hard settlement", async () => {
    const failures: unknown[] = [];
    const result = await settleBeforeDeadline(
      new Promise<never>(() => {}),
      1,
      () => { throw new Error("abort transport failed"); },
      { onTimeoutCancellationFailure: (error) => failures.push(error) },
    );

    expect(result).toEqual({ kind: "timed-out" });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toBeInstanceOf(Error);
  });

  it("contains a throwing late-rejection diagnostic", async () => {
    // The operation is rejected by hand only AFTER the deadline answered, so the
    // rejection is late by construction — a timer racing the 1 ms deadline was not
    // (a >9 ms preemption between scheduling the two let it win under load).
    let rejectOperation!: (error: Error) => void;
    const operation = new Promise<never>((_resolve, reject) => {
      rejectOperation = reject;
    });
    let markReported!: () => void;
    const lateRejectionReported = new Promise<void>((resolve) => {
      markReported = resolve;
    });
    const result = await settleBeforeDeadline(
      operation,
      1,
      () => {},
      {
        onLateRejection: () => {
          markReported();
          throw new Error("logger failed");
        },
      },
    );

    expect(result).toEqual({ kind: "timed-out" });
    rejectOperation(new Error("late failure"));
    await lateRejectionReported;
    // One full event-loop turn: an uncontained throw from the diagnostic would
    // surface here as an unhandled rejection and fail this row.
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  it("a thenable whose `then` throws synchronously propagates the rejection without firing onTimeout", async () => {
    let timeoutFired = false;
    const hostile = {
      then: () => {
        throw new Error("then exploded");
      },
    } as unknown as PromiseLike<string>;

    await expect(
      settleBeforeDeadline(hostile, 30, () => { timeoutFired = true; }),
    ).rejects.toThrow("then exploded");

    // No timer leak: the deadline was cleared before the executor's rejection
    // propagated, so onTimeout never fires after the window has passed.
    await Bun.sleep(60);
    expect(timeoutFired).toBe(false);
  });
});

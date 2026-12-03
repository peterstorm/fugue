/**
 * The run route's identity seams (http/handlers/run-dag.ts, Component Design ›
 * Run Admission): admission before the HITL fork, one sync bracket per run.
 *
 *   - admitRunAuthority runs after the body and schema checks and before the
 *     HITL fork, concurrency, the circuit and any context: a refusal answers
 *     `run-authority-refused{refusal}` at the table's status, with nothing
 *     past admission touched.
 *   - a HITL DAG forks with the AdmittedRun itself (`startRun(admitted,
 *     input)`), never through the sync bracket.
 *   - a sync run makes exactly one `withEstablishedAuthority(admitted,
 *     durationOfMs(timeout), body)` call; the body hands createContext the
 *     bracket's authority and executeDag the bracket's AuthorizedRun, and its
 *     ending is the run's (completed, failed, aborted).
 *   - the route's timer runs to the bracket's deadline (IN-3), not to the
 *     registered timeout from request arrival.
 *   - an establishment refusal answers its refusal, after the slot was taken,
 *     and gives the slot back.
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { match } from "ts-pattern";
import { z } from "zod";
import { dagId, err, frameworkError, gitSha, mapIndex, nodeId, ok, runId } from "@fuguejs/framework";
import type { AuthorityUnavailableCause, DagId, FrameworkError, NodeContext, RunId } from "@fuguejs/framework";
import { markTeam, type AuthIdentity } from "../../domain/auth.js";
import { initCircuit, type CircuitState } from "../../domain/circuit-breaker.js";
import { initConcurrency, type ConcurrencyState } from "../../domain/concurrency.js";
import { epochMsOf } from "../../domain/duration.js";
import type { HostState } from "../../domain/host-state.js";
import { freeze, type RegisteredDag } from "../../domain/registry.js";
import type {
  AdmissionRefusal,
  AdmittedRun,
  AuthorizedRun,
  DelegatedHeader,
  DelegationNotEstablishedReason,
  EpochMs,
  EstablishmentRefusal,
  RunAuthority,
  RunAuthorityIdentity,
  RunAuthorityPlan,
  SyncRunEnding,
} from "../../domain/run-authority-contract.js";
import type { RunDagDeps } from "../../http/handlers/run-dag.js";
import { parseCapabilityCatalog } from "../../domain/capability-catalog.js";
import {
  agentOf,
  delegatingLegOf,
  entraClientOf,
  entraTenantOf,
  initiatorOf,
  NO_APP_ACCESS,
  pendingPlanOf,
  required,
  userIdentityOf,
} from "../fixtures/delegation-fixtures.js";
import { admittedOf, lifecycleFake, UNBROKERED_AUTHORITY, UNMETERED } from "../fixtures/run-authority-fakes.js";
import { requestRun, runRouteApp } from "../fixtures/run-route.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const sha = gitSha("b".repeat(40));
const TEAM = markTeam("authority-team");

const registeredDag = (id: string, options: { readonly timeout?: number; readonly hitl?: boolean } = {}): RegisteredDag => ({
  id: dagId(id),
  team: TEAM,
  route: `/dags/${id}/run`,
  dag: {
    id: dagId(id),
    nodes: options.hitl === true ? [{ id: "gate", requires: [], humanReview: { prompt: "Approve?" } }] : [],
    edges: [],
  } as unknown as RegisteredDag["dag"],
  inputSchema: z.object({ query: z.string() }),
  config: { timeout: options.timeout ?? 5_000, maxConcurrency: 10, cacheTtlMs: 60_000, checkpointTtlMs: 60_000 },
  meta: { description: "authority", version: "1.0" },
  loadedAt: Date.now(),
  sha,
  status: { kind: "healthy" },
  prompts: new Map(),
  modulePath: `/tmp/dags/${TEAM}/${id}/dag.ts`,
});

const SYNC = registeredDag("authority-sync");
const HITL = registeredDag("authority-hitl", { hitl: true });
const SHORT = registeredDag("authority-short", { timeout: 200 });

const hostState = (dags: readonly RegisteredDag[]): HostState => ({
  phase: "ready",
  registry: freeze(dags, sha, Date.now()),
  lastSyncAt: Date.now(),
  lastSyncSha: sha,
});

/** The run's failure when a node crashes: non-retriable, so the route answers it at once. */
const CRASH: FrameworkError = frameworkError.nodeCrash("n", "boom", { retriability: "non-retriable" });

/** A controllable route clock (`RunDagDeps.clock`); the route's timer itself is real. */
const routeClock = () => {
  let at = 1_700_000_000_000;
  return { now: () => at, advance: (ms: number) => void (at += ms) };
};

type AdmitCall = {
  readonly identity: RunAuthorityIdentity;
  readonly registered: RegisteredDag;
  readonly header: DelegatedHeader;
  readonly runId: RunId;
};
type BracketCall = { readonly admitted: AdmittedRun; readonly window: number };

type Observed = {
  readonly order: string[];
  readonly admits: AdmitCall[];
  readonly brackets: BracketCall[];
  readonly endings: (SyncRunEnding | "rejected")[];
  readonly hitlStarts: { readonly admitted: AdmittedRun; readonly input: unknown }[];
  readonly contexts: RunAuthority[];
  readonly executions: AuthorizedRun[];
  readonly logs: { readonly level: string; readonly msg: string; readonly data: unknown }[];
  /** Every circuit state the route wrote for the DAG, in order. */
  readonly circuitWrites: CircuitState[];
  concurrencyWrites: number;
};

/**
 * The sync bracket the route runs under: the recording one over the unbrokered
 * lifecycle, its establishment shaped by the row, or a real owner over the
 * route clock. A row names one, so an establishment knob a real owner would
 * ignore cannot be set beside it.
 */
type Bracket =
  | {
      readonly kind: "recording";
      readonly establishRefusal?: EstablishmentRefusal;
      /** Clock ms the bracket's establishment takes before the body (an on-behalf-of exchange). */
      readonly establishMs?: number;
      /** The bracket's deadline, ms after its post-establishment clock read; the window by default. */
      readonly deadlineAfterMs?: (window: number) => number;
    }
  | { readonly kind: "real"; readonly owner: (now: () => number) => RunDagDeps["runAuthority"] };

type Options = {
  readonly refuse?: AdmissionRefusal;
  /** The recording bracket, establishing at once with the window as its deadline, by default. */
  readonly bracket?: Bracket;
  readonly execute?: (ctx: NodeContext, run: AuthorizedRun, signal: AbortSignal) => Promise<unknown>;
  readonly hitl?: boolean;
  /** The plan admission decides; UNBROKERED_AUTHORITY by default. */
  readonly plan?: RunAuthorityPlan;
  /** The DAG's circuit before the request; closed by default. */
  readonly circuit?: CircuitState;
  /** The host's concurrency before the request; 50 global and 10 per DAG, all free, by default. */
  readonly concurrency?: ConcurrencyState;
};

/** The route's deps: a recording admission, a recording sync bracket (the real one is the lifecycle's), recording hops. */
const routeOf = (options: Options = {}) => {
  const clock = routeClock();
  const observed: Observed = {
    order: [],
    admits: [],
    brackets: [],
    endings: [],
    hitlStarts: [],
    contexts: [],
    executions: [],
    logs: [],
    circuitWrites: [],
    concurrencyWrites: 0,
  };
  let concurrency: ConcurrencyState = options.concurrency ?? initConcurrency(50, 10);
  const circuits = new Map<DagId, CircuitState>();
  const seeded = options.circuit;
  const signals: AbortSignal[] = [];
  const log = (level: string) => (msg: string, data?: Record<string, unknown>) => void observed.logs.push({ level, msg, data });

  /** The real lifecycle's bracket over the route clock, recording each call and ending; the deadline is the row's. */
  const unbrokered = lifecycleFake({ now: () => epochMsOf(clock.now()) });
  const recordingBracket = (recording: Extract<Bracket, { readonly kind: "recording" }>): RunDagDeps["runAuthority"] => ({
    withEstablishedAuthority: async (admitted, window, body) => {
      observed.order.push("bracket");
      observed.brackets.push({ admitted, window });
      if (recording.establishRefusal !== undefined) return err(recording.establishRefusal);
      clock.advance(recording.establishMs ?? 0);
      const deadline: EpochMs = epochMsOf(clock.now() + (recording.deadlineAfterMs?.(window) ?? window));
      return unbrokered.withEstablishedAuthority(admitted, window, async (run) => {
        try {
          const settled = await body(run, deadline);
          observed.endings.push(settled.ending);
          return settled;
        } catch (e: unknown) {
          observed.endings.push("rejected");
          throw e;
        }
      });
    },
  });
  const bracketOf = (bracket: Bracket): RunDagDeps["runAuthority"] =>
    match(bracket)
      .with({ kind: "recording" }, recordingBracket)
      .with({ kind: "real" }, ({ owner }) => owner(clock.now))
      .exhaustive();

  const deps: RunDagDeps = {
    admitRunAuthority: async (identity, registered, header, id) => {
      observed.order.push("admit");
      observed.admits.push({ identity, registered, header, runId: id });
      return options.refuse !== undefined ? err(options.refuse) : ok(admittedOf(registered, id, options.plan));
    },
    runAuthority: bracketOf(options.bracket ?? { kind: "recording" }),
    ...(options.hitl === false
      ? {}
      : {
          hitl: {
            startRun: async (admitted: AdmittedRun, input: unknown) => {
              observed.order.push("hitl");
              observed.hitlStarts.push({ admitted, input });
              return ok({ runId: admitted.runId });
            },
          } as unknown as NonNullable<RunDagDeps["hitl"]>,
        }),
    getConcurrency: () => concurrency,
    setConcurrency: (next) => {
      observed.concurrencyWrites += 1;
      concurrency = next;
    },
    circuit: {
      get: (id) => circuits.get(id) ?? seeded ?? initCircuit(clock.now()),
      set: (id, s) => {
        observed.circuitWrites.push(s);
        circuits.set(id, s);
      },
    },
    circuitConfig: { threshold: 5, windowMs: 60_000 },
    createContext: async (_registered, id, signal, authority) => {
      observed.order.push("context");
      observed.contexts.push(authority);
      signals.push(signal);
      return { ctx: { runId: id } as unknown as NodeContext, authority, meterMintedLlm: UNMETERED };
    },
    executeDag: (async (_dag: unknown, _input: unknown, ctx: NodeContext, run: AuthorizedRun) => {
      observed.order.push("execute");
      observed.executions.push(run);
      const signal = signals[signals.length - 1] ?? new AbortController().signal;
      return options.execute !== undefined ? options.execute(ctx, run, signal) : ok({ result: "done" });
    }) as RunDagDeps["executeDag"],
    clock: clock.now,
    newRunId: () => runId(`authority-run-${observed.admits.length}`),
    logger: { info: log("info"), warn: log("warn"), error: log("error") },
  };
  return { deps, observed, clock, concurrency: () => concurrency };
};

/** The slots a concurrency state still holds: the global count and each registered DAG's own. */
const slotsHeld = (state: ConcurrencyState) => ({ global: state.global.current, perDag: [...state.perDag.values()].map((dag) => dag.current) });

const MINT_SCOPE = "msgraph:sites.read";
const MINT_AGENT = "agent-authority";
const REAUTHORIZATION_REASONS = ["refused", "custody-absent", "custody-expired"] as const;

/** A mint-path failure for MINT_SCOPE under MINT_AGENT, for `cause`. */
const authorityUnavailableOf = (cause: AuthorityUnavailableCause): FrameworkError =>
  ({ kind: "authority-unavailable", scope: MINT_SCOPE, agentClientId: MINT_AGENT, cause }) as FrameworkError;

const USER = userIdentityOf(
  initiatorOf("realm-user-authority", "6f1c1d2e-3b4a-4c5d-8e6f-7a8b9c0d1e2f", "0a1b2c3d-4e5f-4061-8273-94a5b6c7d8e9"),
  { azp: "authority-frontend" },
);

const appOf = (deps: RunDagDeps, dags: readonly RegisteredDag[], identity: AuthIdentity = { kind: "admin" }) =>
  runRouteApp(deps, hostState(dags), identity);

const submit = async (app: ReturnType<typeof appOf>, dag: RegisteredDag, body: unknown, headers: Record<string, string> = {}) => {
  const res = await requestRun(app, dag.id, body, headers);
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json, retryAfter: res.headers.get("Retry-After") };
};

const SENTINEL_SIGNATURE = "c2VudGluZWwtc2lnbmF0dXJlLXNlZ21lbnQ";
const SENTINEL_TOKEN = `eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJzZW50aW5lbCJ9.${SENTINEL_SIGNATURE}`;

const REFUSALS: readonly { readonly refusal: AdmissionRefusal; readonly status: number }[] = [
  { refusal: { kind: "capability-unknown", capabilities: [{ nodeId: nodeId("n"), capability: "msgraph:nope" }] }, status: 503 },
  { refusal: { kind: "delegated-capability-requires-user", nodeId: nodeId("n"), capability: "msgraph:sites.read" }, status: 403 },
  { refusal: { kind: "delegated-token-invalid", reason: "signature" } as AdmissionRefusal, status: 401 },
  { refusal: { kind: "identity-binding-mismatch", field: "oid" }, status: 403 },
  { refusal: { kind: "delegated-token-unexpected" }, status: 400 },
  { refusal: { kind: "agent-client-unmapped", dagId: dagId("authority-sync") }, status: 503 },
];

// ── Admission ────────────────────────────────────────────────────────────────

describe("run-dag: admission precedes the HITL fork, concurrency and every context", () => {
  test("AS-010: a refused admission answers run-authority-refused at the table's status, touching nothing past admission", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...REFUSALS), fc.boolean(), async ({ refusal, status }, hitl) => {
        const { deps, observed } = routeOf({ refuse: refusal });
        const dag = hitl ? HITL : SYNC;
        const res = await submit(appOf(deps, [dag]), dag, { query: "q" });

        expect(res.status).toBe(status);
        expect(res.json).toMatchObject({ ok: false, error: "run-authority-refused", dagId: dag.id, details: { refusal } });
        expect(observed.order).toEqual(["admit"]);
        expect(observed.concurrencyWrites).toBe(0);
        expect(observed.hitlStarts).toEqual([]);
        expect(observed.brackets).toEqual([]);
      }),
      { numRuns: 24 },
    );
  });

  test("IN-28: a refusal at 500 or above leaves one server-side line naming its kind and the DAG; a refusal below 500 leaves none", async () => {
    for (const { refusal, status } of REFUSALS) {
      const { deps, observed } = routeOf({ refuse: refusal });
      await submit(appOf(deps, [SYNC]), SYNC, { query: "q" });
      const lines = observed.logs.filter((l) => l.level === "error");
      if (status >= 500) {
        expect(lines.length).toBe(1);
        expect(lines[0]?.data).toMatchObject({ kind: "run-authority-refused", refusal: refusal.kind, dagId: SYNC.id });
      } else {
        expect(lines).toEqual([]);
      }
    }
  });

  const expectRefusedBeforeAnything = async (refusal: AdmissionRefusal, status: number): Promise<void> => {
    const { deps, observed } = routeOf({ refuse: refusal });
    const res = await submit(appOf(deps, [SYNC], USER), SYNC, { query: "q" }, { "X-Fugue-Delegated-Authorization": `Bearer ${SENTINEL_TOKEN}` });
    expect(res.status).toBe(status);
    expect(res.json).toMatchObject({ error: "run-authority-refused", details: { refusal } });
    expect(observed.order).toEqual(["admit"]);
    expect(observed.concurrencyWrites).toBe(0);
  };

  test("AS-021: an identity-binding refusal answers 403 naming the mismatched field, before any slot, bracket or context", async () => {
    await expectRefusedBeforeAnything({ kind: "identity-binding-mismatch", field: "oid" }, 403);
    await expectRefusedBeforeAnything({ kind: "identity-binding-mismatch", field: "tid" }, 403);
  });

  test("AS-022: a missing delegated token answers 401 delegated-token-required naming the requirements and the audience", async () => {
    await expectRefusedBeforeAnything(
      {
        kind: "delegated-token-required",
        requirements: [{ nodeId: nodeId("read"), capability: "msgraph:sites.read" }],
        audience: entraClientOf("c0ffee00-1234-4abc-8def-0123456789ab"),
      },
      401,
    );
  });

  test("AS-023: an invalid delegated token answers 401 with its reason and never reaches establishment (no on-behalf-of)", async () => {
    for (const reason of ["audience", "tenant", "expired", "signature"] as const) {
      await expectRefusedBeforeAnything({ kind: "delegated-token-invalid", reason } as AdmissionRefusal, 401);
    }
  });

  test("AS-040: a delegated token from an unlisted client or without the delegated scope answers 401 naming the check", async () => {
    for (const reason of ["client", "scope"] as const) {
      await expectRefusedBeforeAnything({ kind: "delegated-token-invalid", reason } as AdmissionRefusal, 401);
    }
  });

  test("AS-037: the presented delegated token reaches admission only as a redacted secret, and no response or log line carries it", async () => {
    for (const { refusal } of REFUSALS) {
      const { deps, observed } = routeOf({ refuse: refusal });
      const res = await submit(appOf(deps, [SYNC], USER), SYNC, { query: "q" }, { "X-Fugue-Delegated-Authorization": `Bearer ${SENTINEL_TOKEN}` });
      expect(JSON.stringify(res.json)).not.toContain(SENTINEL_SIGNATURE);
      expect(JSON.stringify(observed.logs)).not.toContain(SENTINEL_SIGNATURE);
      const [admit] = observed.admits;
      expect(admit?.header.kind).toBe("present");
      expect(JSON.stringify(admit?.header)).not.toContain(SENTINEL_SIGNATURE);
    }
  });

  test("admission runs after the body and schema checks: a malformed or invalid body is never admitted", async () => {
    for (const body of ["{not json", { query: 7 }]) {
      const { deps, observed } = routeOf();
      const res = await submit(appOf(deps, [SYNC]), SYNC, body);
      expect(res.status).toBe(400);
      expect(observed.admits).toEqual([]);
    }
  });

  test("AS-036: one admission per submission, over the authenticated identity, the registered DAG, the parsed delegated header and a fresh run id", async () => {
    const { deps, observed } = routeOf();
    await submit(appOf(deps, [SYNC], USER), SYNC, { query: "q" });
    await submit(appOf(deps, [SYNC], USER), SYNC, { query: "q" }, { "X-Fugue-Delegated-Authorization": "Bearer not-a-jwt" });
    await submit(appOf(deps, [SYNC], USER), SYNC, { query: "q" }, { "X-Fugue-Delegated-Authorization": "Bearer aaaa.bbbb.cccc" });

    expect(observed.admits.map((a) => a.identity)).toEqual([USER, USER, USER]);
    expect(observed.admits.map((a) => a.registered.id)).toEqual([SYNC.id, SYNC.id, SYNC.id]);
    expect(observed.admits.map((a) => a.header.kind)).toEqual(["absent", "malformed", "present"]);
    expect(new Set(observed.admits.map((a) => a.runId)).size).toBe(3);
    // The run id admission bound is the run id the bracket's run carries.
    expect(observed.brackets.map((b) => b.admitted.runId)).toEqual(observed.admits.map((a) => a.runId));
  });
});

// ── The HITL fork ────────────────────────────────────────────────────────────

describe("run-dag: a HITL DAG forks with the admitted run", () => {
  test("startRun(admitted, input) after admission answers 202 with the admitted run id; no bracket, slot or context", async () => {
    const { deps, observed } = routeOf();
    const res = await submit(appOf(deps, [HITL]), HITL, { query: "q" });

    expect(res.status).toBe(202);
    expect(observed.order).toEqual(["admit", "hitl"]);
    expect(observed.hitlStarts).toEqual([{ admitted: admittedOf(HITL, observed.admits[0]?.runId as RunId), input: { query: "q" } }]);
    expect(res.json).toMatchObject({ ok: true, runId: observed.admits[0]?.runId, data: { status: "queued" } });
    expect(observed.concurrencyWrites).toBe(0);
    expect(observed.brackets).toEqual([]);
  });

  test("a host without the HITL service refuses a HITL DAG 501 after admission, never through the sync path", async () => {
    const { deps, observed } = routeOf({ hitl: false });
    const res = await submit(appOf(deps, [HITL]), HITL, { query: "q" });
    expect(res.status).toBe(501);
    expect(observed.order).toEqual(["admit"]);
  });
});

// ── The sync bracket ─────────────────────────────────────────────────────────

describe("run-dag: one sync bracket per run", () => {
  test("AS-039: one withEstablishedAuthority over the admitted run and the registered timeout; createContext gets the bracket's authority, executeDag its run", async () => {
    const { deps, observed } = routeOf();
    const res = await submit(appOf(deps, [SYNC]), SYNC, { query: "q" });

    expect(res.status).toBe(200);
    expect(observed.order).toEqual(["admit", "bracket", "context", "execute"]);
    expect(observed.brackets).toHaveLength(1);
    expect(observed.brackets[0]?.admitted).toEqual(admittedOf(SYNC, observed.admits[0]?.runId as RunId));
    expect(observed.brackets[0]?.window).toBe(SYNC.config.timeout);
    const [run] = observed.executions;
    expect(observed.contexts[0]).toBe(run?.authority);
    expect(observed.endings).toEqual([{ outcome: "completed" }]);
  });

  test("the body's ending is the run's: completed on Ok, failed on Err, aborted on the route's timeout", async () => {
    const failed = routeOf({
      execute: async () => err(CRASH),
    });
    expect((await submit(appOf(failed.deps, [SYNC]), SYNC, { query: "q" })).status).toBe(500);
    expect(failed.observed.endings).toEqual([{ outcome: "failed" }]);

    const timedOut = routeOf({ execute: (_ctx, _run, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(err({ kind: "aborted" } as unknown as FrameworkError)))) });
    expect((await submit(appOf(timedOut.deps, [SHORT]), SHORT, { query: "q" })).status).toBe(408);
    expect(timedOut.observed.endings).toEqual([{ outcome: "aborted" }]);
  });

  test("a body whose pipeline throws is rejected through the bracket and the slot is given back", async () => {
    const { deps, observed, concurrency } = routeOf({ execute: async () => { throw new Error("pipeline exploded"); } });
    const { status } = await submitCatching(deps);
    expect(status).toBe(500);
    expect(observed.endings).toEqual(["rejected"]);
    expect(slotsHeld(concurrency())).toEqual({ global: 0, perDag: [0] });
  });

  test("a mint refused reauthorization-required{custody-expired} fails the sync run 401 and ends it failed", async () => {
    const { deps, observed } = routeOf({
      execute: async () =>
        err({
          kind: "authority-unavailable",
          scope: "msgraph:sites.read",
          agentClientId: "agent-authority",
          cause: { kind: "reauthorization-required", reason: "custody-expired" },
        } as unknown as FrameworkError),
    });
    const res = await submit(appOf(deps, [SYNC]), SYNC, { query: "q" });
    expect(res.status).toBe(401);
    expect(res.json.error).toBe("authority-unavailable");
    expect(observed.endings).toEqual([{ outcome: "failed" }]);
  });

  test("FR-017, AS-034: a mint refused reauthorization-required{reason} answers 401 with its scope, agent client and typed cause as details, a circuit success", async () => {
    for (const reason of REAUTHORIZATION_REASONS) {
      const cause = { kind: "reauthorization-required", reason } as const;
      const { deps, observed, clock } = routeOf({ circuit: HALF_OPEN, execute: async () => err(authorityUnavailableOf(cause)) });
      const res = await submit(appOf(deps, [SYNC]), SYNC, { query: "q" });

      expect(res.status).toBe(401);
      expect(res.json).toMatchObject({ ok: false, error: "authority-unavailable", dagId: SYNC.id });
      expect(res.json["details"]).toEqual({ scope: MINT_SCOPE, agentClientId: MINT_AGENT, cause });
      expect(JSON.stringify(res.json)).toContain("reauthorization-required");
      expect(JSON.stringify(res.json["details"])).toContain(reason);
      expect(observed.endings).toEqual([{ outcome: "failed" }]);
      expect(observed.circuitWrites).toEqual([HALF_OPEN, PROBE_TAKEN, { state: "closed", failureCount: 0, windowStart: clock.now() }]);
    }
  });

  test("FR-017, AS-034: a fan whose primary child was refused reauthorization-required answers 401 with that child's scope, agent client and cause as details, through nested fans", async () => {
    const cause = { kind: "reauthorization-required", reason: "custody-expired" } as const;
    const fanOver = (primary: FrameworkError, secondary: FrameworkError): FrameworkError =>
      frameworkError.fanChildFailed("fan", { index: mapIndex(0), error: primary }, { kind: "secondaries", secondary: [{ index: mapIndex(1), error: secondary }] });
    const fan = fanOver(authorityUnavailableOf(cause), CRASH);

    for (const failure of [fan, fanOver(fan, CRASH)]) {
      const { deps, observed } = routeOf({ execute: async () => err(failure) });
      const res = await submit(appOf(deps, [SYNC]), SYNC, { query: "q" });
      expect(res.status).toBe(401);
      expect(res.json).toMatchObject({ ok: false, error: "fan-child-failed", dagId: SYNC.id });
      expect(res.json["details"]).toEqual({ scope: MINT_SCOPE, agentClientId: MINT_AGENT, cause });
      expect(observed.endings).toEqual([{ outcome: "failed" }]);
    }

    // The primary alone decides: an authority failure among the secondaries carries no details.
    const { deps } = routeOf({ execute: async () => err(fanOver(CRASH, authorityUnavailableOf(cause))) });
    const res = await submit(appOf(deps, [SYNC]), SYNC, { query: "q" });
    expect(res.status).toBe(500);
    expect(res.json).not.toHaveProperty("details");
  });

  test("every authority-unavailable cause answers its scope, agent client and cause as details; any other framework error answers none", async () => {
    const causes: readonly { readonly cause: AuthorityUnavailableCause; readonly status: number }[] = [
      { cause: { kind: "federation-grant-missing", grants: ["fugue-agent-federation"] }, status: 403 },
      { cause: { kind: "authority-unconfigured", missing: ["ENTRA_AGENT_SECRET"] }, status: 503 },
      { cause: { kind: "federation-rejected", reason: "audience" }, status: 502 },
      { cause: { kind: "capability-not-admitted" }, status: 403 },
    ];
    for (const { cause, status } of causes) {
      const { deps } = routeOf({ execute: async () => err(authorityUnavailableOf(cause)) });
      const res = await submit(appOf(deps, [SYNC]), SYNC, { query: "q" });
      expect(res.status).toBe(status);
      expect(res.json["details"]).toEqual({ scope: MINT_SCOPE, agentClientId: MINT_AGENT, cause });
    }

    const crash = routeOf({
      execute: async () => err(CRASH),
    });
    const crashed = await submit(appOf(crash.deps, [SYNC]), SYNC, { query: "q" });
    expect(crashed.status).toBe(500);
    expect(crashed.json).not.toHaveProperty("details");
  });

  test("an establishment refusal at 500 or above resolves the half-open probe as a failure; below 500 as a success", async () => {
    const reasons: readonly { readonly reason: DelegationNotEstablishedReason; readonly status: number }[] = [
      { reason: "refused", status: 403 },
      { reason: "grant-missing", status: 403 },
      { reason: "defect", status: 500 },
      { reason: "federation-rejected", status: 502 },
      { reason: "unreachable", status: 503 },
      { reason: "unconfigured", status: 503 },
      { reason: "window-closed", status: 503 },
    ];
    for (const { reason, status } of reasons) {
      const { deps, observed, clock } = routeOf({ circuit: HALF_OPEN, bracket: { kind: "recording", establishRefusal: { kind: "delegation-not-established", reason } } });
      const res = await submit(appOf(deps, [SYNC]), SYNC, { query: "q" });

      expect(res.status).toBe(status);
      expect(observed.circuitWrites).toEqual([
        HALF_OPEN,
        PROBE_TAKEN,
        status >= 500
          ? { state: "open", openedAt: clock.now(), reason: { kind: "half-open-test-failed" } }
          : { state: "closed", failureCount: 0, windowStart: clock.now() },
      ]);
    }
  });

  test("an establishment refusal answers run-authority-refused at its status after the slot was taken, and gives it back", async () => {
    const refusal: EstablishmentRefusal = { kind: "delegation-not-established", reason: "refused" };
    const { deps, observed, concurrency } = routeOf({ bracket: { kind: "recording", establishRefusal: refusal } });
    const res = await submit(appOf(deps, [SYNC]), SYNC, { query: "q" });

    expect(res.status).toBe(403);
    expect(res.json).toMatchObject({ error: "run-authority-refused", details: { refusal } });
    expect(observed.order).toEqual(["admit", "bracket"]);
    expect(observed.concurrencyWrites).toBe(2);
    expect(slotsHeld(concurrency())).toEqual({ global: 0, perDag: [0] });
  });

  test("an establishment refusal at 500 or above is logged once with its reason", async () => {
    const { deps, observed } = routeOf({ bracket: { kind: "recording", establishRefusal: { kind: "delegation-not-established", reason: "unreachable" } } });
    const res = await submit(appOf(deps, [SYNC]), SYNC, { query: "q" });
    expect(res.status).toBe(503);
    expect(observed.logs.filter((l) => l.level === "error").map((l) => l.data)).toEqual([
      expect.objectContaining({ kind: "run-authority-refused", refusal: "delegation-not-established", reason: "unreachable" }),
    ]);
  });
});

// ── The route's own answers around the bracket ───────────────────────────────

describe("run-dag: the route's own answers around the bracket", () => {
  test("a disabled DAG answers 503 dag-disabled before admission, its reason logged and withheld from the body", async () => {
    const disabled: RegisteredDag = { ...registeredDag("authority-disabled"), status: { kind: "disabled", reason: "load failed: secret-reason" } };
    const { deps, observed } = routeOf();
    const res = await submit(appOf(deps, [disabled]), disabled, { query: "q" });

    expect(res.status).toBe(503);
    expect(res.json).toMatchObject({ ok: false, error: "dag-disabled", dagId: disabled.id });
    expect(JSON.stringify(res.json)).not.toContain("secret-reason");
    expect(observed.order).toEqual([]);
    expect(observed.logs.filter((l) => l.level === "error").map((l) => l.data)).toEqual([
      expect.objectContaining({ kind: "dag-disabled", dagId: disabled.id }),
    ]);
  });

  test("a full host answers 429 naming the capacity scope after admission, with no bracket and no slot taken", async () => {
    for (const { concurrency, error, scope } of [
      { concurrency: initConcurrency(0, 10), error: "global-concurrency-exceeded", scope: "global" },
      { concurrency: initConcurrency(50, 0), error: "dag-concurrency-exceeded", scope: "dag" },
    ]) {
      const { deps, observed } = routeOf({ concurrency });
      const res = await submit(appOf(deps, [SYNC]), SYNC, { query: "q" });

      expect(res.status).toBe(429);
      expect(res.json).toMatchObject({ ok: false, error, dagId: SYNC.id, details: { scope } });
      expect(observed.order).toEqual(["admit"]);
      expect(observed.concurrencyWrites).toBe(0);
    }
  });

  test("a framework error with a retry hint answers its Retry-After; one without answers none", async () => {
    const outage = routeOf({
      execute: async () => err({ kind: "infra-unreachable", operation: "mint", hop: "entra", message: "down" } as unknown as FrameworkError),
    });
    const unreachable = await submit(appOf(outage.deps, [SYNC]), SYNC, { query: "q" });
    expect(unreachable.status).toBe(503);
    expect(unreachable.retryAfter).toBe("5");

    const crash = routeOf({
      execute: async () => err(CRASH),
    });
    const crashed = await submit(appOf(crash.deps, [SYNC]), SYNC, { query: "q" });
    expect(crashed.status).toBe(500);
    expect(crashed.retryAfter).toBeNull();
  });
});

// ── IN-3: the timer runs to the bracket's deadline ───────────────────────────

describe("run-dag: the route's timer runs to the bracket's run deadline (IN-3)", () => {
  test("a delegated sync run whose on-behalf-of exchange took 2 s still has its whole window: a node near the timeout completes", async () => {
    // The bracket advances the route clock 2 s for the exchange, then fixes the
    // deadline a whole window past its post-exchange read. A timer started at
    // request arrival would fire 2 s early; the deadline's does not.
    const { deps, observed } = routeOf({
      bracket: { kind: "recording", establishMs: 2_000 },
      execute: async () => {
        await Bun.sleep(SHORT.config.timeout * 0.6);
        return ok({ result: "late node" });
      },
    });
    const res = await submit(appOf(deps, [SHORT]), SHORT, { query: "q" });
    expect(res.status).toBe(200);
    expect(observed.endings).toEqual([{ outcome: "completed" }]);
  });

  test("a deadline nearer than the registered timeout ends the run at the deadline, 408, aborted", async () => {
    const started = performance.now();
    const { deps, observed } = routeOf({
      bracket: { kind: "recording", deadlineAfterMs: () => 40 },
      execute: (_ctx, _run, signal) =>
        new Promise((resolve) => signal.addEventListener("abort", () => resolve(err({ kind: "aborted" } as unknown as FrameworkError)))),
    });
    const res = await submit(appOf(deps, [SYNC]), SYNC, { query: "q" });
    expect(res.status).toBe(408);
    expect(performance.now() - started).toBeLessThan(SYNC.config.timeout / 2);
    expect(observed.endings).toEqual([{ outcome: "aborted" }]);
  });

  test("FR-028: a pipeline that throws an AbortError once the route's timeout fired answers 408, aborted", async () => {
    const { deps, observed } = routeOf({
      execute: (_ctx, _run, signal) =>
        new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))),
    });
    const res = await submit(appOf(deps, [SHORT]), SHORT, { query: "q" });
    expect(res.status).toBe(408);
    expect(res.json).toMatchObject({ error: "timeout", dagId: SHORT.id });
    expect(observed.endings).toEqual([{ outcome: "aborted" }]);
  });

  test("a pipeline that throws an AbortError before the deadline (a caller's cancel) is a rejected body, never the route's 408", async () => {
    const thrown = Object.assign(new Error("caller cancelled"), { name: "AbortError" });
    const { deps, observed } = routeOf({
      execute: async () => {
        throw thrown;
      },
    });
    const { status, caught } = await submitCatching(deps);
    expect(status).toBe(500);
    expect(caught).toHaveLength(1);
    expect((caught[0] as Error).cause).toBe(thrown);
    expect(observed.endings).toEqual(["rejected"]);
  });

  test("a deadline already passed answers 408, aborted, and builds no context", async () => {
    const { deps, observed } = routeOf({ bracket: { kind: "recording", establishMs: 10_000, deadlineAfterMs: () => -1 } });
    const res = await submit(appOf(deps, [SYNC]), SYNC, { query: "q" });
    expect(res.status).toBe(408);
    expect(observed.contexts).toEqual([]);
    expect(observed.endings).toEqual([{ outcome: "aborted" }]);
  });
});

// ── A thrown bracket resolves the half-open probe ────────────────────────────

/** Where the real owner's bracket throws: establishment, the minting handle's construction, or the custody release. */
type ThrowSite = "establish" | "forRun" | "delete";

const USER_OID = "6f1c1d2e-3b4a-4c5d-8e6f-7a8b9c0d1e2f";
const USER_TID = "0a1b2c3d-4e5f-4061-8273-94a5b6c7d8e9";

/** A user's delegated run of MINT_AGENT reading MINT_SCOPE, as admission answers it before establishment. */
const PENDING_PLAN: RunAuthorityPlan = (() => {
  const catalog = required(parseCapabilityCatalog({ [MINT_SCOPE]: { authority: "delegated", resource: "graph" } }), "catalog");
  return pendingPlanOf({
    leg: delegatingLegOf({
      agent: agentOf(MINT_AGENT),
      agentEntra: entraClientOf("11111111-1111-4111-8111-111111111111"),
      entraTenant: entraTenantOf(USER_TID),
      maxSec: 3600,
    }),
    catalog,
    requirements: [{ nodeId: nodeId("read"), capability: MINT_SCOPE }],
    agent: agentOf(MINT_AGENT),
    initiator: initiatorOf("realm-user-authority", USER_OID, USER_TID),
    token: SENTINEL_TOKEN,
    expiresAtMs: Date.now() + 3_600_000,
    admittedAtMs: Date.now(),
  });
})();

/** The plan that reaches each site: a pending delegation establishes, an agent run builds a handle, every run releases. */
const PLAN_REACHING: Record<ThrowSite, RunAuthorityPlan> = {
  establish: PENDING_PLAN,
  forRun: { kind: "agent", agentClientId: agentOf(MINT_AGENT), access: NO_APP_ACCESS },
  delete: UNBROKERED_AUTHORITY,
};

/** The real run-authority lifecycle over the route clock, throwing `thrown` at `site` and nowhere else. */
const ownerThrowingAt =
  (site: ThrowSite, thrown: Error) =>
  (now: () => number): RunDagDeps["runAuthority"] =>
    lifecycleFake({
      establish: async () => {
        throw thrown;
      },
      capabilityAuthority: {
        forRun: () => {
          throw thrown;
        },
      },
      custody: {
        delete: async () => {
          if (site === "delete") throw thrown;
          return ok(undefined);
        },
      },
      now: () => epochMsOf(now()),
    });

/** A probe already granted: half-open, its single test request available to this request. */
const HALF_OPEN: CircuitState = { state: "half-open", testRequestAllowed: true };
const PROBE_TAKEN: CircuitState = { state: "half-open", testRequestAllowed: false };

/** Submits to an app whose error handler records what reached it, as the host's error middleware would. */
const submitCatching = async (deps: RunDagDeps) => {
  const caught: unknown[] = [];
  const app = appOf(deps, [SYNC]);
  app.onError((e, c) => {
    caught.push(e);
    return c.json({ ok: false }, 500);
  });
  const res = await requestRun(app, SYNC.id, { query: "q" });
  return { status: res.status, caught };
};

describe("run-dag: a bracket that throws marks the half-open probe failed once, then rethrows", () => {
  for (const site of ["establish", "forRun", "delete"] as const) {
    test(`a ${site} that throws opens the half-open circuit once, gives the slot back, and the throw reaches the error handler`, async () => {
      const thrown = new Error(`${site} exploded`);
      const { deps, observed, clock, concurrency } = routeOf({ plan: PLAN_REACHING[site], circuit: HALF_OPEN, bracket: { kind: "real", owner: ownerThrowingAt(site, thrown) } });
      const { status, caught } = await submitCatching(deps);

      expect(status).toBe(500);
      expect(caught).toEqual([thrown]);
      expect(caught[0]).toBe(thrown);
      // The check took the probe; the throw resolved it as exactly one failure.
      expect(observed.circuitWrites).toEqual([
        HALF_OPEN,
        PROBE_TAKEN,
        { state: "open", openedAt: clock.now(), reason: { kind: "half-open-test-failed" } },
      ]);
      expect(slotsHeld(concurrency())).toEqual({ global: 0, perDag: [0] });
    });
  }

  test("a forRun that throws never reaches the body: no context, no execution", async () => {
    const { deps, observed } = routeOf({ plan: PLAN_REACHING.forRun, circuit: HALF_OPEN, bracket: { kind: "real", owner: ownerThrowingAt("forRun", new Error("no handle")) } });
    await submitCatching(deps);
    expect(observed.contexts).toEqual([]);
    expect(observed.executions).toEqual([]);
  });

  test("a body whose pipeline throws marks the probe failed once, not again when the bracket rethrows", async () => {
    const { deps, observed, clock, concurrency } = routeOf({
      circuit: HALF_OPEN,
      bracket: { kind: "real", owner: ownerThrowingAt("establish", new Error("never reached")) },
      execute: async () => {
        throw new Error("pipeline exploded");
      },
    });
    const { status, caught } = await submitCatching(deps);

    expect(status).toBe(500);
    expect(caught).toHaveLength(1);
    expect((caught[0] as Error).message).toBe(`Unhandled error executing DAG '${SYNC.id}'`);
    expect(((caught[0] as Error).cause as Error).message).toBe("pipeline exploded");
    expect(observed.circuitWrites).toEqual([
      HALF_OPEN,
      PROBE_TAKEN,
      { state: "open", openedAt: clock.now(), reason: { kind: "half-open-test-failed" } },
    ]);
    expect(slotsHeld(concurrency())).toEqual({ global: 0, perDag: [0] });
  });

  test("a bracket that returns still resolves the probe by its answer's verdict: a completed run heals the circuit", async () => {
    const { deps, observed, clock } = routeOf({ circuit: HALF_OPEN, bracket: { kind: "real", owner: ownerThrowingAt("establish", new Error("never reached")) } });
    const res = await submit(appOf(deps, [SYNC]), SYNC, { query: "q" });

    expect(res.status).toBe(200);
    expect(observed.circuitWrites).toEqual([HALF_OPEN, PROBE_TAKEN, { state: "closed", failureCount: 0, windowStart: clock.now() }]);
  });
});

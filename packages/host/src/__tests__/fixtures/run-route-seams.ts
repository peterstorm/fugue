/**
 * The run route's run-start seams, recorded: the deps a suite mounts the run
 * route (http/handlers/run-dag.ts) over when it asserts what the route did with
 * a submission. Admission records each call and answers the row's plan or
 * refusal; the sync bracket is the real lifecycle's over a controllable route
 * clock (or a real owner the row names), recording each call and ending; the
 * HITL fork, createContext and executeDag record what they were handed; the
 * concurrency and circuit stores record their writes.
 *
 * The run-route suites (run-dag-authority.test.ts, mounted alone through
 * run-route.ts) and the router suite (router.test.ts, mounted behind the
 * whole router) cross the same seams through this one set, so a change to the
 * route's run-start deps is made once.
 */

import { match } from "ts-pattern";
import { err, ok, runId } from "@fuguejs/framework";
import type { DagId, NodeContext, RunId } from "@fuguejs/framework";
import { initCircuit, type CircuitState } from "../../domain/circuit-breaker.js";
import { initConcurrency, type ConcurrencyState } from "../../domain/concurrency.js";
import { epochMsOf } from "../../domain/duration.js";
import type { RegisteredDag } from "../../domain/registry.js";
import type {
  AdmissionRefusal,
  AdmittedRun,
  AuthorizedRun,
  DelegatedHeader,
  EstablishmentRefusal,
  RunAuthority,
  RunAuthorityIdentity,
  RunAuthorityPlan,
  SyncRunEnding,
} from "../../domain/run-authority-contract.js";
import type { EpochMs } from "../../domain/primitives.js";
import type { RunDagDeps } from "../../http/handlers/run-dag.js";
import { admittedOf, lifecycleFake, UNMETERED } from "./run-authority-fakes.js";

/** A controllable route clock (`RunDagDeps.clock`); the route's timer itself is real. */
export const routeClock = () => {
  let at = 1_700_000_000_000;
  return { now: () => at, advance: (ms: number) => void (at += ms) };
};

export type AdmitCall = {
  readonly identity: RunAuthorityIdentity;
  readonly registered: RegisteredDag;
  readonly header: DelegatedHeader;
  readonly runId: RunId;
};
export type BracketCall = { readonly admitted: AdmittedRun; readonly window: number };

export type Observed = {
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
export type Bracket =
  | {
      readonly kind: "recording";
      readonly establishRefusal?: EstablishmentRefusal;
      /** Clock ms the bracket's establishment takes before the body (an on-behalf-of exchange). */
      readonly establishMs?: number;
      /** The bracket's deadline, ms after its post-establishment clock read; the window by default. */
      readonly deadlineAfterMs?: (window: number) => number;
    }
  | { readonly kind: "real"; readonly owner: (now: () => number) => RunDagDeps["runAuthority"] };

export type RouteOptions = {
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

type RouteClock = ReturnType<typeof routeClock>;

const nothingObserved = (): Observed => ({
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
});

/** The sync bracket a row names, over the route clock: the recording one (the real lifecycle's, each call and ending recorded; the deadline the row's) or a real owner. */
const bracketOver = (clock: RouteClock, observed: Observed) => {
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
  return (bracket: Bracket): RunDagDeps["runAuthority"] =>
    match(bracket)
      .with({ kind: "recording" }, recordingBracket)
      .with({ kind: "real" }, ({ owner }) => owner(clock.now))
      .exhaustive();
};

/** The HITL engine's start, recording each admitted run it was handed; absent when the row wires none. */
const hitlStartOf = (observed: Observed, wired: boolean): Pick<RunDagDeps, "hitl"> =>
  wired
    ? {
        hitl: {
          startRun: async (admitted: AdmittedRun, input: unknown) => {
            observed.order.push("hitl");
            observed.hitlStarts.push({ admitted, input });
            return ok({ runId: admitted.runId });
          },
        } as unknown as NonNullable<RunDagDeps["hitl"]>,
      }
    : {};

/** The host's concurrency and circuit stores, seeded by the row and recording every write. */
const storesOf = (options: RouteOptions, clock: RouteClock, observed: Observed) => {
  let concurrency: ConcurrencyState = options.concurrency ?? initConcurrency(50, 10);
  const circuits = new Map<DagId, CircuitState>();
  const stores: Pick<RunDagDeps, "getConcurrency" | "setConcurrency" | "circuit" | "circuitConfig"> = {
    getConcurrency: () => concurrency,
    setConcurrency: (next) => {
      observed.concurrencyWrites += 1;
      concurrency = next;
    },
    circuit: {
      get: (id) => circuits.get(id) ?? options.circuit ?? initCircuit(clock.now()),
      set: (id, s) => {
        observed.circuitWrites.push(s);
        circuits.set(id, s);
      },
    },
    circuitConfig: { threshold: 5, windowMs: 60_000 },
  };
  return { stores, concurrency: () => concurrency };
};

/** The run's hops: createContext and executeDag, recording what the bracket handed each; execution runs the row's body under the context's signal. */
const hopsOf = (options: RouteOptions, observed: Observed): Pick<RunDagDeps, "createContext" | "executeDag"> => {
  const signals: AbortSignal[] = [];
  return {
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
  };
};

/** The route's deps: a recording admission, a recording sync bracket (the real one is the lifecycle's), recording hops. */
export const routeOf = (options: RouteOptions = {}) => {
  const clock = routeClock();
  const observed = nothingObserved();
  const { stores, concurrency } = storesOf(options, clock, observed);
  const log = (level: string) => (msg: string, data?: Record<string, unknown>) => void observed.logs.push({ level, msg, data });
  const deps: RunDagDeps = {
    admitRunAuthority: async (identity, registered, header, id) => {
      observed.order.push("admit");
      observed.admits.push({ identity, registered, header, runId: id });
      return options.refuse !== undefined ? err(options.refuse) : ok(admittedOf(registered, id, options.plan));
    },
    runAuthority: bracketOver(clock, observed)(options.bracket ?? { kind: "recording" }),
    ...hitlStartOf(observed, options.hitl !== false),
    ...stores,
    ...hopsOf(options, observed),
    clock: clock.now,
    newRunId: () => runId(`authority-run-${observed.admits.length}`),
    logger: { info: log("info"), warn: log("warn"), error: log("error") },
  };
  return { deps, observed, clock, concurrency };
};

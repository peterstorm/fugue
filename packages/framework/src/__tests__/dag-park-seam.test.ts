// dag-park-seam.test.ts — the framework park seam (AD-13, LC-3, ADR 0096).
//
// The ONE home of the park seam's behaviour, through the real entry points.
//
// A caller-classified node failure parks the run at that node instead of
// failing it: the parkOn run option is a type guard the executor consults on a
// wave's NON-RETRIABLE failures only. The wave parks (a node-parked event) only
// when EVERY failed node of the wave satisfies it; one non-parkable failure
// makes it `node-failed` with the first non-parkable error in wave order, so
// `parked` never holds a hard failure a resume would retry. A resumed parked
// wave re-runs as a retry does: only the parked node(s) and unfinished
// siblings run again; completed siblings are carried.

import { describe, it, expect, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { z } from "zod";
import { runDag, runDagAsWorkerJob, runResumableDagJob } from "../executor/run-dag.js";
import { runDagStateful, runDagStatefulOutcome, type ParkOn } from "../dag-runtime/run-dag-stateful.js";
import { compileDagToMachine } from "../dag-runtime/machine.js";
import { buildDagExecutor } from "../dag-runtime/executor.js";
import { persistDagContext } from "../dag-runtime/persistence.js";
import { createInMemoryJob } from "../queue/in-memory-job.js";
import { RecordingObserver } from "../observer/observer.js";
import { brandAsValidatedNodeContext } from "../types/node.js";
import { unmappedRootScope } from "./_execution-scope.js";
import { defineDag } from "../executor/define-dag.js";
import { fromJson } from "../state-machine/serialize.js";
import { createFileJob, readFileEvents } from "../file.js";
import { CHECKPOINT_FILE } from "../file/layout.js";
import type { JobLike, TraceEvent } from "../state-machine/types.js";
import type { DagPhase, DagEvent, DagMachineContextPersisted } from "../dag-runtime/types.js";
import type { DagDef, EdgeDefRawInput } from "../types/dag.js";
import type { NodeDef, NodeContext } from "../types/node.js";
import type { FrameworkError } from "../types/errors.js";
import type { AuthorityUnavailableError, REAUTHORIZATION_REASONS } from "../types/authority-unavailable.js";
import type { RunId } from "../types/ids.js";
import { DAG_INPUT } from "../types/ids.js";
import { ok, err, type Result } from "../types/result.js";
import { N } from "./_id-helpers.js";
import { testNodeContext } from "./_context-factories.js";
import { type NodeOverride, brandedOverride } from "./_node-override.js";
import { nonRetriable } from "./_non-retriable.js";

// ---------------------------------------------------------------------------
// The caller's classification: a re-authorization-required authority failure
// ---------------------------------------------------------------------------

type Reauthorization = AuthorityUnavailableError & {
  readonly cause: { readonly kind: "reauthorization-required" };
};

const isReauthorization = (error: FrameworkError): error is Reauthorization =>
  error.kind === "authority-unavailable" && error.cause.kind === "reauthorization-required";

const reauthorization = (scope: string): Reauthorization => ({
  kind: "authority-unavailable",
  scope,
  agentClientId: "agent-park",
  cause: { kind: "reauthorization-required", reason: "refused" },
});

const hardFailure = (nodeId: string): FrameworkError => ({
  kind: "validation",
  nodeId: N(nodeId),
  message: `hard failure at ${nodeId}`,
});

const transient = (nodeId: string): FrameworkError => ({
  kind: "transient",
  nodeId: N(nodeId),
  message: `transient at ${nodeId}`,
});

// ---------------------------------------------------------------------------
// DAG fixtures: one wave of siblings feeding a join
// ---------------------------------------------------------------------------

const makeNode = (id: string, overrides: NodeOverride = {}): NodeDef<unknown, unknown> => ({
  // @ts-expect-error — branded ID test fixture
  id,
  kind: "transform",
  inputSchema: z.unknown(),
  outputSchema: z.unknown(),
  run: (async () => ok(undefined)) as never,
  requires: [],
  sideEffects: { kind: "none" },
  confidence: { mode: "none" },
  ...brandedOverride(overrides),
});

/** What each sibling does on each of its runs (1-based); absent = succeed with `<id>-out`. */
type Script = (run: number) => Result<unknown, FrameworkError> | undefined;

interface Wave {
  readonly dag: DagDef;
  readonly runs: Map<string, number>;
}

/** `siblings` in one wave (in this order), all feeding `join`, the output node. */
const waveDag = (
  siblings: readonly string[],
  scripts: Readonly<Record<string, Script>>,
  opts: { readonly defaultRetryLimit?: number; readonly immediateRetry?: boolean } = {},
): Wave => {
  const runs = new Map<string, number>();
  const counted = (id: string, body: () => Promise<Result<unknown, FrameworkError>>) => async () => {
    runs.set(id, (runs.get(id) ?? 0) + 1);
    return body();
  };
  const nodes = [
    ...siblings.map((id) =>
      makeNode(id, {
        run: counted(id, async () => scripts[id]?.(runs.get(id) ?? 0) ?? ok(`${id}-out`)) as never,
        ...(opts.immediateRetry === true ? { retry: { backoffMs: [0], jitterRatio: 0 } } : {}),
      }),
    ),
    makeNode("join", { run: counted("join", async () => ok("joined")) as never }),
  ];
  const edges: EdgeDefRawInput[] = [
    ...siblings.map((id) => ({ from: DAG_INPUT, to: id })),
    ...siblings.map((id) => ({ from: id, to: "join" })),
  ];
  const dag = defineDag({
    id: "park-dag",
    nodes: Object.fromEntries(nodes.map((n) => [n.id, n])),
    edges,
    outputNodeId: "join",
    ...(opts.defaultRetryLimit !== undefined ? { defaultRetryLimit: opts.defaultRetryLimit } : {}),
  });
  return { dag, runs };
};

/** Fail with `error` on the first `times` runs, then succeed. */
const failFirst = (times: number, error: FrameworkError): Script => (run) => (run <= times ? err(error) : undefined);

interface ParkingWaveOpts {
  /** The wave's siblings, in wave order. Default: one sibling, s0. */
  readonly siblings?: readonly string[];
  /** The sibling refused re-authorization. Default: the first sibling. */
  readonly parking?: string;
  /** How many runs it is refused before it succeeds. Default: 1. */
  readonly times?: number;
  readonly defaultRetryLimit?: number;
}

/** A wave whose `parking` sibling is refused re-authorization (`error`) on its first `times` runs. */
const parkingWave = (opts: ParkingWaveOpts = {}): Wave & { readonly error: Reauthorization } => {
  const siblings = opts.siblings ?? ["s0"];
  const parking = opts.parking ?? siblings[0] ?? "s0";
  const error = reauthorization("x");
  const wave = waveDag(
    siblings,
    { [parking]: failFirst(opts.times ?? 1, error) },
    opts.defaultRetryLimit !== undefined ? { defaultRetryLimit: opts.defaultRetryLimit } : {},
  );
  return { ...wave, error };
};

const makeCtx = (): NodeContext => testNodeContext({ runId: "park-run" as RunId });

const observedCtx = (observer: RecordingObserver): NodeContext =>
  testNodeContext({ runId: "park-run" as RunId, observer });

/** One run's run-start count and its run-end statuses, in order. */
const runTelemetryOf = (observer: RecordingObserver) => ({
  starts: observer.events.filter((e) => e.type === "run-start").length,
  ends: observer.events.flatMap((e) => (e.type === "run-end" ? [e.status] : [])),
});

/** The compiled DAG's fresh seed: its initial phase and persisted context. */
const seedOf = (dag: DagDef) => {
  const compiled = compileDagToMachine(dag, null);
  if (!compiled.ok) throw new Error("compile failed in test setup");
  return { state: compiled.value.initialState, context: persistDagContext(compiled.value.initialContext, dag, null) };
};

const runDirectories: string[] = [];
afterEach(() => {
  for (const directory of runDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/**
 * A durable job over the shipped file adapter (`createFileJob`) in a fresh
 * temp run directory. Every checkpoint crosses the adapter's real codec, and
 * its snapshot is rebuilt from the committed bytes, so each resume reads the
 * parked phase and the transition ordinal back exactly as a production worker
 * does. `events()` reads the durable event log.
 */
const fileJobOf = (dag: DagDef) => {
  const directory = mkdtempSync(join(tmpdir(), "dag-park-seam-"));
  runDirectories.push(directory);
  const job = createFileJob<DagPhase, DagMachineContextPersisted>({ directory, initial: seedOf(dag) });
  const events = (): readonly unknown[] => {
    const recorded = readFileEvents(directory);
    if (!recorded.ok) throw new Error(`the run's event log is unreadable: ${recorded.error.kind}`);
    return recorded.value.map(({ event }) => event);
  };
  return { job, directory, events };
};

/** An in-memory job seeded from the compiled DAG: it drops a dedup key it has already seen. */
const inMemoryJobOf = (dag: DagDef) => createInMemoryJob<DagPhase, DagMachineContextPersisted>(seedOf(dag));

/** Whether a recorded journal entry is a DAG event of `type`. */
const isEventOf =
  (type: DagEvent["type"]) =>
  (event: unknown): boolean =>
    typeof event === "object" && event !== null && "type" in event && event.type === type;

const isNodeParked = isEventOf("node-parked");
const isNodeFailed = isEventOf("node-failed");

const parkOpts = (job: JobLike<DagPhase, unknown, DagMachineContextPersisted>) => ({
  jobLike: job,
  suppressRoutingWarnings: true,
  parkOn: isReauthorization,
});

describe("park seam — without parkOn a failure is terminal exactly as before", () => {
  it("a re-authorization failure fails the run with that error; no parked phase is ever entered", async () => {
    const { dag, runs, error } = parkingWave({ siblings: ["s0", "s1"] });
    const { job, events } = fileJobOf(dag);

    await expect(
      runResumableDagJob(dag, null, makeCtx(), { jobLike: job, suppressRoutingWarnings: true }),
    ).rejects.toMatchObject({ cause: error });

    expect(events().some(isNodeParked)).toBe(false);
    expect(runs.get("join")).toBeUndefined();
  });

  it("sync runDag without parkOn returns err(error), unchanged", async () => {
    const { dag, error } = parkingWave();
    const result = await runDag(dag, null, makeCtx(), { suppressRoutingWarnings: true });
    expect(result).toEqual({ ok: false, error });
  });

  it("runDagStatefulOutcome without parkOn fails with that error and closes the run's telemetry", async () => {
    const { dag, error } = parkingWave({ siblings: ["s0", "s1"], parking: "s1" });
    const observer = new RecordingObserver();
    const outcome = await runDagStatefulOutcome(dag, null, observedCtx(observer), { jobLike: inMemoryJobOf(dag) });
    expect(outcome).toEqual({ ok: false, error });
    expect(runTelemetryOf(observer)).toEqual({ starts: 1, ends: ["error"] });
  });
});

describe("park seam — parkOn holds for every failed node", () => {
  it("parks: the outcome carries the node and the guard-narrowed error, nothing is thrown", async () => {
    const { dag, runs, error } = parkingWave({ siblings: ["s0", "s1"], parking: "s1" });
    const { job } = fileJobOf(dag);

    const outcome = await runResumableDagJob(dag, null, makeCtx(), parkOpts(job));

    expect(outcome).toEqual({ kind: "parked", nodeId: N("s1"), error });
    if (outcome.kind === "parked") {
      // Narrowed by the guard: the cause reads without a re-test or a cast.
      const reason: (typeof REAUTHORIZATION_REASONS)[number] = outcome.error.cause.reason;
      expect(reason).toBe("refused");
    }
    expect(runs.get("join")).toBeUndefined();
  });

  it("the parked phase keeps the siblings' partial outputs and leaves every retry count unchanged", async () => {
    const { dag, error } = parkingWave({ siblings: ["s0", "s1"], defaultRetryLimit: 2 });
    const { job } = fileJobOf(dag);

    await runResumableDagJob(dag, null, makeCtx(), parkOpts(job));

    const { state, context } = job.data;
    expect<unknown>(state).toEqual({ kind: "parked", wave: 0, nodeId: N("s0"), error });
    expect(context.outputs.get(N("s1"))).toBe("s1-out");
    expect(context.outputs.has(N("s0"))).toBe(false);
    expect(context.retries.size).toBe(0);
  });

  it("the parked phase round-trips through the file adapter's committed checkpoint and resumes from it", async () => {
    const { dag, runs, error } = parkingWave();
    const { job, directory } = fileJobOf(dag);

    await runResumableDagJob(dag, null, makeCtx(), parkOpts(job));
    const committed: unknown = fromJson(readFileSync(join(directory, CHECKPOINT_FILE), "utf-8"));
    // The committed checkpoint persists the kernel's transition ordinal next to the phase.
    const parkedAt = job.data.transitions;
    expect<number>(parkedAt).toBeGreaterThan(0);
    expect(committed).toMatchObject({
      schemaVersion: 1,
      data: { state: { kind: "parked", wave: 0, nodeId: N("s0"), error }, transitions: parkedAt },
    });

    const resumed = await runResumableDagJob(dag, null, makeCtx(), parkOpts(job));
    expect(resumed).toEqual({ kind: "completed", output: "joined" });
    expect(runs.get("s0")).toBe(2);
    expect<number>(job.data.transitions).toBeGreaterThan(parkedAt);
  });

  it("a resume that is refused again re-parks at the node", async () => {
    const { dag, runs, error } = parkingWave({ siblings: ["s0", "s1"], times: 2 });
    const { job } = fileJobOf(dag);

    expect((await runResumableDagJob(dag, null, makeCtx(), parkOpts(job))).kind).toBe("parked");
    expect(await runResumableDagJob(dag, null, makeCtx(), parkOpts(job))).toEqual({
      kind: "parked",
      nodeId: N("s0"),
      error,
    });
    expect(job.data.state).toEqual<unknown>({ kind: "parked", wave: 0, nodeId: N("s0"), error });
    expect(runs.get("s1")).toBe(1);
  });

  it("every re-park reaches a dedup-keyed event log, though the parked state is unchanged", async () => {
    // The in-memory job drops an event whose dedup key it has already seen
    // (crash-replay protection). Each re-park leaves the persisted state
    // identical, so only the run's durable transition ordinal tells one
    // slice's re-park from the last.
    const { dag, error } = parkingWave({ times: 3 });
    const job = inMemoryJobOf(dag);

    for (let slice = 0; slice < 3; slice += 1) {
      expect((await runResumableDagJob(dag, null, makeCtx(), parkOpts(job))).kind).toBe("parked");
    }
    const parkedEvents = job.events.filter(({ event }) => isNodeParked(event));
    expect(parkedEvents).toHaveLength(3);
    expect(job.data.state).toEqual<unknown>({ kind: "parked", wave: 0, nodeId: N("s0"), error });

    expect(await runResumableDagJob(dag, null, makeCtx(), parkOpts(job))).toEqual({ kind: "completed", output: "joined" });
  });

  it("a resumed slice that repeats an earlier slice's retry-then-park cycle keeps every event in the dedup-keyed log", async () => {
    // Each slice walks the same transition kinds: a retriable failure
    // (`node-failed` → retrying), then a parkable one (`node-parked` → parked).
    // A dedup key that a fresh run call can re-derive from an earlier slice
    // would make the in-memory job drop the later slice's events.
    const error = reauthorization("x");
    const script: Script = (run) => (run % 2 === 1 ? err(transient("s0")) : run <= 6 ? err(error) : undefined);
    const { dag, runs } = waveDag(["s0"], { s0: script }, { defaultRetryLimit: 5, immediateRetry: true });
    const job = inMemoryJobOf(dag);

    for (let slice = 0; slice < 3; slice += 1) {
      expect((await runResumableDagJob(dag, null, makeCtx(), parkOpts(job))).kind).toBe("parked");
    }
    expect(await runResumableDagJob(dag, null, makeCtx(), parkOpts(job))).toEqual({ kind: "completed", output: "joined" });

    const types = job.events.map(({ event }) => (event as DagEvent).type);
    expect(types).toEqual([
      "start",
      "node-failed", "node-parked",
      "node-failed", "node-parked",
      "node-failed", "node-parked",
      "node-failed", "wave-done", "wave-done",
    ]);
    expect(runs.get("s0")).toBe(8);
  });

  it("two parkable failures park at the first in wave order, and both re-run on resume", async () => {
    const e0 = reauthorization("first");
    const e2 = reauthorization("second");
    const { dag, runs } = waveDag(["s0", "s1", "s2"], { s0: failFirst(1, e0), s2: failFirst(1, e2) });
    const { job, events } = fileJobOf(dag);

    expect(await runResumableDagJob(dag, null, makeCtx(), parkOpts(job))).toEqual({
      kind: "parked",
      nodeId: N("s0"),
      error: e0,
    });
    expect(events().find(isNodeParked)).toMatchObject({ coFailedNodeIds: [N("s2")] });

    expect(await runResumableDagJob(dag, null, makeCtx(), parkOpts(job))).toEqual({ kind: "completed", output: "joined" });
    expect(runs.get("s0")).toBe(2);
    expect(runs.get("s2")).toBe(2);
    expect(runs.get("s1")).toBe(1);
    expect(runs.get("join")).toBe(1);
  });

  it("runDagStatefulOutcome surfaces the same parked outcome", async () => {
    const { dag, error } = parkingWave();
    const { job } = fileJobOf(dag);
    const outcome = await runDagStatefulOutcome(dag, null, makeCtx(), { jobLike: job, parkOn: isReauthorization });
    expect(outcome).toEqual({ ok: true, value: { kind: "parked", nodeId: N("s0"), error } });
  });

  it("a park over a caller-supplied in-memory job is a pause too: run-start with no run-end", async () => {
    const { dag, error } = parkingWave({ siblings: ["s0", "s1"], parking: "s1" });
    const observer = new RecordingObserver();
    const outcome = await runDagStatefulOutcome(dag, null, observedCtx(observer), { jobLike: inMemoryJobOf(dag), parkOn: isReauthorization });
    expect(outcome).toEqual({ ok: true, value: { kind: "parked", nodeId: N("s1"), error } });
    expect(runTelemetryOf(observer)).toEqual({ starts: 1, ends: [] });
  });
});

describe("park seam — parkOn refuses, or the failure is retriable", () => {
  it("parkOn false: node-failed — a non-retriable error fails the run", async () => {
    const { dag, runs, error } = parkingWave();
    const { job, events } = fileJobOf(dag);
    const result = await runDagStatefulOutcome(dag, null, makeCtx(), {
      jobLike: job,
      parkOn: (e: FrameworkError): e is Reauthorization => isReauthorization(e) && e.scope !== "x",
    });
    expect(result).toEqual({ ok: false, error });
    expect(events().some(isNodeParked)).toBe(false);
    expect(runs.get("s0")).toBe(1);
  });

  it("parkOn is never consulted for a retriable failure: the wave retries instead", async () => {
    const consulted: FrameworkError[] = [];
    const parkAnything = (e: FrameworkError): e is FrameworkError => {
      consulted.push(e);
      return true;
    };
    const { dag, runs } = waveDag(["s0"], { s0: failFirst(1, transient("s0")) }, { defaultRetryLimit: 1 });
    const { job } = fileJobOf(dag);
    const result = await runDagStatefulOutcome(dag, null, makeCtx(), { jobLike: job, parkOn: parkAnything });
    expect(result).toEqual({ ok: true, value: { kind: "completed", output: "joined" } });
    expect(consulted).toEqual([]);
    expect(runs.get("s0")).toBe(2);
  });

  it("a parkable failure beside a retriable one is co-failed into the retry, never parked", async () => {
    const error = reauthorization("x");
    const { dag, runs } = waveDag(
      ["s0", "s1"],
      { s0: failFirst(1, error), s1: failFirst(1, transient("s1")) },
      { defaultRetryLimit: 1 },
    );
    const { job, events } = fileJobOf(dag);
    const outcome = await runResumableDagJob(dag, null, makeCtx(), parkOpts(job));
    expect(outcome).toEqual({ kind: "completed", output: "joined" });
    expect(events().find(isNodeFailed)).toMatchObject({ nodeId: N("s1"), coFailedNodeIds: [N("s0")] });
    expect(events().some(isNodeParked)).toBe(false);
    expect(runs.get("s0")).toBe(2);
  });
});

describe("park seam — a mixed wave never parks", () => {
  for (const order of [["park", "hard"], ["hard", "park"]] as const) {
    it(`one parkable and one hard non-retriable failure (${order.join(" then ")}): node-failed with the hard error`, async () => {
      const parkError = reauthorization("x");
      const hard = hardFailure("hard");
      const { dag, runs } = waveDag(order, { park: failFirst(1, parkError), hard: failFirst(1, hard) });
      const { job, events } = fileJobOf(dag);
      const traces: TraceEvent<DagPhase, DagEvent>[] = [];

      const result = await runDagStatefulOutcome(dag, null, makeCtx(), {
        jobLike: job,
        parkOn: isReauthorization,
        onTrace: (t) => void traces.push(t),
      });

      expect(result).toEqual({ ok: false, error: hard });
      expect(traces.some((t) => t.nextState.kind === "parked")).toBe(false);
      expect(events().some(isNodeParked)).toBe(false);
      const failed = traces.find((t) => t.event?.type === "node-failed")?.event;
      expect(failed).toMatchObject({ nodeId: N("hard"), error: hard, coFailedNodeIds: [N("park")] });
      // The run is terminal: nothing resumes, so the hard-failed node ran once.
      expect(runs.get("hard")).toBe(1);
      expect(runs.get("join")).toBeUndefined();
    });
  }
});

describe("park seam — synchronous entries map a parked run to err(error)", () => {
  it("runDag with parkOn returns err with the parked error", async () => {
    const { dag, error } = parkingWave();
    const result = await runDag(dag, null, makeCtx(), { suppressRoutingWarnings: true, parkOn: isReauthorization });
    expect(result).toEqual({ ok: false, error });
  });

  it("the back-compat runDagStateful maps parked to err with the parked error", async () => {
    const { dag, error } = parkingWave();
    const result = await runDagStateful(dag, null, makeCtx(), { parkOn: isReauthorization });
    expect(result).toEqual({ ok: false, error });
  });

  it("sync runDag closes the run's telemetry like a failed run: one run-start, one run-end with error status", async () => {
    const { dag, error } = parkingWave();
    const observer = new RecordingObserver();
    const result = await runDag(dag, null, observedCtx(observer), { suppressRoutingWarnings: true, parkOn: isReauthorization });
    expect(result).toEqual({ ok: false, error });
    expect(runTelemetryOf(observer)).toEqual({ starts: 1, ends: ["error"] });
  });

  it("the back-compat runDagStateful closes the run's telemetry too, also over a durable job", async () => {
    const { dag, error } = parkingWave();
    const { job } = fileJobOf(dag);
    const observer = new RecordingObserver();
    const result = await runDagStateful(dag, null, observedCtx(observer), { jobLike: job, parkOn: isReauthorization });
    expect(result).toEqual({ ok: false, error });
    expect(runTelemetryOf(observer)).toEqual({ starts: 1, ends: ["error"] });
  });

  it("a resumable park is a pause, not an end: run-start with no run-end until the resume ends", async () => {
    const { dag } = parkingWave();
    const { job } = fileJobOf(dag);
    const parkedObserver = new RecordingObserver();
    expect((await runResumableDagJob(dag, null, observedCtx(parkedObserver), parkOpts(job))).kind).toBe("parked");
    expect(runTelemetryOf(parkedObserver)).toEqual({ starts: 1, ends: [] });

    const resumedObserver = new RecordingObserver();
    expect((await runResumableDagJob(dag, null, observedCtx(resumedObserver), parkOpts(job))).kind).toBe("completed");
    expect(runTelemetryOf(resumedObserver)).toEqual({ starts: 1, ends: ["ok"] });
  });

  it("runDagAsWorkerJob with parkOn rejects with the parked error as the cause, so the queue retries or dead-letters", async () => {
    const { dag, error } = parkingWave();
    await expect(
      runDagAsWorkerJob(dag, null, makeCtx(), { suppressRoutingWarnings: true, parkOn: isReauthorization }),
    ).rejects.toMatchObject({ cause: error });
  });

  it("a guard that stops holding by the end of the slice is an invariant failure, never a parked outcome", async () => {
    const { dag } = parkingWave();
    let calls = 0;
    const flaky = (e: FrameworkError): e is Reauthorization => {
      calls += 1;
      return calls === 1 && isReauthorization(e);
    };
    const result = await runDagStatefulOutcome(dag, null, makeCtx(), { jobLike: inMemoryJobOf(dag), parkOn: flaky });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatchObject({ kind: "node-crash", nodeId: N("s0") });
    }
  });
});

describe("park seam — runResumableDagJob without a durable jobLike", () => {
  it("fails the job with the parked error instead of acking a pause nothing can resume", async () => {
    const { dag, runs, error } = parkingWave();
    const observer = new RecordingObserver();
    await expect(
      runResumableDagJob(dag, null, observedCtx(observer), { suppressRoutingWarnings: true, parkOn: isReauthorization }),
    ).rejects.toMatchObject({ cause: error });
    expect(runs.get("join")).toBeUndefined();
    // A failed run, so its telemetry is closed as one.
    expect(runTelemetryOf(observer)).toEqual({ starts: 1, ends: ["error"] });
  });

  it("still completes normally when nothing parks", async () => {
    const { dag } = waveDag(["s0"], {});
    expect(
      await runResumableDagJob(dag, null, makeCtx(), { suppressRoutingWarnings: true, parkOn: isReauthorization }),
    ).toEqual({ kind: "completed", output: "joined" });
  });
});

describe("park seam — a parkOn that throws", () => {
  it("resolves err with a non-retriable node-crash at the failed node, naming the guard defect and the failure", async () => {
    const { dag, runs } = parkingWave({ siblings: ["s0", "s1"] });
    const { job, events } = fileJobOf(dag);
    const throwingGuard = (_e: FrameworkError): _e is Reauthorization => {
      throw new Error("guard defect");
    };

    const result = await runDagStatefulOutcome(dag, null, makeCtx(), { jobLike: job, parkOn: throwingGuard });

    expect(result).toMatchObject({
      ok: false,
      error: { kind: "node-crash", nodeId: N("s0"), retriability: "non-retriable" },
    });
    const message = !result.ok && result.error.kind === "node-crash" ? result.error.message : "";
    expect(message).toContain("parkOn threw");
    expect(message).toContain("guard defect");
    expect(message).toContain("authority-unavailable");
    expect(events().some(isNodeParked)).toBe(false);
    expect(runs.get("join")).toBeUndefined();
  });

  it("a throw on a later failure of an otherwise parkable wave fails the wave at that node, never parks it", async () => {
    const { dag } = waveDag(["s0", "s1"], {
      s0: failFirst(1, reauthorization("first")),
      s1: failFirst(1, reauthorization("second")),
    });
    const { job, events } = fileJobOf(dag);
    const throwsOnSecond = (e: FrameworkError): e is Reauthorization => {
      if (isReauthorization(e) && e.scope === "second") throw new Error("guard defect");
      return isReauthorization(e);
    };

    const result = await runDagStatefulOutcome(dag, null, makeCtx(), { jobLike: job, parkOn: throwsOnSecond });

    expect(result).toMatchObject({ ok: false, error: { kind: "node-crash", nodeId: N("s1") } });
    expect(events().some(isNodeParked)).toBe(false);
  });

  it("a guard that throws on the parked terminal's re-check fails the run the same way: a non-retriable node-crash at the parked node", async () => {
    const { dag } = parkingWave();
    let calls = 0;
    const throwsOnRecheck = (e: FrameworkError): e is Reauthorization => {
      calls += 1;
      if (calls > 1) throw new Error("guard defect on re-check");
      return isReauthorization(e);
    };
    const observer = new RecordingObserver();

    const result = await runDagStatefulOutcome(dag, null, observedCtx(observer), { jobLike: inMemoryJobOf(dag), parkOn: throwsOnRecheck });

    expect(calls).toBe(2);
    expect(result).toMatchObject({
      ok: false,
      error: { kind: "node-crash", nodeId: N("s0"), retriability: "non-retriable" },
    });
    const message = !result.ok && result.error.kind === "node-crash" ? result.error.message : "";
    expect(message).toContain("parkOn threw");
    expect(message).toContain("guard defect on re-check");
    expect(message).toContain("authority-unavailable");
    expect(runTelemetryOf(observer)).toEqual({ starts: 1, ends: ["error"] });
  });
});

describe("park seam — the executor", () => {
  const executorFor = (dag: DagDef, parkOn?: ParkOn<FrameworkError>) => {
    const randomReads: number[] = [];
    const random = (): number => {
      randomReads.push(0.5);
      return 0.5;
    };
    const executor = buildDagExecutor(dag, brandAsValidatedNodeContext(makeCtx()), unmappedRootScope, {
      random,
      ...(parkOn !== undefined ? { parkOn } : {}),
    });
    const compiled = compileDagToMachine(dag, null);
    if (!compiled.ok) throw new Error("compile failed in test setup");
    return { executor, ctx: compiled.value.initialContext, randomReads };
  };

  it("runs a resumed parked wave without the retry delay: no jittered sleep, so the RNG is never read", async () => {
    const error = reauthorization("x");
    const { dag, runs } = waveDag(["s0"], {});
    const { executor, ctx, randomReads } = executorFor(dag, isReauthorization);

    const event = await executor({ kind: "parked", wave: 0, nodeId: N("s0"), error: nonRetriable(error) }, ctx);

    expect(event).toMatchObject({ type: "wave-done", wave: 0 });
    expect(runs.get("s0")).toBe(1);
    expect(randomReads).toEqual([]);
  });

  it("control: a retrying wave reads the RNG for its jittered delay", async () => {
    const { dag } = waveDag(["s0"], {});
    const { executor, ctx, randomReads } = executorFor(dag);

    await executor({ kind: "retrying", wave: 0, nodeId: N("s0"), attempt: 1, nextDelayMs: 0 }, ctx);

    expect(randomReads).toEqual([0.5]);
  });

  it("the parkOn hook reaches the wave's park decision: node-parked with it, node-failed without it", async () => {
    const error = reauthorization("x");
    const { dag } = waveDag(["s0", "s1"], { s0: () => err(error) });

    const guarded = executorFor(dag, isReauthorization);
    expect(await guarded.executor({ kind: "running", wave: 0 }, guarded.ctx)).toMatchObject({
      type: "node-parked",
      nodeId: N("s0"),
      error,
      partialOutputs: new Map([[N("s1"), "s1-out"]]),
    });

    const unguarded = executorFor(dag);
    expect(await unguarded.executor({ kind: "running", wave: 0 }, unguarded.ctx)).toMatchObject({
      type: "node-failed",
      nodeId: N("s0"),
      error,
    });
  });
});

describe("park seam — property: parked then resumed ends succeeded, completed siblings run once", () => {
  it("for any wave and any non-empty set of parkable failures", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 5 }).chain((width) =>
          fc.tuple(
            fc.constant(width),
            fc.subarray([...Array(width).keys()], { minLength: 1 }),
            fc.integer({ min: 0, max: 2 }),
          ),
        ),
        async ([width, failing, retryLimit]) => {
          const siblings = [...Array(width).keys()].map((i) => `s${i}`);
          const failingIds = failing.map((i) => `s${i}`);
          const scripts = Object.fromEntries(failingIds.map((id) => [id, failFirst(1, reauthorization(id))]));
          const { dag, runs } = waveDag(siblings, scripts, { defaultRetryLimit: retryLimit });
          const { job } = fileJobOf(dag);

          const parked = await runResumableDagJob(dag, null, makeCtx(), parkOpts(job));
          expect(parked).toEqual({ kind: "parked", nodeId: N(failingIds[0]!), error: reauthorization(failingIds[0]!) });
          expect(job.data.context.retries.size).toBe(0);

          const resumed = await runResumableDagJob(dag, null, makeCtx(), parkOpts(job));
          expect(resumed).toEqual({ kind: "completed", output: "joined" });
          for (const id of siblings) {
            expect(runs.get(id)).toBe(failingIds.includes(id) ? 2 : 1);
          }
          expect(runs.get("join")).toBe(1);
        },
      ),
      { numRuns: 60 },
    );
  });
});

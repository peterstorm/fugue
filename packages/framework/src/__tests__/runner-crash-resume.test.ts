import { describe, it, expect } from "bun:test";
import fc from "fast-check";
import { runStateMachine } from "../state-machine/runner.js";
import type { JobLike, KernelCheckpoint, Machine } from "../state-machine/types.js";
import { GENESIS_TRANSITIONS } from "../state-machine/transition-ordinal.js";
import { createInMemoryJob } from "../queue/in-memory-job.js";

/**
 * Simulates a worker crash *between* a successful `appendEvent` and the
 * subsequent `updateData`. The next worker attempt re-derives the same
 * transition; with a deterministic `dedupKey`, the adapter must collapse
 * the duplicate so the event log shows exactly one entry per transition.
 */
describe("runStateMachine — appendEvent dedup across simulated crash", () => {
  type S = { kind: "pending" } | { kind: "succeeded" };
  type E = { type: "DONE" } | { type: "ERROR"; retriable: boolean; message: string };
  type C = { value: number };

  const machine: Machine<S, E, C> = {
    transition(state, event, context) {
      if (state.kind === "pending" && event.type === "DONE") {
        return { state: { kind: "succeeded" }, context: { value: context.value + 1 } };
      }
      return { state, context };
    },
    isTerminal: (s) => s.kind === "succeeded",
    isFailed: () => false,
    stateProgress: (s) => (s.kind === "pending" ? 0 : 100),
    stateKey: (s) => JSON.stringify(s),
  };

  /**
   * In-memory crash-simulating job. Tracks last `dedupKey` for the most
   * recent appended event and exposes a simulateCrashAfterAppend toggle so
   * the test can interrupt between `appendEvent` and `updateData`.
   */
  type CrashingJob = JobLike<S, unknown, C> & {
    events: Array<{ event: unknown; dedupKey?: string | undefined }>;
    snapshot: KernelCheckpoint<S, C>;
    simulateCrashAfterAppend: boolean;
  };

  function createCrashingJob(initial: { state: S; context: C }): CrashingJob {
    let lastDedupKey: string | undefined;
    const events: Array<{ event: unknown; dedupKey?: string | undefined }> = [];
    let snapshot: KernelCheckpoint<S, C> = { ...initial, transitions: GENESIS_TRANSITIONS };
    const handle: CrashingJob = {
      events,
      get snapshot() {
        return snapshot;
      },
      simulateCrashAfterAppend: false,
      get data() {
        return { ...snapshot };
      },
      async updateData(d: KernelCheckpoint<S, C>): Promise<void> {
        snapshot = { ...d };
      },
      async updateProgress(): Promise<void> {},
      async appendEvent(event: unknown, dedupKey?: string): Promise<void> {
        if (dedupKey !== undefined && dedupKey === lastDedupKey) return;
        events.push({ event, dedupKey });
        if (dedupKey !== undefined) lastDedupKey = dedupKey;
        if (handle.simulateCrashAfterAppend) {
          handle.simulateCrashAfterAppend = false;
          throw new Error("simulated crash between appendEvent and updateData");
        }
      },
    };
    return handle;
  }

  it("re-derived transition produces exactly one event in the log", async () => {
    const job = createCrashingJob({ state: { kind: "pending" }, context: { value: 0 } });

    // First worker invocation: append succeeds, then crash interrupts updateData.
    job.simulateCrashAfterAppend = true;
    await expect(
      runStateMachine<S, E, C>(
        job,
        machine,
        async () => ({ type: "DONE" }),
        { errorEventOf: (c) => ({ type: "ERROR", retriable: c.retriable, message: c.message }) },
      ),
    ).rejects.toThrow(/simulated crash/);

    // Snapshot is still pending — updateData never ran, so the transition
    // ordinal is still genesis.
    expect(job.snapshot.state.kind).toBe("pending");
    expect(job.snapshot.transitions).toBe(GENESIS_TRANSITIONS);
    expect(job.events).toHaveLength(1);

    // Second invocation re-derives the same transition. The dedupKey matches
    // the one we appended pre-crash, so the adapter no-ops the second append
    // and the log stays at exactly one entry.
    const result = await runStateMachine<S, E, C>(
      job,
      machine,
      async () => ({ type: "DONE" }),
      { errorEventOf: (c) => ({ type: "ERROR", retriable: c.retriable, message: c.message }) },
    );

    expect(result.state.kind).toBe("succeeded");
    expect(job.events).toHaveLength(1);
    expect<number>(job.snapshot.transitions).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Transition-ordinal dedup keys across resumed slices (model-based)
// ---------------------------------------------------------------------------
//
// A scripted machine whose states REPEAT: `stay` self-loops, `flip` toggles
// between two phases, `pause` halts (and re-pausing a paused run leaves the
// state unchanged, like a HITL re-suspend or a re-park), `finish` ends the
// run. Each run call is one slice; a paused run resumes in the next slice
// over the SAME job. The context counts transitions, so the executor is a
// pure function of the checkpoint — exactly the determinism crash replay
// relies on.

type Phase = 0 | 1;
type ScriptS =
  | { readonly kind: "active"; readonly phase: Phase }
  | { readonly kind: "paused"; readonly phase: Phase }
  | { readonly kind: "done" };
type Step = "stay" | "flip" | "pause" | "finish";
type ScriptE = { readonly type: Step } | { readonly type: "error"; readonly message: string };
type ScriptC = { readonly n: number };

const flip = (p: Phase): Phase => (p === 0 ? 1 : 0);

const scriptMachine: Machine<ScriptS, ScriptE, ScriptC> = {
  transition(state, event, context) {
    const next = { n: context.n + 1 };
    if (state.kind === "done" || event.type === "error") return { state, context: next };
    const phase = state.phase;
    switch (event.type) {
      case "stay":
        return { state: { kind: "active", phase }, context: next };
      case "flip":
        return { state: { kind: "active", phase: flip(phase) }, context: next };
      case "pause":
        return { state: { kind: "paused", phase }, context: next };
      case "finish":
        return { state: { kind: "done" }, context: next };
    }
  },
  isTerminal: (s) => s.kind === "done",
  isFailed: () => false,
  isHalted: (s) => s.kind === "paused",
  stateProgress: (s) => (s.kind === "done" ? 100 : 0),
  stateKey: (s) => (s.kind === "done" ? "done" : `${s.kind}:${s.phase}`),
};

const GENESIS: { state: ScriptS; context: ScriptC } = { state: { kind: "active", phase: 0 }, context: { n: 0 } };

/** The executor reads the script at the run's own transition count; past its end the run finishes. */
const scriptExecutor =
  (script: readonly Step[]) =>
  async (_state: ScriptS, context: ScriptC): Promise<ScriptE> => ({ type: script[context.n] ?? "finish" });

const scriptOpts = { errorEventOf: (c: { message: string }): ScriptE => ({ type: "error", message: c.message }) };

/**
 * A real in-memory job (the strictest adapter: it drops ANY key it has
 * already seen) that also records every key the kernel hands it and every
 * checkpoint it commits, and can crash once after a given append.
 */
const recordingJob = (seed: KernelCheckpoint<ScriptS, ScriptC>, crashAfterAppend?: number) => {
  const inner = createInMemoryJob<ScriptS, ScriptC>({ resumed: seed });
  const keys: string[] = [];
  const checkpoints: KernelCheckpoint<ScriptS, ScriptC>[] = [seed];
  let appends = 0;
  let crashPending = crashAfterAppend !== undefined;
  const job: JobLike<ScriptS, unknown, ScriptC> = {
    get data() {
      return inner.data;
    },
    async updateData(d) {
      await inner.updateData(d);
      checkpoints.push(d);
    },
    updateProgress: (pct) => inner.updateProgress(pct),
    async appendEvent(event, dedupKey) {
      if (dedupKey !== undefined) keys.push(dedupKey);
      await inner.appendEvent(event, dedupKey);
      appends += 1;
      if (crashPending && appends === crashAfterAppend) {
        crashPending = false;
        throw new Error("simulated crash between appendEvent and updateData");
      }
    },
  };
  return { job, inner, keys, checkpoints };
};

/** Run slice after slice over the same job until the run is done (a crash just ends a slice). */
const runToCompletion = async (job: JobLike<ScriptS, unknown, ScriptC>, script: readonly Step[]): Promise<number> => {
  let slices = 0;
  for (let guard = 0; guard < 500; guard++) {
    slices += 1;
    try {
      const result = await runStateMachine(job, scriptMachine, scriptExecutor(script), scriptOpts);
      if (result.state.kind === "done") return slices;
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("simulated crash")) throw error;
    }
  }
  throw new Error("run did not finish within 500 slices");
};

const stepArb = fc.constantFrom<Step>("stay", "flip", "pause", "pause", "stay");
const scriptArb = fc.array(stepArb, { minLength: 0, maxLength: 40 });

describe("runStateMachine — transition-ordinal dedup keys across resumed slices", () => {
  it("a paused run resumed over three slices that re-pause at an unchanged state keeps every event", async () => {
    // pause, re-pause, re-pause: the paused state never changes, the slices
    // walk the very same (state, event) transition — only the ordinal differs.
    const { job, inner, keys } = recordingJob({ ...GENESIS, transitions: GENESIS_TRANSITIONS });
    const slices = await runToCompletion(job, ["pause", "pause", "pause", "stay"]);

    expect(slices).toBe(4);
    expect(inner.events.map((r) => (r.event as ScriptE).type)).toEqual(["pause", "pause", "pause", "stay", "finish"]);
    expect(new Set(keys).size).toBe(keys.length);
    expect<number>(inner.data.transitions).toBe(5);
  });

  it("property: dedup keys are pairwise distinct across any number of resumed slices, and every transition is logged", async () => {
    await fc.assert(
      fc.asyncProperty(scriptArb, async (script) => {
        const { job, inner, keys, checkpoints } = recordingJob({ ...GENESIS, transitions: GENESIS_TRANSITIONS });
        await runToCompletion(job, script);

        const committed = checkpoints.length - 1;
        expect(new Set(keys).size).toBe(keys.length);
        expect(keys).toHaveLength(committed);
        // The strictest adapter dropped nothing: one log entry per committed transition.
        expect(inner.events).toHaveLength(committed);
        // The ordinal is the committed-transition count at every checkpoint.
        expect<number[]>(checkpoints.map((c) => c.transitions)).toEqual(checkpoints.map((_, i) => i));
        expect(inner.data.context.n).toBe(committed);
      }),
      { numRuns: 300 },
    );
  });

  it("property: replay from any checkpoint re-derives exactly the keys already committed after it", async () => {
    await fc.assert(
      fc.asyncProperty(scriptArb, fc.nat(), async (script, pick) => {
        const original = recordingJob({ ...GENESIS, transitions: GENESIS_TRANSITIONS });
        await runToCompletion(original.job, script);

        const from = pick % original.checkpoints.length;
        const checkpoint = original.checkpoints[from];
        if (checkpoint === undefined) throw new Error("unreachable: index in range");
        const replay = recordingJob(checkpoint);
        await runToCompletion(replay.job, script);

        expect(replay.keys).toEqual(original.keys.slice(from));
      }),
      { numRuns: 300 },
    );
  });

  it("property: a crash between appendEvent and updateData at any transition re-derives the same key and logs it once", async () => {
    await fc.assert(
      fc.asyncProperty(scriptArb, fc.nat(), async (script, pick) => {
        const clean = recordingJob({ ...GENESIS, transitions: GENESIS_TRANSITIONS });
        await runToCompletion(clean.job, script);
        const crashAt = (pick % clean.keys.length) + 1;

        const crashed = recordingJob({ ...GENESIS, transitions: GENESIS_TRANSITIONS }, crashAt);
        await runToCompletion(crashed.job, script);

        // The crashed transition's key is handed over twice (append, then the
        // re-derivation) and is the SAME key; the adapter logs it once.
        expect(crashed.keys[crashAt - 1]).toBe(crashed.keys[crashAt]);
        expect([...crashed.keys.slice(0, crashAt), ...crashed.keys.slice(crashAt + 1)]).toEqual(clean.keys);
        expect(crashed.inner.events.map((r) => r.event)).toEqual(clean.inner.events.map((r) => r.event));
        expect(crashed.inner.data).toEqual(clean.inner.data);
      }),
      { numRuns: 300 },
    );
  });
});

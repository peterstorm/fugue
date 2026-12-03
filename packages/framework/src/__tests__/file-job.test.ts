/**
 * Integration tests for `src/file/job.ts` — the durable `JobLike` adapter
 * (spec FR-001/FR-003/FR-004/FR-005/FR-006/FR-007; US1) driven through the
 * REAL kernel (`runStateMachine`) over REAL file journals:
 *
 * - kernel-driven crash-window dedup (SC-003/FR-004): a run whose
 *   `updateData` throws right after a successful `appendEvent` (the
 *   append-before-checkpoint window, FR-005) leaves one durable event and
 *   no checkpoint; a fresh `createFileJob` over the same directory
 *   re-derives the same dedupKey and lands exactly one record — the event
 *   log is authoritative, the checkpoint is recovered by the re-run.
 * - state survives in a fresh job instance over the same directory (FR-003,
 *   US1): the journal + atomic checkpoint reproduce the terminal state
 *   through the pure `replayEvents` fold, and the fresh instance continues
 *   the log at the next sequence.
 * - the full kernel surface round-trips: checkpoint projection content,
 *   per-transition progress, `RecordedEvent` envelopes with the injected
 *   clock.
 * - typed failure surface (ADR-0080): fs failures throw `FrameworkError`
 *   (`cache-error`, operation + directory in the message) instead of raw
 *   `Error`s — the shell-boundary conversion stays identity-safe — and a
 *   failed `updateData` never advances the in-memory snapshot.
 */

import { describe, it, expect, afterEach } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runStateMachine } from "../state-machine/runner.js";
import { replayEvents } from "../state-machine/replay.js";
import type { JobLike, KernelCheckpoint, Machine, KernelRunOpts } from "../state-machine/types.js";
import {
  GENESIS_TRANSITIONS,
  transitionDedupPreimage,
  type TransitionOrdinal,
} from "../state-machine/transition-ordinal.js";
import { T } from "./_transition-helpers.js";
import {
  createFileJob,
  createFileJournal,
  readFileEvents,
  readFileEventRecords,
  readFileJobSnapshot,
  serializeFileCheckpoint,
  type CreateFileJobArgs,
} from "../file.js"; // the @fuguejs/framework/file barrel under test
import { CHECKPOINT_FILE, EVENTS_DIR, PROGRESS_FILE } from "../file/layout.js";
import { rawCheckpointJson } from "../file/journal.js";
import { __testDeepFreeze } from "../file/job.js";
import { retriabilityOf } from "../types/errors.js";
import type { FrameworkError } from "../types/errors.js";
import { asCacheError } from "./_cache-error-helpers.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Fresh temp directory, removed after the test. */
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "file-job-"));
  cleanup.push(dir);
  return dir;
};

// ---------------------------------------------------------------------------
// Minimal two-transition machine — pending(0) →STEP→ pending(1) →DONE→ succeeded
// ---------------------------------------------------------------------------

type S = { kind: "pending"; count: number } | { kind: "succeeded"; count: number };
type E = { type: "STEP" } | { type: "DONE" };
type C = { value: number };

const machine: Machine<S, E, C> = {
  transition(state, event, context) {
    if (state.kind === "pending" && event.type === "STEP") {
      return { state: { kind: "pending", count: 1 }, context: { value: context.value + 1 } };
    }
    if (state.kind === "pending" && event.type === "DONE") {
      return { state: { kind: "succeeded", count: state.count }, context };
    }
    return { state, context };
  },
  isTerminal: (s) => s.kind === "succeeded",
  isFailed: () => false,
  stateProgress: (s) => (s.kind === "succeeded" ? 100 : 50),
  stateKey: (s) => JSON.stringify(s),
};

const genesis = (): { state: S; context: C } => ({ state: { kind: "pending", count: 0 }, context: { value: 0 } });

/** The genesis seed as the job's `data` exposes it: at the genesis transition ordinal. */
const genesisCheckpoint = (): KernelCheckpoint<S, C> => ({ ...genesis(), transitions: GENESIS_TRANSITIONS });

/**
 * Deterministic, FR-015-safe dedup keyer — mirrors what the DAG layer injects
 * (`sha256DedupKey`): the same transition re-derives the same key across
 * worker invocations, which is exactly what makes the crash window safe
 * (FR-004). The runner's fallback (the raw preimage) is intentionally NOT used
 * here (kernel fallback, documented in ADR-0076): the default-keyer ×
 * file-adapter path is pinned separately in the "kernel without
 * computeDedupKey" describe below, while real shells inject a digest keyer.
 */
const sha256DedupKey = (ordinal: TransitionOrdinal, prevStateKey: string, event: E): string =>
  `k:${createHash("sha256").update(transitionDedupPreimage(ordinal, prevStateKey, event)).digest("hex")}`;

const runOpts = (): KernelRunOpts<S, E, C> => ({
  errorEventOf: () => ({ type: "DONE" }),
  computeDedupKey: sha256DedupKey,
});

// ---------------------------------------------------------------------------
// Kernel-driven crash-window dedup (SC-003, FR-004/FR-005)
// ---------------------------------------------------------------------------

describe("createFileJob — kernel-driven crash-window dedup via runStateMachine", () => {
  it("crash between appendEvent and updateData leaves the event durable and no checkpoint; the fresh re-run lands exactly one record", async () => {
    const dir = tempDir();

    // Worker attempt 1: the journal's appendEvent commits, then the process
    // "crashes" before the projection — updateData throws (the kernel
    // surfaces the failure; the transition is NOT advanced).
    const jobA = createFileJob<S, C>({ directory: dir, initial: genesis() });
    const crashed = { fired: false };
    const crashingJob: JobLike<S, E, C> = {
      get data() {
        return jobA.data;
      },
      async updateData(d) {
        if (!crashed.fired) {
          crashed.fired = true;
          throw new Error("simulated crash between appendEvent and updateData");
        }
        await jobA.updateData(d);
      },
      async updateProgress(pct) {
        await jobA.updateProgress(pct);
      },
      async appendEvent(event, dedupKey) {
        await jobA.appendEvent(event, dedupKey);
      },
    };
    const executor = (state: S): Promise<E> =>
      Promise.resolve(state.kind === "pending" && state.count === 0 ? { type: "STEP" } : { type: "DONE" });

    await expect(runStateMachine(crashingJob, machine, executor, runOpts())).rejects.toThrow(
      /simulated crash/,
    );

    // FR-005 order was preserved: the append committed BEFORE the crash; the
    // checkpoint never advanced past genesis (none exists at all).
    const afterCrash = readFileEvents(dir);
    expect(afterCrash.ok).toBe(true);
    if (!afterCrash.ok) return;
    expect(afterCrash.value).toHaveLength(1);
    expect((afterCrash.value[0].event as E).type).toBe("STEP");
    expect(createFileJournal(dir).readCheckpoint()).toBeNull();

    // Worker attempt 2: a FRESH job instance over the same directory (new
    // process — no in-memory state) re-derives the same transition. The
    // re-derived dedupKey must land as a no-op: the durable listing already
    // names it (SC-003). The run then proceeds and completes; the log has
    // exactly TWO records, never three.
    const jobB = createFileJob<S, C>({ directory: dir, initial: genesis() });
    const result = await runStateMachine(jobB, machine, executor, runOpts());

    expect(result.state).toEqual({ kind: "succeeded", count: 1 });
    const events = readFileEvents(dir);
    expect(events.ok).toBe(true);
    if (!events.ok) return;
    expect(events.value.map((e) => (e.event as E).type)).toEqual(["STEP", "DONE"]);
    expect(events.value.map((e) => e.recordedAtMs).every((t) => Number.isFinite(t))).toBe(true);

    // The re-run re-derived the same transition and the durable log
    // contributed a dedup NO-OP (SC-003): the lagging checkpoint was closed
    // by the re-run's own post-transition projection — the transition's
    // post-state is self-committed when the run proceeds (FR-005), not by
    // log replay (no replayEvents fold runs on this path, and the executor
    // re-runs). Genuine log replay with NO executor is resumeFileJob's
    // mechanism (FR-011). The checkpoint now holds the terminal state, and
    // the progress file is the terminal 100 (FR-005/FR-007).
    const checkpoint = JSON.parse(readFileSync(join(dir, CHECKPOINT_FILE), "utf-8"));
    expect(checkpoint.schemaVersion).toBe(1);
    expect(checkpoint.data.state).toEqual({ kind: "succeeded", count: 1 });
    // Two committed transitions; the crashed one was re-derived at the same
    // ordinal (hence the same key), not counted twice.
    expect(checkpoint.data.transitions).toBe(2);
    expect(JSON.parse(readFileSync(join(dir, PROGRESS_FILE), "utf-8"))).toEqual({ percent: 100 });
  });

  it("a full run through one job instance leaves a journal that reproduces the identical final state by pure replay (US1)", async () => {
    const dir = tempDir();
    const job = createFileJob<S, C>({ directory: dir, initial: genesis(), now: () => 7 });
    const executor = (state: S): Promise<E> =>
      Promise.resolve(state.kind === "pending" && state.count === 0 ? { type: "STEP" } : { type: "DONE" });
    const result = await runStateMachine(job, machine, executor, runOpts());

    expect(result.state).toEqual({ kind: "succeeded", count: 1 });

    // Replay from the durable log alone — no executor, no in-memory state —
    // must land on the identical terminal state (FR-011/NFR-002).
    const records = readFileEventRecords(dir);
    expect(records.ok).toBe(true);
    if (!records.ok) return;
    const envelopes = readFileEvents(dir);
    expect(envelopes.ok).toBe(true);
    if (!envelopes.ok) return;
    expect(envelopes.value.every((e) => e.recordedAtMs === 7)).toBe(true); // injected clock
    const replayed = replayEvents(envelopes.value, machine, genesis());
    expect(replayed.state).toEqual(result.state);
    expect(replayed.context).toEqual(result.context);
  });
});

// ---------------------------------------------------------------------------
// State survives in a fresh job instance over the same directory (FR-003)
// ---------------------------------------------------------------------------

describe("createFileJob — durability across fresh instances", () => {
  it("a fresh job over the same directory continues the log at the next sequence and exposes its seed as data", async () => {
    const dir = tempDir();
    const jobA = createFileJob<S, C>({ directory: dir, initial: genesis() });
    const executor = (state: S): Promise<E> =>
      Promise.resolve(state.kind === "pending" && state.count === 0 ? { type: "STEP" } : { type: "DONE" });
    const result = await runStateMachine(jobA, machine, executor, runOpts());
    expect(result.state.kind).toBe("succeeded");

    // Fresh instance, same directory — a new process continuing the run.
    // `data` is the seed passed in (deliberately NOT auto-resumed — that is
    // resumeFileJob's job); the durable side is what survives.
    const jobB = createFileJob<S, C>({ directory: dir, initial: genesis() });
    expect(jobB.data).toEqual(genesisCheckpoint());

    // The journal round-trips through the fresh process: 2 contiguous
    // records reproducing A's terminal state...
    const records = readFileEventRecords(dir);
    expect(records.ok).toBe(true);
    if (!records.ok) return;
    expect(records.value.map((r) => Number(r.sequence))).toEqual([0, 1]);
    const envelopes = readFileEvents(dir);
    expect(envelopes.ok).toBe(true);
    if (!envelopes.ok) return;
    expect(replayEvents(envelopes.value, machine, genesis()).state).toEqual(result.state);

    // ...and the fresh instance appends at the next sequence (3), with the
    // durable checkpoint still readable through a SECOND fresh journal.
    await jobB.appendEvent({ type: "AFTER" }, "post:1");
    const after = readFileEventRecords(dir);
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.value.map((r) => Number(r.sequence))).toEqual([0, 1, 2]);
    expect(String(after.value[2].dedupKey)).toBe("post:1");
    expect(createFileJournal(dir).readCheckpoint()).toContain('"succeeded"');
  });
});

// ---------------------------------------------------------------------------
// Typed failure surface (ADR-0080)
// ---------------------------------------------------------------------------

describe("createFileJob — typed FrameworkError on fs failure (ADR-0080)", () => {
  it("appendEvent/updateData/updateProgress throw cache-error with operation + directory; updateData never advances the snapshot", async () => {
    // A FILE squatting on the run-directory path makes every fs op below it
    // fail deterministically (ENOTDIR on all platforms, incl. as root).
    const blocked = join(tempDir(), "blocked");
    writeFileSync(blocked, "not a directory");

    const job = createFileJob<S, C>({
      directory: blocked,
      initial: genesis(),
    });

    await expect(job.appendEvent({ type: "STEP" }, "k0")).rejects.toMatchObject({
      kind: "cache-error",
      operation: "appendEvent",
    });
    await expect(job.updateData({ state: { kind: "pending", count: 1 }, context: { value: 1 }, transitions: T(1) })).rejects.toMatchObject({
      kind: "cache-error",
      operation: "updateData",
    });
    await expect(job.updateProgress(50)).rejects.toMatchObject({
      kind: "cache-error",
      operation: "updateProgress",
    });

    // The message names the run directory (ADR-0080) and the typed value is the
    // FrameworkError itself — identity-safe for the shell's error mapping.
    await job.appendEvent({ type: "STEP" }, "k0").catch((error: unknown) => {
      expect(error).toMatchObject({ kind: "cache-error" });
      expect((error as { message: string }).message).toContain(blocked);
    });

    // A failed updateData must not advance the in-memory snapshot: the
    // transition is not committed and the retry re-derives it (FR-004).
    expect(job.data).toEqual(genesisCheckpoint());
  });

  it("readCheckpoint throws a typed cache-error on fs failure", () => {
    const dir = tempDir();
    // A DIRECTORY squatting on checkpoint.json makes the read fail with
    // EISDIR — deterministic on every platform this suite runs on.
    mkdirSync(join(dir, CHECKPOINT_FILE));
    const journal = createFileJournal(dir);
    try {
      journal.readCheckpoint();
      throw new Error("readCheckpoint should have thrown");
    } catch (error) {
      expect(error).toMatchObject({ kind: "cache-error", operation: "readCheckpoint" });
      expect((error as { message: string }).message).toContain(dir);
    }
  });
});

// ---------------------------------------------------------------------------
// FR-009 at the CHECKPOINT write boundary — updateData must never silently
// drop state/context into checkpoint.json (a bare toJson would: functions,
// BigInt and cycles vanish). The closed throwing shell reports
// cache-error(updateData) with checkpoint-path + FR-009 context, never a raw
// engine error and never a persisted mutation.
// ---------------------------------------------------------------------------

describe("createFileJob.updateData — checkpoint losslessness (FR-009)", () => {
  it("rejects function-valued state with typed cache-error(updateData), persisting nothing", async () => {
    const dir = tempDir();
    const job = createFileJob<S, C>({ directory: dir, initial: genesis() });
    const fnState = { kind: "pending", count: 0, fn: () => 1 };

    const error = await job
      .updateData({ state: fnState as unknown as S, context: { value: 1 }, transitions: T(1) })
      .then(() => null, (e: unknown) => e);
    const typed = asCacheError(error, "updateData");
    expect(typed.message).toContain("updateData");
    expect(typed.message).toContain("FR-009");
    expect(typed.message).toMatch(/function/);
    expect(typed.message).toContain(join(dir, CHECKPOINT_FILE));
    // No checkpoint was written, and the snapshot never advanced.
    expect(createFileJournal(dir).readCheckpoint()).toBeNull();
    expect(job.data).toEqual(genesisCheckpoint());
  });

  it("rejects BigInt context with typed cache-error(updateData) naming FR-009", async () => {
    const dir = tempDir();
    const job = createFileJob<S, C>({ directory: dir, initial: genesis() });

    const error = await job
      .updateData({ state: { kind: "pending", count: 1 }, context: { value: 10n } as unknown as C, transitions: T(1) })
      .then(() => null, (e: unknown) => e);
    const typed = asCacheError(error, "updateData");
    expect(typed.message).toContain("updateData");
    expect(typed.message).toContain("FR-009");
    expect(typed.message).toMatch(/BigInt/);
    expect(typed.message).toContain(join(dir, CHECKPOINT_FILE));
    expect(createFileJournal(dir).readCheckpoint()).toBeNull();
    expect(job.data).toEqual(genesisCheckpoint());
  });

  it("rejects cyclic state with typed cache-error(updateData) naming FR-009", async () => {
    const dir = tempDir();
    const job = createFileJob<S, C>({ directory: dir, initial: genesis() });
    const cyc: Record<string, unknown> = { kind: "pending", count: 1 };
    cyc.self = cyc;

    const error = await job
      .updateData({ state: cyc as unknown as S, context: { value: 1 }, transitions: T(1) })
      .then(() => null, (e: unknown) => e);
    const typed = asCacheError(error, "updateData");
    expect(typed.message).toContain("updateData");
    expect(typed.message).toContain("FR-009");
    expect(typed.message).toMatch(/circular/);
    expect(typed.message).toContain("serializeFileCheckpoint:");
    expect(typed.message).not.toContain("serializeFileEventRecord:");
    expect(typed.message).toContain(join(dir, CHECKPOINT_FILE));
    expect(createFileJournal(dir).readCheckpoint()).toBeNull();
    expect(job.data).toEqual(genesisCheckpoint());
  });

  it("rejects NaN state via the round-trip backstop (the pre-scan defers non-finite numbers by design)", async () => {
    const dir = tempDir();
    const job = createFileJob<S, C>({ directory: dir, initial: genesis() });

    const error = await job
      .updateData({ state: { kind: "pending", count: Number.NaN }, context: { value: 1 }, transitions: T(1) })
      .then(() => null, (e: unknown) => e);
    const typed = asCacheError(error, "updateData");
    expect(typed.message).toContain("updateData");
    expect(typed.message).toContain("FR-009");
    expect(typed.message).toMatch(/lossless/);
    // A bare toJson would have persisted `{"state":{"kind":"pending","count":null}}`
    // — the exact silent mutation the backstop exists to refuse.
    expect(createFileJournal(dir).readCheckpoint()).toBeNull();
    expect(job.data).toEqual(genesisCheckpoint());
  });

  it("non-lossless checkpoint rejections are classified permanent (deterministic — retriabilityOf fast-fails)", async () => {
    const dir = tempDir();
    const job = createFileJob<S, C>({ directory: dir, initial: genesis() });

    const error = await job
      .updateData({ state: { kind: "pending", count: 0, fn: () => 1 } as unknown as S, context: { value: 1 }, transitions: T(1) })
      .then(() => null, (e: unknown) => e);
    const typed = asCacheError(error, "updateData");
    // The checkpoint-side twin of the event codec's permanent class: the same
    // payload reproduces every rejection identically, so the retry machinery
    // must not re-execute the transition to budget exhaustion (ADR-0080).
    expect(typed.failureClass).toBe("permanent");
    expect(retriabilityOf(typed)).toBe("non-retriable");
  });

  it("a valid updateData still commits and advances after the losslessness gate", async () => {
    const dir = tempDir();
    const job = createFileJob<S, C>({ directory: dir, initial: genesis(), now: () => 7 });
    await job.updateData({ state: { kind: "pending", count: 1 }, context: { value: 1 }, transitions: T(1) });
    expect(job.data).toEqual({ state: { kind: "pending", count: 1 }, context: { value: 1 }, transitions: T(1) });
    expect(JSON.parse(createFileJournal(dir).readCheckpoint()!)).toEqual({
      schemaVersion: 1,
      data: { state: { kind: "pending", count: 1 }, context: { value: 1 }, transitions: 1 },
    });
  });
});

// ---------------------------------------------------------------------------
// Snapshot immutability — `data` returns a DEEP-FROZEN CLONE per read:
// caller mutation of a returned snapshot must never diverge the in-memory
// working copy (and therefore never reach the durable journal)
// ---------------------------------------------------------------------------

describe("createFileJob.data — deep-frozen clone snapshot contract", () => {
  it("stays JobLike-substitutable while exposing an explicit immutable snapshot view", async () => {
    const initial = {
      state: { nested: { count: 1 } },
      context: { labels: ["a"] },
    };
    const job = createFileJob({ directory: tempDir(), initial });
    const substitutable: JobLike<typeof initial.state, unknown, typeof initial.context> = job;
    const snapshot = readFileJobSnapshot(job);
    if (false) {
      // @ts-expect-error — nested state is recursively readonly.
      snapshot.state.nested.count = 2;
      // @ts-expect-error — nested arrays expose no mutating methods.
      snapshot.context.labels.push("b");
    }

    await job.updateData(job.data);
    expect(substitutable.data.state.nested.count).toBe(1);
    expect(snapshot.state.nested.count).toBe(1);
  });

  it("detaches the initial seed from caller-owned references before the factory returns", () => {
    const dir = tempDir();
    const initial = genesis();
    const job = createFileJob<S, C>({ directory: dir, initial });

    initial.state.count = 99;
    initial.context.value = 99;

    expect(job.data).toEqual(genesisCheckpoint());
    expect(createFileJournal(dir).readCheckpoint()).toBeNull();
  });

  it("detaches updateData input before its first await and keeps snapshot equal to committed bytes", async () => {
    const dir = tempDir();
    const job = createFileJob<S, C>({ directory: dir, initial: genesis() });
    const update = {
      state: { kind: "pending" as const, count: 1 },
      context: { value: 1 },
      transitions: T(1),
    };

    const pending = job.updateData(update);
    update.state.count = 99;
    update.context.value = 99;
    await pending;

    const committed: KernelCheckpoint<S, C> = {
      state: { kind: "pending", count: 1 },
      context: { value: 1 },
      transitions: T(1),
    };
    expect(job.data).toEqual(committed);
    expect(JSON.parse(createFileJournal(dir).readCheckpoint()!).data).toEqual(committed);
  });

  it("every read is an independent deep-frozen clone; mutation cannot diverge the snapshot or the journal", async () => {
    const dir = tempDir();
    const job = createFileJob<S, C>({ directory: dir, initial: genesis() });

    // Each read is a FRESH object — mutating one can never affect another
    // (the old getter returned a fresh wrapper around the SAME nested
    // references, so nested mutation silently diverged the snapshot).
    const first = job.data;
    const second = job.data;
    expect(first).not.toBe(second);
    expect(first).toEqual(second);

    // Deeply frozen: wrapper, state and context are all immutable.
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.state)).toBe(true);
    expect(Object.isFrozen(first.context)).toBe(true);

    // Mutation attempts on the frozen clone cannot reach the working snapshot.
    try {
      (first.state as { kind: string }).kind = "succeeded";
    } catch {
      /* frozen — throws in strict mode; assertion below is the real check */
    }
    expect(job.data).toEqual(genesisCheckpoint());

    // After a committed updateData, mutating the returned copy neither
    // changes subsequent reads nor the durable checkpoint.
    await job.updateData({ state: { kind: "pending", count: 1 }, context: { value: 1 }, transitions: T(1) });
    const copy = job.data;
    try {
      (copy.state as { count: number }).count = 99;
      (copy.context as { value: number }).value = 99;
    } catch {
      /* frozen */
    }
    expect(job.data).toEqual({ state: { kind: "pending", count: 1 }, context: { value: 1 }, transitions: T(1) });
    expect(JSON.parse(createFileJournal(dir).readCheckpoint()!)).toEqual({
      schemaVersion: 1,
      data: { state: { kind: "pending", count: 1 }, context: { value: 1 }, transitions: 1 },
    });
  });

  it("Map/Set/Date members reject mutation as well as remaining isolated per read", async () => {
    // Object.freeze is shallow over Map/Set/Date internal slots. The shared
    // deep-immutability transform wraps those built-ins in read-only proxies.
    type MapState = { tags: Map<string, number> };
    type RichContext = { ids: Set<string>; at: Date };
    const dir = tempDir();
    const seed: { state: MapState; context: RichContext } = {
      state: { tags: new Map<string, number>([["a", 1]]) },
      context: { ids: new Set<string>(["x"]), at: new Date(Date.UTC(2026, 0, 2, 3, 4, 5)) },
    };
    const job = createFileJob<MapState, RichContext>({ directory: dir, initial: seed });

    const substitutable: JobLike<MapState, unknown, RichContext> = job;
    const first = readFileJobSnapshot(job);
    const second = readFileJobSnapshot(job);
    expect(substitutable).toBe(job);
    // Fresh clones — distinct Map/Set/Date objects per read:
    expect(first.state.tags).not.toBe(second.state.tags);
    expect(first.context.ids).not.toBe(second.context.ids);

    // Every built-in mutator fails at the returned snapshot boundary.
    // @ts-expect-error — ReadonlyMap excludes mutators; execute anyway to pin the runtime proxy.
    expect(() => first.state.tags.set("a", 999)).toThrow(/deeply immutable snapshot/);
    // @ts-expect-error — ReadonlyMap excludes mutators; execute anyway to pin the runtime proxy.
    expect(() => first.state.tags.delete("a")).toThrow(/deeply immutable snapshot/);
    // @ts-expect-error — ReadonlySet excludes mutators; execute anyway to pin the runtime proxy.
    expect(() => first.context.ids.add("evil")).toThrow(/deeply immutable snapshot/);
    // @ts-expect-error — ReadonlyDate excludes set* mutators; execute anyway to pin the runtime proxy.
    expect(() => first.context.at.setUTCFullYear(1999)).toThrow(/deeply immutable snapshot/);

    // Subsequent reads are untouched:
    expect(job.data.state.tags.get("a")).toBe(1);
    expect(job.data.state.tags.has("evil")).toBe(false);
    expect(job.data.context.ids.has("evil")).toBe(false);
    expect(job.data.context.at.getTime()).toBe(seed.context.at.getTime());

    // And the durable checkpoint is untouched: committing the CURRENT (unmutated)
    // snapshot reproduces the seed commit bytes exactly.
    const expectedJson = serializeFileCheckpoint({
      state: seed.state,
      context: seed.context,
      transitions: GENESIS_TRANSITIONS,
    }).json;
    await job.updateData({ ...seed, transitions: GENESIS_TRANSITIONS });
    expect(createFileJournal(dir).readCheckpoint()).toBe(rawCheckpointJson(expectedJson));
  });

  it("rejects an unclonable initial snapshot at the typed factory boundary", () => {
    const dir = tempDir();
    let failure: unknown;
    try {
      createFileJob({
        directory: dir,
        initial: {
          state: { fn: () => 1 },
          context: {},
        },
      });
    } catch (error) {
      failure = error;
    }
    const typed = asCacheError(failure, "createFileJob");
    expect(typed.message).toContain("losslessly serializable");
    expect(typed.message).toContain("FR-009");
  });

  it("readFileEventRecords returns Map/Set/Date payloads with blocked internal-slot mutation", async () => {
    const dir = tempDir();
    const job = createFileJob<S, C>({ directory: dir, initial: genesis() });
    await job.appendEvent({
      tags: new Map<string, number>([["a", 1]]),
      ids: new Set<string>(["x"]),
      at: new Date("2026-01-02T03:04:05.000Z"),
    }, "immutable-event");

    const result = readFileEventRecords(dir);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const event = result.value[0]?.event as {
      tags: Map<string, number>;
      ids: Set<string>;
      at: Date;
    };
    expect(() => event.tags.set("evil", 2)).toThrow(/deeply immutable snapshot/);
    expect(() => event.ids.add("evil")).toThrow(/deeply immutable snapshot/);
    expect(() => event.at.setTime(0)).toThrow(/deeply immutable snapshot/);
    expect(event.tags.get("a")).toBe(1);
    expect(event.ids.has("x")).toBe(true);
    expect(event.at.toISOString()).toBe("2026-01-02T03:04:05.000Z");
  });

  it("deepFreeze freezes objects nested under symbol keys too (fully-immutable contract)", () => {
    // The FR-009 boundary rejects symbol-keyed state at both the factory
    // seed and updateData, so the public `data` getter can never reach a
    // symbol-keyed clone; the primitive is pinned directly so a future
    // snapshot source cannot silently weaken the contract.
    const nestedKey = Symbol("nested");
    const frozen = __testDeepFreeze({
      a: 1,
      [nestedKey]: { inner: { deep: true } },
    });
    expect(Object.isFrozen(frozen)).toBe(true);
    const underSymbol = frozen[nestedKey] as { inner: { deep: boolean } };
    expect(Object.isFrozen(underSymbol)).toBe(true);
    expect(Object.isFrozen(underSymbol.inner)).toBe(true);
    try {
      underSymbol.inner.deep = false;
    } catch {
      /* frozen — throws in strict mode; value check below is the real pin */
    }
    expect(underSymbol.inner.deep).toBe(true);
  });
});

describe("createFileJob — typed factory validation", () => {
  it("throws cache-error(createFileJob) for invalid options without raw leakage", () => {
    for (const args of [
      null,
      { directory: "", initial: genesis() },
      { directory: tempDir(), initial: genesis(), now: 7 },
      { directory: tempDir(), initial: null },
      { directory: tempDir(), initial: [] },
    ] as const) {
      let failure: unknown;
      try {
        createFileJob(args as unknown as CreateFileJobArgs<S, C>);
      } catch (error) {
        failure = error;
      }
      const typed = asCacheError(failure, "createFileJob");
      expect(typed.message).toContain("factory configuration");
    }
  });
});

// ---------------------------------------------------------------------------
// Default-keyer attribution (FR-015 gate) — the kernel WITHOUT an injected
// computeDedupKey uses the runner's fallback (the raw dedup-key preimage),
// which always emits "|"-bearing keys; the file adapter's FR-015 gate must reject them
// with a message ATTRIBUTING the cause, not a bare charset rejection
// ---------------------------------------------------------------------------

describe("createFileJob — kernel without computeDedupKey (default fallback keyer)", () => {
  it("fails the FR-015 gate with an attributable message; nothing durable is written", async () => {
    const dir = tempDir();
    const job = createFileJob<S, C>({ directory: dir, initial: genesis() });
    const executor = (state: S): Promise<E> =>
      Promise.resolve(state.kind === "pending" && state.count === 0 ? { type: "STEP" } : { type: "DONE" });

    // NO computeDedupKey: the runner's fallback emits the preimage
    // `<ordinal>|<stateKey length>:<stateKey>|<eventType>` — a "|"-bearing key
    // that FR-015 excludes ("|" is the keyless digest field separator, ADR-0076).
    const error = await runStateMachine(job, machine, executor, {
      errorEventOf: (): E => ({ type: "DONE" }),
    }).then(() => null, (e: unknown) => e);

    const typed = asCacheError(error, "appendEvent");
    const message = typed.message;
    expect(message).toContain("FR-015");
    // Attributable: names the caller-bug fix, not just the invalid key.
    expect(message).toMatch(/computeDedupKey/);
    expect(message).toContain("fallback");
    // The FR-015 rejection is DETERMINISTIC — every kernel-fallback key
    // contains "|", so no retry can clear the gate. The JobLike boundary must
    // carry the journal's permanent class through the attributable rewrap (a
    // plain-string reason would infer no class at all) so retriabilityOf
    // fast-fails instead of burning the node's retry budget (ADR-0080); the
    // checkpoint-side twin pins the same class at "non-lossless checkpoint
    // rejections are classified permanent".
    expect(typed.failureClass).toBe("permanent");
    expect(retriabilityOf(typed)).toBe("non-retriable");
    // Fail-fast: the append aborted before anything became durable.
    expect(createFileJournal(dir).readCheckpoint()).toBeNull();
    const events = readFileEvents(dir);
    expect(events.ok).toBe(true);
    if (!events.ok) return;
    expect(events.value).toEqual([]);
  });
});

// Round-9 A4 (pr-test-analyzer-3 / round-8 A13) — ride-through nesting pin.
// `job.ts`'s appendEvent catch lets an already-typed journal rejection RIDE
// THROUGH unchanged (`if (isFrameworkError(error)) throw error;`); the round-8
// plan concedes "no test pins the double-nested text". The `|`-hint branch
// above pins ITS OWN rewrap, so this pin exercises the PLAIN ride-through
// branch: a non-`|` FR-015-invalid key is rejected by the JOURNAL's boundary
// (typed cache-error, permanent) and must reach the caller with the operation
// prefix EXACTLY ONCE — a regression to re-wrapping in job.ts would read
// "appendEvent failed at run directory D: cache appendEvent failed at run
// directory D: …" with every suite still green.
describe("createFileJob — appendEvent ride-through (round-8 A13 nesting)", () => {
  it("propagates the journal's own typed rejection un-nested (prefix exactly once)", async () => {
    const dir = tempDir();
    const job = createFileJob<S, C>({ directory: dir, initial: genesis() });
    // "bad key" — FR-015-invalid (whitespace) but NOT the "|" class, so the
    // journal rejects it at parseOptionalDedupKey BEFORE any mkdir/lock/I/O
    // and the job's catch takes the plain ride-through branch.
    const error = await job.appendEvent({ type: "STEP" }, "bad key").then(
      () => null,
      (e: unknown) => e,
    );
    const typed = asCacheError(error, "appendEvent");
    expect(typed.failureClass).toBe("permanent");
    expect(retriabilityOf(typed)).toBe("non-retriable");
    // The JOURNAL's own FR-015 diagnostic content, verbatim — and NOT the
    // job-level "|"-hint rewrap (which would name KernelRunOpts.computeDedupKey
    // as the caller-bug fix).
    expect(typed.message).toContain("value is not FR-015-valid");
    expect(typed.message).not.toContain("provide KernelRunOpts.computeDedupKey");
    // Nesting depth: the operation prefix appears EXACTLY ONCE — the journal's
    // message, unrewrapped by the JobLike shell (round-8 A13 ride-through).
    expect(typed.message.split("appendEvent failed at").length - 1).toBe(1);
    // And nothing durable was written.
    const events = readFileEvents(dir);
    expect(events.ok).toBe(true);
    if (!events.ok) return;
    expect(events.value).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// round-14 A6 — hostile getters on the job surface (seed + updateData).
// The checkpointer pins the same throwing-getter class on its metadata
// surface (file-checkpointer.test.ts); the job surface shares the guard
// through `serializeFileCheckpoint` → `assertLosslessEvent` (own accessors
// are rejected by descriptor, never invoked), so both entry points fail
// closed with typed errors instead of raw rejections.
// ---------------------------------------------------------------------------

describe("createFileJob — hostile getters on state/context (round-14 A6)", () => {
  const withThrowingGetter = (base: Record<string, unknown>): Record<string, unknown> => {
    Object.defineProperty(base, "trap", {
      enumerable: true,
      get: () => {
        throw new Error("hostile getter must stay contained");
      },
    });
    return base;
  };

  it("a throwing getter on a seed state or context field fails createFileJob typed, before any durable layout", () => {
    const dir = tempDir();
    const cases: ReadonlyArray<readonly [string, CreateFileJobArgs<S, C>]> = [
      ["state", { directory: dir, initial: { state: withThrowingGetter({ kind: "pending", count: 0 }) as unknown as S, context: { value: 1 } } }],
      ["context", { directory: dir, initial: { state: { kind: "pending", count: 0 } as S, context: withThrowingGetter({ value: 1 }) as unknown as C } }],
    ];
    for (const [label, args] of cases) {
      const error = (() => {
        try {
          createFileJob<S, C>(args);
          return null;
        } catch (e) {
          return e;
        }
      })();
      const typed = asCacheError(error, "createFileJob");
      expect(typed.message).toContain("FR-009");
      expect(typed.message).toMatch(/accessor/);
      expect(typed.failureClass).toBe("permanent");
      // The seed is rejected BEFORE the journal is created — no events dir,
      // no checkpoint, no lock: the hostile value never reached durable I/O.
      expect(existsSync(join(dir, EVENTS_DIR))).toBe(false);
      expect(existsSync(join(dir, CHECKPOINT_FILE))).toBe(false);
      void label;
    }
  });

  it("a throwing getter on an updateData state or context field fails typed cache-error(updateData) without advancing the snapshot", async () => {
    const dir = tempDir();
    const job = createFileJob<S, C>({ directory: dir, initial: genesis() });
    const cases: ReadonlyArray<readonly [string, KernelCheckpoint<S, C>]> = [
      ["state", { state: withThrowingGetter({ kind: "pending", count: 1 }) as unknown as S, context: { value: 2 }, transitions: T(1) }],
      ["context", { state: { kind: "pending", count: 1 } as S, context: withThrowingGetter({ value: 2 }) as unknown as C, transitions: T(1) }],
    ];
    for (const [label, d] of cases) {
      const error = await job.updateData(d).then(() => null, (e: unknown) => e);
      const typed = asCacheError(error, "updateData");
      expect(typed.message).toContain("FR-009");
      expect(typed.message).toMatch(/accessor/);
      expect(typed.message).toContain(join(dir, CHECKPOINT_FILE));
      expect(typed.failureClass).toBe("permanent");
      // No checkpoint written, and the snapshot never advanced.
      expect(createFileJournal(dir).readCheckpoint()).toBeNull();
      expect(job.data).toEqual(genesisCheckpoint());
      void label;
    }
  });
});

// ---------------------------------------------------------------------------
// round-14 A8 — serializeFileCheckpoint write-boundary shape gate.
// A non-object `data` (undefined, null, array, primitive — e.g. `[1, 2]`)
// previously slipped through the envelope own-key check (such a data keeps
// the own key; the deep-equal verdict catches loss, never shape) and would
// fail closed only late, at the caller's `parseCheckpoint` on resume. (A
// PLAIN-OBJECT data wearing a reserved tag key like `{"__undefined__":true}`
// is NOT such a shape — the FR-009 pre-scan rejects it at write time.) The
// gate refuses the gate-only shapes at the write boundary with a named
// FR-009 reason — the event-side sibling codec's established shape for the
// same class.
// ---------------------------------------------------------------------------

describe("serializeFileCheckpoint — non-object data gate (round-14 A8)", () => {
  const rejectShape = (value: unknown): Extract<FrameworkError, { readonly kind: "cache-error" }> | null => {
    let error: unknown = null;
    try {
      serializeFileCheckpoint(value as unknown as KernelCheckpoint<unknown, unknown>);
    } catch (e) {
      error = e;
    }
    return error === null ? null : asCacheError(error, "serializeFileCheckpoint");
  };

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["number", 42],
    ["string", "checkpoint"],
    ["boolean", true],
    ["array", [1, 2, 3]],
  ] as const)("rejects %s data with a typed FR-009 rejection", (label, value) => {
    const typed = rejectShape(value);
    expect(typed).not.toBeNull();
    if (typed === null) return;
    expect(typed.message).toContain("FR-009");
    expect(typed.message).toContain("plain object");
    expect(typed.message).toContain(label === "array" ? "Array" : label);
    expect(typed.failureClass).toBe("permanent");
  });
  it.each([
    ["missing context", { state: { kind: "pending" } }],
    ["missing state", { context: { value: 1 } }],
    ["extra own field", { state: { kind: "pending" }, context: { value: 1 }, extra: true }],
  ] as const)("rejects a %s instead of minting an inexact data envelope", (_label, value) => {
    const typed = rejectShape(value);
    expect(typed).not.toBeNull();
    if (typed === null) return;
    expect(typed.message).toContain("exactly");
    expect(typed.message).toContain("state");
    expect(typed.message).toContain("context");
    expect(typed.failureClass).toBe("permanent");
  });

  it("still round-trips a plain-object data envelope while keeping decoded data opaque", () => {
    const commit = serializeFileCheckpoint({
      state: { kind: "pending", count: 1 },
      context: { value: 1 },
      transitions: GENESIS_TRANSITIONS,
    });
    expect("data" in commit).toBe(false);
    expect(Object.keys(commit)).toEqual(["json"]);
    const parsed = JSON.parse(commit.json) as { schemaVersion: number; data: unknown };
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.data).toEqual({ state: { kind: "pending", count: 1 }, context: { value: 1 }, transitions: 0 });
  });

  it("refuses a checkpoint without its transition ordinal instead of committing genesis over it", () => {
    const typed = rejectShape({ state: { kind: "pending", count: 1 }, context: { value: 1 } });
    expect(typed).not.toBeNull();
    if (typed === null) return;
    expect(typed.message).toContain("exactly");
    expect(typed.message).toContain("transitions");
    expect(typed.failureClass).toBe("permanent");
  });

  it("requires the ordinal in the type the writer accepts", () => {
    // @ts-expect-error the checkpoint writer requires the transition ordinal
    expect(() => serializeFileCheckpoint({ state: "s", context: null })).toThrow();
  });

  it("commits a valid transition ordinal next to state and context", () => {
    const commit = serializeFileCheckpoint({ state: "s", context: null, transitions: T(41) });
    expect(JSON.parse(commit.json)).toEqual({ schemaVersion: 1, data: { state: "s", context: null, transitions: 41 } });
  });

  it.each([
    ["negative", -1],
    ["fractional", 1.5],
    ["string", "3"],
    ["NaN", Number.NaN],
    ["present but undefined", undefined],
    ["null", null],
    ["unsafe", Number.MAX_SAFE_INTEGER + 1],
  ] as const)("refuses a %s transition ordinal (typed, permanent)", (_label, transitions) => {
    const typed = rejectShape({ state: "s", context: null, transitions });
    expect(typed).not.toBeNull();
    if (typed === null) return;
    expect(typed.message).toContain("transitions must be a non-negative safe integer");
    expect(typed.failureClass).toBe("permanent");
  });
});

describe("createFileJob — transition ordinal", () => {
  it("seeds from a resumed checkpoint's ordinal and persists every committed ordinal", async () => {
    const dir = tempDir();
    const job = createFileJob<S, C>({ directory: dir, initial: { resumed: { ...genesis(), transitions: T(5) } } });
    expect<number>(job.data.transitions).toBe(5);

    await job.updateData({ state: { kind: "pending", count: 1 }, context: { value: 1 }, transitions: T(6) });
    expect<number>(job.data.transitions).toBe(6);
    expect(JSON.parse(createFileJournal(dir).readCheckpoint()!).data.transitions).toBe(6);
  });

  it("refuses an invalid seed or updateData ordinal at the typed boundary, never advancing the snapshot", async () => {
    const dir = tempDir();
    const seedFailure = (() => {
      try {
        createFileJob({ directory: dir, initial: { resumed: { ...genesis(), transitions: -1 as unknown as TransitionOrdinal } } });
        return null;
      } catch (error) {
        return error;
      }
    })();
    expect(asCacheError(seedFailure, "createFileJob").message).toContain("transitions must be a non-negative safe integer");

    const job = createFileJob<S, C>({ directory: dir, initial: genesis() });
    const updateFailure = await job
      .updateData({ ...genesis(), transitions: 2.5 as unknown as TransitionOrdinal })
      .then(() => null, (e: unknown) => e);
    expect(asCacheError(updateFailure, "updateData").message).toContain("transitions must be a non-negative safe integer");
    expect(job.data).toEqual(genesisCheckpoint());
    expect(createFileJournal(dir).readCheckpoint()).toBeNull();
  });

  it("refuses an updateData checkpoint without its own ordinal: the persisted ordinal is never reset to genesis", async () => {
    const dir = tempDir();
    const job = createFileJob<S, C>({ directory: dir, initial: { resumed: { ...genesis(), transitions: T(4) } } });
    await job.updateData({ state: { kind: "pending", count: 1 }, context: { value: 1 }, transitions: T(5) });

    const untyped = { state: { kind: "pending", count: 1 }, context: { value: 2 } } as unknown as KernelCheckpoint<S, C>;
    const failure = await job.updateData(untyped).then(() => null, (e: unknown) => e);
    const typed = asCacheError(failure, "updateData");
    expect(typed.message).toContain("transitions");
    expect(typed.failureClass).toBe("permanent");

    // Neither the snapshot nor the durable checkpoint moved back to genesis.
    expect<number>(job.data.transitions).toBe(5);
    expect(job.data.context).toEqual({ value: 1 });
    expect(JSON.parse(createFileJournal(dir).readCheckpoint()!).data).toEqual({
      state: { kind: "pending", count: 1 },
      context: { value: 1 },
      transitions: 5,
    });
  });

  it("refuses a resumed seed without its ordinal, and a fresh seed that carries one", () => {
    const seedFailure = (initial: unknown): unknown => {
      try {
        createFileJob({ directory: tempDir(), initial: initial as CreateFileJobArgs<S, C>["initial"] });
        return null;
      } catch (error) {
        return error;
      }
    };
    expect(asCacheError(seedFailure({ resumed: genesis() }), "createFileJob").message).toContain(
      "transitions must be a non-negative safe integer",
    );
    expect(asCacheError(seedFailure({ ...genesis(), transitions: 3 }), "createFileJob").message).toContain("resumed");
  });

  it("makes the resume obligation visible in the seed type", () => {
    const checkpoint = genesisCheckpoint();
    // @ts-expect-error a resumed checkpoint is seeded as { resumed }, never as a fresh { state, context }
    const wrong: CreateFileJobArgs<S, C> = { directory: tempDir(), initial: checkpoint };
    expect<unknown>(wrong.initial).toBe(checkpoint);
  });
});

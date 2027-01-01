// run-mapped-fan — the durable map fan shell: a thin interpreter over the fan
// machine (ADR-0090). The machine (`fan/fan-machine.ts`) decides what starts,
// projection, draining and the single outcome; this module does the I/O:
//   1. resolve the width; load the checkpoint once and refuse the whole fan on
//      any corrupt entry (FR-008);
//   2. parse this epoch's refusal seed from that load (a reroute advances the
//      epoch, so a prior epoch's seed is never read);
//   3. seed run metadata on a fresh run; collect this epoch's saved completions
//      as replays (FR-007);
//   4. resolve `min(authored, host cap)`, warn on a clamp, emit `fan-start`, tag
//      the span through the root-lent `tagSpan` (FR-033, FR-060; stays OTel-free);
//   5. run ≤ C slots as a pool over `Promise.race` (never `Promise.all`). Abort
//      is fed to the machine before each settle so a cancelled fan starts
//      nothing more (FR-023);
//   6. on `persist-seed`, save the seed before returning (a failed save fails
//      closed and logs the error it displaces); on `finish`, reduce or fail.
//
// A slot runs the child, parses it with `childOutputSchema` and saves it under
// its index/epoch address, inside the AD-3 spend window (`budget.spent()` before
// and after; an over-estimate under concurrency, exact at C = 1). A slot never
// rejects. Children keep their own retry policy (FR-009); the fan adds none.
//
// Invariants:
//   - INV-6: the fan never returns with a slot in flight; the defect fence
//     drains every slot before reporting a crash (AD-10).
//   - The pool mirrors the machine's in-flight set exactly; any mismatch is a
//     non-retriable `node-crash`, never ignored.
//   - At effective concurrency 1 the FR-004 trace (dispatch order, checkpoint
//     calls, reducer input, errors) is the sequential fan's (AD-13).
//   - Budget is read only (FR-012); the host per-call meter is the hard stop (FR-019).

import { match } from "ts-pattern";
import type { Remaining } from "../types/budget-capability.js";
import type { MapNodeDef } from "../types/dag.js";
import { formatFrameworkError, type FrameworkError } from "../types/errors.js";
import { frameworkError } from "../types/error-factories.js";
import type { ObserverEvent } from "../types/events.js";
import {
  FAN_SEED_NAMESPACE,
  FanRefusalSeedSchema,
  type FanRefusalSeed,
  type FanScheduling,
} from "../types/fan-scheduling.js";
import type { NodeId } from "../types/ids.js";
import { resolveMappedItems } from "../types/map-width.js";
import { mapIndex, type MapIndex } from "../types/map-index.js";
import type { TypedNodeContext } from "../types/node.js";
import { err, ok, type Result } from "../types/result.js";
import { safeErrorMessage } from "../types/safe-error.js";
import { NO_SPEND, type Spend } from "../types/spend.js";
import type { FreshnessExecutionEpoch } from "../types/witness.js";
import { dagFingerprint } from "../checkpoint/fingerprint.js";
import { compositeNodeKey } from "../shared/composite-node-key.js";
import { bestEffort } from "./best-effort.js";
import { emit } from "./emit.js";
import type { ExecuteMappedChild, FanRuntime } from "./execution-scope.js";
import { effectiveConcurrency } from "./fan/effective-concurrency.js";
import {
  fanStep,
  initFan,
  type FanCommand,
  type FanEvent,
  type FanFinish,
  type FanState,
  type SlotOutcome,
} from "./fan/fan-machine.js";
import { spendDelta } from "./fan/spend-window.js";

/** Node-span attributes a fan sets at start (FR-060). */
export const FAN_SPAN_EFFECTIVE_CONCURRENCY = "fugue.fan.effective_concurrency";
export const FAN_SPAN_CLAMPED = "fugue.fan.clamped";
export const FAN_SPAN_SEEDED = "fugue.fan.seeded";

type FanContext = TypedNodeContext<readonly ["checkpointer"]>;
type FanResult = Result<unknown, FrameworkError>;
type StoredNodes = Readonly<Record<string, Readonly<{ output: unknown }>>>;
type Settled = Readonly<{ index: MapIndex; outcome: SlotOutcome }>;
type SlotPool = Map<number, Promise<Settled>>;

/** Everything one fan's slots and commands need, resolved once before the first start. */
type FanShell = Readonly<{
  node: MapNodeDef;
  ctx: FanContext;
  epoch: FreshnessExecutionEpoch;
  executeChild: ExecuteMappedChild;
  fan: FanRuntime;
  now: () => number;
  items: readonly unknown[];
  /** This epoch's saved completions, by index: the slots that replay. */
  replays: ReadonlyMap<number, unknown>;
}>;

const UNBUDGETED: Remaining = Object.freeze({ kind: "unbudgeted" });
const ABORT: FanEvent = Object.freeze({ type: "abort" });

const isAborted = (shell: FanShell): boolean => shell.ctx.signal?.aborted === true;
const spentNow = (shell: FanShell): Spend => shell.fan.budget?.spent() ?? NO_SPEND;
const admissionNow = (shell: FanShell): Remaining => shell.fan.budget?.remaining() ?? UNBUDGETED;

/** The address of index `index`'s completion in the current epoch (FR-007). */
const slotAddress = (index: MapIndex, epoch: FreshnessExecutionEpoch) => ({ index, attempt: epoch });
/** The address of the current epoch's refusal seed (AD-9, AD-11). */
const seedAddress = (epoch: FreshnessExecutionEpoch) => ({ namespace: FAN_SEED_NAMESPACE, index: 0, attempt: epoch });

/** A defect is never retried: the same code would fail the same way. */
const crash = (id: NodeId, what: string, cause: unknown): FrameworkError =>
  frameworkError.nodeCrash(id, `${what}: ${safeErrorMessage(cause)}`, { retriability: "non-retriable" });

const crashed = (id: NodeId, index: MapIndex, cause: unknown): FrameworkError =>
  crash(id, `fan index ${index} crashed`, cause);

/** A broken shell/machine contract: thrown, and turned into a typed crash by the defect fence. */
const contractViolation = (detail: string): never => {
  throw new Error(`fan shell contract violated: ${detail}`);
};

/** Emit a fan observer event; a hostile clock or observer never disturbs the fan. */
const emitFan = (shell: FanShell, build: (timestamp: Date) => ObserverEvent): void =>
  bestEffort("runMappedFan", "fan event emission", () => emit(shell.ctx, build(new Date(shell.now()))));

const fanIds = (shell: FanShell) => ({ runId: shell.ctx.runId, dagId: shell.ctx.dagId, nodeId: shell.node.id });

/** Concurrent durable fan shell. Child retry/finalization stays in the one kernel. */
export const runMappedFan = async (
  node: MapNodeDef,
  input: unknown,
  ctx: FanContext,
  executionEpoch: FreshnessExecutionEpoch,
  executeChild: ExecuteMappedChild,
  fan: FanRuntime,
  now: () => number,
): Promise<FanResult> => {
  if (ctx.signal?.aborted) return err(frameworkError.aborted("signal"));
  const { id, mapping } = node;
  const childFingerprint = dagFingerprint(mapping.child);
  const resolved = resolveMappedItems(id, input, mapping.widthFrom, mapping.maxWidth);
  if (!resolved.ok) return resolved;
  const { items, width } = resolved.value;
  // A failed load never means an empty checkpoint: that would repeat effects.
  const loaded = await ctx.checkpointer.load(ctx.runId, { expectedDagFingerprint: childFingerprint });
  if (!loaded.ok) return loaded;
  // Refuse all corruption (the seed's included): an opaque digest cannot prove a
  // dropped completion belongs to another map/epoch.
  if (loaded.value !== null && loaded.value.corruptNodeAddresses.length > 0) {
    return err(frameworkError.checkpointCorrupt(ctx.runId,
      `mapped fan cannot safely replay a checkpoint with corrupt entries: ${JSON.stringify(loaded.value.corruptNodeAddresses)}`, id));
  }
  const stored: StoredNodes = loaded.value?.nodes ?? {};
  const seed = seedOf(id, stored, executionEpoch);
  if (!seed.ok) return seed;
  if (loaded.value === null) {
    const seeded = await ctx.checkpointer.setMeta(ctx.runId, {
      dagId: ctx.dagId, startedAt: new Date(now()), nodeCount: width, dagFingerprint: childFingerprint,
    });
    if (!seeded.ok) return seeded;
  }
  const shell: FanShell = Object.freeze({
    node, ctx, epoch: executionEpoch, executeChild, fan, now, items,
    replays: replaysOf(id, stored, width, executionEpoch),
  });
  return interpret(shell, announce(shell, mapping.scheduling, seed.value));
};

/** This epoch's refusal seed, if one was persisted. Unparseable ⇒ fail closed, naming the fan. */
const seedOf = (
  id: NodeId,
  stored: StoredNodes,
  epoch: FreshnessExecutionEpoch,
): Result<FanRefusalSeed | null, FrameworkError> => {
  const key = compositeNodeKey(id, seedAddress(epoch));
  const entry = Object.hasOwn(stored, key) ? stored[key] : undefined;
  if (entry === undefined) return ok(null);
  const parsed = FanRefusalSeedSchema.safeParse(entry.output);
  return parsed.success
    ? ok(parsed.data)
    : err(frameworkError.validation(id,
      `map '${id}' refusal seed for execution epoch ${epoch} is unreadable: ${parsed.error.message}`));
};

/** Saved completions of the current epoch, by index. Reads and writes share one epoch. */
const replaysOf = (
  id: NodeId,
  stored: StoredNodes,
  width: number,
  epoch: FreshnessExecutionEpoch,
): ReadonlyMap<number, unknown> => {
  const hits = new Map<number, unknown>();
  for (let i = 0; i < width; i += 1) {
    const key = compositeNodeKey(id, slotAddress(mapIndex(i), epoch));
    const hit = Object.hasOwn(stored, key) ? stored[key] : undefined;
    if (hit !== undefined) hits.set(i, hit.output);
  }
  return hits;
};

/** Resolve effective concurrency, report it (warn on clamp, event, span), and build the machine. */
const announce = (shell: FanShell, scheduling: FanScheduling, seed: FanRefusalSeed | null): FanState => {
  const { childConcurrency: authored, estimator } = scheduling;
  const { cap, logger } = shell.fan;
  const { effective, clamped } = effectiveConcurrency(authored, cap);
  const id = shell.node.id;
  if (clamped) {
    bestEffort("runMappedFan", "clamp warning", () => logger.warn(
      `map '${id}': childConcurrency ${authored} exceeds the host maximum FAN_CHILD_CONCURRENCY_MAX=${cap}; clamped to ${effective}`));
  }
  bestEffort("runMappedFan", "fan span attributes", () => shell.fan.tagSpan({
    [FAN_SPAN_EFFECTIVE_CONCURRENCY]: effective,
    [FAN_SPAN_CLAMPED]: clamped,
    [FAN_SPAN_SEEDED]: seed !== null,
  }));
  emitFan(shell, (timestamp) => ({
    type: "fan-start", ...fanIds(shell), width: shell.items.length, replayed: shell.replays.size,
    seeded: seed !== null, authored, cap, effective, clamped, estimator, timestamp,
  }));
  return initFan({
    nodeId: id, width: shell.items.length, replayedIndices: new Set(shell.replays.keys()),
    effective, estimator, seed,
  });
};

/** Await every outstanding slot. Slots never reject, so this always completes. */
const drainPool = async (pool: SlotPool): Promise<void> => {
  while (pool.size > 0) {
    const settled = await Promise.race(pool.values());
    pool.delete(settled.index);
  }
};

/** Run the machine to its finish behind a defect fence that never orphans a slot (INV-6). */
const interpret = async (shell: FanShell, init: FanState): Promise<FanResult> => {
  const pool: SlotPool = new Map();
  try {
    return await loop(shell, init, pool);
  } catch (cause) {
    await drainPool(pool);
    return err(crash(shell.node.id, "fan interpreter failed", cause));
  }
};

const loop = async (shell: FanShell, init: FanState, pool: SlotPool): Promise<FanResult> => {
  let state = init;
  let events: readonly FanEvent[] = [isAborted(shell) ? ABORT : { type: "start", admission: admissionNow(shell) }];
  for (;;) {
    for (const event of events) {
      const step = fanStep(state, event);
      state = step.state;
      const finished = await perform(shell, step.commands, pool);
      if (finished !== null) {
        if (pool.size > 0) contractViolation(`fan finished with ${pool.size} slot(s) in flight`);
        return finished;
      }
    }
    if (pool.size === 0) contractViolation("fan stalled: nothing in flight and no finish");
    const settled = await Promise.race(pool.values());
    pool.delete(settled.index);
    if (!state.inFlight.has(settled.index)) contractViolation(`settle for index ${settled.index}, which is not in flight`);
    // Abort first: a cancelled fan must not refill the slot this settle frees.
    const settle: FanEvent = { type: "slot-settled", index: settled.index, outcome: settled.outcome, admission: admissionNow(shell) };
    events = isAborted(shell) ? [ABORT, settle] : [settle];
  }
};

/** Execute one step's commands in order; a non-null result is the fan's final result. */
const perform = async (shell: FanShell, step: readonly FanCommand[], pool: SlotPool): Promise<FanResult | null> => {
  for (const command of step) {
    const finished = await performOne(shell, command, step, pool);
    if (finished !== null) return finished;
  }
  return null;
};

/**
 * The error this step's `finish` returns: what a failed seed save displaces.
 * The machine emits `persist-seed` only in a step that ends with a failing
 * `finish` (FR-026); anything else is a broken contract.
 */
const displacedBy = (step: readonly FanCommand[]): FrameworkError => {
  const last = step.at(-1);
  return last?.type === "finish" && last.finish.kind === "fail"
    ? last.finish.error
    : contractViolation("persist-seed in a step that does not finish with an error");
};

const performOne = (
  shell: FanShell,
  command: FanCommand,
  step: readonly FanCommand[],
  pool: SlotPool,
): Promise<FanResult | null> =>
  match(command)
    .returnType<Promise<FanResult | null>>()
    .with({ type: "replay" }, async ({ index }) => occupy(shell, pool, index, () => replaySlot(shell, index)))
    .with({ type: "dispatch" }, async ({ index }) => occupy(shell, pool, index, () => dispatchSlot(shell, index)))
    .with({ type: "emit-projection" }, async ({ record }) => {
      emitFan(shell, (timestamp) => ({ type: "fan-projection", ...fanIds(shell), ...record, timestamp }));
      return null;
    })
    .with({ type: "emit-refused" }, async ({ refusal, sticky, attachedToChildFailure }) => {
      emitFan(shell, (timestamp) => ({
        type: "fan-refused", ...fanIds(shell), refusal, sticky, attachedToChildFailure, timestamp,
      }));
      return null;
    })
    .with({ type: "persist-seed" }, ({ seed }) => persistSeed(shell, seed, displacedBy(step)))
    .with({ type: "finish" }, async ({ finish }) => conclude(shell, finish))
    .exhaustive();

/** Start a slot task for `index`; the pool mirrors the machine's in-flight set exactly. */
const occupy = (shell: FanShell, pool: SlotPool, index: MapIndex, slot: () => Promise<SlotOutcome>): null => {
  if (pool.has(index)) contractViolation(`index ${index} started while already in flight`);
  pool.set(index, slot()
    .catch((cause: unknown): SlotOutcome => ({ kind: "failed", error: crashed(shell.node.id, index, cause) }))
    .then((outcome) => Object.freeze({ index, outcome })));
  return null;
};

/**
 * Save the refusal seed before the fan returns; a failed save is the fan's
 * error (fail closed), and `displaced` — the fan's own error — is logged whole.
 */
const persistSeed = async (shell: FanShell, seed: FanRefusalSeed, displaced: FrameworkError): Promise<FanResult | null> => {
  const { node, ctx } = shell;
  const saved = await ctx.checkpointer.saveNode(ctx.runId,
    { nodeId: node.id, output: seed, completedAt: new Date(shell.now()) }, seedAddress(shell.epoch));
  if (saved.ok) return null;
  // The write error replaces the fan's own outcome and every drained child
  // failure (FR-025); log them so the operator still sees them.
  bestEffort("runMappedFan", "seed-save failure log", () => shell.fan.logger.error(
    `map fan "${node.id}": refusal seed save failed; returning the checkpoint write error in place of the ` +
    `fan's own error, which it displaces: ${formatFrameworkError(displaced)}`,
  ));
  return saved;
};

const conclude = (shell: FanShell, finish: FanFinish): FanResult =>
  match(finish)
    .returnType<FanResult>()
    .with({ kind: "fail" }, ({ error }) => err(error))
    // An operation may complete while its signal is being cancelled: its save
    // is kept, but a cancelled fan never reports a new success (final gate).
    .with({ kind: "reduce" }, ({ ordered }) => (isAborted(shell) ? err(frameworkError.aborted("signal")) : reduce(shell.node, ordered)))
    .exhaustive();

const reduce = (node: MapNodeDef, ordered: readonly unknown[]): FanResult => {
  try {
    return node.mapping.reduce(ordered);
  } catch (cause) {
    return err(crash(node.id, "map reducer threw", cause));
  }
};

/** A saved completion of this epoch, re-adapted through the map schema exactly once. */
const replaySlot = async (shell: FanShell, index: MapIndex): Promise<SlotOutcome> => {
  const { id, mapping } = shell.node;
  const replayed = mapping.childOutputSchema.safeParse(shell.replays.get(index));
  return replayed.success
    ? { kind: "replayed", value: replayed.data }
    : { kind: "failed", error: frameworkError.validation(id,
      `checkpoint replay rejected for fan index ${index}: ${replayed.error.message}`) };
};

/** Today's per-index body inside the AD-3 spend window. */
const dispatchSlot = async (shell: FanShell, index: MapIndex): Promise<SlotOutcome> => {
  const before = spentNow(shell);
  const result = await childBody(shell, index)
    .catch((cause: unknown): FanResult => err(crashed(shell.node.id, index, cause)));
  const sample = spendDelta(before, spentNow(shell));
  return result.ok
    ? { kind: "completed", value: result.value, sample }
    : { kind: "failed", error: result.error, sample };
};

const childBody = async (shell: FanShell, index: MapIndex): Promise<FanResult> => {
  const { node: { id, mapping }, ctx } = shell;
  const scope = Object.freeze({ mapNodeId: id, index, executionEpoch: shell.epoch });
  const child = await shell.executeChild(shell.items[index], scope);
  if (!child.ok) return child;
  const parsed = mapping.childOutputSchema.safeParse(child.value);
  if (!parsed.success) return err(frameworkError.validation(id,
    `fan index ${index} produced an output the child schema rejects: ${parsed.error.message}`));
  // Persist the child DAG result, not the map-level adapted value. Replay
  // passes this same domain through childOutputSchema exactly once.
  const saved = await ctx.checkpointer.saveNode(ctx.runId,
    { nodeId: id, output: child.value, completedAt: new Date(shell.now()) },
    slotAddress(scope.index, scope.executionEpoch));
  if (!saved.ok) return saved;
  return ok(parsed.data);
};

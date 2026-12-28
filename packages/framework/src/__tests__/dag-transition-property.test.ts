/**
 * Property test: dagTransition never throws for any (DagPhase, DagEvent) pair.
 *
 * ts-pattern's .exhaustive() guarantees compile-time coverage, but runtime
 * shape violations (from event-log replay, hand-crafted events, or `as` casts)
 * could slip past. This property test generates random phase/event combinations
 * and asserts the function always returns a valid { state, context } pair
 * without throwing.
 *
 * LC-3 (the framework DAG run phase, park seam): the declared transition table
 * is written out below as data. For any generated pair, an undeclared
 * (phase, event) pair leaves the phase and the context untouched, and a
 * declared pair moves only to one of its declared targets (or stays, when the
 * row's node-id guard does not match).
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { dagTransition, isGatePhase as standsAtGate } from "../dag-runtime/transition.js";
import type { DagPhase, DagEvent, DagMachineContext } from "../dag-runtime/types.js";
import type { FrameworkError } from "../types/errors.js";
import type { NodeId } from "../types/ids.js";
import type { DagDef } from "../types/dag.js";
import { N, D } from "./_id-helpers.js";
import { FE } from "./_freshness-helpers.js";
import { z } from "zod";
import { nonEmptyString } from "../types/non-empty-string.js";
import { isNonRetriable, type NonRetriableError } from "../types/errors.js";

// ---------------------------------------------------------------------------
// Minimal DagDef + DagMachineContext fixture for transitions
// ---------------------------------------------------------------------------

const minimalNodeDef = (id: string) => ({
  id: N(id),
  kind: "transform" as const,
  inputSchema: z.unknown(),
  outputSchema: z.unknown(),
  run: async () => ({ ok: true as const, value: undefined }),
  requires: [] as const,
  sideEffects: { kind: "none" as const },
  confidence: { mode: "none" as const },
});

const minimalDag: DagDef = {
  id: D("test"),
  nodes: [minimalNodeDef("a"), minimalNodeDef("b")],
  edges: [{ kind: "unconditional" as const, from: N("a"), to: N("b") }],
  outputNodeId: N("b"),
} as unknown as DagDef;

const minimalCtx: DagMachineContext = {
  dag: minimalDag,
  waves: [[N("a")], [N("b")]],
  outputs: new Map(),
  retries: new Map(),
  initialInput: null,
  activeNodeIds: new Set([N("a"), N("b")]),
  incomingByNode: new Map([[N("a"), { required: [], optional: [] }], [N("b"), { required: [N("a")], optional: [] }]]),
  outgoingByNode: new Map([[N("a"), minimalDag.edges], [N("b"), []]]),
  unconditionalAdj: new Map([[N("a"), [N("b")]]]),
  nodeById: new Map([
    [N("a"), minimalNodeDef("a") as any],
    [N("b"), minimalNodeDef("b") as any],
  ]),
  retryConfigs: new Map(),
  outputNodeId: N("b"),
  defaultRetryLimit: undefined,
  retryLimits: undefined,
  humanReviewNodeIds: new Set(),
  humanReviewPrompts: new Map(),
  edges: minimalDag.edges,
  confidenceByNode: new Map(),
  priorWitnesses: new Map(),
  freshnessCompletedNodeIds: new Set(),
  freshnessExecutionEpoch: FE(),
};

// ---------------------------------------------------------------------------
// Arbitraries
// ---------------------------------------------------------------------------

const arbNodeId = fc.constantFrom(N("a"), N("b"), N("unknown"));
const arbPrompt = fc.string({ minLength: 1, maxLength: 20 })
  .filter((value) => value.trim() !== "")
  .map(nonEmptyString);

const arbFrameworkError: fc.Arbitrary<FrameworkError> = fc.oneof(
  fc.record({
    kind: fc.constant("node-crash" as const),
    nodeId: arbNodeId,
    message: fc.string({ maxLength: 20 }),
    retriability: fc.constantFrom("retriable" as const, "non-retriable" as const),
  }),
  fc.record({
    kind: fc.constant("transient" as const),
    nodeId: arbNodeId,
    message: fc.string({ maxLength: 20 }),
  }),
  fc.record({
    kind: fc.constant("validation" as const),
    nodeId: arbNodeId,
    message: fc.string({ maxLength: 20 }),
  }),
);

/** What a wave can park on: `retriabilityOf` calls it non-retriable. */
const arbNonRetriableError: fc.Arbitrary<NonRetriableError> = arbFrameworkError.filter(isNonRetriable);

const arbDagPhase: fc.Arbitrary<DagPhase> = fc.oneof(
  fc.constant({ kind: "pending" as const }),
  fc.record({ kind: fc.constant("running" as const), wave: fc.nat(5) }),
  fc.record({
    kind: fc.constant("retrying" as const),
    wave: fc.nat(5),
    nodeId: arbNodeId,
    attempt: fc.integer({ min: 1, max: 5 }),
    nextDelayMs: fc.integer({ min: 100, max: 5000 }),
  }),
  fc.record({
    kind: fc.constant("awaiting-human" as const),
    nodeId: arbNodeId,
    output: fc.oneof(fc.constant(null), fc.string(), fc.integer()),
    prompt: arbPrompt,
    pendingReviews: fc.array(arbNodeId, { maxLength: 3 }),
    wave: fc.nat(5),
  }),
  // ADR-0060: the durable parked phase — the one serialized to Redis and replayed
  // across restarts, exactly the event-log-replay scenario this property guards.
  fc.record({
    kind: fc.constant("suspended" as const),
    nodeId: arbNodeId,
    output: fc.oneof(fc.constant(null), fc.string(), fc.integer()),
    prompt: arbPrompt,
    pendingReviews: fc.array(arbNodeId, { maxLength: 3 }),
    wave: fc.nat(5),
  }),
  fc.record({
    kind: fc.constant("retrying-hook" as const),
    nodeId: arbNodeId,
    output: fc.oneof(fc.constant(null), fc.string()),
    prompt: arbPrompt,
    attempt: fc.integer({ min: 1, max: 5 }),
    nextDelayMs: fc.integer({ min: 100, max: 5000 }),
    pendingReviews: fc.array(arbNodeId, { maxLength: 3 }),
    wave: fc.nat(5),
  }),
  // LC-3: the run parked at a node on a caller-classified failure (park seam).
  fc.record({
    kind: fc.constant("parked" as const),
    wave: fc.nat(5),
    nodeId: arbNodeId,
    error: arbNonRetriableError,
  }),
  fc.record({
    kind: fc.constant("succeeded" as const),
    output: fc.oneof(fc.constant(null), fc.string()),
  }),
  fc.record({
    kind: fc.constant("failed" as const),
    error: arbFrameworkError,
  }),
);

const arbDagEvent: fc.Arbitrary<DagEvent> = fc.oneof(
  fc.constant({ type: "start" as const }),
  fc.record({
    type: fc.constant("wave-done" as const),
    wave: fc.nat(5),
    outputs: fc.constant(new Map<NodeId, unknown>()),
    routingDecisions: fc.constant(new Map()),
    priorWitnesses: fc.constant(new Map()),
    freshnessCompletedNodeIds: fc.constant(new Set<NodeId>()),
  }),
  fc.record({
    type: fc.constant("node-failed" as const),
    nodeId: arbNodeId,
    error: arbFrameworkError,
  }),
  // LC-3: every failed node of the wave satisfied the caller's park predicate.
  fc.record({
    type: fc.constant("node-parked" as const),
    nodeId: arbNodeId,
    error: arbNonRetriableError,
    partialOutputs: fc.option(fc.constant(new Map<NodeId, unknown>([[N("a"), "a-out"]])), { nil: undefined }),
    coFailedNodeIds: fc.option(fc.constant([N("b")]), { nil: undefined }),
  }),
  fc.oneof(
    fc.record({
      type: fc.constant("human-responded" as const),
      nodeId: arbNodeId,
      action: fc.oneof(
        fc.constant({ kind: "approve" as const }),
        fc.record({ kind: fc.constant("approve-with-edit" as const), newOutput: fc.string() }),
        fc.record({ kind: fc.constant("reject" as const), reason: fc.string({ maxLength: 20 }) }),
      ),
    }),
    fc.record({
      type: fc.constant("human-responded" as const),
      nodeId: arbNodeId,
      action: fc.record({ kind: fc.constant("reroute" as const), targetNodeId: arbNodeId }),
      rerouteActiveSet: fc.constant(new Set<NodeId>()),
    }),
  ),
  // ADR-0060: hook returned `pending` → park durably (awaiting-human → suspended,
  // suspended → suspended, retrying-hook → suspended).
  fc.record({
    type: fc.constant("human-suspend" as const),
    nodeId: arbNodeId,
  }),
  fc.record({
    type: fc.constant("abort" as const),
    reason: fc.string({ maxLength: 20 }),
  }),
  fc.record({
    type: fc.constant("executor-error" as const),
    retriable: fc.boolean(),
    error: fc.string({ maxLength: 20 }),
  }),
);

// ---------------------------------------------------------------------------
// Property tests
// ---------------------------------------------------------------------------

describe("dagTransition — property: never throws", () => {
  it("returns { state, context } for any (phase, event) combination", async () => {
    await fc.assert(
      fc.property(arbDagPhase, arbDagEvent, (phase, event) => {
        const result = dagTransition(phase, event, minimalCtx);
        return (
          result !== null &&
          result !== undefined &&
          "state" in result &&
          "context" in result &&
          typeof result.state === "object" &&
          result.state !== null &&
          "kind" in result.state
        );
      }),
      { numRuns: 2000 },
    );
  });

  it("terminal states are absorbing: any event produces the same state", async () => {
    await fc.assert(
      fc.property(arbDagEvent, (event) => {
        const succeeded: DagPhase = { kind: "succeeded", output: "done" };
        const failed: DagPhase = { kind: "failed", error: { kind: "aborted", reason: "x" } };

        const r1 = dagTransition(succeeded, event, minimalCtx);
        const r2 = dagTransition(failed, event, minimalCtx);

        // abort on terminal is a no-op (stays in same state)
        return r1.state.kind === "succeeded" && r2.state.kind === "failed";
      }),
      { numRuns: 500 },
    );
  });

  it("abort from any non-terminal phase yields failed+aborted", async () => {
    const arbNonTerminalPhase = arbDagPhase.filter(
      (p) => p.kind !== "succeeded" && p.kind !== "failed",
    );
    await fc.assert(
      fc.property(arbNonTerminalPhase, (phase) => {
        const abortEvent: DagEvent = { type: "abort", reason: "test-abort" };
        const result = dagTransition(phase, abortEvent, minimalCtx);
        return (
          result.state.kind === "failed" &&
          result.state.error.kind === "aborted" &&
          (result.state.error as { reason: string }).reason === "test-abort"
        );
      }),
      { numRuns: 1000 },
    );
  });
});

// ---------------------------------------------------------------------------
// LC-3: the declared transition table, as data
// ---------------------------------------------------------------------------

type PhaseKind = DagPhase["kind"];
type EventType = DagEvent["type"];

const WAVE_PHASES: readonly PhaseKind[] = ["running", "retrying", "parked"];
const GATE_PHASES: readonly PhaseKind[] = ["awaiting-human", "suspended", "retrying-hook"];
const NON_TERMINAL: readonly PhaseKind[] = ["pending", ...WAVE_PHASES, ...GATE_PHASES];

type Row = { readonly event: EventType; readonly from: readonly PhaseKind[]; readonly to: readonly PhaseKind[] };

/** The LC-3 table, row for row. Nothing else may change the phase. */
const LC3: readonly Row[] = [
  { event: "start", from: ["pending"], to: ["running"] },
  { event: "wave-done", from: WAVE_PHASES, to: ["running", "awaiting-human", "succeeded", "failed"] },
  { event: "node-failed", from: WAVE_PHASES, to: ["retrying", "failed"] },
  { event: "node-parked", from: WAVE_PHASES, to: ["parked"] },
  { event: "executor-error", from: WAVE_PHASES, to: ["failed"] },
  { event: "human-responded", from: GATE_PHASES, to: ["running", "awaiting-human", "succeeded", "failed"] },
  { event: "human-suspend", from: GATE_PHASES, to: ["suspended"] },
  { event: "node-failed", from: GATE_PHASES, to: ["retrying-hook", "failed"] },
  { event: "executor-error", from: GATE_PHASES, to: ["retrying-hook", "failed"] },
  { event: "abort", from: NON_TERMINAL, to: ["failed"] },
];

const declaredRow = (phase: PhaseKind, event: EventType): Row | undefined =>
  LC3.find((row) => row.event === event && row.from.includes(phase));

/** The events LC-3 declares from one phase, in table order. */
const eventsFrom = (phase: PhaseKind): readonly EventType[] =>
  LC3.filter((row) => row.from.includes(phase)).map((row) => row.event);

const isWavePhase = (phase: DagPhase): phase is Extract<DagPhase, { kind: "running" | "retrying" | "parked" }> =>
  WAVE_PHASES.includes(phase.kind);

/** A parked phase, and a running and a retrying phase on the same wave. */
const waveTriple = fc
  .record({
    wave: fc.nat(5),
    nodeId: arbNodeId,
    error: arbNonRetriableError,
    attempt: fc.integer({ min: 1, max: 5 }),
    nextDelayMs: fc.integer({ min: 100, max: 5000 }),
  })
  .map(({ wave, nodeId, error, attempt, nextDelayMs }) => ({
    parked: { kind: "parked", wave, nodeId, error } satisfies DagPhase,
    peers: [
      { kind: "running", wave },
      { kind: "retrying", wave, nodeId, attempt, nextDelayMs },
    ] satisfies readonly DagPhase[],
  }));

const arbNodeParked = arbDagEvent.filter(
  (e): e is Extract<DagEvent, { type: "node-parked" }> => e.type === "node-parked",
);

const isGatePhase = (
  phase: DagPhase,
): phase is Extract<DagPhase, { kind: "awaiting-human" | "suspended" | "retrying-hook" }> =>
  GATE_PHASES.includes(phase.kind);

const arbHumanSuspend = arbDagEvent.filter(
  (e): e is Extract<DagEvent, { type: "human-suspend" }> => e.type === "human-suspend",
);

describe("LC-3 — the DAG run phase machine accepts only its declared transitions", () => {
  it("isGatePhase holds for exactly the phases a human's response moves", async () => {
    await fc.assert(fc.property(arbDagPhase, (phase) => {
      expect(standsAtGate(phase)).toBe(declaredRow(phase.kind, "human-responded") !== undefined);
    }));
  });

  it("an undeclared (phase, event) pair never changes the phase or the context", async () => {
    await fc.assert(
      fc.property(arbDagPhase, arbDagEvent, (phase, event) => {
        fc.pre(declaredRow(phase.kind, event.type) === undefined);
        const result = dagTransition(phase, event, minimalCtx);
        return result.state === phase && result.context === minimalCtx;
      }),
      { numRuns: 3000 },
    );
  });

  it("a declared pair moves only to a declared target, or stays when its node guard does not match", async () => {
    await fc.assert(
      fc.property(arbDagPhase, arbDagEvent, (phase, event) => {
        const row = declaredRow(phase.kind, event.type);
        fc.pre(row !== undefined);
        const next = dagTransition(phase, event, minimalCtx).state.kind;
        return (row?.to.includes(next) ?? false) || next === phase.kind;
      }),
      { numRuns: 3000 },
    );
  });

  it("parked accepts exactly the running/retrying events, so a resumed parked wave re-runs as a retry does", async () => {
    // The oracle: the hand-written LC-3 table declares the same rows for all three.
    expect(eventsFrom("parked")).toEqual(eventsFrom("running"));
    expect(eventsFrom("parked")).toEqual(eventsFrom("retrying"));
    // The production transition agrees: on the same wave, for any event, a
    // parked phase moves exactly when a running or retrying one does, to the
    // same phase and context.
    await fc.assert(
      fc.property(waveTriple, arbDagEvent, ({ parked, peers }, event) => {
        const fromParked = dagTransition(parked, event, minimalCtx);
        const parkedMoves = fromParked.state !== parked;
        for (const peer of peers) {
          const fromPeer = dagTransition(peer, event, minimalCtx);
          expect(fromPeer.state !== peer).toBe(parkedMoves);
          if (parkedMoves) {
            expect(fromParked.state).toEqual(fromPeer.state);
            expect(fromParked.context).toEqual(fromPeer.context);
          }
        }
      }),
      { numRuns: 1000 },
    );
  });

  it("node-parked from a wave phase parks at the event's node, on the phase's wave, with the event's error, the retry budget untouched", async () => {
    await fc.assert(
      fc.property(arbDagPhase.filter(isWavePhase), arbNodeParked, (phase, event) => {
        const { state, context } = dagTransition(phase, event, minimalCtx);
        return (
          state.kind === "parked" &&
          state.wave === phase.wave &&
          state.nodeId === event.nodeId &&
          state.error === event.error &&
          context.retries === minimalCtx.retries
        );
      }),
      { numRuns: 500 },
    );
  });

  it("human-suspend from a gate phase suspends at the same gate, its payload and the context untouched", async () => {
    await fc.assert(
      fc.property(arbDagPhase.filter(isGatePhase), arbHumanSuspend, (phase, event) => {
        // awaiting-human / retrying-hook honour the node guard; a suspended gate
        // re-suspends unconditionally.
        fc.pre(phase.kind === "suspended" || event.nodeId === phase.nodeId);
        const { state, context } = dagTransition(phase, event, minimalCtx);
        return (
          state.kind === "suspended" &&
          state.nodeId === phase.nodeId &&
          state.output === phase.output &&
          state.prompt === phase.prompt &&
          state.pendingReviews === phase.pendingReviews &&
          state.wave === phase.wave &&
          context === minimalCtx
        );
      }),
      { numRuns: 500 },
    );
  });

  it("node-parked is refused by the pending, every gate and every terminal phase", async () => {
    await fc.assert(
      fc.property(
        arbDagPhase.filter((p) => !isWavePhase(p)),
        arbNodeParked,
        (phase, event) => dagTransition(phase, event, minimalCtx).state === phase,
      ),
      { numRuns: 500 },
    );
  });
});

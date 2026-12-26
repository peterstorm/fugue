// `parseDagCheckpoint`: every phase the runtime can store reads back as it was,
// and one damaged field is refused by the part it is in.

import { describe, expect, it } from "bun:test";
import { nodeId } from "../index.js";
import type { DagMachineContextPersisted, DagPhase } from "../index.js";
import { parseDagCheckpoint } from "../advanced.js";
import { GENESIS_TRANSITIONS } from "../state-machine/transition-ordinal.js";
import { nonEmptyString } from "../types/non-empty-string.js";
import { freshnessExecutionEpoch } from "../types/witness.js";
import { nonRetriable } from "./_non-retriable.js";

const NODE = nodeId("review");
const GATE = { nodeId: NODE, output: null, prompt: nonEmptyString("Approve?"), pendingReviews: [nodeId("next")], wave: 1 };
const PHASES: { readonly [Kind in DagPhase["kind"]]: Extract<DagPhase, { readonly kind: Kind }> } = {
  pending: { kind: "pending" },
  running: { kind: "running", wave: 0 },
  "awaiting-human": { kind: "awaiting-human", ...GATE },
  suspended: { kind: "suspended", ...GATE },
  retrying: { kind: "retrying", wave: 0, nodeId: NODE, attempt: 1, nextDelayMs: 0 },
  "retrying-hook": { kind: "retrying-hook", ...GATE, attempt: 1, nextDelayMs: 0 },
  parked: { kind: "parked", wave: 0, nodeId: NODE, error: nonRetriable({ kind: "aborted", reason: "test" }) },
  succeeded: { kind: "succeeded", output: null },
  failed: { kind: "failed", error: { kind: "aborted", reason: "test" } },
};
const context: DagMachineContextPersisted = {
  waves: [[NODE]], edges: [], unconditionalAdj: new Map(), outputNodeId: NODE, retries: new Map(), retryConfigs: new Map(),
  defaultRetryLimit: undefined, retryLimits: undefined, humanReviewNodeIds: new Set(), humanReviewPrompts: new Map(),
  activeNodeIds: new Set(), confidenceByNode: new Map(), outputs: new Map(), initialInput: null, priorWitnesses: new Map(),
  freshnessCompletedNodeIds: new Set(), freshnessExecutionEpoch: freshnessExecutionEpoch(0),
};
const HOSTILE: Readonly<Record<string, unknown>> = {
  wave: -1, nodeId: "not a node id", attempt: 0, nextDelayMs: 0.5, prompt: "  ", pendingReviews: ["not a node id"], error: { kind: "bogus" },
};

describe("parseDagCheckpoint", () => {
  for (const state of Object.values(PHASES)) {
    it(`reads back a ${state.kind} phase, and refuses it with any one field missing or invalid`, () => {
      const checkpoint = { state, context, transitions: 7 };
      expect(parseDagCheckpoint(checkpoint)).toEqual({ ok: true, value: checkpoint } as never);
      for (const field of Object.keys(state).filter((name) => name !== "kind")) {
        const { [field]: _removed, ...missing } = state as unknown as Record<string, unknown>;
        const damaged = field in HOSTILE ? [missing, { ...state, [field]: HOSTILE[field] }] : [missing];
        for (const bad of damaged) expect(parseDagCheckpoint({ ...checkpoint, state: bad })).toEqual({ ok: false, error: "state" });
      }
    });
  }

  it("refuses a parked phase whose error a retry would clear: a wave never parks on one", () => {
    const state = { ...PHASES.parked, error: { kind: "transient", nodeId: NODE, message: "blip" } };
    expect(parseDagCheckpoint({ state, context })).toEqual({ ok: false, error: "state" });
  });

  it("names the damaged part, and reads a missing ordinal as genesis", () => {
    const state = PHASES.pending;
    expect(parseDagCheckpoint({ state, context })).toMatchObject({ ok: true, value: { transitions: GENESIS_TRANSITIONS } });
    const error = (value: unknown) => {
      const parsed = parseDagCheckpoint(value);
      return parsed.ok ? null : parsed.error;
    };
    expect([null, [], "text"].map(error)).toEqual(["envelope", "envelope", "envelope"]);
    expect([null, [], { kind: "bogus" }].map((bad) => error({ state: bad, context }))).toEqual(["state", "state", "state"]);
    expect(error({ state, context, transitions: -1 })).toBe("transitions");
    expect(error({ state, context: { ...context, waves: null } })).toBe("context");
  });
});

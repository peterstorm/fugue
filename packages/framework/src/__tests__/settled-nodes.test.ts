// ADR-0143: a schema may change under a stored run once nothing is left to read what it describes.

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { z } from "zod";
import { compileDagToMachine } from "../dag-runtime/machine.js";
import { parseDagCheckpoint } from "../dag-runtime/checkpoint-envelope.js";
import { persistDagContext, wrapDagJobLike, type PersistedDagContext } from "../dag-runtime/persistence.js";
import { runDagStatefulOutcome } from "../dag-runtime/run-dag-stateful.js";
import { settledNodesOf } from "../dag-runtime/settled-nodes.js";
import type { DagMachineContextPersisted, DagPhase, HumanReviewOutcome } from "../dag-runtime/types.js";
import { defineDagFromArray } from "../executor/define-dag.js";
import { createTransformNode } from "../nodes/transform.js";
import { withHumanReview } from "../nodes/human-review.js";
import { createInMemoryJob } from "../queue/in-memory-job.js";
import { fromJson, toJson } from "../state-machine/serialize.js";
import type { DagDef } from "../types/dag.js";
import type { ObserverEvent } from "../types/events.js";
import { frameworkError } from "../types/error-factories.js";
import { formatFrameworkError, isNonRetriable } from "../types/errors.js";
import { DAG_INPUT, type NodeId } from "../types/ids.js";
import { asNonEmptyString } from "../types/non-empty-string.js";
import { ok } from "../types/result.js";
import { testNodeContext } from "./_context-factories.js";
import { D, N, R } from "./_id-helpers.js";

type AnyNode = DagDef["nodes"][number];
type Edge = readonly [from: string, to: string];

/** What a node returns names the version it was written under. */
const versioned = (version: number) => z.object({ version: z.literal(version), by: z.string() });
const anyVersion = z.object({ version: z.number(), by: z.string() });

interface Shape {
  readonly ids: readonly string[];
  readonly edges: readonly Edge[];
  readonly gates: readonly string[];
  /** Nodes whose output has version 2, and version 1 otherwise. */
  readonly changed?: readonly string[];
  /** Without a declared output node, the run returns what the last step returned. */
  readonly declaresOutput?: boolean;
  /** A tolerant reader accepts any version, so its own schema does not change with what it reads. */
  readonly tolerant?: boolean;
}

interface Read { readonly node: string; readonly from: string; readonly version: unknown }

/** `reads` collects what each node was given of each source, as it ran. */
const dagOf = ({ ids, edges, gates, changed = [], declaresOutput = true, tolerant = false }: Shape, reads: Read[] = []): DagDef => {
  const versionOf = (id: string): number => (changed.includes(id) ? 2 : 1);
  const nodeOf = (id: string): AnyNode => {
    const sources = edges.filter(([, to]) => to === id).map(([from]) => from);
    const single = sources.length === 1 ? sources[0] : undefined;
    const schemaOf = (from: string) => (tolerant ? anyVersion : versioned(versionOf(from)));
    const outputs = sources.map((from) => [from, from === DAG_INPUT ? z.object({}) : schemaOf(from)] as const);
    const node = createTransformNode({
      id,
      inputSchema: single === undefined ? z.object(Object.fromEntries(outputs)) : outputs[0]?.[1] ?? z.object({}),
      outputSchema: versioned(versionOf(id)),
      transform: (given: unknown) => {
        const bySource = single === undefined ? given as Record<string, { version?: unknown }> : { [single]: given as { version?: unknown } };
        for (const [from, value] of Object.entries(bySource)) reads.push({ node: id, from, version: value.version });
        return ok({ version: versionOf(id), by: id });
      },
    } as never) as unknown as AnyNode;
    return gates.includes(id) ? withHumanReview(node, { prompt: "Go on?" }) : node;
  };
  return defineDagFromArray({
    id: "steps",
    nodes: ids.map(nodeOf) as never,
    edges: edges.map(([from, to]) => ({ from, to })) as never,
    ...(declaresOutput && { outputNodeId: ids[ids.length - 1]! }),
  });
};

/** read -> show (gate) -> merge: the merge desk. */
const DESK: Shape = {
  ids: ["read", "show", "merge"],
  edges: [[DAG_INPUT, "read"], ["read", "show"], ["show", "merge"]],
  gates: ["show"],
};

type Job = ReturnType<typeof createInMemoryJob<DagPhase, DagMachineContextPersisted>>;

const drive = async (dag: DagDef, job: Job, answer: () => HumanReviewOutcome) => {
  const events: ObserverEvent[] = [];
  const ctx = testNodeContext({ runId: R("run-1"), dagId: D("steps"), observer: { observe: (event) => { events.push(event); } } });
  const outcome = await runDagStatefulOutcome(dag, {}, ctx, { jobLike: job, onHumanReview: async () => answer() });
  return { outcome, recorded: events.flatMap((e) => (e.type === "behaviour-changed" ? [`${e.nodeId}.${e.field}`] : [])) };
};

const pending = (): HumanReviewOutcome => ({ kind: "pending" });
const approve = (): HumanReviewOutcome => ({ kind: "approve", actor: "ann" });
/** Send the run back to each of `targets` in turn, one review at a time, then answer `after`. */
const rerouteTo = (targets: readonly string[], after: () => HumanReviewOutcome) => {
  const left = [...targets];
  return (): HumanReviewOutcome => {
    const target = left.shift();
    return target === undefined ? after() : { kind: "reroute", targetNodeId: N(target), actor: "ann" };
  };
};

/** A run of `shape` that waits at its first gate, as a store gives it back. */
const park = async (shape: Shape): Promise<Job> => {
  const dag = dagOf(shape);
  const compiled = compileDagToMachine(dag, {});
  if (!compiled.ok) throw new Error("compile failed");
  const job = createInMemoryJob<DagPhase, DagMachineContextPersisted>({
    state: compiled.value.initialState, context: persistDagContext(compiled.value.initialContext, dag, null),
  });
  const { outcome } = await drive(dag, job, pending);
  if (!outcome.ok || outcome.value.kind !== "suspended") throw new Error(`expected a parked run, got ${JSON.stringify(outcome)}`);
  return stored(job);
};

/** Through the serialized form and the parser of the host. */
const stored = (job: Job): Job => {
  const parsed = parseDagCheckpoint(fromJson(toJson(job.data)));
  if (!parsed.ok) throw new Error(`corrupt: ${parsed.error}`);
  return createInMemoryJob<DagPhase, DagMachineContextPersisted>({ resumed: parsed.value });
};
const outdatedIn = (job: Job): readonly string[] => [...((job.data.context as PersistedDagContext).outdatedOutputNodeIds ?? [])];

describe("settledNodesOf", () => {
  const context = {
    waves: [[N("a"), N("b")], [N("c")], [N("d")]],
    edges: [["a", "c"], ["b", "d"], ["c", "d"]].map(([from, to]) => ({ from: N(from!), to: N(to!), kind: "unconditional" as const })),
    outputNodeId: N("d"),
  };
  const gate = { nodeId: N("c"), output: null, prompt: asNonEmptyString("Go on?")!, pendingReviews: [], wave: 1 };
  const error = frameworkError.aborted("stopped");
  if (!isNonRetriable(error)) throw new Error("an aborted run is not retried");
  const none = { ran: [], read: [] };
  const first = { ran: ["a", "b"], read: [] };
  const second = { ran: ["a", "b", "c"], read: ["a"] };

  it.each<[DagPhase, { ran: readonly string[]; read: readonly string[] }]>([
    [{ kind: "pending" }, none],
    [{ kind: "running", wave: 0 }, none],
    [{ kind: "running", wave: 1 }, first],
    [{ kind: "retrying", wave: 1, nodeId: N("c"), attempt: 1, nextDelayMs: 0 }, first],
    [{ kind: "parked", wave: 1, nodeId: N("c"), error }, first],
    [{ kind: "awaiting-human", ...gate }, second],
    [{ kind: "suspended", ...gate }, second],
    [{ kind: "retrying-hook", ...gate, attempt: 1, nextDelayMs: 0 }, second],
    [{ kind: "succeeded", output: null }, { ran: ["a", "b", "c", "d"], read: ["a", "b", "c"] }],
    [{ kind: "failed", error }, none],
  ])("%j", (state, expected) => {
    const { ran, read } = settledNodesOf(state, context);
    expect({ ran: [...ran].sort(), read: [...read].sort() } as unknown).toEqual(expected);
  });

  it("never counts what the run returns as read", () => {
    const done: DagPhase = { kind: "succeeded", output: null };
    expect([...settledNodesOf(done, { ...context, outputNodeId: N("a") }).read].sort()).toEqual([N("b"), N("c")]);
    expect(settledNodesOf(done, { ...context, outputNodeId: undefined }).read.has(N("d"))).toBe(false);
  });
});

describe("a parked run whose finished steps changed", () => {
  it("continues when only a step that everything has read changed, and records it", async () => {
    const job = await park(DESK);
    const { outcome, recorded } = await drive(dagOf({ ...DESK, changed: ["read"] }), job, approve);
    expect(outcome.ok && outcome.value.kind).toBe("completed");
    expect(recorded).toEqual(["read.output", "show.input"]);
    expect((job.data.context as PersistedDagContext).__behaviourChanges?.map(({ field }) => field)).toEqual(["output", "input"]);
  });

  it.each([
    ["the step that waits, which the next one reads", "show", ["show.output", "merge.input"]],
    ["the step that has not run, whose output is the result", "merge", ["merge.output"]],
  ])("is refused for %s", async (_what, changed, fields) => {
    const reads: Read[] = [];
    const { outcome } = await drive(dagOf({ ...DESK, changed: [changed] }, reads), await park(DESK), approve);
    if (outcome.ok || outcome.error.kind !== "checkpoint-version-mismatch") throw new Error("expected a refusal");
    expect(outcome.error.changes?.map(({ nodeId, field }) => `${nodeId}.${field}`).sort()).toEqual([...fields].sort());
    expect(reads).toEqual([]);
  });

  it("is refused for a gate that was removed, although its step ran", async () => {
    const { outcome } = await drive(dagOf({ ...DESK, gates: [] }), await park(DESK), approve);
    expect(!outcome.ok && outcome.error.kind).toBe("checkpoint-version-mismatch");
  });

  it("does not let a reroute read the old output, and says where to go instead", async () => {
    const { outcome } = await drive(dagOf({ ...DESK, changed: ["read"] }), await park(DESK), rerouteTo(["show"], approve));
    if (outcome.ok) throw new Error("expected a refusal");
    expect(outcome.error).toMatchObject({ kind: "retry-exhausted", attempts: 1, rootErrorKind: "node-crash" });
    expect(formatFrameworkError(outcome.error)).toContain("what 'read' returned before its output schema changed. Reroute to 'read' or an earlier node");
  });

  it("remembers the old output over another restart, and forgets it once the step ran again", async () => {
    const changed = dagOf({ ...DESK, changed: ["read"] });
    const first = await park(DESK);
    expect((await drive(changed, first, pending)).recorded).toEqual(["read.output", "show.input"]);
    const restarted = stored(first);
    expect(outdatedIn(restarted)).toEqual(["read"]);
    expect((await drive(changed, stored(first), rerouteTo(["show"], approve))).outcome.ok).toBe(false);

    const again = await drive(changed, restarted, rerouteTo(["read"], pending));
    expect(again.outcome.ok && again.outcome.value.kind).toBe("suspended");
    expect(outdatedIn(restarted)).toEqual([]);
    expect((await drive(changed, stored(restarted), rerouteTo(["show"], approve))).outcome.ok).toBe(true);
  });

  it("does not bring it back into a job that is read again after the write that dropped it", async () => {
    const wrapped = wrapDagJobLike(await park(DESK), dagOf({ ...DESK, changed: ["read"] }), R("run-1"), null);
    if (!wrapped.ok) throw new Error("expected the resume to be accepted");
    const { job } = wrapped.value;
    expect([...(job.data.context.outdatedOutputNodeIds ?? [])]).toEqual([N("read")]);
    await job.updateData({ ...job.data, context: { ...job.data.context, outdatedOutputNodeIds: new Set() } });
    expect([...(job.data.context.outdatedOutputNodeIds ?? [])]).toEqual([]);
  });

  it("forgets it within one resume too", async () => {
    const { outcome } = await drive(dagOf({ ...DESK, changed: ["read"] }), await park(DESK), rerouteTo(["read", "show"], approve));
    expect(outcome.ok && outcome.value.kind).toBe("completed");
  });

  it("does not let a reroute put the old output before a predicate", async () => {
    const routed = (version: number): DagDef => {
      const schema = versioned(version);
      const step = (id: string, input: z.ZodType, output: z.ZodType, value: unknown): AnyNode =>
        createTransformNode({ id, inputSchema: input, outputSchema: output, transform: () => ok(value) } as never) as unknown as AnyNode;
      return defineDagFromArray({
        id: "steps",
        nodes: [
          step("read", z.object({}), schema, { version, by: "read" }),
          step("yes", schema, z.string(), "yes"),
          step("no", schema, z.string(), "no"),
          withHumanReview(step("show", z.object({ yes: z.string().optional(), no: z.string().optional() }), z.string(), "shown"), { prompt: "Go on?" }),
          step("merge", z.string(), z.string(), "merged"),
        ] as never,
        edges: [
          { from: DAG_INPUT, to: "read" },
          { from: "read", to: "yes", when: { label: "is-yes", version: 1, check: () => true } },
          { from: "read", to: "no", kind: "default" },
          { from: "yes", to: "show" }, { from: "no", to: "show" }, { from: "show", to: "merge" },
        ] as never,
        outputNodeId: "merge",
      });
    };
    const compiled = compileDagToMachine(routed(1), {});
    if (!compiled.ok) throw new Error("compile failed");
    const job = createInMemoryJob<DagPhase, DagMachineContextPersisted>({
      state: compiled.value.initialState, context: persistDagContext(compiled.value.initialContext, routed(1), null),
    });
    await drive(routed(1), job, pending);
    // `show` reads neither, but the branch would be chosen again from what `read` returned.
    const { outcome } = await drive(routed(2), stored(job), rerouteTo(["show"], approve));
    expect(!outcome.ok && formatFrameworkError(outcome.error)).toContain("what 'read' returned before its output schema changed");
  });

  it("rejects a stored list that is not a set of node ids", async () => {
    const { data } = await park(DESK);
    const withList = (outdatedOutputNodeIds: unknown) => parseDagCheckpoint({ ...data, context: { ...data.context, outdatedOutputNodeIds } });
    expect(withList(new Set<NodeId>([N("read")])).ok).toBe(true);
    expect(withList(["read"]).ok).toBe(false);
    expect(withList(new Set(["not an id!"])).ok).toBe(false);
  });
});

describe("over any DAG, gate, change and reroute", () => {
  /** Three to six nodes, each reading one or two of the three before it, or the input. Late gates and few changes, so that many runs continue. */
  const shapes = fc.integer({ min: 3, max: 6 }).chain((count) => {
    const ids = Array.from({ length: count }, (_, i) => `n${i}`);
    const sourcesOf = (i: number) => (i < 2 ? fc.constant<string[]>([]) : fc.subarray(ids.slice(Math.max(0, i - 3), i), { minLength: 1, maxLength: 2 }));
    return fc.record({
      sources: fc.tuple(...ids.map((_, i) => sourcesOf(i))),
      gates: fc.subarray(ids.slice(Math.floor(count / 2)), { minLength: 1, maxLength: 2 }),
      changed: fc.subarray(ids, { minLength: 1, maxLength: 2 }),
      declaresOutput: fc.boolean(),
      tolerant: fc.boolean(),
      targets: fc.array(fc.constantFrom(...ids), { maxLength: 2 }),
    }).map(({ sources, ...rest }) => ({
      ...rest,
      ids,
      edges: sources.flatMap((from, i): Edge[] => (from.length === 0 ? [[DAG_INPUT, ids[i]!]] : from.map((source) => [source, ids[i]!]))),
    }));
  });

  it("nothing after the resume is given an output of the old version: no step, and not the caller", async () => {
    const seen = { refused: 0, completed: 0, completedAfterReroute: 0, rerouteRefused: 0 };
    await fc.assert(fc.asyncProperty(shapes, async ({ changed, targets, ...shape }) => {
      const reads: Read[] = [];
      const live = dagOf({ ...shape, changed }, reads);
      const { outcome } = await drive(live, await park(shape), rerouteTo(targets, approve));
      if (outcome.ok) seen[targets.length > 0 ? "completedAfterReroute" : "completed"] += 1;
      else if (outcome.error.kind === "checkpoint-version-mismatch") seen.refused += 1;
      else if (formatFrameworkError(outcome.error).includes("before its output schema changed")) seen.rerouteRefused += 1;
      for (const { node, from, version } of reads) {
        if (from !== DAG_INPUT) expect(`${node} <- ${from}: ${String(version)}`).toBe(`${node} <- ${from}: ${changed.includes(from) ? 2 : 1}`);
      }
      if (outcome.ok && outcome.value.kind === "completed") {
        const { by, version } = outcome.value.output as { by: string; version: number };
        expect(`${by}: ${version}`).toBe(`${by}: ${changed.includes(by) ? 2 : 1}`);
      }
      // A node that is not tolerant checks its input, so an old one that slipped through would end the run as this.
      if (!outcome.ok) expect(JSON.stringify(outcome.error)).not.toMatch(/"(kind|rootErrorKind)":"validation"/);
    }), { numRuns: 400 });
    // Each way it can end was reached, so none of the above held for want of cases.
    for (const [end, count] of Object.entries(seen)) expect(`${end}: ${count > 0}`).toBe(`${end}: true`);
  });
});

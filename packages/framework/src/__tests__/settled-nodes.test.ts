// ADR-0143: a schema may change under a stored run once nothing is left to read what it describes.

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { z } from "zod";
import { compileDagToMachine } from "../dag-runtime/machine.js";
import { parseDagCheckpoint } from "../dag-runtime/checkpoint-envelope.js";
import { persistDagContext, wrapDagJobLike, type PersistedDagContext } from "../dag-runtime/persistence.js";
import { runDagStatefulOutcome } from "../dag-runtime/run-dag-stateful.js";
import { outdatedOutputsAfter, settledNodesOf } from "../dag-runtime/settled-nodes.js";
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
import { DAG_INPUT } from "../types/ids.js";
import { asNonEmptyString } from "../types/non-empty-string.js";
import { ok } from "../types/result.js";
import { testNodeContext } from "./_context-factories.js";
import { D, N, R } from "./_id-helpers.js";

type AnyNode = DagDef["nodes"][number];
type Edge = readonly [from: string, to: string, branch?: "taken" | "default"];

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
  const branches = edges.flatMap(([, to, branch]) => (branch === undefined ? [] : [to]));
  const nodeOf = (id: string): AnyNode => {
    const sources = edges.filter(([, to]) => to === id).map(([from]) => from);
    const single = sources.length === 1 ? sources[0] : undefined;
    const schemaOf = (from: string) => (tolerant ? anyVersion : versioned(versionOf(from)));
    const inputOf = (from: string): z.ZodType => (from === DAG_INPUT ? z.object({}) : schemaOf(from));
    const outputs = sources.map((from) => [from, branches.includes(from) ? inputOf(from).optional() : inputOf(from)] as const);
    const node = createTransformNode({
      id,
      inputSchema: single === undefined ? z.object(Object.fromEntries(outputs)) : outputs[0]?.[1] ?? z.object({}),
      outputSchema: versioned(versionOf(id)),
      transform: (given: unknown) => {
        // A branch that was not taken is `undefined` here.
        const bySource = (single === undefined ? given : { [single]: given }) as Record<string, { version?: unknown } | undefined>;
        for (const [from, value] of Object.entries(bySource)) if (value !== undefined) reads.push({ node: id, from, version: value.version });
        return ok({ version: versionOf(id), by: id });
      },
    } as never) as unknown as AnyNode;
    return gates.includes(id) ? withHumanReview(node, { prompt: "Go on?" }) : node;
  };
  return defineDagFromArray({
    id: "steps",
    nodes: ids.map(nodeOf) as never,
    edges: edges.map(([from, to, branch]) => ({
      from, to,
      ...(branch === "taken" && { when: { label: "taken", version: 1, check: () => true } }),
      ...(branch === "default" && { kind: "default" }),
    })) as never,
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

/** `read` chooses `yes`; `show` (gate) reads whichever ran. */
const ROUTED: Shape = {
  ids: ["read", "yes", "no", "show", "merge"],
  edges: [[DAG_INPUT, "read"], ["read", "yes", "taken"], ["read", "no", "default"], ["yes", "show"], ["no", "show"], ["show", "merge"]],
  gates: ["show"],
};

/** first -> second -> show (gate) -> merge. */
const CHAIN: Shape = {
  ids: ["first", "second", "show", "merge"],
  edges: [[DAG_INPUT, "first"], ["first", "second"], ["second", "show"], ["show", "merge"]],
  gates: ["show"],
};

/** A run of `dag` that waits at its first gate, as a store gives it back. */
const parkDag = async (dag: DagDef): Promise<Job> => {
  const compiled = compileDagToMachine(dag, {});
  if (!compiled.ok) throw new Error("compile failed");
  const job = createInMemoryJob<DagPhase, DagMachineContextPersisted>({
    state: compiled.value.initialState, context: persistDagContext(compiled.value.initialContext, dag, null),
  });
  const { outcome } = await drive(dag, job, pending);
  if (!outcome.ok || outcome.value.kind !== "suspended") throw new Error(`expected a parked run, got ${JSON.stringify(outcome)}`);
  return stored(job);
};

/** A run of `shape` that waits at its first gate, as a store gives it back. `reads` collects what its nodes were given. */
const park = (shape: Shape, reads: Read[] = []): Promise<Job> => parkDag(dagOf(shape, reads));

/** Through the serialized form and the parser of the host. */
const stored = (job: Job): Job => {
  const parsed = parseDagCheckpoint(fromJson(toJson(job.data)));
  if (!parsed.ok) throw new Error(`corrupt: ${parsed.error}`);
  return createInMemoryJob<DagPhase, DagMachineContextPersisted>({ resumed: parsed.value });
};
const outdatedIn = (job: Job): readonly string[] => [...((job.data.context as PersistedDagContext).outdatedOutputs ?? new Map()).keys()];
const refusal = (from: string): string => `what '${from}' returned before its schema changed. Start a new run instead`;

/** read -> show (gate) -> merge, all carrying one enum (the merge desk's repositories, #238). */
const enumDagOf = (repositories: readonly [string, ...string[]]): DagDef => {
  const schema = z.object({ repository: z.enum(repositories) });
  const nodeOf = (id: string, inputSchema: z.ZodType, gate = false): AnyNode => {
    const node = createTransformNode({
      id,
      inputSchema,
      outputSchema: schema,
      transform: () => ok({ repository: repositories[0] }),
    } as never) as unknown as AnyNode;
    return gate ? withHumanReview(node, { prompt: "Go on?" }) : node;
  };
  return defineDagFromArray({
    id: "steps",
    nodes: [nodeOf("read", z.object({})), nodeOf("show", schema, true), nodeOf("merge", schema)] as never,
    edges: [
      { from: DAG_INPUT, to: "read" },
      { from: "read", to: "show" },
      { from: "show", to: "merge" },
    ] as never,
    outputNodeId: "merge",
  } as never);
};

const parkEnum = (repositories: readonly [string, ...string[]]): Promise<Job> => parkDag(enumDagOf(repositories));

describe("settledNodesOf", () => {
  const context = {
    waves: [[N("a"), N("b")], [N("c")], [N("d")]],
    edges: [["a", "c"], ["b", "d"], ["c", "d"]].map(([from, to]) => ({ from: N(from!), to: N(to!), kind: "unconditional" as const })),
    outputNodeId: N("d"),
  };
  const gate = { nodeId: N("c"), output: null, prompt: asNonEmptyString("Go on?")!, pendingReviews: [], wave: 1 };
  const error = frameworkError.aborted("stopped");
  if (!isNonRetriable(error)) throw new Error("an aborted run is not retried");
  const none = {};
  const first = { a: "over", b: "over" } as const;
  const second = { a: "read", b: "over", c: "over" } as const;

  it.each<[DagPhase, Readonly<Record<string, "over" | "read">>]>([
    [{ kind: "pending" }, none],
    [{ kind: "running", wave: 0 }, none],
    [{ kind: "running", wave: 1 }, first],
    [{ kind: "retrying", wave: 1, nodeId: N("c"), attempt: 1, nextDelayMs: 0 }, first],
    [{ kind: "parked", wave: 1, nodeId: N("c"), error }, first],
    [{ kind: "awaiting-human", ...gate }, second],
    [{ kind: "suspended", ...gate }, second],
    [{ kind: "retrying-hook", ...gate, attempt: 1, nextDelayMs: 0 }, second],
    [{ kind: "succeeded", output: null }, { a: "read", b: "read", c: "read", d: "over" }],
    [{ kind: "failed", error }, none],
  ])("%j", (state, expected) => {
    expect(Object.fromEntries(settledNodesOf(state, context))).toEqual(expected);
  });

  it("never counts what the run returns as read", () => {
    const done: DagPhase = { kind: "succeeded", output: null };
    expect(settledNodesOf(done, { ...context, outputNodeId: N("a") }).get(N("a"))).toBe("over");
    expect(settledNodesOf(done, { ...context, outputNodeId: undefined }).get(N("d"))).toBe("over");
  });
});

describe("outdatedOutputsAfter", () => {
  const output = (id: string, from: string, to: string) => ({ nodeId: N(id), field: "output", from, to });
  const outputs = new Map([[N("a"), 1], [N("b"), null]]);
  const after = (known: Record<string, string>, ...changes: Parameters<typeof outdatedOutputsAfter>[1]) =>
    Object.fromEntries(outdatedOutputsAfter(new Map(Object.entries(known).map(([id, hash]) => [N(id), hash])), changes, outputs));

  it("adds the outputs that changed to the ones it knew, each with the schema it was written under", () => {
    expect(after({ a: "v1" }, output("b", "w1", "w2"))).toEqual({ a: "v1", b: "w1" });
    expect(after({ a: "v1" }, output("a", "v2", "v3"))).toEqual({ a: "v1" });
  });

  it("drops one whose schema is back at the one it was written under", () => {
    expect(after({ a: "v1", b: "w1" }, output("a", "v2", "v1"))).toEqual({ b: "w1" });
  });

  it("marks a stored output outdated on an input schema change too, and skips a node that stored nothing", () => {
    expect(after({}, output("c", "v1", "v2"), { ...output("a", "v1", "v2"), field: "input" })).toEqual({ a: "v1" });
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

  it("continues across an enum widened in input and output schemas, and marks nothing outdated", async () => {
    const job = await parkEnum(["fugue", "loom"]);
    const widened = enumDagOf(["fugue", "loom", "reclaw"]);
    const { outcome, recorded } = await drive(widened, job, approve);
    expect(outcome.ok && outcome.value.kind).toBe("completed");
    expect(recorded).toEqual([
      "merge.input", "merge.output", "read.output", "show.input", "show.output",
    ]);
    expect(outdatedIn(job)).toEqual([]);
    expect((job.data.context as PersistedDagContext).__behaviourChanges?.every(({ widening }) => widening === "enum")).toBe(true);
  });

  it("still refuses an enum narrowed on a parked run", async () => {
    const { outcome } = await drive(enumDagOf(["fugue"]), await parkEnum(["fugue", "loom"]), approve);
    if (outcome.ok || outcome.error.kind !== "checkpoint-version-mismatch") throw new Error("expected a refusal");
    expect(outcome.error.changes?.map(({ nodeId, field }) => `${nodeId}.${field}`).sort()).toEqual([
      "merge.input", "merge.output", "show.output",
    ]);
  });

  it("lets a reroute read a widened enum's stored output", async () => {
    const job = await parkEnum(["fugue", "loom"]);
    const { outcome } = await drive(enumDagOf(["fugue", "loom", "reclaw"]), job, rerouteTo(["show"], approve));
    expect(outcome.ok && outcome.value.kind).toBe("completed");
    expect(outdatedIn(job)).toEqual([]);
  });

  it("is refused for a gate that was removed, although its step ran", async () => {
    const { outcome } = await drive(dagOf({ ...DESK, gates: [] }), await park(DESK), approve);
    expect(!outcome.ok && outcome.error.kind).toBe("checkpoint-version-mismatch");
  });

  it("does not let a reroute read the old output, and names the node that returned it", async () => {
    const { outcome } = await drive(dagOf({ ...DESK, changed: ["read"] }), await park(DESK), rerouteTo(["show"], approve));
    if (outcome.ok) throw new Error("expected a refusal");
    expect(outcome.error).toMatchObject({ kind: "node-crash", nodeId: N("read"), retriability: "non-retriable" });
    expect(formatFrameworkError(outcome.error)).toContain(refusal("read"));
  });

  it("remembers the old output over another restart, and forgets it once the step ran again", async () => {
    const changed = dagOf({ ...DESK, changed: ["read"] });
    const first = await park(DESK);
    expect((await drive(changed, first, pending)).recorded).toEqual(["read.output", "show.input"]);
    const restarted = stored(first);
    expect(outdatedIn(restarted)).toEqual(["read", "show"]);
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
    expect([...(job.data.context.outdatedOutputs?.keys() ?? [])]).toEqual([N("read"), N("show")]);
    await job.updateData({ ...job.data, context: { ...job.data.context, outdatedOutputs: new Map() } });
    expect(job.data.context.outdatedOutputs?.size).toBe(0);
  });

  it("forgets it within one resume too", async () => {
    const { outcome } = await drive(dagOf({ ...DESK, changed: ["read"] }), await park(DESK), rerouteTo(["read", "show"], approve));
    expect(outcome.ok && outcome.value.kind).toBe("completed");
  });

  it("lets a reroute pass that reads no old output, and keeps it from a later one that does", async () => {
    // A tolerant reader keeps `second`'s input schema unchanged, so only `first`'s stored output is outdated.
    const changed = dagOf({ ...CHAIN, changed: ["first"], tolerant: true });
    const job = await park({ ...CHAIN, tolerant: true });
    const again = await drive(changed, job, rerouteTo(["show"], pending));
    expect(again.outcome.ok && again.outcome.value.kind).toBe("suspended");
    expect(outdatedIn(job)).toEqual(["first"]);
    const { outcome } = await drive(changed, stored(job), rerouteTo(["second"], approve));
    expect(!outcome.ok && formatFrameworkError(outcome.error)).toContain(refusal("first"));
  });

  it("remembers the old outputs of two deploys", async () => {
    const job = await park(CHAIN);
    await drive(dagOf({ ...CHAIN, changed: ["first"] }), job, pending);
    const both = dagOf({ ...CHAIN, changed: ["first", "second"] });
    await drive(both, job, pending);
    expect(outdatedIn(job).toSorted()).toEqual(["first", "second", "show"]);
    const { outcome } = await drive(both, stored(job), rerouteTo(["second"], approve));
    expect(!outcome.ok && formatFrameworkError(outcome.error)).toContain(refusal("first"));
  });

  it("takes an output for current again after a rollback", async () => {
    const job = await park(DESK);
    await drive(dagOf({ ...DESK, changed: ["read"] }), job, pending);
    expect(outdatedIn(job)).toEqual(["read", "show"]);
    const { outcome } = await drive(dagOf(DESK), stored(job), rerouteTo(["show"], approve));
    expect(outcome.ok && outcome.value.kind).toBe("completed");
  });

  it("does not let a reroute put the old output before a predicate", async () => {
    // `show` does not read `read`, but the branch would be chosen again from what `read` returned.
    const { outcome } = await drive(dagOf({ ...ROUTED, changed: ["read"] }), await park(ROUTED), rerouteTo(["show"], approve));
    expect(!outcome.ok && formatFrameworkError(outcome.error)).toContain(refusal("read"));
  });

  it("lets a reroute pass a changed step on the branch that was not taken", async () => {
    const { outcome, recorded } = await drive(dagOf({ ...ROUTED, changed: ["no"] }), await park(ROUTED), rerouteTo(["show"], approve));
    expect(recorded).toEqual(["no.output", "show.input"]);
    expect(outcome.ok && outcome.value.kind).toBe("completed");
  });

  it("rejects a stored value that is not a map of node ids to hashes", async () => {
    const { data } = await park(DESK);
    const withValue = (outdatedOutputs: unknown) => parseDagCheckpoint({ ...data, context: { ...data.context, outdatedOutputs } }).ok;
    expect(withValue(new Map([[N("read"), "hash"]]))).toBe(true);
    expect(withValue(["read"])).toBe(false);
    expect(withValue(new Map([["not an id!", "hash"]]))).toBe(false);
    expect(withValue(new Map([[N("read"), 1]]))).toBe(false);
  });
});

/** Both have the nodes `yes` and `no`: chosen between by the first node, or two that nothing else depends on. */
const ROUTES: Readonly<Record<"routed" | "plain", readonly Edge[]>> = {
  routed: [["n0", "yes", "taken"], ["n0", "no", "default"]],
  plain: [[DAG_INPUT, "yes"], [DAG_INPUT, "no"]],
};

describe("over any DAG, gate, change and reroute", () => {
  /**
   * Three to six nodes, each reading one or two of the three before it, or the
   * input; in half of them the first node chooses what the second one reads.
   * Late gates and few changes, so that many runs continue.
   */
  const shapes = fc.integer({ min: 3, max: 6 }).chain((count) => {
    const ids = Array.from({ length: count }, (_, i) => `n${i}`);
    const sourcesOf = (i: number) => (i < 2 ? fc.constant<string[]>([]) : fc.subarray(ids.slice(Math.max(0, i - 3), i), { minLength: 1, maxLength: 2 }));
    return fc.record({
      sources: fc.tuple(...ids.map((_, i) => sourcesOf(i))),
      gates: fc.subarray(ids.slice(Math.floor(count / 2)), { minLength: 1, maxLength: 2 }),
      changed: fc.subarray([...ids, "yes", "no"], { minLength: 1, maxLength: 2 }),
      declaresOutput: fc.boolean(),
      tolerant: fc.boolean(),
      routed: fc.boolean(),
      targets: fc.array(fc.constantFrom(...ids), { maxLength: 2 }),
    }).map(({ sources, routed, ...rest }) => ({
      ...rest,
      ids: ["yes", "no", ...ids],
      edges: [
        ...ROUTES[routed ? "routed" : "plain"],
        ...sources.flatMap((from, i): Edge[] => {
          if (i === 1 && routed) return [["yes", "n1"], ["no", "n1"]];
          return from.length === 0 ? [[DAG_INPUT, ids[i]!]] : from.map((source) => [source, ids[i]!]);
        }),
      ],
    }));
  });

  it("nothing after the resume is given an output of the old version: no step, and not the caller", async () => {
    const seen = { refused: 0, completed: 0, completedAfterReroute: 0, rerouteRefused: 0 };
    await fc.assert(fc.asyncProperty(shapes, async ({ changed, targets, ...shape }) => {
      const before: Read[] = [];
      const reads: Read[] = [];
      const job = await park(shape, before);
      const { outcome } = await drive(dagOf({ ...shape, changed }, reads), job, rerouteTo(targets, approve));
      if (outcome.ok) seen[targets.length > 0 ? "completedAfterReroute" : "completed"] += 1;
      else if (outcome.error.kind === "checkpoint-version-mismatch") seen.refused += 1;
      else if (formatFrameworkError(outcome.error).includes("before its schema changed")) {
        seen.rerouteRefused += 1;
        // It names one node whose stored output was written before a schema changed and was not pruned by the reroute.
        const errorLine = formatFrameworkError(outcome.error);
        const named = shape.ids.filter((id) => errorLine.includes(refusal(id)));
        expect(before.map(({ node }) => node)).toEqual(expect.arrayContaining(named));
        expect(named).toHaveLength(1);
      }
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

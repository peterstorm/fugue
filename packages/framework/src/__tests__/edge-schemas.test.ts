import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { analyzeDag } from "../cli/lint-checks.js";
import { DagDefinitionError, defineDagFromArray } from "../executor/define-dag.js";
import { createSourceNode } from "../nodes/fetch.js";
import { createCollectMapNode, createMapNode } from "../nodes/map.js";
import { createTransformNode } from "../nodes/transform.js";
import { checkEdgeSchemas } from "../shared/edge-schemas.js";
import type { DagDef, EdgeDefRawInput } from "../types/dag.js";
import { DAG_INPUT } from "../types/ids.js";
import { ok } from "../types/result.js";

type Node = DagDef["nodes"][number];

const step = (id: string, inputSchema: z.ZodType, outputSchema: z.ZodType = z.object({ done: z.boolean() })): Node =>
  createTransformNode({ id, inputSchema, outputSchema, transform: () => ok(undefined) });
const source = (id: string, outputSchema: z.ZodType): Node =>
  createSourceNode({ id, outputSchema, fetch: async () => ok(undefined) });
const dagOf = (nodes: readonly Node[], edges: readonly EdgeDefRawInput[], outputNodeId = nodes.at(-1)!.id): DagDef =>
  defineDagFromArray({ id: "d", nodes, edges, outputNodeId });

const mismatches = (dag: DagDef, request?: z.ZodType) =>
  analyzeDag(dag, request).errors.flatMap((e) =>
    e.kind === "edge-schema-mismatch" ? [`${e.sources.join("+")} -> ${e.nodeId} at ${e.path.join(".")}: ${e.rejects}`] : []);

const definitionError = (define: () => unknown): DagDefinitionError => {
  try {
    define();
  } catch (error) {
    if (error instanceof DagDefinitionError) return error;
    throw error;
  }
  throw new Error("expected defineDag to throw");
};

const Total = z.object({ total: z.string() });
const always = { label: "always", version: 1, check: () => true };

describe("a single edge", () => {
  it("defineDag refuses one that no value can cross, naming both nodes and the path", () => {
    const error = definitionError(() =>
      dagOf([source("invoice", Total), step("pay", z.object({ amount: z.number() }))], [{ from: "invoice", to: "pay" }]));
    expect(error.message).toContain("edge 'invoice' -> 'pay': schemas do not fit at 'amount' — required key is never produced");
    expect(error.detail).toMatchObject({ kind: "validation", nodeId: "pay", path: "amount" });
  });

  it("one that refuses only some values loads, and lint reports it", () => {
    const dag = dagOf(
      [source("find", z.object({ hit: z.string().nullable() })), step("use", z.object({ hit: z.string() }))],
      [{ from: "find", to: "use" }]);
    expect(mismatches(dag)).toEqual(["find -> use at hit: some"]);
  });

  it("one that depends on a refinement is counted, not reported", () => {
    const dag = dagOf([source("a", z.object({ n: z.number() })), step("b", z.object({ n: z.number().positive() }))], [{ from: "a", to: "b" }]);
    expect(analyzeDag(dag)).toMatchObject({ errors: [], edgeSchemas: { compatible: 0, unknown: 1 } });
  });

  it("a sole conditional edge delivers the bare value", () => {
    const classify = source("classify", z.object({ kind: z.string() }));
    const dag = dagOf([classify, step("yes", z.object({ kind: z.string() })), step("no", z.object({ kind: z.string() }))], [
      { from: "classify", to: "yes", when: always },
      { from: "classify", to: "no", kind: "default" },
    ]);
    expect(analyzeDag(dag)).toMatchObject({ errors: [], edgeSchemas: { compatible: 2, unknown: 0 } });
  });
});

describe("the DAG input", () => {
  const dag = dagOf([step("only", z.object({ id: z.number() }))], [{ from: DAG_INPUT, to: "only" }]);

  it("is checked against the registration's schema, which only lint knows", () => {
    expect(mismatches(dag, z.object({ id: z.string() }))).toEqual(["$input -> only at id: every"]);
    expect(mismatches(dag, z.object({ id: z.number() }))).toEqual([]);
  });

  it("is unknown without one", () => {
    expect(analyzeDag(dag)).toMatchObject({ errors: [], edgeSchemas: { compatible: 0, unknown: 1 } });
  });
});

describe("a fan-in", () => {
  const A = z.object({ a: z.number() });
  const B = z.object({ b: z.number() });
  const join = (schema: z.ZodType) => dagOf([source("left", A), source("right", B), step("join", schema)],
    [{ from: "left", to: "join" }, { from: "right", to: "join" }]);

  it("checks each source under its own key", () => {
    expect(analyzeDag(join(z.object({ left: A, right: B }))).edgeSchemas).toEqual({ compatible: 2, unknown: 0 });
    const error = definitionError(() => join(z.object({ left: A, right: A })));
    expect(error.message).toContain("edge 'right' -> 'join': schemas do not fit at 'a'");
  });

  it("leaves a wrong key to fan-in-key-mismatch and still checks the others", () => {
    const loose = z.object({ b: z.number().nullable() });
    const dag = dagOf([source("left", A), source("right", loose), step("join", z.object({ lefty: A, right: B }))],
      [{ from: "left", to: "join" }, { from: "right", to: "join" }]);
    expect(analyzeDag(dag).errors.map((e) => e.kind)).toEqual(["fan-in-key-mismatch", "edge-schema-mismatch"]);
  });

  it("checks a schema that is not one plain object against the whole keyed value", () => {
    expect(definitionError(() => join(z.string())).message).toContain("edge 'left', 'right' -> 'join'");
    expect(analyzeDag(join(z.union([z.object({ left: A, right: B }), z.string()]))).edgeSchemas).toEqual({ compatible: 1, unknown: 0 });
  });

  it("is unknown when the object as a whole is refined", () => {
    expect(analyzeDag(join(z.object({ left: A, right: B }).refine(() => true))).edgeSchemas).toEqual({ compatible: 0, unknown: 2 });
  });

  it("requires the key of a branch that may not run to accept undefined", () => {
    const routed = (branch: z.ZodType) => dagOf(
      [source("gate", A), step("extra", A, B), step("join", z.object({ gate: branch, extra: B }))],
      [
        { from: "gate", to: "extra", kind: "default" },
        { from: "gate", to: "join", when: always },
        { from: "extra", to: "join" },
      ]);
    expect(mismatches(routed(A))).toEqual(["gate -> join at : some"]);
    expect(mismatches(routed(A.optional()))).toEqual([]);
  });
});

describe("a map", () => {
  const Item = z.object({ n: z.number() });
  const Score = z.object({ score: z.number() });
  const childOf = (input: z.ZodType, output: z.ZodType = Score) =>
    dagOf([step("score", input, output)], [{ from: DAG_INPUT, to: "score" }]);
  const collect = (over: { child?: DagDef; childOutput?: z.ZodType; collected?: z.ZodType } = {}): Node => createCollectMapNode({
    id: "fan", inputSchema: z.object({ items: z.array(Item) }), widthFrom: "items", maxWidth: 3,
    child: over.child ?? childOf(Item),
    childOutputSchema: over.childOutput ?? Score,
    collectedItemSchema: (over.collected ?? Score) as z.ZodType<unknown, unknown>,
    gather: { kind: "collect", field: "results" },
  });
  const around = (fan: Node, after: z.ZodType) =>
    dagOf([source("load", z.object({ items: z.array(Item) })), fan, step("after", after)],
      [{ from: "load", to: "fan" }, { from: "fan", to: "after" }]);
  const Results = z.object({ results: z.array(Score) });
  const Name = z.object({ name: z.string() });

  it("checks the item, child output, gather and outer edges", () => {
    expect(analyzeDag(around(collect(), Results))).toMatchObject({ errors: [], edgeSchemas: { compatible: 5, unknown: 0 } });
  });

  it.each([
    ["an item the child refuses", collect({ child: childOf(Name) }), "map 'fan' child edge '$input' -> 'score'"],
    ["a child output the map refuses", collect({ child: childOf(Item, Name) }), "map 'fan' child output -> childOutputSchema"],
    ["a gathered item the collect refuses", collect({ collected: Name }), "map 'fan' childOutputSchema -> collectedItemSchema"],
  ] as const)("lint reports %s; the DAG loads, because a map over no items works", (...[, fan, boundary]) => {
    const errors = analyzeDag(around(fan, z.unknown())).errors;
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ kind: "edge-schema-mismatch", nodeId: "fan", rejects: "some" });
    expect(errors[0]!.message).toStartWith(boundary);
  });

  it("sees through the gather to the consumer", () => {
    expect(mismatches(around(collect(), z.object({ results: z.array(Name) })))).toEqual(["fan -> after at results.[].name: some"]);
    expect(() => around(collect(), z.object({ other: z.string() }))).toThrow("schemas do not fit at 'other'");
  });

  it("cannot say what a child without a single output returns", () => {
    const child = defineDagFromArray({
      id: "c", nodes: [step("a", Item, Score), step("b", Item, Score)],
      edges: [{ from: DAG_INPUT, to: "a" }, { from: DAG_INPUT, to: "b" }],
    });
    const fan = createMapNode({
      id: "fan", inputSchema: z.object({ items: z.array(Item) }), outputSchema: Results, widthFrom: "items", maxWidth: 3,
      child, childOutputSchema: Score, reduce: (results) => ok({ results: [...results] }),
    });
    const checks = checkEdgeSchemas(dagOf([source("load", z.object({ items: z.array(Item) })), fan], [{ from: "load", to: "fan" }]));
    expect(checks.map(({ fit }) => fit.kind)).toEqual(["compatible", "compatible", "compatible", "unknown"]);
  });
});

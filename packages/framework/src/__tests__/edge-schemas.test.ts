import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import * as fc from "fast-check";
import { z } from "zod";
import { runLint } from "../cli/lint.js";
import { analyzeDag } from "../cli/lint-checks.js";
import { DagDefinitionError, defineDagFromArray } from "../executor/define-dag.js";
import { runDag } from "../executor/run-dag.js";
import { createSourceNode } from "../nodes/fetch.js";
import { createCollectMapNode, createMapNode } from "../nodes/map.js";
import { createTransformNode } from "../nodes/transform.js";
import { checkEdgeSchemas } from "../shared/edge-schemas.js";
import type { DagDef, EdgeDefRawInput } from "../types/dag.js";
import { DAG_INPUT } from "../types/ids.js";
import { ok } from "../types/result.js";
import { testNodeContext } from "./_context-factories.js";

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
    ], classify.id);
    expect(analyzeDag(dag)).toMatchObject({ errors: [], edgeSchemas: { compatible: 2, unknown: 0 } });
  });
});

describe("the DAG input", () => {
  const dag = dagOf([step("only", z.object({ id: z.number() }))], [{ from: DAG_INPUT, to: "only" }]);

  it("is checked against the registration's schema, which only lint knows", () => {
    expect(mismatches(dag, z.object({ id: z.string() }))).toEqual(["$input -> only at id: every"]);
    expect(mismatches(dag, z.object({ id: z.number() }))).toEqual([]);
  });

  it("is checked by runLint against the registration's inputSchema", async () => {
    const result = await runLint(join(__dirname, "cli/fixtures/edge-schema-mismatch.ts"));
    if (result.ok) throw new Error("expected lint to fail");
    expect(result.errors).toMatchObject([
      { kind: "edge-schema-mismatch", nodeId: "find", sources: ["$input"], path: ["id"], rejects: "some" },
      { kind: "edge-schema-mismatch", nodeId: "use", sources: ["find"], path: ["hit"], rejects: "some" },
    ]);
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

  it("cannot judge a hand-made schema, but still sees that its node may be skipped", () => {
    const handMade = { safeParse: (data: unknown) => ({ success: true, data }) } as unknown as z.ZodType;
    const routed = (extra: z.ZodType) => analyzeDag(dagOf([source("gate", A), step("extra", A, handMade), step("join", z.object({ gate: A, extra }))], [
      { from: "gate", to: "extra", kind: "default" },
      { from: "gate", to: "join", when: always },
      { from: "extra", to: "join" },
    ]));
    expect(routed(B.optional())).toMatchObject({ errors: [], edgeSchemas: { compatible: 2, unknown: 1 } });
    expect(routed(B).errors).toHaveLength(1);
  });
});

describe("a fan-in behind a router", () => {
  const A = z.object({ a: z.number() });
  const B = z.object({ b: z.number() });
  /** `gate` goes straight to `join`, or through `extra` first. */
  const detour = (gate: z.ZodType, extra: z.ZodType, extraOutput: z.ZodType = B) => dagOf(
    [source("gate", A), step("extra", A, extraOutput), step("join", z.object({ gate, extra }))],
    [
      { from: "gate", to: "extra", kind: "default" },
      { from: "gate", to: "join", when: always },
      { from: "extra", to: "join" },
    ]);
  const route = [{ from: "gate", to: "yes", when: always }, { from: "gate", to: "no", kind: "default" }] as const;

  it("refuses a required key for a node that can be skipped", () => {
    expect(mismatches(detour(A, B))).toEqual(["extra -> join at : some"]);
    expect(mismatches(detour(A, B.optional()))).toEqual([]);
  });

  it("accepts a required key for a router that always runs, whichever edge it takes", () => {
    expect(analyzeDag(detour(A, B.optional())).edgeSchemas).toEqual({ compatible: 3, unknown: 0 });
    // Its output always arrives, so a wrong type is wrong for every value.
    expect(() => detour(B.optional(), B.optional())).toThrow("edge 'gate' -> 'join': schemas do not fit");
  });

  it("refuses two branches that merge into required keys", () => {
    const merge = (key: z.ZodType) => dagOf(
      [source("gate", A), step("yes", A, B), step("no", A, B), step("join", z.object({ yes: key, no: key }))],
      [...route, { from: "yes", to: "join" }, { from: "no", to: "join" }]);
    expect(mismatches(merge(B))).toEqual(["yes -> join at : some", "no -> join at : some"]);
    expect(mismatches(merge(B.optional()))).toEqual([]);
  });

  it("accepts required keys for nodes that only run together", () => {
    const dag = dagOf(
      [source("gate", A), step("yes", A, B), step("more", B, A), step("inner", z.object({ yes: B, more: A }), B),
        step("no", A, B), step("join", z.object({ inner: B.optional(), no: B.optional() }), B),
        step("last", z.object({ gate: A, join: B }))],
      [...route, { from: "yes", to: "more" }, { from: "yes", to: "inner" }, { from: "more", to: "inner" },
        { from: "inner", to: "join" }, { from: "no", to: "join" }, { from: "gate", to: "last" }, { from: "join", to: "last" }]);
    expect(analyzeDag(dag)).toMatchObject({ errors: [], edgeSchemas: { unknown: 0 } });
  });

  it("does not let the skipped node's own schema take the `undefined`", () => {
    expect(mismatches(detour(A, B, B.default({ b: 1 })))).toEqual(["extra -> join at : some"]);
    expect(mismatches(detour(A, B, B.catch({ b: 1 })))).toEqual(["extra -> join at : some"]);
  });

  it("applies to a join that is not one plain object", () => {
    const joined = (gate: z.ZodType, extra: z.ZodType) => dagOf(
      [source("gate", A), step("extra", A, B), step("join", z.union([z.object({ gate, extra }), z.string()]))],
      [{ from: "gate", to: "extra", kind: "default" }, { from: "gate", to: "join", when: always }, { from: "extra", to: "join" }]);
    expect(mismatches(joined(A, B))).toEqual(["gate+extra -> join at extra: some"]);
    expect(mismatches(joined(A, B.optional()))).toEqual([]);
  });

  /** `count` routers in a row, each with a node only one branch runs; `join` reads the first of those. */
  const chain = (count: number, key: z.ZodType) => {
    const at = (name: string, i: number) => `${name}${i}`;
    const steps = Array.from({ length: count }, (_, i) => i);
    return dagOf(
      [source("r0", A), ...steps.flatMap((i) => [step(at("side", i), A, A), step(at("r", i + 1), z.unknown(), A)]),
        step("join", z.object({ side0: key, last: A })), step("last", A, A)].sort((a, b) => Number(a.id === "join") - Number(b.id === "join")),
      [...steps.flatMap((i): EdgeDefRawInput[] => [
        { from: at("r", i), to: at("side", i), when: always },
        { from: at("r", i), to: at("r", i + 1), kind: "default" },
        { from: at("side", i), to: at("r", i + 1) },
      ]), { from: at("r", count), to: "last" }, { from: "last", to: "join" }, { from: "side0", to: "join" }]);
  };

  it("leaves absence undecided when the routes are too many to list", () => {
    expect(mismatches(chain(3, A))).toEqual(["side0 -> join at : some"]);
    const many = analyzeDag(chain(13, A));
    expect(many.errors).toEqual([]);
    expect(many.edgeSchemas.unknown).toBeGreaterThan(0);
    expect(mismatches(chain(13, A.optional()))).toEqual([]);
    // The value itself is wrong, whether or not it can be absent.
    expect(mismatches(chain(13, B.optional()))).toEqual(["side0 -> join at b: some"]);
  });

  it("agrees with every route a real run can take", async () => {
    let absences = 0;
    await fc.assert(fc.property(routedShape, async ({ nodeCount, edges }) => {
      const choice = new Map<string, number>();
      const routed = edges.map((edge): EdgeDefRawInput => {
        const from = `n${edge.from}`;
        const to = `n${edge.to}`;
        if (edge.branch === undefined) return { from, to };
        const { index, last } = edge.branch;
        return last ? { from, to, kind: "default" }
          : { from, to, when: { label: `b${index}`, version: 1, check: () => choice.get(from) === index } };
      });
      const sourcesOf = (id: number) => edges.filter((e) => e.to === id).map((e) => `n${e.from}`);
      const received = new Map<string, unknown>();
      const nodes = (keyed: boolean) => Array.from({ length: nodeCount }, (_, id): Node => {
        const from = sourcesOf(id);
        if (from.length === 0) return createSourceNode({ id: `n${id}`, outputSchema: A, fetch: async () => ok({ a: id }) });
        const inputSchema = keyed && from.length > 1 ? z.object(Object.fromEntries(from.map((f) => [f, A]))) : z.any();
        return createTransformNode({ id: `n${id}`, inputSchema, outputSchema: A,
          transform: (input) => { received.set(`n${id}`, input); return ok({ a: id }); } });
      });
      const define = (keyed: boolean) => defineDagFromArray({ id: "d", nodes: nodes(keyed), edges: routed });
      const reported = new Set(mismatches(define(true)).map((m) => m.replace(/ at .*/, "")));

      const runnable = define(false);
      const observed = new Set<string>();
      const branchCounts = Array.from({ length: nodeCount }, (_, id) => edges.filter((e) => e.from === id && e.branch !== undefined).length);
      const routes = branchCounts.reduce<readonly (readonly number[])[]>(
        (all, n) => all.flatMap((r) => Array.from({ length: Math.max(n, 1) }, (_, i) => [...r, i])), [[]]);
      for (const picks of routes) {
        picks.forEach((pick, id) => choice.set(`n${id}`, pick));
        received.clear();
        const outcome = await runDag(runnable, {}, testNodeContext({}));
        expect(outcome.ok).toBe(true);
        for (const [id, input] of received) {
          const from = sourcesOf(Number(id.slice(1)));
          if (from.length < 2) continue;
          for (const f of from) if ((input as Record<string, unknown>)[f] === undefined) observed.add(`${f} -> ${id}`);
        }
      }
      absences += observed.size;
      expect([...reported].sort()).toEqual([...observed].sort());
    }), { numRuns: 60 });
    // Not vacuous. The draw is random (about 32, seen as low as 16), so the bar is well below.
    expect(absences).toBeGreaterThan(5);
  });
});

/** Forward edges between at most six nodes; a router's edges are all branches, the last one its default. */
const routedShape = fc.integer({ min: 3, max: 6 }).chain((nodeCount) =>
  fc.tuple(...Array.from({ length: nodeCount - 1 }, (_, from) => fc.record({
    from: fc.constant(from),
    targets: fc.subarray(Array.from({ length: nodeCount - from - 1 }, (_, i) => from + i + 1), { minLength: 1, maxLength: Math.min(3, nodeCount - from - 1) }),
    guarded: fc.nat({ max: 3 }),
  }))).map((outs) => ({
    nodeCount,
    edges: outs.flatMap(({ from, targets, guarded }) => {
      // Fewer than two branches cannot route; the remaining targets are unconditional.
      const branches = guarded < 2 ? 0 : Math.min(guarded, targets.length);
      return targets.map((to, index) => ({
        from, to, branch: branches >= 2 && index < branches ? { index, last: index === branches - 1 } : undefined,
      }));
    }),
  })));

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
  ] as const)("lint reports %s; the DAG loads, because a map over no items works", (_label, fan, boundary) => {
    const errors = analyzeDag(around(fan, z.unknown())).errors;
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ kind: "edge-schema-mismatch", nodeId: "fan", rejects: "some" });
    expect(errors[0]!.message).toStartWith(boundary);
  });

  it("says which map holds the sources it names", () => {
    const located = (fan: Node) => analyzeDag(around(fan, z.unknown())).errors.flatMap((e) =>
      e.kind === "edge-schema-mismatch" ? [[e.nodeId, e.sources, e.sourcesInside].map(String)] : []);
    expect(located(collect({ child: childOf(Item, Name) }))).toEqual([["fan", "score", "fan"]]);
    expect(located(collect({ child: childOf(Name) }))).toEqual([["fan", "$input", "fan"]]);
    expect(located(collect({ collected: Name }))).toEqual([["fan", "fan", ""]]);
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

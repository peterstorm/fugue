import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { z } from "zod";
import {
  BEHAVIOUR_MANIFEST_VERSION,
  type MAP_FIELD_EFFECTS,
  type NODE_FIELD_EFFECTS,
  behaviourManifest,
  diffBehaviour,
  keepKnownPrompts,
  manifestContractHash,
  parseBehaviourManifest,
  resumeContractHash,
  unresolvedPrompts,
} from "../checkpoint/behaviour-manifest.js";
import { dagFingerprint } from "../checkpoint/fingerprint.js";
import { defineDagFromArray } from "../executor/define-dag.js";
import { schemaContractHash, schemaShapeHash } from "../llm/schema-identity.js";
import { withHumanReview } from "../nodes/human-review.js";
import { createLlmNode, type LlmNodeConfig } from "../nodes/llm.js";
import { createLlmWithToolsNode, type LlmWithToolsNodeConfig } from "../nodes/llm-with-tools.js";
import { createMapNode } from "../nodes/map.js";
import { createTransformNode } from "../nodes/transform.js";
import type { DagDef } from "../types/dag.js";
import { DAG_INPUT, nodeId } from "../types/ids.js";
import type { ToolDef } from "../types/llm.js";
import { toolName } from "../llm/tools.js";
import type { LlmBehaviour } from "../types/llm-behaviour.js";
import type { PromptAccess } from "../types/node.js";
import { ok } from "../types/result.js";
import { confidence } from "../types/confidence.js";
import { resourceName } from "../types/witness.js";

type AnyNode = DagDef["nodes"][number];

const one = (node: AnyNode): DagDef =>
  defineDagFromArray({ id: "d", nodes: [node], edges: [{ from: DAG_INPUT, to: node.id }], outputNodeId: node.id });

const text = z.object({ text: z.string() });
const transform = (over: Partial<Record<string, unknown>> = {}, id = "n"): AnyNode => ({
  ...createTransformNode({ id, inputSchema: text, outputSchema: text, transform: (v) => ok(v) }),
  ...over,
}) as AnyNode;

const promptsOf = (entries: Readonly<Record<string, string>>): PromptAccess => ({ get: (name) => entries[name] ?? null });
const prompts = promptsOf({ p: "template v1" });

const llmConfig: LlmNodeConfig<z.infer<typeof text>, z.infer<typeof text>> = {
  id: "n", inputSchema: text, outputSchema: text, promptName: "p", model: "m1", buildInput: () => ({}),
};
const llm = (over: Partial<typeof llmConfig> = {}): AnyNode =>
  createLlmNode({ ...llmConfig, ...over } as typeof llmConfig) as unknown as AnyNode;

const tool = (over: Partial<ToolDef<unknown, unknown>> = {}): ToolDef<unknown, unknown> => ({
  name: toolName("search"), description: "Search", inputSchema: z.unknown(), outputSchema: z.unknown(), sideEffects: { kind: "none" }, run: async () => null, ...over,
});
const toolConfig: LlmWithToolsNodeConfig<z.infer<typeof text>, z.infer<typeof text>> = {
  id: "n", inputSchema: text, outputSchema: text, model: "m1", tools: [tool()], buildUser: (v) => v.text,
};
const tools = (over: Partial<typeof toolConfig> = {}): AnyNode =>
  createLlmWithToolsNode({ ...toolConfig, ...over } as typeof toolConfig) as unknown as AnyNode;

const fan = (over: { childOutputSchema?: z.ZodType<number>; widthFrom?: string; maxWidth?: number; child?: AnyNode | DagDef; childConcurrency?: number } = {}): AnyNode =>
  createMapNode({
    id: "fan",
    inputSchema: z.object({ items: z.array(text), others: z.array(text) }),
    outputSchema: z.array(z.number()),
    widthFrom: over.widthFrom ?? "items",
    maxWidth: over.maxWidth ?? 5,
    childConcurrency: over.childConcurrency,
    child: over.child !== undefined && "nodes" in over.child ? over.child : one(over.child ?? transform({}, "child")),
    childOutputSchema: (over.childOutputSchema ?? z.any()) as z.ZodType<number>,
    reduce: () => ok([]),
  } as never) as unknown as AnyNode;

const diffOf = (before: AnyNode, after: AnyNode, promptsAfter: PromptAccess | null = prompts) =>
  diffBehaviour(behaviourManifest(one(before), prompts), behaviourManifest(one(after), promptsAfter));
const fieldsOf = (changes: readonly { readonly field: string }[]): readonly string[] => changes.map(({ field }) => field);

// ── One case per manifest field ─────────────────────────────────────────────

const other = z.object({ text: z.number() });
const gated = withHumanReview(transform(), { prompt: "Approve?" });

/** The outcome is stated here, not read from the table under test. */
type FieldCase = readonly [outcome: "refuse" | "record", before: AnyNode, after: AnyNode];

const NODE_CASES = {
  kind: ["refuse", transform(), transform({ kind: "guardrail" })],
  input: ["refuse", transform(), transform({ inputSchema: other })],
  output: ["refuse", transform(), transform({ outputSchema: other })],
  gate: ["refuse", gated, transform()],
  gatePrompt: ["record", gated, withHumanReview(transform(), { prompt: "Approve the refund?" })],
  sideEffect: ["refuse",
    transform({ sideEffects: { kind: "writes", safeToRepeat: "test fixture", resource: resourceName("pg:orders") } }),
    transform({ sideEffects: { kind: "writes", safeToRepeat: "test fixture", resource: resourceName("pg:refunds") } }),
  ],
  externalResource: ["record",
    transform({ sideEffects: { kind: "external-call", safeToRepeat: "test fixture", resource: resourceName("api:v1") } }),
    transform({ sideEffects: { kind: "external-call", safeToRepeat: "test fixture", resource: resourceName("api:v2") } }),
  ],
  confidence: ["refuse", transform(), transform({ confidence: { mode: "value", extract: () => confidence("high", "heuristic", "x") } })],
} as const satisfies Record<keyof typeof NODE_FIELD_EFFECTS, FieldCase>;

describe("each node field changes the manifest and gets its classified outcome", () => {
  for (const [field, [effect, before, after]] of Object.entries(NODE_CASES)) {
    it(`${field}: ${effect}`, () => {
      const diff = diffOf(before, after);
      expect(fieldsOf(effect === "refuse" ? diff.refused : diff.recorded)).toEqual([field]);
      expect(effect === "refuse" ? diff.recorded : diff.refused).toEqual([]);
      expect([...diff.refused, ...diff.recorded][0]?.nodeId as string).toBe("n");
    });
  }

  it("another read resource, or a write where there was a read, refuses", () => {
    const effect = (kind: string, resource: string) => transform({
      sideEffects: { kind, resource: resourceName(resource), ...(kind === "writes" ? { safeToRepeat: "test fixture" } : {}) },
    });
    const reads = effect("reads", "pg:orders");
    expect(fieldsOf(diffOf(reads, effect("reads", "pg:refunds")).refused)).toEqual(["sideEffect"]);
    expect(fieldsOf(diffOf(reads, effect("writes", "pg:orders")).refused)).toEqual(["sideEffect"]);
  });

  it("adding a gate refuses too: the stored run would skip it", () => {
    expect(fieldsOf(diffOf(transform(), gated).refused)).toEqual(["gate"]);
  });

  it("a gate's deadline is no change, whether it is added, moved or removed (ADR-0144)", () => {
    const [hour, day] = [3_600_000, 86_400_000].map((decideWithinMs) => withHumanReview(transform(), { prompt: "Approve?", decideWithinMs }));
    for (const [before, after] of [[gated, hour], [hour, day], [day, gated]] as const) {
      expect(diffOf(before!, after!)).toEqual({ refused: [], recorded: [] });
    }
  });
});

const LLM_CASES = {
  "llm.model": [llm(), llm({ model: "m2" })],
  "llm.prompt": [llm(), llm({ system: "Be terse." })],
  "llm.thinking": [llm(), llm({ thinking: { type: "enabled", budgetTokens: 1024 } })],
  "llm.outputContract": [llm(), llm({ outputSchema: z.object({ text: z.string().describe("One line.") }) })],
  "llm.tools": [tools(), tools({ tools: [tool({ description: "Search the web" })] })],
  "llm.toolChoice": [tools(), tools({ toolChoice: "required" as never })],
  "llm.maxIterations": [tools(), tools({ maxIterations: 3 })],
} as const satisfies Record<`llm.${keyof LlmBehaviour}`, readonly [AnyNode, AnyNode]>;

const brokenRegistry: PromptAccess = { get: () => { throw new Error("registry down"); } };

describe("each LLM setting is recorded, never refused", () => {
  for (const [field, [before, after]] of Object.entries(LLM_CASES)) {
    it(field, () => {
      const diff = diffOf(before, after);
      expect(fieldsOf(diff.recorded)).toEqual([field]);
      expect(diff.refused).toEqual([]);
    });
  }

  it("a registry prompt edit is recorded", () => {
    expect(fieldsOf(diffOf(llm(), llm(), promptsOf({ p: "template v2" })).recorded)).toEqual(["llm.prompt"]);
  });

  it("an unresolved prompt is not known, so it is not a change", () => {
    expect(diffOf(llm(), llm(), null)).toEqual({ refused: [], recorded: [] });
    expect(diffOf(llm(), llm(), brokenRegistry)).toEqual({ refused: [], recorded: [] });
  });

  it("a registry that throws hides the prompt only", () => {
    expect(fieldsOf(diffOf(llm(), llm({ model: "m2" }), brokenRegistry).recorded)).toEqual(["llm.model"]);
    expect(fieldsOf(diffOf(tools({ promptName: "p" }), tools({ promptName: "p", model: "m2" }), brokenRegistry).recorded)).toEqual(["llm.model"]);
  });

  it("a tool node reads its registry system prompt, and does not guess without one", () => {
    const node = tools({ promptName: "p", system: "Fallback." });
    const registry = (system: string) => promptsOf({ "p-system": system });
    const diff = (before: PromptAccess | null, after: PromptAccess | null) =>
      diffBehaviour(behaviourManifest(one(node), before), behaviourManifest(one(node), after));
    expect(fieldsOf(diff(registry("v1"), registry("v2")).recorded)).toEqual(["llm.prompt"]);
    expect(diff(registry("v1"), null)).toEqual({ refused: [], recorded: [] });
  });

  it("a tool's input or output schema is recorded", () => {
    for (const over of [{ inputSchema: z.string() }, { outputSchema: z.string() }]) {
      expect(fieldsOf(diffOf(tools(), tools({ tools: [tool(over)] })).recorded)).toEqual(["llm.tools"]);
    }
  });

  it("swapping declared LLM behaviour for an opaque external call is recorded, both ways", () => {
    const opaque = transform({ kind: "llm", sideEffects: { kind: "external-call", resource: resourceName("llm:m1") } });
    for (const diff of [diffOf(llm(), opaque), diffOf(opaque, llm())]) {
      expect(fieldsOf(diff.recorded)).toEqual(["externalResource"]);
      expect(diff.refused).toEqual([]);
    }
  });

  it("an unresolved prompt keeps the hash that was known, in a map's child too", () => {
    for (const node of [llm(), fan({ child: llm({ id: "child" }) })]) {
      const known = behaviourManifest(one(node), prompts);
      const unresolved = behaviourManifest(one(node), brokenRegistry);
      expect(unresolved).not.toEqual(known);
      expect(keepKnownPrompts(known, unresolved)).toEqual(known);
      expect(keepKnownPrompts(unresolved, known)).toEqual(known);
    }
  });

  it("names each node whose prompt is unresolved, a map's child under its map", () => {
    const child = one(fan({ child: llm({ id: "child" }) }));
    expect(unresolvedPrompts(behaviourManifest(one(llm()), brokenRegistry))).toEqual(["n"]);
    expect(unresolvedPrompts(behaviourManifest(child, brokenRegistry))).toEqual(["fan.child"]);
    expect(unresolvedPrompts(behaviourManifest(child, prompts))).toEqual([]);
  });

  it("tool order does not count", () => {
    const a = tool(); const b = tool({ name: toolName("fetch") });
    expect(diffOf(tools({ tools: [a, b] }), tools({ tools: [b, a] }))).toEqual({ refused: [], recorded: [] });
  });
});

const MAP_CASES = {
  childOutput: ["refuse", fan({ childOutputSchema: z.number() }), fan({ childOutputSchema: z.number().int() })],
  widthFrom: ["refuse", fan(), fan({ widthFrom: "others" })],
  maxWidth: ["record", fan(), fan({ maxWidth: 9 })],
} as const satisfies Record<keyof typeof MAP_FIELD_EFFECTS, FieldCase>;

/** The default fan's child with a second node behind it. */
const chained = defineDagFromArray({
  id: "d",
  nodes: [transform({}, "child"), transform({}, "tail")],
  edges: [{ from: DAG_INPUT, to: "child" }, { from: "child", to: "tail" }],
  outputNodeId: "tail",
});

describe("a map node covers its child DAG", () => {
  for (const [field, [effect, before, after]] of Object.entries(MAP_CASES)) {
    it(`${field}: ${effect}`, () => {
      const diff = diffOf(before, after);
      expect(fieldsOf(effect === "refuse" ? diff.refused : diff.recorded)).toEqual([`map.${field}`]);
      expect(effect === "refuse" ? diff.recorded : diff.refused).toEqual([]);
    });
  }

  it("a child schema change refuses and names the child node", () => {
    expect(fieldsOf(diffOf(fan(), fan({ child: transform({ outputSchema: other }, "child") })).refused)).toEqual(["map.child.output"]);
  });

  it("a rewired child refuses and names its nodes and edges, which the DAG fingerprint misses", () => {
    const diff = diffOf(fan(), fan({ child: chained }));
    expect(fieldsOf(diff.refused)).toEqual(["map.tail.node", "map.tail.edge child->tail", "map.tail.outputNode"]);
    expect(diff.recorded).toEqual([]);
    expect(dagFingerprint(one(fan()))).toBe(dagFingerprint(one(fan({ child: chained }))));
  });

  it("a child model change is recorded", () => {
    const child = (model: string) => llm({ id: "child", model });
    expect(fieldsOf(diffOf(fan({ child: child("m1") }), fan({ child: child("m2") })).recorded)).toEqual(["map.child.llm.model"]);
  });

  it("fan scheduling is not behaviour (FR-051)", () => {
    expect(diffOf(fan(), fan({ childConcurrency: 4 }))).toEqual({ refused: [], recorded: [] });
  });
});

describe("topology changes name the node", () => {
  const dag = (over: { extra?: boolean; output?: string; minConfidence?: "high" | "low" } = {}): DagDef => defineDagFromArray({
    id: "d",
    nodes: [transform({}, "a"), transform({}, "b"), transform({}, "c"), ...(over.extra ? [transform({}, "x")] : [])],
    edges: [
      { from: DAG_INPUT, to: "a" },
      { from: "a", to: "b", when: { label: "yes", version: 1, check: () => true, minConfidence: over.minConfidence ?? "low" } },
      { from: "a", to: "c", kind: "default" },
      { from: "b", to: "c" },
      ...(over.extra ? [{ from: "c", to: "x" }] : []),
    ],
    outputNodeId: over.output ?? "c",
  } as never);
  const changes = (after: DagDef) =>
    diffBehaviour(behaviourManifest(dag(), null), behaviourManifest(after, null)).refused.map(({ nodeId, field }) => `${nodeId}: ${field}`);

  it("an added node and its edge", () => {
    expect(changes(dag({ extra: true }))).toEqual(["x: node", "x: edge c->x"]);
  });
  it("another output node", () => {
    expect(changes(dag({ output: "a" }))).toEqual(["a: outputNode"]);
  });
  it("an edge whose predicate label holds separators and line breaks", () => {
    const labelled = (label: string): DagDef => defineDagFromArray({
      id: "d", nodes: [transform({}, "a"), transform({}, "b"), transform({}, "c")],
      edges: [
        { from: DAG_INPUT, to: "a" },
        { from: "a", to: "b", when: { label, version: 1, check: () => true } },
        { from: "a", to: "c", kind: "default" },
        { from: "b", to: "c" },
      ],
      outputNodeId: "c",
    } as never);
    const { refused } = diffBehaviour(behaviourManifest(labelled("plain"), null), behaviourManifest(labelled("x->y|\nz"), null));
    expect(refused.map(({ nodeId }) => nodeId as string)).toEqual(["b", "b"]);
  });
  it("a predicate's confidence floor, which the DAG fingerprint misses", () => {
    expect(changes(dag({ minConfidence: "high" }))).toEqual(["b: edge a->b|when:yes:1:min:low", "b: edge a->b|when:yes:1:min:high"]);
  });
});

describe("schema identity", () => {
  it("ignores descriptions and declaration order", () => {
    expect(schemaShapeHash(z.object({ b: z.enum(["x", "y"]), a: z.string().describe("A") })))
      .toBe(schemaShapeHash(z.object({ a: z.string(), b: z.enum(["y", "x"]).describe("B") })));
  });
  it("keeps a property that is named like an annotation", () => {
    expect(schemaShapeHash(z.object({ description: z.string() }))).not.toBe(schemaShapeHash(z.object({})));
    expect(schemaShapeHash(z.object({ description: z.string().optional() }))).not.toBe(schemaShapeHash(z.object({})));
  });
  it("keeps a property that is named like a key of Zod's own definitions", () => {
    for (const key of ["error", "abort", "when", "params", "path", "entries", "checks", "values", "defaultValue", "catchValue", "getter"]) {
      expect([key, schemaShapeHash(z.object({ [key]: z.string() }))]).not.toEqual([key, schemaShapeHash(z.object({ [key]: z.number() }))]);
    }
  });
  it("sees types and refinements that JSON Schema cannot express", () => {
    const hashes = [z.unknown(), z.date(), z.map(z.string(), z.string()), z.string(), z.string().refine(() => true), z.string().transform((s) => s.length)]
      .map((schema) => schemaShapeHash(schema));
    expect(new Set(hashes).size).toBe(hashes.length);
  });
  it("sees a date inside an optional field", () => {
    expect(schemaShapeHash(z.object({ at: z.date().optional() }))).not.toBe(schemaShapeHash(z.object({ at: z.unknown().optional() })));
  });
  it("cannot see a refinement's body", () => {
    expect(schemaShapeHash(z.string().refine((s) => s.length > 1))).toBe(schemaShapeHash(z.string().refine((s) => s.length > 2)));
  });
  const hashes = { schemaShapeHash, schemaContractHash } as const;
  for (const [name, hash] of Object.entries(hashes)) {
    it(`${name}: a computed default or fallback does not change between processes`, () => {
      const build = [
        () => z.object({ id: z.string().default(() => crypto.randomUUID()) }),
        () => z.object({ id: z.string().catch(() => crypto.randomUUID()) }),
        () => z.object({ id: z.string().prefault(() => crypto.randomUUID()) }),
      ];
      for (const schema of build) expect(hash(schema())).toBe(hash(schema()));
      expect(new Set(build.map((schema) => hash(schema()))).size).toBe(build.length);
    });

    it(`${name}: a construct JSON Schema cannot render hides no other field`, () => {
      const awkward = [
        () => z.bigint().default(1n),
        () => z.string().catch((ctx) => String(ctx.input)),
        () => z.lazy((): z.ZodType => { throw new Error("no"); }),
        () => z.symbol(),
      ];
      for (const field of awkward) {
        expect(hash(z.object({ a: z.string(), x: field() }))).not.toBe(hash(z.object({ a: z.number(), x: field() })));
        expect(hash(z.object({ a: z.string(), x: field() }))).toBe(hash(z.object({ a: z.string(), x: field() })));
      }
    });
  }

  it("runs no default factory", () => {
    let calls = 0;
    const next = () => { calls += 1; return String(calls); };
    const schema = z.object({ a: z.string().default(next), b: z.string().prefault(next), c: z.string().catch(next) });
    for (const hash of Object.values(hashes)) hash(schema);
    expect(calls).toBe(0);
  });

  it("does not compare a literal default, or the class of an instanceof", () => {
    expect(schemaShapeHash(z.string().default("a"))).toBe(schemaShapeHash(z.string().default("b")));
    expect(schemaShapeHash(z.instanceof(Date))).toBe(schemaShapeHash(z.instanceof(Map)));
  });

  it("sees a change anywhere in schemas that all refer to each other", () => {
    const clique = (size: number, changed: number): z.ZodType => {
      const entities: z.ZodType[] = Array.from({ length: size }, (_, i) => z.object({
        value: i === changed ? z.number() : z.string(),
        ...Object.fromEntries(Array.from({ length: size }, (_, j) => [`to${j}`, z.lazy(() => entities[j] as z.ZodType).optional()])),
      }));
      return entities[0] as z.ZodType;
    };
    const unchanged = schemaShapeHash(clique(12, -1));
    expect(schemaShapeHash(clique(12, -1))).toBe(unchanged);
    for (const changed of [0, 5, 11]) expect(schemaShapeHash(clique(12, changed))).not.toBe(unchanged);
  });

  it("does not care whether equal parts are one shared object or several", () => {
    const shared = z.string().min(1);
    expect(schemaShapeHash(z.object({ a: shared, b: shared, c: z.array(shared) })))
      .toBe(schemaShapeHash(z.object({ a: z.string().min(1), b: z.string().min(1), c: z.array(z.string().min(1)) })));
    // Recursion written once, and the same recursion with its first step unrolled.
    const list: z.ZodType = z.object({ v: z.string(), next: z.lazy(() => list) });
    expect(schemaShapeHash(z.object({ v: z.string(), next: z.lazy(() => list) }))).toBe(schemaShapeHash(list));
    const alternating: z.ZodType = z.object({ v: z.string(), next: z.lazy(() => z.object({ v: z.number(), next: z.lazy(() => alternating) })) });
    expect(schemaShapeHash(alternating)).not.toBe(schemaShapeHash(list));
  });

  it("orders checks only when one of them rewrites the value", () => {
    expect(schemaShapeHash(z.string().trim().min(3))).not.toBe(schemaShapeHash(z.string().min(3).trim()));
    expect(schemaShapeHash(z.string().max(9).min(3))).toBe(schemaShapeHash(z.string().min(3).max(9)));
  });

  it("terminates on recursive schemas and still sees inside them", () => {
    const tree = (leaf: z.ZodType): z.ZodType => {
      const node: z.ZodType = z.object({ leaf, left: z.lazy(() => node).optional(), right: z.lazy(() => node).optional() });
      return node;
    };
    expect(schemaShapeHash(tree(z.string()))).toBe(schemaShapeHash(tree(z.string())));
    expect(schemaShapeHash(tree(z.string()))).not.toBe(schemaShapeHash(tree(z.number())));
    // A getter that builds a new schema each time never repeats an object.
    const fresh = (): z.ZodType => z.object({ a: z.lazy(() => fresh()), b: z.lazy(() => fresh()) });
    expect(schemaShapeHash(fresh())).toBe(schemaShapeHash(fresh()));
    const line = (): z.ZodType => z.object({ a: z.lazy(() => line()) });
    expect(schemaShapeHash(line())).toBe(schemaShapeHash(line()));
  });

  it("sees a change, or one more level, at the bottom of a deep schema", () => {
    const nested = (leaf: z.ZodType, depth = 300) => Array.from({ length: depth }).reduce<z.ZodType>((inner) => z.object({ inner }), leaf);
    expect(schemaShapeHash(nested(z.string()))).toBe(schemaShapeHash(nested(z.string())));
    expect(schemaShapeHash(nested(z.string()))).not.toBe(schemaShapeHash(nested(z.number())));
    expect(schemaShapeHash(nested(z.string()))).not.toBe(schemaShapeHash(nested(z.string(), 301)));
    const list: z.ZodType = z.object({ next: z.lazy(() => list) });
    expect(schemaShapeHash(nested(list, 100))).not.toBe(schemaShapeHash(nested(list, 101)));
  });

  it("tells constraint values, literal types and strictness apart", () => {
    const schemas = [
      z.string().min(1), z.string().min(2), z.string().regex(/a/), z.string().regex(/b/), z.email(), z.uuid(),
      z.literal(1), z.literal("1"), z.object({ a: z.string() }), z.strictObject({ a: z.string() }), z.looseObject({ a: z.string() }),
      z.array(z.string()), z.array(z.string()).max(3), z.set(z.string()), z.coerce.string(),
    ];
    expect(new Set(schemas.map((schema) => schemaShapeHash(schema))).size).toBe(schemas.length);
  });

  it("only the contract hash reads descriptions", () => {
    const plain = z.object({ a: z.string() });
    const described = z.object({ a: z.string().describe("The answer.") });
    expect(schemaShapeHash(described)).toBe(schemaShapeHash(plain));
    expect(schemaContractHash(described)).not.toBe(schemaContractHash(plain));
  });
});

describe("settled nodes", () => {
  const settled = new Map([[nodeId("fan"), "read" as const]]);
  const changesOf = (before: AnyNode, after: AnyNode) => diffBehaviour(behaviourManifest(one(before), prompts), behaviourManifest(one(after), prompts), settled);

  it("records a map's own schema, and refuses what its children saved", () => {
    const own = { ...fan(), outputSchema: z.array(z.string()) } as unknown as AnyNode;
    expect(fieldsOf(changesOf(fan(), own).recorded)).toEqual(["output"]);
    const child = changesOf(fan(), fan({ child: transform({ inputSchema: other, outputSchema: other }, "child"), childOutputSchema: z.number() }));
    expect([fieldsOf(child.refused), child.recorded]).toEqual([["map.childOutput", "map.child.input", "map.child.output"], []]);
  });
});

describe("manifest laws", () => {
  const pool: readonly AnyNode[] = [
    ...Object.values(NODE_CASES).flatMap(([, before, after]) => [before, after]), ...Object.values(LLM_CASES).flat(),
    tools({ maxIterations: Infinity }), llm({ thinking: { type: "enabled", budgetTokens: Infinity } }),
  ];
  const mapPool = [...Object.values(MAP_CASES).flatMap(([, before, after]) => [before, after]), fan({ child: llm({ id: "child" }) }), fan({ child: chained })];
  const pair = fc.oneof(
    fc.tuple(fc.constantFrom(...pool), fc.constantFrom(...pool)),
    fc.tuple(fc.constantFrom(...mapPool), fc.constantFrom(...mapPool)),
  );
  const manifestOf = (node: AnyNode) => behaviourManifest(one(node), prompts);

  it("a DAG never differs from itself, and a manifest survives JSON", async () => {
    await fc.assert(fc.property(fc.constantFrom(...pool, ...mapPool), (node) => {
      const manifest = manifestOf(node);
      expect(diffBehaviour(manifest, manifestOf(node))).toEqual({ refused: [], recorded: [] });
      expect(parseBehaviourManifest(JSON.parse(JSON.stringify(manifest)))).toEqual(ok(manifest));
    }));
  });

  it("a resume is refused exactly when the contract hash differs", async () => {
    await fc.assert(fc.property(pair, ([before, after]) => {
      const stored = manifestOf(before); const live = manifestOf(after);
      expect(diffBehaviour(stored, live).refused.length > 0).toBe(manifestContractHash(stored) !== manifestContractHash(live));
    }), { numRuns: 500 });
  });

  it("a node named __proto__ is kept through JSON", () => {
    const manifest = behaviourManifest(one(transform({}, "__proto__")), null);
    const parsed = parseBehaviourManifest(JSON.parse(JSON.stringify(manifest)));
    if (!parsed.ok || parsed.value === undefined) throw new Error("expected a manifest");
    expect(diffBehaviour(parsed.value, manifest)).toEqual({ refused: [], recorded: [] });
  });

  it("another manifest version is not comparable; a malformed one is an error", () => {
    expect(parseBehaviourManifest({ version: BEHAVIOUR_MANIFEST_VERSION + 1, anything: true })).toEqual(ok(undefined));
    expect(parseBehaviourManifest({ version: BEHAVIOUR_MANIFEST_VERSION }).ok).toBe(false);
    expect(parseBehaviourManifest("x").ok).toBe(false);
    const manifest = manifestOf(transform());
    const badId = { ...manifest, nodes: manifest.nodes.map((node) => ({ ...node, id: "not an id!" })) };
    expect(parseBehaviourManifest(badId).ok).toBe(false);
    for (const edge of ["a->n", { key: "a->n" }, { to: "not an id!", key: "a->n" }]) {
      expect(parseBehaviourManifest({ ...manifest, edges: [edge] }).ok).toBe(false);
    }
  });

  it("only a map node has a map, and it always has one", () => {
    const swapMaps = (from: AnyNode, to: AnyNode) => {
      const manifest = manifestOf(to);
      return { ...manifest, nodes: manifest.nodes.map((node) => ({ ...node, map: manifestOf(from).nodes[0]?.map })) };
    };
    expect(parseBehaviourManifest(swapMaps(fan(), fan())).ok).toBe(true);
    expect(parseBehaviourManifest(swapMaps(transform(), fan())).ok).toBe(false);
    expect(parseBehaviourManifest(swapMaps(fan(), transform())).ok).toBe(false);
  });

  it("resumeContractHash moves with a schema and not with a model", () => {
    expect(resumeContractHash(one(transform()))).not.toBe(resumeContractHash(one(transform({ outputSchema: other }))));
    expect(resumeContractHash(one(llm()))).toBe(resumeContractHash(one(llm({ model: "m2" }))));
    expect(resumeContractHash({ ...one(transform()), id: "other" } as DagDef)).not.toBe(resumeContractHash(one(transform())));
  });
});

describe("an enum-only schema widening is recorded instead of refused (#238)", () => {
  const repositories = (values: readonly [string, ...string[]]) => z.object({ repository: z.enum(values) });
  const withRepos = (values: readonly [string, ...string[]]): AnyNode =>
    transform({ inputSchema: repositories(values), outputSchema: repositories(values) });
  const before = withRepos(["fugue", "loom"]);
  const after = withRepos(["fugue", "loom", "reclaw"]);

  it("records both schemas with the widening marker and refuses nothing", () => {
    const diff = diffOf(before, after);
    expect(diff.refused).toEqual([]);
    expect(diff.recorded.map(({ field, widening }) => ({ field, widening }))).toEqual([
      { field: "input", widening: "enum" },
      { field: "output", widening: "enum" },
    ]);
  });

  it("refuses a narrowing, a new field, and still accepts an enum widened inside a nested schema", () => {
    expect(fieldsOf(diffOf(after, before).refused)).toEqual(["input", "output"]);
    const extraField = transform({
      inputSchema: z.object({ repository: z.enum(["fugue", "loom", "reclaw"]), note: z.string() }),
      outputSchema: z.object({ repository: z.enum(["fugue", "loom", "reclaw"]), note: z.string() }),
    });
    expect(fieldsOf(diffOf(before, extraField).refused)).toEqual(["input", "output"]);
    const nestedBefore = transform({
      inputSchema: z.object({ rows: z.array(repositories(["fugue", "loom"])) }),
      outputSchema: z.object({ rows: z.array(repositories(["fugue", "loom"])) }),
    });
    const nestedAfter = transform({
      inputSchema: z.object({ rows: z.array(repositories(["fugue", "loom", "reclaw"])) }),
      outputSchema: z.object({ rows: z.array(repositories(["fugue", "loom", "reclaw"])) }),
    });
    expect(diffOf(nestedBefore, nestedAfter).refused).toEqual([]);
    expect(diffOf(nestedBefore, nestedAfter).recorded.every(({ widening }) => widening === "enum")).toBe(true);
  });

  it("keeps the trees through the stored manifest, and an older manifest proves nothing", () => {
    const stored = behaviourManifest(one(before), prompts);
    const parsed = parseBehaviourManifest(JSON.parse(JSON.stringify(stored)));
    if (!parsed.ok || parsed.value === undefined) throw new Error("expected a manifest");
    expect(diffBehaviour(parsed.value, behaviourManifest(one(after), prompts)).refused).toEqual([]);

    const legacy = { ...stored, nodes: stored.nodes.map(({ widenable: _widenable, ...node }) => node) };
    const legacyParsed = parseBehaviourManifest(JSON.parse(JSON.stringify(legacy)));
    if (!legacyParsed.ok || legacyParsed.value === undefined) throw new Error("expected a legacy manifest");
    expect(fieldsOf(diffBehaviour(legacyParsed.value, behaviourManifest(one(after), prompts)).refused)).toEqual(["input", "output"]);
  });
});

// A changed value means stored manifests no longer compare: bump
// BEHAVIOUR_MANIFEST_VERSION. A Zod upgrade can do this on its own.
describe("manifest byte-stability", () => {
  const pinnedDag = one(fan({ child: llm({ id: "child" }) }));

  it("matches the pinned hashes for this manifest version", () => {
    const zoo = z.object({
      s: z.string().min(1).regex(/a/), e: z.enum(["b", "a"]), n: z.number().int().optional(), d: z.date().nullable(),
      u: z.discriminatedUnion("k", [z.object({ k: z.literal("x") }), z.object({ k: z.literal("y"), v: z.boolean() })]),
      r: z.record(z.string(), z.unknown()), t: z.tuple([z.string(), z.number()]), f: z.string().default("q").describe("doc"),
      p: z.string().transform((v) => v.length), c: z.string().refine(() => true), l: z.array(z.email()),
    });
    expect({
      version: BEHAVIOUR_MANIFEST_VERSION, zoo: schemaShapeHash(zoo), provider: schemaContractHash(zoo),
      contract: manifestContractHash(behaviourManifest(pinnedDag, prompts)), resume: resumeContractHash(pinnedDag),
    }).toEqual({
      version: 2, zoo: "ea51551176fb1f65", provider: "aefd0ce521678373", contract: "c7c439dfa66cd9a5", resume: "04ae7468a138510b",
    });
  });
});

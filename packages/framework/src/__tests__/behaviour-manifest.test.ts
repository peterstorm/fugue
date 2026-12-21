import { describe, expect, it } from "bun:test";
import fc from "fast-check";
import { z } from "zod";
import {
  BEHAVIOUR_MANIFEST_VERSION,
  type MAP_FIELD_EFFECTS,
  type NODE_FIELD_EFFECTS,
  behaviourManifest,
  diffBehaviour,
  manifestContractHash,
  parseBehaviourManifest,
  resumeContractHash,
} from "../checkpoint/behaviour-manifest.js";
import { defineDagFromArray } from "../executor/define-dag.js";
import { schemaContractHash, schemaShapeHash } from "../llm/schema-identity.js";
import { withHumanReview } from "../nodes/human-review.js";
import { createLlmNode, type LlmNodeConfig } from "../nodes/llm.js";
import { createLlmWithToolsNode, type LlmWithToolsNodeConfig } from "../nodes/llm-with-tools.js";
import { createMapNode } from "../nodes/map.js";
import { createTransformNode } from "../nodes/transform.js";
import type { DagDef } from "../types/dag.js";
import { DAG_INPUT } from "../types/ids.js";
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
  name: toolName("search"), description: "Search", inputSchema: z.unknown(), outputSchema: z.unknown(), run: async () => null, ...over,
});
const toolConfig: LlmWithToolsNodeConfig<z.infer<typeof text>, z.infer<typeof text>> = {
  id: "n", inputSchema: text, outputSchema: text, model: "m1", tools: [tool()], buildUser: (v) => v.text,
};
const tools = (over: Partial<typeof toolConfig> = {}): AnyNode =>
  createLlmWithToolsNode({ ...toolConfig, ...over } as typeof toolConfig) as unknown as AnyNode;

const fan = (over: { childOutputSchema?: z.ZodType<number>; widthFrom?: string; maxWidth?: number; child?: AnyNode; childConcurrency?: number } = {}): AnyNode =>
  createMapNode({
    id: "fan",
    inputSchema: z.object({ items: z.array(text), others: z.array(text) }),
    outputSchema: z.array(z.number()),
    widthFrom: over.widthFrom ?? "items",
    maxWidth: over.maxWidth ?? 5,
    childConcurrency: over.childConcurrency,
    child: one(over.child ?? transform({}, "child")),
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
    transform({ sideEffects: { kind: "writes", resource: resourceName("pg:orders") } }),
    transform({ sideEffects: { kind: "writes", resource: resourceName("pg:refunds") } }),
  ],
  externalResource: ["record",
    transform({ sideEffects: { kind: "external-call", resource: resourceName("api:v1") } }),
    transform({ sideEffects: { kind: "external-call", resource: resourceName("api:v2") } }),
  ],
  confidence: ["refuse", transform(), transform({ confidence: { mode: "value", extract: () => confidence("high", "heuristic", "x") } })],
} as const satisfies Record<Exclude<keyof typeof NODE_FIELD_EFFECTS, "llm">, FieldCase>;

describe("each node field changes the manifest and gets its classified outcome", () => {
  for (const [field, [effect, before, after]] of Object.entries(NODE_CASES)) {
    it(`${field}: ${effect}`, () => {
      const diff = diffOf(before, after);
      expect(fieldsOf(effect === "refuse" ? diff.refused : diff.recorded)).toEqual([field]);
      expect(effect === "refuse" ? diff.recorded : diff.refused).toEqual([]);
      expect([...diff.refused, ...diff.recorded][0]?.nodeId as string).toBe("n");
    });
  }

  it("adding a gate refuses too: the stored run would skip it", () => {
    expect(fieldsOf(diffOf(transform(), gated).refused)).toEqual(["gate"]);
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
    expect(diffOf(llm(), llm(), { get: () => { throw new Error("registry down"); } })).toEqual({ refused: [], recorded: [] });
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
  it("renders a schema that throws as one constant", () => {
    const broken = z.lazy(() => { throw new Error("no"); });
    expect(schemaShapeHash(broken)).toBe("unrenderable");
    expect(schemaContractHash(broken)).toBe("unrenderable");
  });
});

describe("manifest laws", () => {
  const pool: readonly AnyNode[] = [
    ...Object.values(NODE_CASES).flatMap(([, before, after]) => [before, after]), ...Object.values(LLM_CASES).flat(),
  ];
  const mapPool = [...Object.values(MAP_CASES).flatMap(([, before, after]) => [before, after]), fan({ child: llm({ id: "child" }) })];
  const pair = fc.oneof(
    fc.tuple(fc.constantFrom(...pool), fc.constantFrom(...pool)),
    fc.tuple(fc.constantFrom(...mapPool), fc.constantFrom(...mapPool)),
  );
  const manifestOf = (node: AnyNode) => behaviourManifest(one(node), prompts);

  it("a DAG never differs from itself, and a manifest survives JSON", () => {
    fc.assert(fc.property(fc.constantFrom(...pool, ...mapPool), (node) => {
      const manifest = manifestOf(node);
      expect(diffBehaviour(manifest, manifestOf(node))).toEqual({ refused: [], recorded: [] });
      expect(parseBehaviourManifest(JSON.parse(JSON.stringify(manifest)))).toEqual(ok(manifest));
    }));
  });

  it("a resume is refused exactly when the contract hash differs", () => {
    fc.assert(fc.property(pair, ([before, after]) => {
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
  });

  it("resumeContractHash moves with a schema and not with a model", () => {
    expect(resumeContractHash(one(transform()))).not.toBe(resumeContractHash(one(transform({ outputSchema: other }))));
    expect(resumeContractHash(one(llm()))).toBe(resumeContractHash(one(llm({ model: "m2" }))));
  });
});

// A changed value means stored manifests no longer compare: bump
// BEHAVIOUR_MANIFEST_VERSION. A Zod upgrade can do this on its own.
describe("manifest byte-stability", () => {
  it("matches the pinned hashes for this manifest version", () => {
    const zoo = z.object({
      s: z.string().min(1).regex(/a/), e: z.enum(["b", "a"]), n: z.number().int().optional(), d: z.date().nullable(),
      u: z.discriminatedUnion("k", [z.object({ k: z.literal("x") }), z.object({ k: z.literal("y"), v: z.boolean() })]),
      r: z.record(z.string(), z.unknown()), t: z.tuple([z.string(), z.number()]), f: z.string().default("q").describe("doc"),
      p: z.string().transform((v) => v.length), c: z.string().refine(() => true), l: z.array(z.email()),
    });
    expect({ version: BEHAVIOUR_MANIFEST_VERSION, zoo: schemaShapeHash(zoo), contract: manifestContractHash(manifestOf()) }).toEqual({
      version: 1, zoo: "89677d3a677c6f13", contract: "e3052b7734c11e2b",
    });
  });
  const manifestOf = () => behaviourManifest(one(fan({ child: llm({ id: "child" }) })), prompts);
});

import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { createLlmNode, type LLM_NODE_FIELD_COVERAGE } from "../nodes/llm.js";
import { createLlmWithToolsNode, type LLM_WITH_TOOLS_NODE_FIELD_COVERAGE } from "../nodes/llm-with-tools.js";
import type { LlmClient } from "../types/llm.js";
import type { ContextCacheAdapter } from "../types/node.js";
import { tool, toolName } from "../llm/tools.js";
import { ok } from "../types/result.js";
import { tokensOnly } from "../types/token-usage.js";
import { testNodeContext } from "./_context-factories.js";
import { D, R } from "./_id-helpers.js";

// The Response Cache must never answer for one model or prompt with another's
// output, whichever factory built the node and whoever wrote the cache key.

const InputSchema = z.object({ topic: z.string() });
const OutputSchema = z.object({ answeredBy: z.string() });
type Input = z.infer<typeof InputSchema>;

const memoryCache = (): ContextCacheAdapter => {
  const store = new Map<string, unknown>();
  return {
    get: async (key) => (store.has(key) ? { hit: true, value: store.get(key) } : { hit: false }),
    set: async (key, value) => {
      store.set(key, value);
      return ok(undefined);
    },
  };
};

/** Answers with the requested model's name and records each call. */
const modelEchoClient = (calls: string[]): LlmClient => {
  const answer = (model: string, schema: z.ZodType) => {
    calls.push(model);
    const output = { answeredBy: model };
    return ok({ output: schema.parse(output), rawText: JSON.stringify(output), ...tokensOnly(1, 1) });
  };
  return {
    sendStructured: async (req) => answer(req.model, req.schema) as never,
    sendWithTools: async (req) => answer(req.model, req.schema) as never,
  };
};

type KeyConfig = {
  readonly computeCacheKey?: (input: Input) => string;
  readonly system?: string;
};

const factories = {
  createLlmNode: (model: string, key: KeyConfig) =>
    createLlmNode({
      id: "answer",
      inputSchema: InputSchema,
      outputSchema: OutputSchema,
      promptName: "p",
      model,
      buildInput: () => ({}),
      ...key,
    }),
  createLlmWithToolsNode: (model: string, key: KeyConfig) =>
    createLlmWithToolsNode({
      id: "answer",
      inputSchema: InputSchema,
      outputSchema: OutputSchema,
      model,
      tools: [],
      buildUser: ({ topic }) => topic,
      ...key,
    }),
} as const;

const keyConfigs = {
  "default key": {},
  "custom computeCacheKey": { computeCacheKey: ({ topic }: Input) => `topic:${topic}` },
} as const satisfies Record<string, KeyConfig>;

describe("the Response Cache key covers the model", () => {
  for (const [factoryName, build] of Object.entries(factories)) {
    for (const [keyName, key] of Object.entries(keyConfigs)) {
      it(`${factoryName}, ${keyName}: a model change misses, the same model hits`, async () => {
        const calls: string[] = [];
        const ctx = testNodeContext({
          runId: R("r1"),
          dagId: D("d1"),
          cache: memoryCache(),
          llm: modelEchoClient(calls),
          prompts: { get: () => "prompt" },
        });
        const run = (model: string) => build(model, key).run({ topic: "t" }, ctx as never);

        expect(await run("model-a")).toEqual(ok({ answeredBy: "model-a" }));
        expect(await run("model-b")).toEqual(ok({ answeredBy: "model-b" }));
        expect(await run("model-a")).toEqual(ok({ answeredBy: "model-a" }));
        expect(calls).toEqual(["model-a", "model-b"]);
      });
    }
  }
});

describe("the Response Cache key covers the prompt under a custom computeCacheKey", () => {
  const key = keyConfigs["custom computeCacheKey"];
  const harness = () => {
    const calls: string[] = [];
    const shared = { cache: memoryCache(), llm: modelEchoClient(calls) };
    const run = (
      build: (typeof factories)[keyof typeof factories],
      system: string,
      template: string,
    ) =>
      build("model-a", { ...key, system }).run(
        { topic: "t" },
        testNodeContext({
          runId: R("r1"),
          dagId: D("d1"),
          ...shared,
          prompts: { get: () => template },
        }) as never,
      );
    return { calls, run };
  };

  for (const [factoryName, build] of Object.entries(factories)) {
    it(`${factoryName}: a system prompt edit misses, the same prompt hits`, async () => {
      const { calls, run } = harness();
      await run(build, "system v1", "template");
      await run(build, "system v1", "template");
      expect(calls).toHaveLength(1);
      await run(build, "system v2", "template");
      expect(calls).toHaveLength(2);
    });
  }

  it("createLlmNode: a prompt template edit misses", async () => {
    const { calls, run } = harness();
    await run(factories.createLlmNode, "system", "template v1");
    await run(factories.createLlmNode, "system", "template v2");
    expect(calls).toHaveLength(2);
  });
});

describe("the Response Cache key covers the rest of the call under a custom computeCacheKey", () => {
  const described = z.object({ answeredBy: z.string().describe("The model's own name.") });
  const search = (description: string, inputSchema: z.ZodType = z.unknown(), outputSchema: z.ZodType = z.unknown()) => tool({
    name: toolName("search"), description, inputSchema, outputSchema, sideEffects: { kind: "none" }, run: async () => "",
  });
  const custom = keyConfigs["custom computeCacheKey"];
  const plain = (over: Partial<Parameters<typeof createLlmNode<Input, z.infer<typeof OutputSchema>>>[0]> = {}) =>
    createLlmNode({
      id: "answer", inputSchema: InputSchema, outputSchema: OutputSchema, promptName: "p", model: "m",
      buildInput: () => ({}), ...custom, ...over,
    } as Parameters<typeof createLlmNode<Input, z.infer<typeof OutputSchema>>>[0]);
  const looped = (over: Partial<Parameters<typeof createLlmWithToolsNode<Input, z.infer<typeof OutputSchema>>>[0]> = {}) =>
    createLlmWithToolsNode({
      id: "answer", inputSchema: InputSchema, outputSchema: OutputSchema, model: "m", tools: [search("v1")],
      buildUser: ({ topic }: Input) => topic, ...custom, ...over,
    } as Parameters<typeof createLlmWithToolsNode<Input, z.infer<typeof OutputSchema>>>[0]);
  const thinking = { type: "enabled", budgetTokens: 2048 } as const;

  /** The config fields a factory says it tracks. */
  type Tracked<Coverage> = { [K in keyof Coverage]: Coverage[K] extends { readonly tracked: string } ? K : never }[keyof Coverage];

  // One case per tracked field, so a field cannot be declared tracked without reaching the key.
  const plainCases = {
    model: [plain(), plain({ model: "m2" })],
    promptName: [plain(), plain({ promptName: "q" })],
    system: [plain(), plain({ system: "Be terse." })],
    thinking: [plain(), plain({ thinking })],
    outputSchema: [plain(), plain({ outputSchema: described })],
  } as const satisfies Record<Tracked<typeof LLM_NODE_FIELD_COVERAGE>, unknown>;
  const loopedCases = {
    model: [looped(), looped({ model: "m2" })],
    promptName: [looped(), looped({ promptName: "q" })],
    system: [looped(), looped({ system: "Be terse." })],
    thinking: [looped(), looped({ thinking })],
    outputSchema: [looped(), looped({ outputSchema: described })],
    tools: [looped(), looped({ tools: [search("v2")] })],
    toolChoice: [looped(), looped({ toolChoice: "required" as never })],
    maxIterations: [looped(), looped({ maxIterations: 2 })],
  } as const satisfies Record<Tracked<typeof LLM_WITH_TOOLS_NODE_FIELD_COVERAGE>, unknown>;
  const cases = [
    ...Object.entries(plainCases).map(([field, pair]) => [`createLlmNode: ${field}`, pair] as const),
    ...Object.entries(loopedCases).map(([field, pair]) => [`createLlmWithToolsNode: ${field}`, pair] as const),
    ["createLlmWithToolsNode: a tool's input schema", [looped(), looped({ tools: [search("v1", z.string())] })]] as const,
    ["createLlmWithToolsNode: a tool's output schema", [looped(), looped({ tools: [search("v1", z.unknown(), z.string())] })]] as const,
  ];

  for (const [name, [before, after]] of cases) {
    it(`${name}: a change misses, the same call hits`, async () => {
      const calls: string[] = [];
      const ctx = testNodeContext({
        runId: R("r1"), dagId: D("d1"), cache: memoryCache(), llm: modelEchoClient(calls), prompts: { get: (name) => `prompt ${name}` },
      });
      await before.run({ topic: "t" }, ctx as never);
      await before.run({ topic: "t" }, ctx as never);
      expect(calls).toHaveLength(1);
      await after.run({ topic: "t" }, ctx as never);
      expect(calls).toHaveLength(2);
    });
  }
});

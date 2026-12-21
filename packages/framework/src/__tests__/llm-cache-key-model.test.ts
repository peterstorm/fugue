import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { createLlmNode } from "../nodes/llm.js";
import { createLlmWithToolsNode } from "../nodes/llm-with-tools.js";
import type { LlmClient } from "../types/llm.js";
import type { ContextCacheAdapter } from "../types/node.js";
import { ok } from "../types/result.js";
import { tokensOnly } from "../types/token-usage.js";
import { testNodeContext } from "./_context-factories.js";
import { D, R } from "./_id-helpers.js";

// The Response Cache must never answer for one model with another model's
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

type KeyConfig = { readonly computeCacheKey?: (input: Input) => string };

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

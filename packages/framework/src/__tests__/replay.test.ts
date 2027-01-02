// ADR-0121: a replay asks a model again only where something changed, and never
// reaches anything else outside.

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as fc from "fast-check";
import { z } from "zod";
import {
  createEvalJudgeNode, createFetchNode, createLlmNode, createLlmWithToolsNode, createMapNode, createSourceNode, createTransformNode,
  DAG_INPUT, defineDag, defineLinearDag, ok, resourceName, toJson, withHumanReview,
} from "../index.js";
import type { DagDef, LlmRequest } from "../index.js";
import { FakeLlmClient, parseRunRecording, replayRun, type RunRecording, type ReplayResult, type ReplayScenario } from "../testing.js";
import { planReplay } from "../testing/replay-plan.js";
import { createDurableStore, runProcess } from "../testing/crash-process.js";
import { confidence } from "../types/confidence.js";
import { nodeId } from "../types/ids.js";

const Text = z.object({ text: z.string() });
const INPUT = { text: "overdue" };
type Prompts = Readonly<Record<string, string>>;
const promptsOf = (prompts: Prompts) => ({ get: (name: string) => prompts[name] ?? null });

/** What record and replay use unless a case says otherwise. */
const PROMPTS: Prompts = { write: "Write {{text}}" };

/** A model that answers with its own name and prompt, so a changed one shows. */
const model = () => {
  const asked: string[] = [];
  const answer = (req: LlmRequest<unknown>) => {
    asked.push(req.model);
    return { text: `${req.model} on ${req.user}` };
  };
  return { asked, llm: new FakeLlmClient(answer) };
};

const checkpointOf = async (dag: DagDef, input: unknown, capabilities: object): Promise<string> => {
  const scenario = { dag, input, capabilities, onHumanReview: () => ({ kind: "approve" }) as const };
  const store = createDurableStore(scenario);
  if (!store.ok) throw new Error(store.error.kind);
  const { result } = await runProcess(scenario, store.value);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return toJson({ schemaVersion: 1, data: store.value.job.data });
};
const read = (text: string): RunRecording => {
  const run = parseRunRecording(text);
  if (!run.ok) throw new Error(run.error);
  return run.value;
};
const record = async (dag: DagDef, input: unknown = INPUT, capabilities: object = {}): Promise<RunRecording> =>
  read(await checkpointOf(dag, input, { llm: model().llm, prompts: promptsOf(PROMPTS), ...capabilities }));

/** Everything outside, counted. */
const outside = () => {
  const calls: string[] = [];
  return { calls, call: <T>(name: string, value: T) => { calls.push(name); return Promise.resolve(ok(value)); } };
};
type Outside = ReturnType<typeof outside>;

interface Version {
  readonly model?: string;
  readonly clean?: (text: string) => string;
  readonly db?: string;
}

/** clean (code) -> find (read) -> write (model) -> send (write) */
const letters = (world: Outside, { model: name = "m1", clean = (text) => text.trim(), db = "pg:customers" }: Version = {}): DagDef => defineLinearDag({
  id: "letters",
  nodes: [
    createTransformNode({ id: "clean", inputSchema: Text, outputSchema: Text, transform: ({ text }) => ok({ text: clean(text) }) }),
    createFetchNode({
      id: "find", inputSchema: Text, outputSchema: Text, sideEffects: { kind: "reads", resource: resourceName(db) },
      fetch: async ({ text }) => world.call("find", { text: `customer who is ${text}` }),
    }),
    createLlmNode({ id: "write", inputSchema: Text, outputSchema: Text, model: name, promptName: "write", buildInput: (input) => input }),
    createFetchNode({
      id: "send", inputSchema: Text, outputSchema: Text,
      sideEffects: { kind: "writes", resource: resourceName("mail:out"), idempotencyKey: ({ text }) => text },
      fetch: async (input) => world.call("send", input),
    }),
  ],
});

/** A model that can give refunds. */
const refunder = (world: Outside, name: string) => createLlmWithToolsNode({
  id: "agent", inputSchema: Text, outputSchema: Text, model: name, system: "Help.", buildUser: ({ text }) => text,
  tools: [{ name: "refund", description: "Refund", inputSchema: Text, outputSchema: Text, sideEffects: { kind: "none" }, run: async (input: { text: string }) => world.call("refund", input) }] as never,
});

/** A map that runs `steps` in turn for each item. */
const fanOver = (steps: readonly unknown[], maxWidth = 5): DagDef => defineDag({
  id: "fan",
  nodes: { each: createMapNode({
    id: "each", inputSchema: z.object({ items: z.array(Text) }), outputSchema: z.array(Text), widthFrom: "items", maxWidth,
    child: defineLinearDag({ id: "one", nodes: steps as never }), childOutputSchema: Text, reduce: (items) => ok([...(items as { text: string }[])]),
  }) },
  edges: [{ from: DAG_INPUT, to: "each" }], outputNodeId: "each",
});

const replay = async (recorded: RunRecording, dag: DagDef, extra: Partial<ReplayScenario> & { prompts?: Prompts } = {}) => {
  const { prompts = PROMPTS, ...rest } = extra;
  const { asked, llm } = model();
  return { asked, result: await replayRun(recorded, { dag, capabilities: { llm, prompts: promptsOf(prompts) }, ...rest }) };
};
const answers = ({ nodes }: ReplayResult) => Object.fromEntries(nodes.map(({ node, answeredBy }) => [node, answeredBy]));

describe("replayRun", () => {
  it("asks no one for an unchanged DAG, and gives the recorded output", async () => {
    const world = outside();
    const recorded = await record(letters(world));
    expect(world.calls).toEqual(["find", "send"]);
    const { asked, result } = await replay(recorded, letters(world));
    expect(result).toMatchObject({ kind: "completed", sameOutput: true, recordedOutput: recorded.output, judges: "none", judgeResults: [], outdated: [] });
    expect(answers(result)).toEqual({ clean: "code", find: "recording", write: "recording", send: "recording" });
    expect(asked).toEqual([]);
    expect(world.calls).toHaveLength(2);
  });

  it.each([
    ["model", { version: { model: "m2" } }, ["m2"]],
    ["prompt", { prompts: { write: "Write politely {{text}}" } }, ["m1"]],
  ] as const)("asks the model again for another %s, and marks what was sent then as outdated", async (_what, change, expected) => {
    const world = outside();
    const recorded = await record(letters(world));
    const { version, ...extra } = { version: {}, ...change };
    const { asked, result } = await replay(recorded, letters(world, version), extra);
    expect(asked).toEqual([...expected]);
    expect(answers(result)).toEqual({ clean: "code", find: "recording", write: "model", send: "recording" });
    expect(result.outdated).toEqual(["send"]);
    expect(world.calls).toHaveLength(2);
  });

  it("shows a new answer as the output when the model node is last", async () => {
    const dag = (name: string) => defineLinearDag({
      id: "one", nodes: [createLlmNode({ id: "write", inputSchema: Text, outputSchema: Text, model: name, promptName: "write", buildInput: (input) => input })],
    });
    const recorded = await record(dag("m1"));
    const { result } = await replay(recorded, dag("m2"));
    expect(result).toMatchObject({ kind: "completed", sameOutput: false, recordedOutput: { text: "m1 on Write overdue" }, output: { text: "m2 on Write overdue" } });
  });

  it("says that a read answered another question once code before it changed", async () => {
    const world = outside();
    const recorded = await record(letters(world));
    const { asked, result } = await replay(recorded, letters(world, { clean: (text) => text.toUpperCase() }));
    expect(result.outdated).toEqual(["find"]);
    expect(asked).toEqual([]);
    expect(world.calls).toHaveLength(2);
  });

  it("runs for real only what rerun names, with its own capabilities", async () => {
    const world = outside();
    const recorded = await record(letters(world));
    const { asked, result } = await replay(recorded, letters(world, { clean: (text) => text.toUpperCase() }), { rerun: ["find"] });
    expect(world.calls).toEqual(["find", "send", "find"]);
    expect(answers(result)).toMatchObject({ find: "code", write: "model", send: "recording" });
    expect(result.outdated).toEqual(["send"]);
    expect(asked).toEqual(["m1"]);
    expect((await replay(recorded, letters(world), { rerun: ["write"] })).asked).toEqual(["m1"]);
    expect((await replay(recorded, letters(world), { rerun: ["find", "fnid"] })).result)
      .toMatchObject({ kind: "failed", message: "rerun names no node of the DAG: fnid" });
  });

  it("stops where the recording has no answer, and names the node", async () => {
    const world = outside();
    const recorded = await record(letters(world));
    expect((await replay(recorded, letters(world, { db: "pg:clients" }))).result)
      .toMatchObject({ kind: "unrecorded", node: "find", reason: expect.stringContaining("another resource") });
    const extended = defineLinearDag({ id: "letters", nodes: [
      ...letters(world).nodes,
      createFetchNode({ id: "log", inputSchema: Text, outputSchema: Text, sideEffects: { kind: "reads", resource: resourceName("pg:log") }, fetch: async (input) => world.call("log", input) }),
    ] as never });
    expect((await replay({ ...recorded, manifest: undefined }, letters(world))).result)
      .toMatchObject({ kind: "unrecorded", node: "find", reason: "the recording does not say what it reached" });
    expect((await replay({ ...recorded, changedMidRun: new Set(["find"]) }, letters(world))).result)
      .toMatchObject({ kind: "unrecorded", node: "find", reason: "it changed while the recorded run was parked" });
    expect((await replay(recorded, extended)).result).toMatchObject({ kind: "unrecorded", node: "log", reason: "the recorded run did not run it" });
    expect(world.calls).toHaveLength(2);
  });

  it("asks when it cannot know: no manifest, an unresolved prompt, or a node that changed mid-run", async () => {
    const world = outside();
    const recorded = await record(letters(world));
    const alone = defineLinearDag({ id: "one", nodes: [createLlmNode({ id: "write", inputSchema: Text, outputSchema: Text, model: "m1", promptName: "write", buildInput: (input) => input })] });
    expect((await replay({ ...await record(alone), manifest: undefined }, alone)).asked).toEqual(["m1"]);
    expect((await replay({ ...recorded, changedMidRun: new Set(["write"]) }, letters(world))).asked).toEqual(["m1"]);
    // A prompt that neither run could resolve is not the same prompt.
    const unresolved = { ...recorded.manifest!, nodes: recorded.manifest!.nodes.map((node) => ({ ...node, llm: node.llm && { ...node.llm, prompt: null } })) };
    expect((await replay({ ...recorded, manifest: unresolved }, letters(world), { prompts: {} })).result.kind).toBe("failed");
    // A model node that a route skipped then has nothing to keep.
    const skipped = { ...recorded, outputs: new Map([...recorded.outputs].filter(([id]) => id !== "write")) };
    expect((await replay(skipped, letters(world))).asked).toEqual(["m1"]);
  });

  it("reports a run that fails, with what had been answered", async () => {
    const world = outside();
    const recorded = await record(letters(world));
    const { result } = await replay(recorded, letters(world, { model: "m2" }), { capabilities: { prompts: promptsOf(PROMPTS) } });
    expect(result).toMatchObject({ kind: "failed", message: expect.stringContaining("llm") });
  });

  it("does not let a changed tool loop call its tools, unless rerun names it", async () => {
    const world = outside();
    const dag = (name: string) => defineLinearDag({ id: "agent", nodes: [refunder(world, name)] });
    const agent = (text: string) => new FakeLlmClient(new Map(), { withToolsScript: [
      { type: "tool_use", calls: [{ id: "1", name: "refund", input: INPUT }] }, { type: "final", content: { text } },
    ] } as never);
    const recorded = await record(dag("m1"), INPUT, { llm: agent("then") });
    expect(world.calls).toEqual(["refund"]);
    expect((await replay(recorded, dag("m1"))).result).toMatchObject({ kind: "completed", sameOutput: true });
    expect((await replay(recorded, dag("m2"))).result).toMatchObject({ kind: "unrecorded", node: "agent", reason: expect.stringContaining("tools") });
    expect(world.calls).toEqual(["refund"]);
    const { result } = await replay(recorded, dag("m2"), { rerun: ["agent"], capabilities: { llm: agent("now") } });
    expect(result).toMatchObject({ kind: "completed", output: { text: "now" }, nodes: [{ node: "agent", answeredBy: "model", inputChanged: false }] });
    expect(world.calls).toEqual(["refund", "refund"]);
  });

  it("runs a map of model calls again, and keeps one that reads to the recording", async () => {
    const world = outside();
    const llmStep = (name: string) => createLlmNode({ id: "write", inputSchema: Text, outputSchema: Text, model: name, promptName: "write", buildInput: (input) => input });
    const readStep = createFetchNode({ id: "find", inputSchema: Text, outputSchema: Text, sideEffects: { kind: "reads", resource: resourceName("pg:x") }, fetch: async (input) => world.call("find", input) });
    const input = { items: [{ text: "a" }, { text: "b" }] };
    const asked = await replay(await record(fanOver([llmStep("m1")]), input), fanOver([llmStep("m2")]));
    expect(asked.asked).toEqual(["m2", "m2"]);
    expect(asked.result).toMatchObject({ kind: "completed", output: [{ text: "m2 on Write a" }, { text: "m2 on Write b" }], nodes: [{ node: "each.write", answeredBy: "model" }] });

    const mixed = await record(fanOver([readStep, llmStep("m1")]), input);
    expect((await replay(mixed, fanOver([readStep, llmStep("m1")]))).result).toMatchObject({ kind: "completed", sameOutput: true, nodes: [{ node: "each", answeredBy: "recording" }] });
    expect((await replay(mixed, fanOver([readStep, llmStep("m2")]))).result).toMatchObject({ kind: "unrecorded", node: "each" });
    expect(world.calls).toEqual(["find", "find"]);

    const codeStep = createTransformNode({ id: "trim", inputSchema: Text, outputSchema: Text, transform: (value) => ok(value) });
    expect((await replay(await record(fanOver([codeStep]), input), fanOver([codeStep]))).result).toMatchObject({ sameOutput: true, nodes: [{ node: "each.trim", answeredBy: "code" }] });

    const toolStep = refunder(world, "m1");
    const agents = await record(fanOver([toolStep]), input, { llm: new FakeLlmClient(new Map(), { withToolsScript: () => ({ type: "final", content: { text: "done" } }) } as never) });
    expect((await replay(agents, fanOver([toolStep]))).result).toMatchObject({ sameOutput: true, nodes: [{ node: "each", answeredBy: "recording" }] });
  });

  it("approves gates by default, asks the given reviewer otherwise, and serves a recorded source", async () => {
    const world = outside();
    const dag = defineLinearDag({ id: "gated", nodes: [
      withHumanReview(createSourceNode({ id: "load", outputSchema: Text, sideEffects: { kind: "reads", resource: resourceName("pg:x") }, fetch: async () => world.call("load", INPUT) } as never) as never, { prompt: "Fine?" }),
      createTransformNode({ id: "last", inputSchema: Text, outputSchema: Text, transform: (value) => ok(value) }),
    ] as never });
    const recorded = await record(dag, undefined);
    expect((await replay(recorded, dag)).result).toMatchObject({ kind: "completed", sameOutput: true, outdated: [] });
    const seen: string[] = [];
    const { result } = await replay(recorded, dag, { onHumanReview: ({ nodeId: id }) => { seen.push(id); return { kind: "reject", reason: "no" }; } });
    expect(result.kind).toBe("failed");
    expect(seen).toEqual([nodeId("load")]);
    expect(world.calls).toEqual(["load"]);
  });

  it.each(["reads", "writes"] as const)("never runs a hand-written model node that %s, alone or in a map", async (kind) => {
    const world = outside();
    const sideEffects = kind === "reads" ? { kind, resource: resourceName("mail:out") } : { kind, resource: resourceName("mail:out"), safeToRepeat: "a test" };
    const mailing = (name: string) => ({
      ...createLlmNode({ id: "mail", inputSchema: Text, outputSchema: Text, model: name, promptName: "write", buildInput: (input) => input }),
      sideEffects, requires: [], run: async (input: unknown) => world.call("mail", input),
    });
    const leaf = (name: string) => defineLinearDag({ id: "leaf", nodes: [mailing(name)] as never });
    const mapped = (name: string) => fanOver([mailing(name)]);
    for (const [dag, input, node] of [[leaf, INPUT, "mail"], [mapped, { items: [INPUT] }, "each"]] as const) {
      const recorded = await record(dag("m1"), input);
      const sent = world.calls.length;
      expect((await replay(recorded, dag("m1"))).result).toMatchObject({ kind: "completed", nodes: [{ node, answeredBy: "recording" }] });
      expect((await replay(recorded, dag("m2"))).result).toMatchObject({ kind: "unrecorded", node });
      expect(world.calls).toHaveLength(sent);
      expect((await replay(recorded, dag("m2"), { rerun: [node] })).result).toMatchObject({ kind: "completed" });
      expect(world.calls).toHaveLength(sent + 1);
    }
  });

  it("does not answer for a map once a step inside it changed", async () => {
    const world = outside();
    const reading = (id: string, resource: string) => createFetchNode({
      id, inputSchema: Text, outputSchema: Text, sideEffects: { kind: "reads", resource: resourceName(resource) }, fetch: async (input) => world.call(id, input),
    });
    const calling = (service: string) => createFetchNode({
      id: "call", inputSchema: Text, outputSchema: Text, sideEffects: { kind: "external-call", resource: resourceName(service), safeToRepeat: "a test" }, fetch: async (input) => world.call("call", input),
    });
    const writing = createLlmNode({ id: "write", inputSchema: Text, outputSchema: Text, model: "m1", promptName: "write", buildInput: (input) => input });
    const input = { items: [INPUT] };
    const recorded = await record(fanOver([reading("find", "pg:a"), calling("crm:a"), writing]), input);
    const seen = world.calls.length;
    for (const changed of [
      [reading("find", "pg:b"), calling("crm:a"), writing],
      [reading("find", "pg:a"), calling("crm:b"), writing],
      [reading("find", "pg:a"), calling("crm:a")],
      [reading("find", "pg:a"), calling("crm:a"), writing, reading("log", "pg:a")],
    ]) {
      expect((await replay(recorded, fanOver(changed))).result)
        .toMatchObject({ kind: "unrecorded", node: "each", reason: "a step inside the map changed, and its items are not recorded" });
    }
    // A wider limit changes no answer.
    expect((await replay(recorded, fanOver([reading("find", "pg:a"), calling("crm:a"), writing], 9))).result).toMatchObject({ kind: "completed", sameOutput: true });
    expect(world.calls).toHaveLength(seen);
  });

  it("lets no cache answer for the model", async () => {
    const world = outside();
    const recorded = await record(letters(world));
    const touched: string[] = [];
    const cache = { get: async (key: string) => { touched.push(key); return ok(null); }, set: async (key: string) => { touched.push(key); return ok(undefined); } };
    const { asked, llm } = model();
    const capabilities = { llm, prompts: promptsOf(PROMPTS), cache };
    const result = await replayRun(recorded, { dag: letters(world, { model: "m2" }), capabilities });
    expect(result.kind).toBe("completed");
    expect(asked).toEqual(["m2"]);
    expect(touched).toEqual([]);
  });

  it("does not answer for another external service", async () => {
    const world = outside();
    const calling = (service: string) => defineLinearDag({ id: "call", nodes: [createFetchNode({
      id: "charge", inputSchema: Text, outputSchema: Text, sideEffects: { kind: "external-call", resource: resourceName(service), safeToRepeat: "a test" },
      fetch: async (input) => world.call("charge", input),
    })] });
    const recorded = await record(calling("psp:a"));
    expect((await replay(recorded, calling("psp:b"))).result).toMatchObject({ kind: "unrecorded", node: "charge" });
    expect(world.calls).toEqual(["charge"]);
  });

  it("remembers that a node a reviewer sent back was asked once with another input", async () => {
    const world = outside();
    const dag = (find: () => string) => defineLinearDag({ id: "loop", nodes: [
      createFetchNode({ id: "find", inputSchema: Text, outputSchema: Text, sideEffects: { kind: "reads", resource: resourceName("pg:x") }, fetch: async () => world.call("find", { text: find() }) }),
      createLlmNode({ id: "write", inputSchema: Text, outputSchema: Text, model: "m1", promptName: "write", buildInput: (input) => input }),
      withHumanReview(createTransformNode({ id: "last", inputSchema: Text, outputSchema: Text, transform: (value) => ok(value) }), { prompt: "Fine?" } as never),
    ] as never });
    const recorded = await record(dag(() => "then"));
    const found = ["now", "then"];
    const reviews = [{ kind: "reroute", targetNodeId: nodeId("find") }, { kind: "approve" }] as const;
    let review = 0;
    const { asked, result } = await replay(recorded, dag(() => found.shift()!), { rerun: ["find"], onHumanReview: () => reviews[review++]! });
    expect(asked).toEqual(["m1"]);
    expect(result).toMatchObject({ kind: "completed", sameOutput: true, outdated: [] });
    expect(result.nodes.find(({ node }) => node === "write")).toEqual({ node: "write", answeredBy: "model", inputChanged: true });
  });

  it("routes on the confidence of a recorded node", async () => {
    const world = outside();
    const graded = { ...createFetchNode({ id: "find", inputSchema: Text, outputSchema: Text, sideEffects: { kind: "reads", resource: resourceName("pg:x") }, fetch: async (input) => world.call("find", input) }),
      confidence: { mode: "value", extract: () => confidence("high", "heuristic") } };
    const step = (id: string) => createTransformNode({ id, inputSchema: Text, outputSchema: Text, transform: ({ text }) => ok({ text: `${id} ${text}` }) });
    const dag = defineDag({
      id: "routed", nodes: { find: graded, sure: step("sure"), unsure: step("unsure"), last: createTransformNode({
        id: "last", inputSchema: z.object({ sure: Text.optional(), unsure: Text.optional() }), outputSchema: Text, transform: ({ sure, unsure }) => ok((sure ?? unsure)!),
      }) },
      edges: [
        { from: DAG_INPUT, to: "find" },
        { from: "find", to: "sure", when: { label: "sure", version: 1, check: () => true, minConfidence: "high" } },
        { from: "find", to: "unsure", kind: "default" },
        { from: "sure", to: "last", optional: true }, { from: "unsure", to: "last", optional: true },
      ],
      outputNodeId: "last",
    } as never);
    const recorded = await record(dag);
    expect(recorded.output).toEqual({ text: "sure overdue" });
    expect((await replay(recorded, dag)).result).toMatchObject({ kind: "completed", sameOutput: true });
  });

  it.each([
    ["passed", 0.9, "passed"], ["failed", 0.1, "failed"], ["not-evaluated", undefined, "skipped-llm-failure"],
  ] as const)("reports the DAG's own judges: %s", async (judges, score, outcome) => {
    const world = outside();
    const dag = defineLinearDag({ id: "letters", nodes: letters(world).nodes as never, evalJudges: [createEvalJudgeNode({ id: "tone", criteria: ["polite"], threshold: 0.5 } as never)] } as never);
    const recorded = await record(letters(world));
    const judgeLlm = new FakeLlmClient(() => ({ score, criteria_scores: [{ name: "polite", score }], failed_criteria: judges === "failed" ? ["polite"] : [], reason: "r" }));
    const { result } = await replay(recorded, dag, { capabilities: { llm: model().llm, prompts: promptsOf(PROMPTS), judgeLlm } });
    expect(result).toMatchObject({ kind: "completed", judges, judgeResults: [{ outcome }] });
  });
});

describe("any two versions", () => {
  const version = fc.record({
    model: fc.constantFrom("m1", "m2"), prompt: fc.constantFrom("Write {{text}}", "Say {{text}}"), upper: fc.boolean(),
  });
  const at = (world: Outside, { model: name, upper }: { model: string; upper: boolean }) =>
    letters(world, { model: name, clean: (text) => (upper ? text.toUpperCase() : text) });

  it("never reach outside, and ask the model exactly when its call differs from the recorded one", async () => {
    await fc.assert(fc.property(version, version, async (then, now) => {
      const world = outside();
      const recorded = await record(at(world, then), INPUT, { prompts: promptsOf({ write: then.prompt }) });
      const { asked, result } = await replay(recorded, at(world, now), { prompts: { write: now.prompt } });
      expect(world.calls).toEqual(["find", "send"]);
      // The recorded read answers alike for any input, so only the model and the prompt reach the call.
      const changed = then.model !== now.model || then.prompt !== now.prompt;
      expect(asked).toEqual(changed ? [now.model] : []);
      expect(result.outdated).toEqual([...(then.upper !== now.upper ? ["find"] : []), ...(changed ? ["send"] : [])]);
    }), { numRuns: 40 });
  });
});

describe("the example in the guide", () => {
  const guide = readFileSync(join(__dirname, "../../docs/llm-dag-authoring.md"), "utf8");
  const example = /```ts\n(import \{ readdirSync[^]*?)```/.exec(guide)?.[1];
  const dag = (name: string) => defineLinearDag({ id: "named", nodes: [createLlmNode({
    id: "write", inputSchema: Text, outputSchema: z.object({ customer: z.string() }), model: name, promptName: "write", buildInput: (input) => input,
  })] });

  /** Run the example as printed, over one recorded file. */
  const runExample = async (now: DagDef, answer: string): Promise<void> => {
    if (example === undefined) throw new Error("the guide has no replay example");
    const prompts = promptsOf({ write: "{{text}}" });
    const text = await checkpointOf(dag("m1"), INPUT, { llm: new FakeLlmClient(() => ({ customer: "Ada" })), prompts });
    const bodies: (() => Promise<void>)[] = [];
    const names = {
      expect, it: (_name: string, body: () => Promise<void>) => { bodies.push(body); }, parseRunRecording, replayRun,
      dag: now, llm: new FakeLlmClient(() => ({ customer: answer })), prompts, readdirSync: () => ["r1.json"], readFileSync: () => text,
    };
    new Function(...Object.keys(names), new Bun.Transpiler({ loader: "ts" }).transformSync(example.replace(/^import .*$/gm, "")))(...Object.values(names));
    expect(bodies).toHaveLength(1);
    await bodies[0]!();
  };

  it("passes when the new model still names the customer, and fails when it does not", async () => {
    await runExample(dag("m2"), "Ada");
    await expect(runExample(dag("m2"), "Bob")).rejects.toThrow();
  });
});

describe("parseRunRecording", () => {
  it("reads the file runtime's and the host's checkpoint alike, and refuses a run that did not complete", async () => {
    const world = outside();
    const text = await checkpointOf(letters(world), INPUT, { llm: model().llm, prompts: promptsOf(PROMPTS) });
    const { data } = JSON.parse(text) as { data: { state: unknown; context: object } };
    expect(read(JSON.stringify({ checkpoint: JSON.stringify(data), approvals: [] }))).toEqual(read(text));
    expect(read(text)).toMatchObject({ output: { text: "m1 on Write customer who is overdue" } });
    // A node that changed while the run was parked is read back as one, and asked again.
    const changes = [{ nodeId: "write", field: "llm.model", from: "m0", to: "m1" }];
    const parked = read(JSON.stringify({ schemaVersion: 1, data: { ...data, context: { ...data.context, __behaviourChanges: changes } } }));
    expect([...parked.changedMidRun]).toEqual(["write"]);
    expect((await replay(parked, letters(world))).asked).toEqual(["m1"]);
    expect(parseRunRecording(JSON.stringify({ schemaVersion: 1, data: { ...data, state: { kind: "pending" } } })))
      .toEqual({ ok: false, error: "is of a run that did not complete: it is pending" });
    expect(parseRunRecording("secret")).toEqual({ ok: false, error: "is not JSON" });
  });
});

describe("replayRun — pure-model maps and changed inputs", () => {
  const llmStep = (name: string, outputSchema: z.ZodType = Text) => createLlmNode({
    id: "write",
    inputSchema: Text,
    outputSchema,
    model: name,
    promptName: "write",
    buildInput: (input) => input,
  });

  it("keeps an unchanged pure-model map's recorded output without asking the model", async () => {
    const dag = fanOver([llmStep("m1")]);
    const input = { items: [INPUT] };
    const recorded = await record(dag, input);
    const { asked, result } = await replay(recorded, dag);
    expect(asked).toEqual([]);
    expect(result).toMatchObject({ kind: "completed", sameOutput: true });
    expect(answers(result).each).toBe("recording");
  });

  it("re-runs a pure-model map's models when its input changed, and rejects a shape the child schema refuses", async () => {
    const looseStep = (name: string) => llmStep(name, z.unknown());
    const input = { items: [INPUT] };
    const recorded = await record(fanOver([looseStep("m1")]), input);
    const badLlm = new FakeLlmClient(() => ({ wrong: "shape" }));
    const result = await replayRun(recorded, {
      dag: fanOver([looseStep("m2")]),
      capabilities: { llm: badLlm, prompts: promptsOf(PROMPTS) },
    });
    expect(result).toMatchObject({
      kind: "failed",
      message: expect.stringContaining("fan index 0 produced an output the child schema rejects"),
    });
  });

  it("reports changed input when the recorded input is undefined and the current schema refuses it", async () => {
    const nodeOf = (inputSchema: z.ZodType<string | undefined>) => createLlmNode({
      id: "write",
      inputSchema,
      outputSchema: Text,
      model: "m1",
      promptName: "write",
      buildInput: (input) => ({ text: input ?? "none" }),
    });
    const optionalDag = defineLinearDag({ id: "one", nodes: [nodeOf(z.string().optional())] });
    const requiredDag = defineLinearDag({ id: "one", nodes: [nodeOf(z.string())] });
    const recorded = read(await checkpointOf(optionalDag, undefined, {
      llm: model().llm,
      prompts: promptsOf(PROMPTS),
    }));
    const planOf = planReplay(recorded, requiredDag, promptsOf(PROMPTS), new Set());
    const plan = planOf(requiredDag.nodes[0]!);
    expect(plan.kind).toBe("ask");
    if (plan.kind === "ask") expect(plan.inputChanged(undefined)).toBe(true);
  });
});

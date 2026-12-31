// ADR-0116 end to end: a run parked under one version of a DAG resumes under another.

import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { BEHAVIOUR_MANIFEST_VERSION } from "../checkpoint/behaviour-manifest.js";
import { compileDagToMachine } from "../dag-runtime/machine.js";
import { parsePersistedDagContext, persistDagContext, type PersistedDagContext } from "../dag-runtime/persistence.js";
import { runDagStatefulOutcome } from "../dag-runtime/run-dag-stateful.js";
import { defineDagFromArray } from "../executor/define-dag.js";
import { withHumanReview } from "../nodes/human-review.js";
import { createLlmNode } from "../nodes/llm.js";
import { createTransformNode } from "../nodes/transform.js";
import { __resetFrameworkLogger, setFrameworkLogger } from "../logger.js";
import { createInMemoryJob } from "../queue/in-memory-job.js";
import type { DagPhase, DagMachineContextPersisted } from "../dag-runtime/types.js";
import type { BehaviourChange } from "../types/behaviour-change.js";
import type { DagDef } from "../types/dag.js";
import type { ObserverEvent } from "../types/events.js";
import { formatFrameworkError, isFrameworkError } from "../types/errors.js";
import { DAG_INPUT, nodeId } from "../types/ids.js";
import type { LlmClient } from "../types/llm.js";
import { ok } from "../types/result.js";
import { tokensOnly } from "../types/token-usage.js";
import { testNodeContext } from "./_context-factories.js";
import { D, R } from "./_id-helpers.js";

const text = z.object({ text: z.string() });

type Version = { model?: string; draftPrompt?: string; polishPrompt?: string; draftSchema?: z.ZodType; gated?: boolean; gatePolish?: boolean; audited?: boolean };

/** draft (gated) -> polish (LLM): the run parks at the gate, before the model is called. */
const dagOf = ({ model = "m1", draftSchema = text, gated = true, gatePolish = false, audited = false, draftPrompt = "Send it?", polishPrompt = "Keep it?" }: Version = {}): DagDef => {
  const draft = createTransformNode({ id: "draft", inputSchema: text, outputSchema: draftSchema, transform: (v) => ok(v) });
  const polish = createLlmNode({ id: "polish", inputSchema: text, outputSchema: text, promptName: "polish", model, buildInput: () => ({}) });
  return defineDagFromArray({
    id: "letters",
    nodes: [
      gated ? withHumanReview(draft as unknown as DagDef["nodes"][number], { prompt: draftPrompt }) : draft,
      gatePolish ? withHumanReview(polish as unknown as DagDef["nodes"][number], { prompt: polishPrompt }) : polish,
      ...(audited ? [createTransformNode({ id: "audit", inputSchema: text, outputSchema: text, transform: (v) => ok(v) })] : []),
    ] as never,
    edges: [{ from: DAG_INPUT, to: "draft" }, { from: "draft", to: "polish" }, ...(audited ? [{ from: "polish", to: "audit" }] : [])],
    outputNodeId: "polish",
  });
};

const harness = (template = "v1") => {
  const events: ObserverEvent[] = [];
  const models: string[] = [];
  const registry = { polish: template };
  const answer: LlmClient["sendStructured"] = async (req) => {
    models.push(req.model);
    return ok({ output: { text: "done" }, rawText: "{}", ...tokensOnly(1, 1) }) as never;
  };
  const ctx = testNodeContext({
    runId: R("run-1"),
    dagId: D("letters"),
    llm: { sendStructured: answer, sendWithTools: answer as never },
    prompts: { get: (name) => (name === "polish" ? registry.polish : null) },
    observer: { observe: (event) => { events.push(event); } },
  });
  return { events, models, registry, ctx };
};

type Job = ReturnType<typeof createInMemoryJob<DagPhase, DagMachineContextPersisted>>;
const input = { text: "hello" };

/** Drive a fresh run of `dag` to its gate. */
const park = async (dag: DagDef, h: ReturnType<typeof harness>): Promise<Job> => {
  const compiled = compileDagToMachine(dag, input);
  if (!compiled.ok) throw new Error("compile failed");
  const job = createInMemoryJob<DagPhase, DagMachineContextPersisted>({
    state: compiled.value.initialState,
    context: persistDagContext(compiled.value.initialContext, dag, h.ctx.prompts),
  });
  const parked = await runDagStatefulOutcome(dag, input, h.ctx, { jobLike: job, onHumanReview: async () => ({ kind: "pending" }) });
  if (!parked.ok || parked.value.kind !== "suspended") throw new Error(`expected a parked run, got ${JSON.stringify(parked)}`);
  return job;
};

const resume = (dag: DagDef, h: ReturnType<typeof harness>, job: Job) =>
  runDagStatefulOutcome(dag, input, h.ctx, { jobLike: job, onHumanReview: async () => ({ kind: "approve", actor: "ann" }) });

const changedFields = (events: readonly ObserverEvent[]): readonly string[] =>
  events.flatMap((e) => (e.type === "behaviour-changed" ? [`${e.nodeId}.${e.field}`] : []));
/** What the framework logs as a warning while `act` runs. */
const warningsDuring = async (act: () => Promise<void>): Promise<readonly string[]> => {
  const warnings: string[] = [];
  setFrameworkLogger({ debug: () => {}, info: () => {}, error: () => {}, warn: (message) => { warnings.push(message); } });
  try {
    await act();
  } finally {
    __resetFrameworkLogger();
  }
  return warnings;
};
const contextOf = (job: Job): PersistedDagContext => job.data.context as PersistedDagContext;

describe("a parked run under a changed DAG", () => {
  /** Resume past the first gate and stop at the second. */
  const toSecondGate = (dag: DagDef, h: ReturnType<typeof harness>, job: Job) =>
    runDagStatefulOutcome(dag, input, h.ctx, {
      jobLike: job,
      onHumanReview: async ({ nodeId }) => (nodeId === "draft" ? { kind: "approve", actor: "ann" } : { kind: "pending" }),
    });

  it("resumes silently when nothing changed", async () => {
    const h = harness();
    const job = await park(dagOf(), h);
    expect((await resume(dagOf(), h, job)).ok).toBe(true);
    expect(changedFields(h.events)).toEqual([]);
    expect(contextOf(job).__behaviourChanges).toBeUndefined();
  });

  it("continues across a model and prompt change, and records both on the run", async () => {
    const h = harness();
    const job = await park(dagOf(), h);
    h.registry.polish = "v2";
    const warnings = await warningsDuring(async () => {
      const resumed = await resume(dagOf({ model: "m2" }), h, job);
      expect(resumed.ok && resumed.value.kind).toBe("completed");
    });
    expect(warnings).toEqual([expect.stringMatching(/run-1.*polish\.llm\.model, polish\.llm\.prompt/)]);
    expect(h.models).toEqual(["m2"]);
    expect(changedFields(h.events)).toEqual(["polish.llm.model", "polish.llm.prompt"]);
    const persisted = parsePersistedDagContext(contextOf(job));
    if (!persisted.ok) throw new Error(persisted.error);
    expect(persisted.value.__behaviourChanges?.map(({ field, from, to }) => [field, from, to])[0]).toEqual(["llm.model", "m1", "m2"]);
    expect(persisted.value.__behaviourManifest?.nodes.find(({ id }) => id === "polish")?.llm?.model).toBe("m2");
  });

  it("keeps the changes of an earlier resume", async () => {
    const h = harness();
    const twoGates = (model: string) => dagOf({ model, gatePolish: true });
    const job = await park(twoGates("m1"), h);
    const second = await toSecondGate(twoGates("m2"), h, job);
    expect(second.ok && second.value.kind).toBe("suspended");
    expect((await resume(twoGates("m3"), h, job)).ok).toBe(true);
    expect(contextOf(job).__behaviourChanges?.map(({ from, to }) => [from, to])).toEqual([["m1", "m2"], ["m2", "m3"]]);
  });

  it("asks the reviewer the deployed question at a gate the run has not reached", async () => {
    const h = harness();
    const job = await park(dagOf({ gatePolish: true }), h);
    const second = await toSecondGate(dagOf({ gatePolish: true, polishPrompt: "Keep this version?" }), h, job);
    expect(second.ok && second.value.kind === "suspended" && (second.value.prompt as string)).toBe("Keep this version?");
    expect(changedFields(h.events)).toEqual(["polish.gatePrompt"]);
  });

  it("keeps the question a waiting gate already asked", async () => {
    const h = harness();
    const job = await park(dagOf(), h);
    const waiting = await runDagStatefulOutcome(dagOf({ draftPrompt: "Send this one?" }), input, h.ctx, {
      jobLike: job, onHumanReview: async () => ({ kind: "pending" }),
    });
    expect(waiting.ok && waiting.value.kind === "suspended" && (waiting.value.prompt as string)).toBe("Send it?");
    expect(changedFields(h.events)).toEqual(["draft.gatePrompt"]);
  });

  it("keeps the stored question of a removed gate that a run held to its topology still reaches", async () => {
    const h = harness();
    const job = await park(dagOf({ gatePolish: true }), h);
    const { __behaviourManifest: _dropped, ...legacy } = contextOf(job);
    await job.updateData({ ...job.data, context: legacy as DagMachineContextPersisted });
    const second = await toSecondGate(dagOf(), h, job);
    if (!second.ok || second.value.kind !== "suspended") throw new Error("expected a suspended run");
    expect([second.value.nodeId as string, second.value.prompt as string]).toEqual(["polish", "Keep it?"]);
  });

  it("does not forget a prompt it could not read during one resume", async () => {
    const h = harness();
    const dag = dagOf({ gatePolish: true });
    const job = await park(dag, h);
    let reads = 0;
    // The manifest's read fails; the node's own read works.
    const flaky = { ...h, ctx: testNodeContext({ ...h.ctx, prompts: { get: (name: string) => { reads += 1; if (reads === 1) throw new Error("registry down"); return name === "polish" ? h.registry.polish : null; } } } as never) };
    const warnings = await warningsDuring(async () => { expect((await toSecondGate(dag, flaky, job)).ok).toBe(true); });
    expect(warnings).toEqual([expect.stringMatching(/run-1.*prompt.*polish/)]);
    expect(changedFields(h.events)).toEqual([]);
    h.registry.polish = "v2";
    expect((await resume(dag, h, job)).ok).toBe(true);
    expect(changedFields(h.events)).toEqual(["polish.llm.prompt"]);
  });

  for (const [what, manifest] of [["no manifest", undefined], ["another manifest version", { version: BEHAVIOUR_MANIFEST_VERSION + 1 }]] as const) {
    it(`refuses another topology with ${what}`, async () => {
      const h = harness();
      const job = await park(dagOf(), h);
      const { __behaviourManifest: _dropped, ...rest } = contextOf(job);
      await job.updateData({ ...job.data, context: { ...rest, ...(manifest && { __behaviourManifest: manifest }) } as unknown as DagMachineContextPersisted });
      const resumed = await resume(dagOf({ audited: true }), h, job);
      if (resumed.ok || resumed.error.kind !== "checkpoint-version-mismatch") throw new Error("expected a refusal");
      expect(resumed.error.actual).toBe(rest.__dagFingerprint);
      expect(resumed.error.changes).toBeUndefined();
      expect(h.models).toEqual([]);
    });
  }

  it("names the first five changes in the message and counts the rest", () => {
    const change = (n: number): BehaviourChange => ({ nodeId: nodeId(`n${n}`), field: "output", from: "a", to: "b" });
    const message = formatFrameworkError({
      kind: "checkpoint-version-mismatch", runId: R("run-1"), expected: "x", actual: "y",
      changes: [change(1), change(2), change(3), change(4), change(5), change(6), change(7)],
    });
    expect(message).toContain("node 'n5' output: a -> b; and 2 more");
    expect(message).not.toContain("n6");
  });

  const refusals: readonly (readonly [string, Version, string])[] = [
    ["a stored output's schema", { draftSchema: z.object({ text: z.string(), tone: z.string() }) }, "output"],
    ["a removed human-review gate", { gated: false }, "gate"],
  ];
  for (const [what, version, field] of refusals) {
    it(`refuses ${what}, naming the node and field, before any node runs`, async () => {
      const h = harness();
      const job = await park(dagOf(), h);
      const before = JSON.stringify(contextOf(job).__behaviourManifest);
      const resumed = await resume(dagOf(version), h, job);
      if (resumed.ok || resumed.error.kind !== "checkpoint-version-mismatch") throw new Error("expected a refusal");
      expect(resumed.error.changes?.map((change) => [change.nodeId as string, change.field])).toEqual([["draft", field]]);
      expect(resumed.error.expected).not.toBe(resumed.error.actual);
      expect(formatFrameworkError(resumed.error)).toContain(`node 'draft' ${field}:`);
      expect(isFrameworkError(JSON.parse(JSON.stringify(resumed.error)))).toBe(true);
      expect(h.models).toEqual([]);
      expect(JSON.stringify(contextOf(job).__behaviourManifest)).toBe(before);
    });
  }

  it("holds a checkpoint from before manifests to its topology, then stamps it", async () => {
    const h = harness();
    const job = await park(dagOf(), h);
    const { __behaviourManifest: _dropped, ...legacy } = contextOf(job);
    await job.updateData({ ...job.data, context: legacy as DagMachineContextPersisted });
    expect((await resume(dagOf({ model: "m2" }), h, job)).ok).toBe(true);
    expect(changedFields(h.events)).toEqual([]);
    expect(contextOf(job).__behaviourManifest).toBeDefined();
  });

  /** Replace the stored manifest in a job that, like any raw queue job, does not parse its context. */
  const restamp = (job: Job, manifest: unknown) =>
    job.updateData({ ...job.data, context: { ...contextOf(job), __behaviourManifest: manifest } as unknown as DagMachineContextPersisted });

  it.each([
    ["an older", BEHAVIOUR_MANIFEST_VERSION - 1],
    ["a newer", BEHAVIOUR_MANIFEST_VERSION + 1],
  ])("holds a checkpoint of %s manifest version to its topology, and says so", async (_age, version) => {
    const h = harness();
    const job = await park(dagOf(), h);
    await restamp(job, { version, nodes: "another shape" });
    const warnings = await warningsDuring(async () => { expect((await resume(dagOf({ model: "m2" }), h, job)).ok).toBe(true); });
    expect(changedFields(h.events)).toEqual([]);
    expect(warnings.filter((message) => message.includes("run-1") && message.includes("topology"))).toHaveLength(1);
    expect(contextOf(job).__behaviourManifest?.version).toBe(BEHAVIOUR_MANIFEST_VERSION);
  });

  it("fails a resume on a malformed stored manifest with a typed error, before any node runs", async () => {
    const h = harness();
    const job = await park(dagOf(), h);
    await restamp(job, { version: BEHAVIOUR_MANIFEST_VERSION });
    const resumed = await resume(dagOf(), h, job);
    if (resumed.ok) throw new Error("expected a refusal");
    expect(resumed.error).toMatchObject({ kind: "checkpoint-corrupt", runId: "run-1", message: expect.stringContaining("context.__behaviourManifest is not a version") });
    expect(h.models).toEqual([]);
  });

  it("names the added node when the topology changed", async () => {
    const h = harness();
    const job = await park(dagOf(), h);
    const resumed = await resume(dagOf({ audited: true }), h, job);
    if (resumed.ok || resumed.error.kind !== "checkpoint-version-mismatch") throw new Error("expected a refusal");
    expect(resumed.error.changes?.map(({ nodeId: id, field }) => [id as string, field]))
      .toEqual([["audit", "node"], ["audit", "edge polish->audit"]]);
  });

  it("rejects a malformed stored manifest or change list", async () => {
    const context = contextOf(await park(dagOf(), harness()));
    const { __dagFingerprint: _unstamped, ...unstamped } = context;
    expect(parsePersistedDagContext(unstamped).ok).toBe(false);
    expect(parsePersistedDagContext({ ...context, __behaviourManifest: { version: BEHAVIOUR_MANIFEST_VERSION } }).ok).toBe(false);
    expect(parsePersistedDagContext({ ...context, __behaviourChanges: [{ nodeId: "not an id!", field: "x", from: "a", to: "b" }] }).ok).toBe(false);
  });
});

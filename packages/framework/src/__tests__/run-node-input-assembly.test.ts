// The node-dispatch seam called directly: input assembly from 0/1/many required
// and optional sources, and what each refusal returns and emits. A plain
// child-dispatch fake refuses unexpected maps.
import { describe, it, expect } from "bun:test";
import { z } from "zod";
import { N, D } from "./_id-helpers.js";
import { runNodeShared } from "../dag-runtime/run-node.js";
import { err, ok } from "../types/result.js";
import type { Capability, NodeDef } from "../types/node.js";
import type { FrameworkError } from "../types/errors.js";
import type { NodeId } from "../types/ids.js";
import { makeNodeContext } from "../shared/index.js";
import { validateCapabilities } from "../shared/capabilities.js";
import { RecordingObserver } from "../observer/observer.js";
import { ordinaryExecution } from "./_execution-scope.js";

const echoNode: NodeDef<unknown, unknown> = {
  id: N("echo"), kind: "transform", inputSchema: z.unknown(), outputSchema: z.unknown(),
  requires: [], sideEffects: { kind: "none" }, confidence: { mode: "none" },
  run: async input => ok(input),
};
const validated = validateCapabilities({ nodes: [echoNode] }, makeNodeContext({ runId: "test-run", dagId: "test-dag" }));
if (!validated.ok) throw new Error("echo context must validate");
const ctx = validated.value;

const cases: readonly Readonly<{
  name: string;
  required: readonly NodeId[];
  optional: readonly NodeId[];
  outputs: readonly (readonly [string, unknown])[];
  expected: unknown;
}>[] = [
  { name: "0 required, 0 optional → undefined (source node)", required: [], optional: [], outputs: [], expected: undefined },
  { name: "1 required → bare upstream value", required: [N("upstream")], optional: [], outputs: [["upstream", { x: 42 }]], expected: { x: 42 } },
  { name: "2 required → keyed object", required: [N("a"), N("b")], optional: [], outputs: [["a", "valueA"], ["b", "valueB"]], expected: { a: "valueA", b: "valueB" } },
  { name: "optional present → all keys", required: [N("r")], optional: [N("opt")], outputs: [["r", "reqVal"], ["opt", "optVal"]], expected: { r: "reqVal", opt: "optVal" } },
  { name: "optional absent → undefined value", required: [N("r")], optional: [N("missing")], outputs: [["r", "reqVal"]], expected: { r: "reqVal", missing: undefined } },
  { name: "mixed required and optional", required: [N("a"), N("b")], optional: [N("c")], outputs: [["a", 1], ["b", 2]], expected: { a: 1, b: 2, c: undefined } },
];

describe("runNodeShared input assembly", () => {
  for (const test of cases) it(test.name, async () => {
    const outputs = new Map<NodeId, unknown>(test.outputs.map(([id, value]) => [N(id), value]));
    const { result } = await runNodeShared(echoNode, ctx, D("d"), outputs,
      { required: test.required, optional: test.optional }, ordinaryExecution);
    expect(result).toEqual(ok(test.expected));
  });
});

describe("runNodeShared refusals", () => {
  const run = async (over: Partial<NodeDef<unknown, unknown, FrameworkError, readonly Capability[]>>, opts: Parameters<typeof runNodeShared>[6]) => {
    const observer = new RecordingObserver();
    const { result } = await runNodeShared({ ...echoNode, ...over }, { ...ctx, observer }, D("d"), new Map(),
      { required: [], optional: [] }, ordinaryExecution, opts);
    return { result, events: observer.events };
  };

  it("returns the checkpointed value without running the node, and refuses one its schema no longer accepts", async () => {
    let runs = 0;
    const node = { outputSchema: z.number(), run: async () => { runs += 1; return ok(0); } };

    const replayed = await run(node, { checkpoint: new Map([["echo", 7]]) });
    expect(replayed.result).toEqual(ok(7));
    expect(replayed.events).toMatchObject([{ type: "node-skipped", reason: "checkpoint" }]);

    const refused = await run(node, { checkpoint: new Map([["echo", "seven"]]) });
    expect(refused.result).toMatchObject({ ok: false, error: { kind: "validation", nodeId: "echo" } });
    expect(refused.events).toMatchObject([{ type: "node-error", error: expect.stringContaining("checkpoint replay rejected") }]);
    expect(runs).toBe(0);
  });

  it("emits the error a node returned", async () => {
    const error = { kind: "transient", nodeId: N("echo"), message: "later" } as const;
    const failed = await run({ run: async () => err(error) }, {});
    expect(failed.result).toEqual(err(error));
    expect(failed.events).toMatchObject([{ type: "node-start" }, { type: "node-error", frameworkError: error }]);
  });

  it("refuses the node when the broker throws on being asked what it provides", async () => {
    let ran = false;
    const failed = await run({ requires: ["http"], run: async () => { ran = true; return ok(1); } }, {
      minting: {
        broker: { provides: () => { throw new Error("hostile provides"); }, mintFor: async () => { throw new Error("minted"); } },
        origin: { kind: "agent", agentClientId: "agent-x" },
        meterLlm: () => { throw new Error("metered"); },
      },
    });
    expect(failed.result).toMatchObject({ ok: false, error: {
      kind: "node-crash", retriability: "non-retriable", message: expect.stringContaining("hostile provides"),
    } });
    expect(failed.events).toMatchObject([{ type: "node-start" }, { type: "node-error" }]);
    expect(ran).toBe(false);
  });
});

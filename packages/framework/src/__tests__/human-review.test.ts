import { describe, expect, it } from "bun:test";
import { N } from "./_id-helpers.js";
import { z } from "zod";
import { ok } from "../types/result.js";
import { createTransformNode } from "../nodes/transform.js";
import { createFetchNode } from "../nodes/fetch.js";
import { createHumanReviewNode, withHumanReview } from "../nodes/human-review.js";
import { defineDag } from "../executor/define-dag.js";
import { DAG_INPUT, type NodeId, type RunId } from "../types/ids.js";
import { runDag } from "../executor/run-dag.js";
import { testNodeContext } from "./_context-factories.js";
import { behaviourManifest } from "../checkpoint/behaviour-manifest.js";

describe("createHumanReviewNode", () => {
  const schema = z.object({ proposal: z.string() });

  it("attaches the humanReview gate with the given prompt", () => {
    const gate = createHumanReviewNode({ id: N("review"), schema, prompt: "Approve?" });
    expect(gate.humanReview?.prompt as string).toBe("Approve?");
    expect(gate.kind).toBe("transform");
    expect(gate.requires).toEqual([]);
  });

  it("forwards its input unchanged (passthrough)", async () => {
    const gate = createHumanReviewNode({ id: N("review"), schema, prompt: "Approve?" });
    const input = { proposal: "Refund $25" };
    const result = await gate.run(input, {} as never);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual(input);
  });

  it("uses the single schema for both input and output", () => {
    const gate = createHumanReviewNode({ id: N("review"), schema, prompt: "Approve?" });
    expect(gate.inputSchema).toBe(schema);
    expect(gate.outputSchema).toBe(schema);
  });

  it("rejects an empty or whitespace-only prompt at construction", () => {
    // The prompt is the gate's entire human-facing payload — a blank one is an
    // illegal "asks nothing" gate that must not be representable.
    expect(() => createHumanReviewNode({ id: N("review"), schema, prompt: "" })).toThrow(
      /non-empty/,
    );
    expect(() => createHumanReviewNode({ id: N("review"), schema, prompt: "   \n\t " })).toThrow(
      /non-empty/,
    );
  });
});

describe("a review's own deadline (ADR-0144)", () => {
  const schema = z.object({ proposal: z.string() });
  const gateWith = (decideWithinMs?: number) =>
    createHumanReviewNode({ id: N("review"), schema, prompt: "Approve?", ...(decideWithinMs === undefined ? {} : { decideWithinMs }) });

  it("is stored with the gate, by either helper, and is absent when none is given", () => {
    expect(gateWith(3_600_000).humanReview as unknown).toEqual({ prompt: "Approve?", decideWithinMs: 3_600_000 });
    expect(gateWith().humanReview as unknown).toEqual({ prompt: "Approve?" });
    const work = createTransformNode({ id: N("draft"), inputSchema: schema, outputSchema: schema, transform: (input) => ok(input) });
    expect(withHumanReview(work, { prompt: "Approve?", decideWithinMs: 1_000 }).humanReview as unknown).toEqual({ prompt: "Approve?", decideWithinMs: 1_000 });
  });

  it.each([0, -1, 999, 1_000.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])("refuses %p at construction, naming the node", (decideWithinMs) => {
    expect(() => gateWith(decideWithinMs)).toThrow(/decideWithinMs must be a whole number of milliseconds, at least 1000 \(node 'review'\)/);
  });
});

describe("a review's own text (ADR-0148)", () => {
  const schema = z.object({ proposal: z.string() });

  it("is stored with the gate by either helper and receives the node's output", () => {
    const gate = createHumanReviewNode({ id: N("review"), schema, prompt: "Approve?", show: (output) => `Proposal: ${output.proposal}` });
    expect(gate.humanReview?.show?.({ proposal: "Refund $25" })).toBe("Proposal: Refund $25");
    const work = createTransformNode({ id: N("draft"), inputSchema: schema, outputSchema: schema, transform: (input) => ok(input) });
    const gated = withHumanReview(work, { prompt: "Approve?", show: (output) => output.proposal.toUpperCase() });
    expect(gated.humanReview?.show?.({ proposal: "refund" })).toBe("REFUND");
  });

  it("refuses a non-function show at construction, naming the node", () => {
    expect(() => createHumanReviewNode({ id: N("review"), schema, prompt: "Approve?", show: "not a function" as never })).toThrow(/show must be a function.*node 'review'/);
  });

  it("passes the gate's show to the hook request, and omits it when the gate has none", async () => {
    const seen: { readonly nodeId: NodeId; readonly output: unknown; readonly show?: (output: unknown) => string }[] = [];
    const gated = withHumanReview(createTransformNode({
      id: N("draft"), inputSchema: schema, outputSchema: schema,
      transform: (input) => ok({ proposal: input.proposal.toUpperCase() }),
    }), { prompt: "Approve?", show: (output) => `Draft: ${output.proposal}` });
    const dag = defineDag({
      id: "review-show",
      nodes: { draft: gated },
      edges: [{ from: DAG_INPUT, to: "draft" }],
      outputNodeId: "draft",
    });
    const ctx = testNodeContext({ runId: "run-review-show" as RunId });
    const result = await runDag(dag, { proposal: "refund" }, ctx, {
      onHumanReview: async (req) => { seen.push(req); return { kind: "pending" }; },
    });
    expect(result.ok).toBe(false);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.show?.({ proposal: "anything" })).toBe("Draft: anything");

    const plain = withHumanReview(createTransformNode({
      id: N("draft"), inputSchema: schema, outputSchema: schema, transform: (input) => ok(input),
    }), { prompt: "Approve?" });
    const seenPlain: { readonly nodeId: NodeId; readonly output: unknown; readonly show?: (output: unknown) => string }[] = [];
    await runDag(defineDag({ id: "review-plain", nodes: { draft: plain }, edges: [{ from: DAG_INPUT, to: "draft" }], outputNodeId: "draft" }), { proposal: "x" }, ctx, {
      onHumanReview: async (req) => { seenPlain.push(req); return { kind: "pending" }; },
    });
    expect(seenPlain[0]).toBeDefined();
    expect("show" in seenPlain[0]!).toBe(false);
  });

  it("does not move the behaviour manifest: show is presentation only", () => {
    const work = createTransformNode({ id: N("draft"), inputSchema: schema, outputSchema: schema, transform: (input) => ok(input) });
    const dagWith = (show?: (output: { proposal: string }) => string) => defineDag({
      id: "manifest-show",
      nodes: { draft: withHumanReview(work, { prompt: "Approve?", ...(show === undefined ? {} : { show }) }) },
      edges: [{ from: DAG_INPUT, to: "draft" }],
      outputNodeId: "draft",
    });
    expect(behaviourManifest(dagWith((output) => output.proposal), null)).toEqual(behaviourManifest(dagWith(), null));
  });
});

describe("withHumanReview", () => {
  it("gates an existing node while preserving kind, id, and behaviour", async () => {
    const base = createTransformNode({
      id: N("draft"),
      inputSchema: z.object({ n: z.number() }),
      outputSchema: z.object({ doubled: z.number() }),
      transform: (input) => ok({ doubled: input.n * 2 }),
    });

    const gated = withHumanReview(base, { prompt: "Approve the draft?" });

    expect(gated.id).toBe(base.id);
    expect(gated.kind).toBe("transform");
    expect(gated.humanReview?.prompt as string).toBe("Approve the draft?");
    // The original node's work is preserved — the gate is purely additive.
    expect(base.humanReview).toBeUndefined();
    const result = await gated.run({ n: 21 }, {} as never);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual({ doubled: 42 });
  });

  it("gates a node that does work (fetch) and keeps its requires", () => {
    const fetchNode = createFetchNode({
      id: N("load"),
      inputSchema: z.object({ id: z.string() }),
      outputSchema: z.object({ id: z.string(), value: z.number() }),
      fetch: async (input) => ok({ id: input.id, value: 1 }),
    });

    const gated = withHumanReview(fetchNode, { prompt: "Approve the fetched record?" });
    expect(gated.kind).toBe("fetch");
    expect(gated.humanReview?.prompt as string).toBe("Approve the fetched record?");
    expect(gated.requires).toEqual(fetchNode.requires);
  });

  it("rejects an empty prompt at construction", () => {
    const base = createTransformNode({
      id: N("draft"),
      inputSchema: z.object({ n: z.number() }),
      outputSchema: z.object({ n: z.number() }),
      transform: (input) => ok(input),
    });
    expect(() => withHumanReview(base, { prompt: "  " })).toThrow(/non-empty/);
  });

  it("rejects re-gating an already-gated node (double-gate is illegal)", () => {
    // Spreading a second gate over the first would silently drop the first
    // prompt — a node carries at most one review gate, so re-gating must throw
    // rather than last-write-win.
    const base = createTransformNode({
      id: N("draft"),
      inputSchema: z.object({ n: z.number() }),
      outputSchema: z.object({ n: z.number() }),
      transform: (input) => ok(input),
    });
    const gated = withHumanReview(base, { prompt: "First gate?" });
    expect(() => withHumanReview(gated, { prompt: "Second gate?" })).toThrow(
      /already carries a human-review gate/,
    );
    // The first gate is untouched — the failed re-gate did not mutate it.
    expect(gated.humanReview?.prompt as string).toBe("First gate?");
  });
});

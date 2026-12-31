import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { ok } from "../types/result.js";
import type { DagDefInput, Predicate } from "../types/dag.js";
import { DAG_INPUT, nodeId } from "../types/ids.js";
import { validateDagShape, withRetryLimits } from "../executor/validate-dag.js";
import { createTransformNode } from "../nodes/transform.js";
import type { Capability } from "../types/node.js";
import type { SideEffectProfile } from "../types/side-effects.js";
import { resourceName, witness, witnessValue } from "../types/witness.js";

const mkNode = (id: string) =>
  createTransformNode({
    id,
    inputSchema: z.any(),
    outputSchema: z.any(),
    transform: (i) => ok(i),
  });

describe("validateDagShape", () => {
  it("accepts a well-formed DAG", () => {
    const dag: DagDefInput = {
      id: "ok",
      nodes: { A: mkNode("A"), B: mkNode("B") },
      edges: [{ from: DAG_INPUT, to: "A" }, { from: "A", to: "B" }],
    };
    expect(validateDagShape(dag).ok).toBe(true);
  });

  it("snapshots validated nodes so caller mutation cannot invalidate the brand", () => {
    const requires: Capability[] = [];
    const backoffMs: [number, ...number[]] = [10, 20];
    const mutableNode = { ...mkNode("A"), requires, retry: { backoffMs } };
    const parsed = validateDagShape({
      id: "immutable",
      nodes: { A: mutableNode },
      edges: [{ from: DAG_INPUT, to: "A" }],
    });
    if (!parsed.ok) throw new Error(parsed.error.kind);

    requires.push("llm");
    backoffMs[0] = -1;
    mutableNode.id = nodeId("mutated");

    const validatedNode = parsed.value.nodes[0];
    expect(validatedNode?.id).toBe(nodeId("A"));
    expect(validatedNode?.requires).toEqual([]);
    expect(validatedNode?.retry?.backoffMs).toEqual([10, 20]);
    expect(Object.isFrozen(parsed.value)).toBe(true);
    expect(Object.isFrozen(validatedNode)).toBe(true);
    expect(Object.isFrozen(validatedNode?.requires)).toBe(true);
    expect(Object.isFrozen(validatedNode?.retry?.backoffMs)).toBe(true);
  });

  it("captures a stateful retry accessor once before validating and issuing it", () => {
    let reads = 0;
    const stateful = {
      ...mkNode("A"),
      get retry() {
        reads++;
        return reads === 1
          ? { backoffMs: [100] as [number], jitterRatio: 0 }
          : { backoffMs: [NaN] as [number], jitterRatio: 2 };
      },
    };
    const parsed = validateDagShape({
      id: "atomic-retry",
      nodes: { A: stateful },
      edges: [{ from: DAG_INPUT, to: "A" }],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.error.kind);
    expect(reads).toBe(1);
    expect(parsed.value.nodes[0]?.retry).toEqual({
      backoffMs: [100],
      jitterRatio: 0,
    });
  });

  it("snapshots conditional predicates so caller mutation cannot change routing policy", () => {
    const originalCheck = (value: unknown): boolean => value === "route-b";
    const predicate: {
      label: string;
      version: number;
      check: (value: unknown) => boolean;
      minConfidence: "high" | "medium" | "low" | "unknown";
    } = {
      label: "choose-b",
      version: 1,
      check: originalCheck,
      minConfidence: "medium",
    };
    const parsed = validateDagShape({
      id: "immutable-predicate",
      nodes: { A: mkNode("A"), B: mkNode("B"), C: mkNode("C") },
      edges: [
        { from: DAG_INPUT, to: "A" },
        { from: "A", to: "B", when: predicate },
        { from: "A", to: "C", kind: "default" },
      ],
    });
    if (!parsed.ok) throw new Error(parsed.error.kind);

    predicate.label = "mutated";
    predicate.version = 99;
    predicate.check = () => false;
    predicate.minConfidence = "low";

    const conditional = parsed.value.edges.find((edge) => edge.kind === "conditional");
    expect(conditional?.kind).toBe("conditional");
    if (conditional?.kind !== "conditional") return;
    expect(conditional.when).not.toBe(predicate);
    expect(conditional.when).toEqual({
      label: "choose-b",
      version: 1,
      check: originalCheck,
      minConfidence: "medium",
    });
    expect(conditional.when.check("route-b", {} as never)).toBe(true);
    expect(Object.isFrozen(conditional.when)).toBe(true);
  });

  it("rejects empty nodes", () => {
    const dag: DagDefInput = { id: "empty", nodes: {}, edges: [] };
    const r = validateDagShape(dag);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("validation");
  });

  it("rejects a source node whose inputSchema rejects `undefined` (non-unit)", () => {
    // The `NodeDef` type permits `{ isSource: true, inputSchema: <non-void> }`;
    // `createSourceNode` never produces it, but a hand-built node could. A source
    // consumes no DAG input, so its schema must accept the always-`undefined`
    // input. This guard makes the illegal pairing fail at definition time.
    const badSource = { ...mkNode("S"), isSource: true, inputSchema: z.object({ x: z.number() }) };
    const dag: DagDefInput = {
      id: "bad-source-schema",
      nodes: { S: badSource, B: mkNode("B") },
      edges: [{ from: "S", to: "B" }],
    };
    const r = validateDagShape(dag);
    expect(r.ok).toBe(false);
    if (!r.ok && r.error.kind === "validation") {
      expect(r.error.message).toContain("rejects `undefined`");
    } else {
      throw new Error(`expected a validation error, got ${r.ok ? "ok" : r.error.kind}`);
    }
  });

  it("rejects a sideEffects-less ordinary node (the capture-time defensive gate, pinned)", () => {
    // The `NodeDef` type requires `sideEffects` at every supported authoring
    // surface; a TS-bypassing dynamically-built node without the container
    // would otherwise carry `sideEffects: undefined` into the validated DagDef
    // and the stable describe payload. The round-13 remediation (accepted
    // code-reviewer-2 fix) added this gate clause — pinned here like its
    // sibling defensive checks (source inputSchema correlation, retry numeric
    // domains, hostile accessors) so a regression removing it fails loudly.
    const sideEffectsLess = {
      ...mkNode("S"),
      sideEffects: undefined,
    } as unknown as ReturnType<typeof mkNode>;
    const dag: DagDefInput = {
      id: "side-effects-less",
      nodes: { S: sideEffectsLess, B: mkNode("B") },
      edges: [{ from: "S", to: "B" }],
    };
    const r = validateDagShape(dag);
    expect(r.ok).toBe(false);
    if (!r.ok && r.error.kind === "validation") {
      expect(r.error.message).toContain(
        "is missing sideEffects — every NodeDef carries a side-effect profile with a kind",
      );
      // The message names the offending node (mutation pin: a message-only
      // `${kind}: ${message}` revert would silently drop the attribution).
      expect(r.error.message).toContain("node 'S'");
    } else {
      throw new Error(`expected a validation error for the sideEffects-less node, got ${r.ok ? "ok" : r.error.kind}`);
    }
  });

  it("contains a throwing source inputSchema probe as a node-attributed validation error", () => {
    const throwingSchema = z.unknown().superRefine(() => {
      throw new Error("source refinement exploded");
    });
    const source = { ...mkNode("S"), isSource: true, inputSchema: throwingSchema };
    const result = validateDagShape({
      id: "throwing-source-schema",
      nodes: { S: source },
      edges: [],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatchObject({ kind: "validation", nodeId: "S" });
      expect(result.error.kind === "validation" && result.error.message).toContain(
        "Source node 'S' inputSchema probe threw: source refinement exploded",
      );
    }
  });

  it("accepts a source node with a unit (z.void()) inputSchema", () => {
    const goodSource = { ...mkNode("S"), isSource: true, inputSchema: z.void() };
    const dag: DagDefInput = {
      id: "good-source-schema",
      nodes: { S: goodSource, B: mkNode("B") },
      edges: [{ from: "S", to: "B" }],
    };
    expect(validateDagShape(dag).ok).toBe(true);
  });

  it("rejects record key/node.id mismatch (the post-record-shape duplicate check)", () => {
    const dag: DagDefInput = {
      id: "dup",
      nodes: {
        A: mkNode("A"),
        B: mkNode("A"), // intentional id collision under different keys
      },
      edges: [],
    };
    const r = validateDagShape(dag);
    expect(r.ok).toBe(false);
    if (!r.ok && r.error.kind === "validation") {
      expect(r.error.message).toContain("record key and node.id must match");
    }
  });

  it("rejects an edge referencing an unknown source node", () => {
    const dag: DagDefInput = {
      id: "bad-source",
      nodes: { A: mkNode("A") },
      edges: [{ from: "ghost" as never, to: "A" }],
    };
    const r = validateDagShape(dag);
    expect(r.ok).toBe(false);
    if (!r.ok && r.error.kind === "validation") {
      expect(r.error.message).toContain("unknown source");
    }
  });

  it("rejects an edge referencing an unknown target node", () => {
    const dag: DagDefInput = {
      id: "bad-target",
      nodes: { A: mkNode("A") },
      edges: [{ from: "A", to: "ghost" as never }],
    };
    const r = validateDagShape(dag);
    expect(r.ok).toBe(false);
    if (!r.ok && r.error.kind === "validation") {
      expect(r.error.message).toContain("unknown target");
    }
  });

  it("rejects duplicate edges between the same (from, to)", () => {
    const dag: DagDefInput = {
      id: "dup-edge",
      nodes: { A: mkNode("A"), B: mkNode("B") },
      edges: [
        { from: "A", to: "B" },
        { from: "A", to: "B" },
      ],
    };
    const r = validateDagShape(dag);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe("duplicate-edge");
    }
  });

  it("rejects outputNodeId that does not exist", () => {
    const dag: DagDefInput = {
      id: "bad-output",
      nodes: { A: mkNode("A") },
      edges: [],
      outputNodeId: "ZZ" as never,
    };
    const r = validateDagShape(dag);
    expect(r.ok).toBe(false);
    if (!r.ok && r.error.kind === "validation") {
      expect(r.error.message).toContain("outputNodeId 'ZZ'");
    }
  });

  it("accepts diamond DAG with edges-only topology", () => {
    const dag: DagDefInput = {
      id: "diamond",
      nodes: {
        A: mkNode("A"),
        B: mkNode("B"),
        C: mkNode("C"),
        D: mkNode("D"),
      },
      edges: [
        { from: DAG_INPUT, to: "A" },
        { from: "A", to: "B" },
        { from: "A", to: "C" },
        { from: "B", to: "D" },
        { from: "C", to: "D" },
      ],
    };
    expect(validateDagShape(dag).ok).toBe(true);
  });

  it("rejects a retry.backoffMs entry that is NaN or negative", () => {
    for (const bad of [NaN, -1, Number.NEGATIVE_INFINITY]) {
      const node = { ...mkNode("A"), retry: { backoffMs: [1000, bad] as [number, ...number[]] } };
      const r = validateDagShape({
        id: "bad-backoff",
        nodes: { A: node },
        edges: [{ from: DAG_INPUT, to: "A" }],
      });
      expect(r.ok).toBe(false);
      if (!r.ok && r.error.kind === "validation") {
        expect(r.error.message).toContain("retry.backoffMs must be a non-empty ladder of finite non-negative numbers");
        expect(r.error.nodeId).toBe(nodeId("A"));
      } else {
        throw new Error(`expected a validation error for backoffMs=${String(bad)}, got ${r.ok ? "ok" : r.error.kind}`);
      }
    }
  });

  it("rejects an EMPTY retry.backoffMs ladder (no attempt-0 delay; vacuous every)", () => {
    // `[]` passes `every(...)` vacuously and the compiled `?? [1000, 2000, 4000]`
    // default never fires for `[]` — round-21 tda-1 closed the hole at the gate.
    // The tuple type makes `[]` unrepresentable for typed callers, so the
    // runtime gate is exercised through the untyped-input path (a cast): a
    // JS/JSON caller can still hand the gate `[]`.
    const node = { ...mkNode("A"), retry: { backoffMs: [] as unknown as [number, ...number[]] } };
    const r = validateDagShape({
      id: "empty-backoff",
      nodes: { A: node },
      edges: [{ from: DAG_INPUT, to: "A" }],
    });
    expect(r.ok).toBe(false);
    if (!r.ok && r.error.kind === "validation") {
      expect(r.error.message).toContain("retry.backoffMs must be a non-empty ladder");
      expect(r.error.nodeId).toBe(nodeId("A"));
    } else {
      throw new Error(`expected a validation error for the empty ladder, got ${r.ok ? "ok" : r.error.kind}`);
    }
  });

  it("rejects a review deadline that skipped the helpers' parse, and keeps a valid one (ADR-0144)", () => {
    const gatedWith = (decideWithinMs: unknown) => validateDagShape({
      id: "bad-deadline",
      nodes: { A: { ...mkNode("A"), humanReview: { prompt: "Approve?", decideWithinMs } as never } },
      edges: [{ from: DAG_INPUT, to: "A" }],
    });
    for (const bad of [0, 500, 1_500.5, Number.NaN, "4h", null]) {
      expect(gatedWith(bad)).toMatchObject({
        ok: false,
        error: { kind: "validation", nodeId: "A", message: "node 'A' humanReview.decideWithinMs must be a whole number of milliseconds, at least 1000" },
      });
    }
    expect(gatedWith(1_000).ok).toBe(true);
  });

  it("contains hostile retry-limit accessors and proxy traps before re-parsing", () => {
    const parsed = validateDagShape({
      id: "retry-override-totality",
      nodes: { A: mkNode("A") },
      edges: [{ from: DAG_INPUT, to: "A" }],
    });
    if (!parsed.ok) throw new Error(parsed.error.kind);

    const hostileLimits: readonly Readonly<Record<string, number>>[] = [
      {
        get A(): number {
          throw new Error("retry getter exploded");
        },
      },
      new Proxy({ A: 1 }, {
        ownKeys: () => {
          throw new Error("retry ownKeys exploded");
        },
      }),
    ];
    for (const limits of hostileLimits) {
      const result = withRetryLimits(parsed.value, limits);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toMatchObject({ kind: "validation", nodeId: "__dag__" });
        expect(result.error.kind === "validation" && result.error.message).toContain(
          "invalid retryLimits override capture",
        );
      }
    }
  });

  it("rejects retryLimits/defaultRetryLimit outside the non-negative-safe-integer domain", () => {
    for (const bad of [NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      const withLimit = validateDagShape({
        id: "bad-limits",
        nodes: { A: mkNode("A") },
        edges: [{ from: DAG_INPUT, to: "A" }],
        retryLimits: { A: bad },
      });
      expect(withLimit.ok).toBe(false);
      if (!withLimit.ok && withLimit.error.kind === "validation") {
        expect(withLimit.error.message).toContain(`retryLimits['A'] must be a non-negative safe integer`);
      } else {
        throw new Error(`expected a validation error for retryLimits.A=${String(bad)}, got ${withLimit.ok ? "ok" : withLimit.error.kind}`);
      }

      const withDefault = validateDagShape({
        id: "bad-limit-default",
        nodes: { A: mkNode("A") },
        edges: [{ from: DAG_INPUT, to: "A" }],
        defaultRetryLimit: bad,
      });
      expect(withDefault.ok).toBe(false);
      if (!withDefault.ok && withDefault.error.kind === "validation") {
        expect(withDefault.error.message).toContain("defaultRetryLimit must be a non-negative safe integer");
      } else {
        throw new Error(`expected a validation error for defaultRetryLimit=${String(bad)}, got ${withDefault.ok ? "ok" : withDefault.error.kind}`);
      }
    }
  });

  it("renders hostile non-stringifiable guard values through safeErrorMessage into the typed Err", () => {
    // Every stringifiable pinned value (NaN, -1, 1.5, Infinity) produces
    // message-identical diagnostics under both `String()` and
    // `safeErrorMessage`, so the round-13 total-rendering fix
    // (type-design-analyzer-2) is invisible to those pins. A non-stringifiable
    // value would throw out of the guard's diagnostics under a reverted
    // `String()` rendering — pinned here so the settlement in the promised
    // typed Err stays total over every value the guard accepts.
    const hostile = Object.create(null) as unknown as number;
    const withLimit = validateDagShape({
      id: "hostile-limits-value",
      nodes: { A: mkNode("A") },
      edges: [{ from: DAG_INPUT, to: "A" }],
      retryLimits: { A: hostile },
    });
    expect(withLimit.ok).toBe(false);
    if (!withLimit.ok && withLimit.error.kind === "validation") {
      expect(withLimit.error.message).toContain("retryLimits['A'] must be a non-negative safe integer");
    } else {
      throw new Error(`expected a validation error for the hostile retryLimits value, got ${withLimit.ok ? "ok" : withLimit.error.kind}`);
    }

    const withDefault = validateDagShape({
      id: "hostile-limit-default",
      nodes: { A: mkNode("A") },
      edges: [{ from: DAG_INPUT, to: "A" }],
      defaultRetryLimit: hostile,
    });
    expect(withDefault.ok).toBe(false);
    if (!withDefault.ok && withDefault.error.kind === "validation") {
      expect(withDefault.error.message).toContain("defaultRetryLimit must be a non-negative safe integer");
    } else {
      throw new Error(`expected a validation error for the hostile defaultRetryLimit, got ${withDefault.ok ? "ok" : withDefault.error.kind}`);
    }
  });

  it("rejects a retryLimits key that names no node in the DAG (type-design-analyzer-7)", () => {
    // `retryLimits` is a raw string-keyed record on the authoring surface and a
    // branded key type does not survive `Record<NodeId, number>` — TypeScript
    // erases it to a string index signature. So a typo can only be caught here,
    // and unchecked it silently no-ops: the node quietly runs on
    // `defaultRetryLimit ?? 0` instead of the budget its author configured.
    const r = validateDagShape({
      id: "typo-limits",
      nodes: { A: mkNode("A") },
      edges: [{ from: DAG_INPUT, to: "A" }],
      retryLimits: { Ay: 5 },
    });
    expect(r.ok).toBe(false);
    if (!r.ok && r.error.kind === "validation") {
      expect(r.error.message).toContain("retryLimits['Ay'] names no node");
    } else {
      throw new Error(`expected a validation error for the unknown retryLimits key, got ${r.ok ? "ok" : r.error.kind}`);
    }
  });

  it("still accepts a retryLimits key that names a real node", () => {
    expect(
      validateDagShape({
        id: "good-limits",
        nodes: { A: mkNode("A"), B: mkNode("B") },
        edges: [{ from: DAG_INPUT, to: "A" }, { from: "A", to: "B" }],
        retryLimits: { A: 1, B: 2 },
      }).ok,
    ).toBe(true);
  });

  it("accepts boundary-legal retryLimits/defaultRetryLimit and single-element ladders", () => {
    const dag: DagDefInput = {
      id: "ok-retry-budgets",
      nodes: { A: { ...mkNode("A"), retry: { backoffMs: [0] } } },
      edges: [{ from: DAG_INPUT, to: "A" }],
      retryLimits: { A: 0 },
      defaultRetryLimit: 3,
    };
    expect(validateDagShape(dag).ok).toBe(true);
  });

  it("rejects a retry.jitterRatio outside [0, 1] or non-finite", () => {
    for (const bad of [-0.1, 1.1, NaN, Number.POSITIVE_INFINITY]) {
      const node = { ...mkNode("A"), retry: { jitterRatio: bad } };
      const r = validateDagShape({
        id: "bad-jitter",
        nodes: { A: node },
        edges: [{ from: DAG_INPUT, to: "A" }],
      });
      expect(r.ok).toBe(false);
      if (!r.ok && r.error.kind === "validation") {
        expect(r.error.message).toContain("retry.jitterRatio must be a finite number in [0, 1]");
      } else {
        throw new Error(`expected a validation error for jitterRatio=${String(bad)}, got ${r.ok ? "ok" : r.error.kind}`);
      }
    }
  });

  it("accepts boundary-legal retry configs and bare defaults", () => {
    const node = {
      ...mkNode("A"),
      retry: { backoffMs: [0, 1000] as [number, ...number[]], jitterRatio: 0 },
    };
    const dag: DagDefInput = {
      id: "ok-retry",
      nodes: { A: node, B: { ...mkNode("B"), retry: { backoffMs: [500], jitterRatio: 1 } } },
      edges: [{ from: DAG_INPUT, to: "A" }, { from: "A", to: "B" }],
    };
    expect(validateDagShape(dag).ok).toBe(true);
  });
});

describe("validateDagShape — writes-node freshness extractors come in pairs", () => {
  const RESOURCE = resourceName("postgres:orders");
  const conditionedOn = () => witness("version", RESOURCE, "1");
  const newWitness = () => witnessValue("version", "2");
  // `SideEffectProfile` already makes a half-pair unrepresentable; the runtime
  // check guards values that bypass the types (JS authors, forged objects), so
  // the profile is handed over untyped.
  const withSideEffects = (sideEffects: object) =>
    validateDagShape({
      id: "freshness",
      nodes: { W: { ...mkNode("W"), sideEffects: sideEffects as SideEffectProfile } },
      edges: [{ from: DAG_INPUT, to: "W" }],
    });

  it.each([
    ["extractNewWitness", "extractConditionedOn", { extractNewWitness: newWitness }],
    ["extractConditionedOn", "extractNewWitness", { extractConditionedOn: conditionedOn }],
  ] as const)("refuses a writes node declaring only %s, naming the missing %s", (declared, absent, extractors) => {
    const r = withSideEffects({ kind: "writes", safeToRepeat: "test fixture", resource: RESOURCE, ...extractors });
    expect(r.ok).toBe(false);
    if (r.ok || r.error.kind !== "validation") {
      throw new Error(`expected a validation error, got ${r.ok ? "ok" : r.error.kind}`);
    }
    expect(r.error.nodeId).toBe(nodeId("W"));
    expect(r.error.message).toBe(`Node 'W' declares ${declared} but is missing ${absent}`);
  });

  it("accepts a writes node declaring both extractors", () => {
    const r = withSideEffects({
      kind: "writes",
      safeToRepeat: "test fixture",
      resource: RESOURCE,
      extractConditionedOn: conditionedOn,
      extractNewWitness: newWitness,
    });
    expect(r.ok).toBe(true);
  });
});

describe("validateDagShape — check precedence", () => {
  const RESOURCE = resourceName("postgres:orders");
  // A writes node with one freshness extractor; the types forbid it, so it is handed over untyped.
  const halfFresh = (id: string) => ({
    ...mkNode(id),
    sideEffects: { kind: "writes", safeToRepeat: "test fixture", resource: RESOURCE, extractNewWitness: () => witnessValue("version", "2") } as object as SideEffectProfile,
  });
  const pred = (label: string) => ({ label, version: 1, check: () => true }) as unknown as Predicate<unknown>;
  const badBackoff = { ...mkNode("A"), retry: { backoffMs: [-1] as [number] } };

  type Case = readonly [name: string, dag: DagDefInput, kind: string, message?: string];
  const cases: readonly Case[] = [
    [
      "a retry budget fault before an unknown edge endpoint",
      { id: "p1", nodes: { A: badBackoff }, edges: [{ from: "A", to: "ghost" as never }] },
      "validation",
      "retry.backoffMs must be a non-empty ladder",
    ],
    [
      "an unknown edge endpoint before a duplicate edge",
      {
        id: "p2",
        nodes: { A: mkNode("A"), B: mkNode("B") },
        edges: [{ from: "A", to: "B" }, { from: "A", to: "B" }, { from: "A", to: "ghost" as never }],
      },
      "validation",
      "unknown target node 'ghost'",
    ],
    [
      "a duplicate edge before a malformed predicate",
      {
        id: "p3",
        nodes: { A: mkNode("A"), B: mkNode("B") },
        edges: [{ from: DAG_INPUT, to: "A" }, { from: "A", to: "B", when: pred("") }, { from: "A", to: "B", kind: "default" }],
      },
      "duplicate-edge",
    ],
    [
      "a malformed predicate before a missing default edge",
      {
        id: "p4",
        nodes: { A: mkNode("A"), B: mkNode("B") },
        edges: [{ from: DAG_INPUT, to: "A" }, { from: "A", to: "B", when: pred("") }],
      },
      "validation",
      "predicate is missing a non-empty 'label'",
    ],
    [
      "a missing default edge before an outputNodeId that is not a node",
      {
        id: "p5",
        nodes: { A: mkNode("A"), B: mkNode("B") },
        edges: [{ from: DAG_INPUT, to: "A" }, { from: "A", to: "B", when: pred("p") }],
        outputNodeId: "ZZ" as never,
      },
      "missing-default-edge",
    ],
    [
      "an outputNodeId that is not a node before a half-declared freshness extractor",
      { id: "p6", nodes: { W: halfFresh("W") }, edges: [{ from: DAG_INPUT, to: "W" }], outputNodeId: "ZZ" as never },
      "validation",
      "outputNodeId 'ZZ' is not a node",
    ],
    [
      "a half-declared freshness extractor before an unreachable output",
      {
        id: "p7",
        nodes: { A: mkNode("A"), B: mkNode("B"), C: mkNode("C"), W: halfFresh("W") },
        edges: [
          { from: DAG_INPUT, to: "A" },
          { from: "A", to: "B", when: pred("p") },
          { from: "A", to: "C", kind: "default" },
          { from: DAG_INPUT, to: "W" },
        ],
        outputNodeId: "B" as never,
      },
      "validation",
      "declares extractNewWitness but is missing extractConditionedOn",
    ],
  ];

  // A plain loop, not it.each: bun passes a `done` callback in place of an absent trailing column.
  for (const [name, dag, kind, message] of cases) {
    it(`reports ${name}`, () => {
      const r = validateDagShape(dag);
      if (r.ok) throw new Error("expected a violation, got ok");
      expect(r.error.kind).toBe(kind as typeof r.error.kind);
      if (message !== undefined) expect("message" in r.error ? r.error.message : "").toContain(message);
    });
  }

  it("the unreachable-output case alone is reported as output-unreachable-under-routing", () => {
    const r = validateDagShape({
      id: "p7-control",
      nodes: { A: mkNode("A"), B: mkNode("B"), C: mkNode("C") },
      edges: [
        { from: DAG_INPUT, to: "A" },
        { from: "A", to: "B", when: pred("p") },
        { from: "A", to: "C", kind: "default" },
      ],
      outputNodeId: "B" as never,
    });
    expect(r.ok ? "ok" : r.error.kind).toBe("output-unreachable-under-routing");
  });
});

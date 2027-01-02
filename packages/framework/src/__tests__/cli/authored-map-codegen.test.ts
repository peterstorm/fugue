import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { buildAuthoredScaffold } from "../../cli/authored-codegen.js";
import { runGauntlet } from "../../cli/gauntlet.js";
import { describedToMermaid } from "../../cli/visualize.js";
import {
  createCollectMapNode,
  createMapNode,
} from "../../nodes/map.js";
import { makeNodeContext } from "../../shared/make-node-context.js";
import { ok } from "../../types/result.js";
import { InMemoryCheckpointer } from "../../checkpoint/checkpointer.js";
import { defineDag } from "../../executor/define-dag.js";
import { runDag } from "../../executor/run-dag.js";
import { validateDagShape } from "../../shared/validate-dag.js";
import { buildDescribedDag } from "../../describe/build-described-dag.js";
import { createTransformNode } from "../../nodes/transform.js";
import type { DagDefInput } from "../../types/dag.js";
import { DAG_INPUT } from "../../types/ids.js";
import { resourceName } from "../../types/witness.js";
import type { FrameworkError } from "../../types/errors.js";
import type { NodeDef, TypedNodeContext } from "../../types/node.js";
import { inertWarningSink } from "../_describe-helpers.js";
import {
  MAP_FIXTURE,
  childNodesOf,
  childOf,
  createAuthoredMapTempRoot,
  draft,
  fields,
  implementGeneratedBodies,
  importGeneratedDag,
  mapOf,
  mustParse,
  nodesOf,
  runGeneratedLlm,
  scalar,
  type JsonObject,
} from "./_authored-map-fixtures.js";

const tmpRoot = createAuthoredMapTempRoot("codegen");

describe("authored map codegen and plate rendering", () => {
  const childShapes: Readonly<Record<string, JsonObject>> = {
    linear: childOf(draft()),
    "fan-out": {
      id: "fan-child",
      nodes: [
        { id: "start", kind: "fetch", purpose: "Start", output: fields(["id", scalar("string")]) },
        { id: "left", kind: "transform", purpose: "Left", output: fields(["value", scalar("string")]) },
        { id: "right", kind: "transform", purpose: "Right", output: fields(["value", scalar("string")]) },
        { id: "join", kind: "transform", purpose: "Join", output: fields(["result", scalar("string")]) },
      ],
      structure: { shape: "fan-out", source: "start", branches: ["left", "right"], join: "join" },
    },
    diamond: {
      id: "diamond-child",
      nodes: [
        { id: "start", kind: "fetch", purpose: "Start", output: fields(["id", scalar("string")]) },
        { id: "left", kind: "transform", purpose: "Left", output: fields(["value", scalar("string")]) },
        { id: "right", kind: "transform", purpose: "Right", output: fields(["value", scalar("string")]) },
        { id: "join", kind: "transform", purpose: "Join", output: fields(["result", scalar("string")]) },
      ],
      structure: { shape: "diamond", source: "start", branches: ["left", "right"], join: "join" },
    },
    router: {
      id: "router-child",
      nodes: [
        {
          id: "classify",
          kind: "fetch",
          purpose: "Classify",
          output: { fields: [{ name: "route", type: { kind: "enum", values: ["left", "right"] } }] },
        },
        { id: "left", kind: "transform", purpose: "Left", output: fields(["result", scalar("string")]) },
        { id: "right", kind: "transform", purpose: "Right", output: fields(["result", scalar("string")]) },
      ],
      structure: {
        shape: "router",
        classifier: "classify",
        cases: [{ label: "left", when: { field: "route", equals: "left" }, to: "left" }],
        default: "right",
      },
    },
    sources: {
      id: "sources-child",
      nodes: [
        { id: "source-a", kind: "source", purpose: "Source A", output: fields(["a", scalar("string")]) },
        { id: "source-b", kind: "source", purpose: "Source B", output: fields(["b", scalar("string")]) },
        { id: "join", kind: "transform", purpose: "Join", output: fields(["joined", scalar("string")]) },
        { id: "assemble", kind: "transform", purpose: "Assemble", output: fields(["result", scalar("string")]) },
      ],
      structure: { shape: "sources", sources: ["source-a", "source-b"], join: "join", assemble: "assemble" },
    },
  };

  const joinedFanChildBodies = [
    'fetch: async (_input) => $fugue.ok({ id: _input.recordId }),',
    'transform: (_input) => $fugue.ok({ value: `${_input.id}-left` }),',
    'transform: (_input) => $fugue.ok({ value: `${_input.id}-right` }),',
    'transform: (_input) => $fugue.ok({ result: `${_input.left.value}|${_input.right.value}` }),',
  ] as const;
  const childShapeBodies: Readonly<Record<string, readonly string[]>> = {
    linear: [
      'transform: (_input) => $fugue.ok({ recordId: _input.recordId, score: _input.amount }),',
    ],
    "fan-out": joinedFanChildBodies,
    diamond: joinedFanChildBodies,
    router: [
      'fetch: async (_input) => $fugue.ok({ route: _input.amount === 1 ? "left" : "right" }),',
      'transform: (_input) => $fugue.ok({ result: "left" }),',
      'transform: (_input) => $fugue.ok({ result: "right" }),',
    ],
    sources: [
      'fetch: async () => $fugue.ok({ a: "a" }),',
      'fetch: async () => $fugue.ok({ b: "b" }),',
      'transform: (_input) => $fugue.ok({ joined: `${_input["source-a"].a}:${_input["source-b"].b}` }),',
      'transform: (_input) => $fugue.ok({ result: `${_input.join.joined}:${_input.$input.recordId}` }),',
    ],
  };
  const expectedChildShapeOutputs: Readonly<Record<string, readonly unknown[]>> = {
    linear: [{ recordId: "a", score: 1 }, { recordId: "b", score: 2 }],
    "fan-out": [{ result: "a-left|a-right" }, { result: "b-left|b-right" }],
    diamond: [{ result: "a-left|a-right" }, { result: "b-left|b-right" }],
    router: [{ result: "left" }, { result: "right" }],
    sources: [{ result: "a:b:a" }, { result: "a:b:b" }],
  };

  for (const [shape, child] of Object.entries(childShapes)) {
    it(`generates, proves, and executes a ${shape} inline child`, async () => {
      const value = draft();
      mapOf(value).child = structuredClone(child);
      const authored = mustParse(value);
      const result = await runGauntlet(authored, join(tmpRoot, `shape-${shape}`));
      if (!result.ok) throw new Error(JSON.stringify(result.errors, null, 2));
      expect(result.described.nodes.filter((node) => node.kind === "map")).toHaveLength(1);

      const implemented = implementGeneratedBodies(buildAuthoredScaffold(authored).dagTs, [
        'fetch: async (_input) => $fugue.ok({ requestId: _input.requestId, items: [{ recordId: "a", amount: 1 }, { recordId: "b", amount: 2 }] }),',
        ...childShapeBodies[shape]!,
      ]);
      const runtime = await importGeneratedDag(tmpRoot, authored, `shape-${shape}-runtime`, implemented);
      const execution = await runDag(runtime, { requestId: "request-1" }, makeNodeContext({
        runId: `shape-${shape}-runtime`,
        dagId: runtime.id,
        capabilities: { checkpointer: new InMemoryCheckpointer() },
      }), { suppressRoutingWarnings: true });
      if (!execution.ok) throw new Error(`${shape}: ${JSON.stringify(execution.error)}`);
      expect(execution.value).toEqual({ results: expectedChildShapeOutputs[shape] });
    });
  }

  it("threads child LLMs through the parent model factory and prompt registry", async () => {
    const value = draft();
    childOf(value).nodes = [{
      id: "score-item",
      kind: "llm",
      purpose: "Score one record",
      output: fields(["score", scalar("number")]),
    }];
    const scaffold = buildAuthoredScaffold(mustParse(value));
    expect(scaffold.dagTs).toContain("export const createAuthoredMapDag");
    expect(scaffold.dagTs).toContain("const createScoreItemsMap = ($childModel: string)");
    expect(scaffold.dagTs).toContain("$child_createScoreItem($childModel)");
    expect(scaffold.prompts.map((prompt) => prompt.name)).toEqual([
      "authored-map-score-items@score-item",
    ]);
    const result = await runGauntlet(mustParse(value), join(tmpRoot, "child-llm"));
    if (!result.ok) throw new Error(JSON.stringify(result.errors, null, 2));
    expect(result.described.prompts).toEqual(["authored-map-score-items@score-item"]);
    expect(JSON.stringify(result.described.outputSchema)).toContain('"confidence"');
  });

  it("JSON-encodes collected and child-item arrays before real prompt rendering", async () => {
    const downstream = draft();
    nodesOf(downstream).push({
      id: "summarize-results",
      kind: "llm",
      purpose: "Summarize every result",
      output: fields(["summary", scalar("string")]),
    });
    (downstream.structure as JsonObject).order = ["scope-records", "score-items", "summarize-results"];
    const downstreamDag = mustParse(downstream);
    const downstreamScaffold = buildAuthoredScaffold(downstreamDag);
    expect(downstreamScaffold.dagTs).toContain('results: JSON.stringify(input["results"])');
    const downstreamRuntime = await importGeneratedDag(tmpRoot, downstreamDag, "map-to-llm");
    const downstreamLlm = downstreamRuntime.nodes.find((node) => node.id === "summarize-results");
    if (downstreamLlm === undefined) throw new Error("missing downstream LLM");
    const results = [{ recordId: "r-1", score: 0.92 }];
    const downstreamPrompt = downstreamScaffold.prompts.find((prompt) => prompt.name === "authored-map");
    if (downstreamPrompt === undefined) throw new Error("missing downstream prompt");
    const renderedResults = await runGeneratedLlm(
      downstreamLlm,
      { results },
      downstreamPrompt.body,
      { summary: "done", confidence: "high" },
    );
    expect(renderedResults).toContain(JSON.stringify(results));
    expect(renderedResults).not.toContain("[object Object]");

    const childArray = draft();
    const itemFields = (((nodesOf(childArray)[0]!.output as JsonObject).fields as JsonObject[])[1]!
      .type as JsonObject).element as JsonObject;
    (itemFields.fields as JsonObject[]).push({
      name: "evidence",
      type: {
        kind: "array",
        element: fields(["code", scalar("string")]),
      },
    });
    childOf(childArray).nodes = [{
      id: "score-item",
      kind: "llm",
      purpose: "Score item evidence",
      output: fields(["score", scalar("number")]),
    }];
    const childDag = mustParse(childArray);
    const childScaffold = buildAuthoredScaffold(childDag);
    expect(childScaffold.dagTs).toContain('evidence: JSON.stringify(input["evidence"])');
    const childRuntime = await importGeneratedDag(tmpRoot, childDag, "child-array-to-llm");
    const runtimeMap = childRuntime.nodes.find((node) => node.kind === "map");
    if (runtimeMap?.kind !== "map") throw new Error("missing runtime map");
    const childLlm = runtimeMap.mapping.child.nodes.find((node) => node.id === "score-item");
    if (childLlm === undefined) throw new Error("missing child LLM");
    const childPrompt = childScaffold.prompts.find((prompt) => prompt.name.endsWith("@score-item"));
    if (childPrompt === undefined) throw new Error("missing child prompt");
    const evidence = [{ code: "e-1" }];
    const renderedEvidence = await runGeneratedLlm(
      childLlm,
      { recordId: "r-1", amount: 10, evidence },
      childPrompt.body,
      { score: 1, confidence: "high" },
    );
    expect(renderedEvidence).toContain(JSON.stringify(evidence));
    expect(renderedEvidence).not.toContain("[object Object]");
  });

  it("isolates child bindings from model and outer schema names", async () => {
    const mixed = draft();
    childOf(mixed).nodes = [
      {
        id: "model",
        kind: "transform",
        purpose: "Prepare the model input",
        output: fields(["recordId", scalar("string")]),
      },
      {
        id: "summarize",
        kind: "llm",
        purpose: "Summarize the model input",
        output: fields(["summary", scalar("string")]),
      },
    ];
    childOf(mixed).structure = { shape: "linear", order: ["model", "summarize"] };
    const mixedDag = mustParse(mixed);
    const mixedScaffold = buildAuthoredScaffold(mixedDag);
    expect(mixedScaffold.dagTs).toContain("const $child_model =");
    expect(mixedScaffold.dagTs).toContain("const createScoreItemsMap = ($childModel: string)");
    const mixedResult = await runGauntlet(mixedDag, join(tmpRoot, "child-model-binding"));
    if (!mixedResult.ok) throw new Error(JSON.stringify(mixedResult.errors, null, 2));

    const sameAsMap = draft();
    childNodesOf(sameAsMap)[0]!.id = "score-items";
    (childOf(sameAsMap).structure as JsonObject).order = ["score-items"];
    const sameAsMapDag = mustParse(sameAsMap);
    const sameAsMapScaffold = buildAuthoredScaffold(sameAsMapDag);
    expect(sameAsMapScaffold.dagTs).toContain("const ScoreItemsSchema =");
    expect(sameAsMapScaffold.dagTs).toContain("const $child_ScoreItemsSchema =");
    const sameAsMapRuntime = await importGeneratedDag(tmpRoot, sameAsMapDag, "same-as-map-schema");
    const sameAsMapNode = sameAsMapRuntime.nodes.find((node) => node.kind === "map");
    if (sameAsMapNode?.kind !== "map") throw new Error("missing same-name map");
    expect(sameAsMapNode.outputSchema.safeParse({
      results: [{ recordId: "r-1", score: 1 }],
    }).success).toBe(true);
    expect(sameAsMapNode.outputSchema.safeParse({ recordId: "r-1", score: 1 }).success).toBe(false);

    const sameAsOuter = draft();
    childNodesOf(sameAsOuter)[0]!.id = "scope-records";
    childNodesOf(sameAsOuter)[0]!.output = fields(["score", scalar("number")]);
    (childOf(sameAsOuter).structure as JsonObject).order = ["scope-records"];
    const sameAsOuterDag = mustParse(sameAsOuter);
    const sameAsOuterRuntime = await importGeneratedDag(tmpRoot, sameAsOuterDag, "same-as-outer-schema");
    const sameAsOuterMap = sameAsOuterRuntime.nodes.find((node) => node.kind === "map");
    if (sameAsOuterMap?.kind !== "map") throw new Error("missing outer-collision map");
    expect(sameAsOuterMap.inputSchema.safeParse({
      requestId: "request-1",
      items: [{ recordId: "r-1", amount: 10 }],
    }).success).toBe(true);
  });

  it("generates chained maps and keeps sibling child prompt names injective", async () => {
    const value = draft();
    const firstMap = mapOf(value);
    const secondMap = structuredClone(firstMap);
    secondMap.id = "summarize-items";
    secondMap.widthFrom = "results";
    secondMap.child = {
      id: "summarize-item-child",
      nodes: [{
        id: "score-item",
        kind: "llm",
        purpose: "Summarize one score",
        output: fields(["summary", scalar("string")]),
      }],
      structure: { shape: "linear", order: ["score-item"] },
    };
    childNodesOf(value)[0]!.kind = "llm";
    nodesOf(value).push(secondMap);
    (value.structure as JsonObject).order = ["scope-records", "score-items", "summarize-items"];

    const parsed = mustParse(value);
    const scaffold = buildAuthoredScaffold(parsed);
    expect(scaffold.prompts.map((prompt) => prompt.name).sort()).toEqual([
      "authored-map-score-items@score-item",
      "authored-map-summarize-items@score-item",
    ]);
    const result = await runGauntlet(parsed, join(tmpRoot, "chained-maps"));
    if (!result.ok) throw new Error(JSON.stringify(result.errors, null, 2));
    expect(result.described.nodes.filter((node) => node.kind === "map")).toHaveLength(2);
  });

  it("generated fetch, source, and transform bodies fail closed until implemented", async () => {
    const mapped = await importGeneratedDag(tmpRoot, mustParse(MAP_FIXTURE), "unimplemented-map-bodies");
    const outerFetch = mapped.nodes.find((node) => node.id === "scope-records");
    const map = mapped.nodes.find((node) => node.kind === "map");
    if (outerFetch === undefined || map?.kind !== "map") throw new Error("missing generated map nodes");
    const childTransform = map.mapping.child.nodes.find((node) => node.id === "score-item");
    if (childTransform === undefined) throw new Error("missing generated child transform");

    const sourceDag = mustParse({
      fugueAuthored: 1,
      name: "unimplemented-sources",
      team: "demo",
      description: "Exercise source placeholders",
      input: fields(["requestId", scalar("string")]),
      nodes: [
        { id: "source-a", kind: "source", purpose: "Read A", output: fields(["a", scalar("string")]) },
        { id: "source-b", kind: "source", purpose: "Read B", output: fields(["b", scalar("string")]) },
        { id: "join", kind: "transform", purpose: "Join", output: fields(["joined", scalar("string")]) },
        { id: "finish", kind: "transform", purpose: "Finish", output: fields(["done", scalar("boolean")]) },
      ],
      structure: { shape: "sources", sources: ["source-a", "source-b"], join: "join", assemble: "finish" },
    });
    const sourced = await importGeneratedDag(tmpRoot, sourceDag, "unimplemented-source-body");
    const source = sourced.nodes.find((node) => node.id === "source-a");
    if (source === undefined) throw new Error("missing generated source");

    const context = makeNodeContext({
      runId: "unimplemented-generated",
      dagId: "generated-bodies",
    }) as TypedNodeContext<readonly []>;
    for (const [node, input] of [
      [outerFetch, { requestId: "request-1" }],
      [childTransform, { recordId: "record-1", amount: 10 }],
      [source, undefined],
    ] as const) {
      if (node.kind === "map") throw new Error("expected an ordinary generated node");
      const runnable = node as NodeDef<unknown, unknown, FrameworkError, readonly []>;
      const result = await runnable.run(input, context);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toMatchObject({
          kind: "validation",
          nodeId: node.id,
          path: "body",
          message: `generated body for '${node.id}' is unimplemented`,
        });
      }
    }

    const generated = buildAuthoredScaffold(mustParse(MAP_FIXTURE)).dagTs;
    expect(generated).not.toMatch(/\bok\s*\(\s*\{/);
    expect(generated).not.toContain('"todo"');
  });

  it("emits the honest collect-map constructor with a static child", () => {
    const scaffold = buildAuthoredScaffold(mustParse(MAP_FIXTURE));
    expect(scaffold.dagTs).toContain("createCollectMapNode");
    expect(scaffold.dagTs).toContain('widthFrom: "items"');
    expect(scaffold.dagTs).toContain("maxWidth: 25");
    expect(scaffold.dagTs).toContain('id: "score-item-child"');
    expect(scaffold.dagTs).toContain("childOutputSchema:");
    expect(scaffold.dagTs).toContain("collectedItemSchema:");
    expect(scaffold.dagTs).toContain('gather: { kind: "collect", field: "results" }');
    expect(scaffold.dagTs).not.toContain("reduce:");
    expect(scaffold.dagTs).not.toContain("eval(");
  });

  it("binds collect metadata to its exact reducer and schema identities", async () => {
    const generated = await importGeneratedDag(tmpRoot, mustParse(MAP_FIXTURE), "manual-map-metadata");
    const template = generated.nodes.find((node) => node.kind === "map");
    if (template?.kind !== "map") throw new Error("missing template map");
    const inputSchema = z.object({ items: z.array(z.number()) });
    const childOutputSchema = z.number();
    const collectedItemSchema = z.number();
    const collect = createCollectMapNode({
      id: "honest-map",
      inputSchema,
      widthFrom: "items",
      maxWidth: 3,
      child: template.mapping.child,
      childOutputSchema,
      collectedItemSchema,
      gather: { kind: "collect", field: "results" },
    });
    const provenance = collect.mapping.authoredGather;
    if (provenance === undefined) throw new Error("missing collect provenance");

    const singleIdentityMismatches = [
      {
        ...collect,
        outputSchema: z.object({ results: z.array(z.number()) }),
      },
      {
        ...collect,
        mapping: { ...collect.mapping, childOutputSchema: z.number() },
      },
      {
        ...collect,
        mapping: {
          ...collect.mapping,
          reduce: (results: readonly number[]) => collect.mapping.reduce(results),
        },
      },
    ];
    for (const [index, mismatched] of singleIdentityMismatches.entries()) {
      const id = `mismatched-collect-${index}`;
      expect(() => defineDag({
        id,
        nodes: { "honest-map": mismatched },
        edges: [{ from: DAG_INPUT, to: "honest-map" }],
      })).toThrow("requires a valid immutable mapping descriptor");
    }

    const custom = createMapNode({
      id: "manual-map",
      inputSchema,
      outputSchema: z.object({ total: z.number() }),
      widthFrom: "items",
      maxWidth: 3,
      child: template.mapping.child,
      childOutputSchema,
      reduce: (results: readonly number[]) => ok({ total: results.reduce((sum, value) => sum + value, 0) }),
    });
    const transplanted = {
      ...custom,
      mapping: { ...custom.mapping, authoredGather: provenance },
    };

    expect(() => defineDag({
      id: "transplanted-collect",
      nodes: { "manual-map": transplanted },
      edges: [{ from: DAG_INPUT, to: "manual-map" }],
    })).toThrow("requires a valid immutable mapping descriptor");
  });

  it("validates and issues the same captured retry and map-confidence policies", async () => {
    const generated = await importGeneratedDag(tmpRoot, mustParse(MAP_FIXTURE), "stateful-policy-capture");
    const map = generated.nodes.find((node) => node.kind === "map");
    if (map?.kind !== "map") throw new Error("missing generated map");

    const retryNode = createTransformNode({
      id: "retry-work",
      inputSchema: z.unknown(),
      outputSchema: z.unknown(),
      transform: (value) => ok(value),
    });
    let retryReads = 0;
    const statefulRetry = {
      ...retryNode,
      get retry() {
        retryReads++;
        return retryReads === 1
          ? { backoffMs: [100] as [number], jitterRatio: 0 }
          : { backoffMs: [NaN] as [number], jitterRatio: 2 };
      },
    };
    const retryDag = validateDagShape({
      id: "captured-retry",
      nodes: { "retry-work": statefulRetry },
      edges: [{ from: DAG_INPUT, to: "retry-work" }],
    });
    expect(retryDag.ok).toBe(true);
    if (!retryDag.ok) throw new Error(retryDag.error.kind);
    expect(retryReads).toBe(1);
    expect(retryDag.value.nodes[0]?.retry).toEqual({ backoffMs: [100], jitterRatio: 0 });

    let confidenceReads = 0;
    const confidence = {
      get mode() {
        confidenceReads++;
        return confidenceReads === 1 ? "none" : "value";
      },
    };
    const confidenceDag = validateDagShape({
      id: "captured-confidence",
      nodes: { "score-items": { ...map, confidence } },
      edges: [{ from: DAG_INPUT, to: "score-items" }],
    } as unknown as DagDefInput);
    expect(confidenceDag.ok).toBe(true);
    if (!confidenceDag.ok) throw new Error(confidenceDag.error.kind);
    expect(confidenceReads).toBe(1);
    expect(confidenceDag.value.nodes[0]?.confidence).toEqual({ mode: "none" });

    const forged = validateDagShape({
      id: "captured-confidence-extractor",
      nodes: {
        "score-items": {
          ...map,
          confidence: {
            mode: "none",
            extract: () => ({ bucket: "high", source: "heuristic" }),
          },
        },
      },
      edges: [{ from: DAG_INPUT, to: "score-items" }],
    } as unknown as DagDefInput);
    expect(forged.ok).toBe(false);
  });

  it("describes and renders a custom map reducer without claiming collect metadata", async () => {
    const generated = await importGeneratedDag(tmpRoot, mustParse(MAP_FIXTURE), "custom-map-render");
    const template = generated.nodes.find((node) => node.kind === "map");
    if (template?.kind !== "map") throw new Error("missing template map");
    const custom = createMapNode({
      id: "custom-map",
      inputSchema: z.object({ items: z.array(z.number()) }),
      outputSchema: z.object({ total: z.number() }),
      widthFrom: "items",
      maxWidth: 3,
      child: template.mapping.child,
      childOutputSchema: z.number(),
      reduce: (results) => ok({ total: results.reduce((sum, value) => sum + value, 0) }),
    });
    const described = buildDescribedDag({
      dag: defineDag({
        id: "custom-map-dag",
        nodes: { "custom-map": custom },
        edges: [{ from: DAG_INPUT, to: "custom-map" }],
        outputNodeId: "custom-map",
      }),
      route: "/custom-map",
      description: "custom map",
      version: "1.0.0",
      warningSink: inertWarningSink,
    });
    if (!described.ok) throw new Error(described.error.kind);
    const mapped = described.value.nodes.find((node) => node.kind === "map");
    if (mapped?.kind !== "map") throw new Error("missing described map");
    expect(mapped.mapping.gather).toBeNull();
    expect(describedToMermaid(described.value)).toContain("gather: custom reducer");
  });

  it("rejects forged map source, side-effect, and confidence policies", async () => {
    const generated = await importGeneratedDag(tmpRoot, mustParse(MAP_FIXTURE), "forged-map-policy");
    const map = generated.nodes.find((node) => node.kind === "map");
    if (map?.kind !== "map") throw new Error("missing generated map");

    const forgeries = [
      [{ ...map, isSource: true }, "source-has-incoming"],
      [{ ...map, isSource: "source" }, "validation"],
      [{ ...map, sideEffects: { kind: "none" } }, "validation"],
      [{ ...map, sideEffects: { ...map.sideEffects, resource: resourceName("checkpoint:other") } }, "validation"],
      [{ ...map, confidence: { mode: "value", extract: () => ({ bucket: "high", source: "heuristic" }) } }, "validation"],
    ] as const;
    for (const [forged, errorKind] of forgeries) {
      const parsed = validateDagShape({
        id: "forged-map-policy",
        nodes: { "score-items": forged },
        edges: [{ from: DAG_INPUT, to: "score-items" }],
      } as unknown as DagDefInput);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error).toMatchObject({
        kind: errorKind,
        nodeId: "score-items",
      });
    }
  });

  it("captures stateful child and collected-item schemas once", async () => {
    const generated = await importGeneratedDag(tmpRoot, mustParse(MAP_FIXTURE), "stateful-child-schema");
    const template = generated.nodes.find((node) => node.kind === "map");
    if (template?.kind !== "map") throw new Error("missing template map");
    let childReads = 0;
    let collectedReads = 0;
    const childSchema = z.string();
    const collectedSchema = z.string();
    const laterSchema = z.number() as unknown as z.ZodType<string, string>;
    const config = {
      id: "captured-schema-map",
      inputSchema: z.object({ items: z.array(z.string()) }),
      widthFrom: "items",
      maxWidth: 3,
      child: template.mapping.child,
      get childOutputSchema(): z.ZodType<string> {
        childReads++;
        return childReads === 1 ? childSchema : laterSchema;
      },
      get collectedItemSchema(): z.ZodType<string, string> {
        collectedReads++;
        return collectedReads === 1 ? collectedSchema : laterSchema;
      },
      gather: { kind: "collect" as const, field: "results" as const },
    };

    const collect = createCollectMapNode(config);
    expect(childReads).toBe(1);
    expect(collectedReads).toBe(1);
    const reduced = collect.mapping.reduce(["captured"]);
    if (!reduced.ok) throw new Error(reduced.error.kind);
    expect(collect.mapping.childOutputSchema).toBe(childSchema);
    expect(collect.outputSchema.safeParse(reduced.value).success).toBe(true);

    const described = buildDescribedDag({
      dag: defineDag({
        id: "captured-schema-dag",
        nodes: { "captured-schema-map": collect },
        edges: [{ from: DAG_INPUT, to: "captured-schema-map" }],
        outputNodeId: "captured-schema-map",
      }),
      route: "/captured-schema-dag",
      description: "captured schema",
      version: "1.0.0",
      warningSink: inertWarningSink,
    });
    if (!described.ok) throw new Error(described.error.kind);
    const map = described.value.nodes.find((node) => node.kind === "map");
    if (map?.kind !== "map" || map.mapping.gather === null) throw new Error("missing gather");
    expect(map.mapping.gather).toEqual({ kind: "collect", field: "results" });
    expect(map.mapping.gather).not.toBe(collect.mapping.authoredGather);
    expect(Reflect.ownKeys(map.mapping.gather)).toEqual(["kind", "field"]);
  });

  it("collects into frozen plain objects, whatever the gathered field is called", async () => {
    const generated = await importGeneratedDag(tmpRoot, mustParse(MAP_FIXTURE), "collect-reducer");
    const template = generated.nodes.find((node) => node.kind === "map");
    if (template?.kind !== "map") throw new Error("missing template map");
    const field: string = "results";
    const collect = createCollectMapNode({
      id: "collect-values",
      inputSchema: z.object({ items: z.array(z.number()) }),
      widthFrom: "items",
      maxWidth: 3,
      child: template.mapping.child,
      childOutputSchema: z.number(),
      collectedItemSchema: z.number(),
      gather: { kind: "collect", field },
    });

    const empty = collect.mapping.reduce([]);
    const ordered = collect.mapping.reduce([3, 1, 2]);
    if (!empty.ok || !ordered.ok) throw new Error("collect reducer failed");
    expect(empty.value.results).toEqual([]);
    expect(ordered.value.results).toEqual([3, 1, 2]);
    expect(Object.getPrototypeOf(ordered.value)).toBe(Object.prototype);
    expect(Object.isFrozen(ordered.value.results)).toBe(true);

    const parsed = collect.outputSchema.safeParse({ results: [3, 1, 2] });
    expect(parsed.success).toBe(true);
    if (!parsed.success) throw new Error(parsed.error.message);
    expect(parsed.data.results).toEqual([3, 1, 2]);
    expect(Object.getPrototypeOf(parsed.data)).toBe(Object.prototype);
    expect(Object.isFrozen(parsed.data)).toBe(true);
    expect(Object.isFrozen(parsed.data.results)).toBe(true);

    const inheritedNameCollect = createCollectMapNode({
      id: "collect-inherited-name",
      inputSchema: z.object({ items: z.array(z.number()) }),
      widthFrom: "items",
      maxWidth: 3,
      child: template.mapping.child,
      childOutputSchema: z.number(),
      collectedItemSchema: z.number(),
      gather: { kind: "collect", field: "toString" },
    });
    const inheritedName = inheritedNameCollect.mapping.reduce([4, 5]);
    if (!inheritedName.ok) throw new Error("collect reducer failed");
    expect(inheritedName.value.toString).toEqual([4, 5]);
    expect(Object.hasOwn(inheritedName.value, "toString")).toBe(true);
    const parsedInheritedName = inheritedNameCollect.outputSchema.parse({ toString: [4, 5] });
    expect(parsedInheritedName.toString).toEqual([4, 5]);
    expect(Object.getPrototypeOf(parsedInheritedName)).toBe(Object.prototype);
    expect(Object.isFrozen(parsedInheritedName)).toBe(true);
  });

  it("parses transforming child outputs once across fresh and fan replay", async () => {
    let childCalls = 0;
    const work = createTransformNode({
      id: "work",
      inputSchema: z.string(),
      outputSchema: z.string(),
      transform: (value) => {
        childCalls++;
        return ok(value);
      },
    });
    const child = defineDag({
      id: "transforming-child",
      nodes: { work },
      edges: [{ from: DAG_INPUT, to: "work" }],
      outputNodeId: "work",
    });
    const collect = createCollectMapNode({
      id: "transforming-collect",
      inputSchema: z.object({ items: z.array(z.string()) }),
      widthFrom: "items",
      maxWidth: 3,
      child,
      childOutputSchema: z.string().transform(Number),
      collectedItemSchema: z.number(),
      gather: { kind: "collect", field: "results" },
    });
    const dag = defineDag({
      id: "transforming-collect-dag",
      nodes: { "transforming-collect": collect },
      edges: [{ from: DAG_INPUT, to: "transforming-collect" }],
      outputNodeId: "transforming-collect",
    });
    const checkpointer = new InMemoryCheckpointer();
    const context = () => makeNodeContext({
      runId: "transforming-collect-run",
      dagId: dag.id,
      capabilities: { checkpointer },
    });

    expect(await runDag(dag, { items: ["1"] }, context())).toEqual(ok({ results: [1] }));
    expect(await runDag(dag, { items: ["ignored"] }, context())).toEqual(ok({ results: [1] }));
    expect(childCalls).toBe(1);
    const stored = await checkpointer.load(context().runId);
    if (!stored.ok || stored.value === null) throw new Error("missing fan completion");
    expect(stored.value.nodes["dag@transforming-collect@0@0"]?.output).toBe("1");
    expect(collect.outputSchema.safeParse({ results: [1] }).success).toBe(true);
    expect(collect.outputSchema.safeParse({ results: ["1"] }).success).toBe(false);
  });

  it("re-hardens valid root-map checkpoints and rejects malformed collected items", async () => {
    const generated = await importGeneratedDag(tmpRoot, mustParse(MAP_FIXTURE), "collect-root-replay");
    const template = generated.nodes.find((node) => node.kind === "map");
    if (template?.kind !== "map") throw new Error("missing template map");
    const collect = createCollectMapNode({
      id: "collect-root",
      inputSchema: z.object({ items: z.array(z.number()) }),
      widthFrom: "items",
      maxWidth: 3,
      child: template.mapping.child,
      childOutputSchema: z.number(),
      collectedItemSchema: z.number(),
      gather: { kind: "collect", field: "results" },
    });
    const dag = defineDag({
      id: "collect-root-replay",
      nodes: { "collect-root": collect },
      edges: [{ from: DAG_INPUT, to: "collect-root" }],
      outputNodeId: "collect-root",
    });
    const executeReplay = (output: unknown, runId: string) => runDag(
      dag,
      { items: [999] },
      makeNodeContext({
        runId,
        dagId: dag.id,
        capabilities: { checkpointer: new InMemoryCheckpointer() },
      }),
      { resume: { runId, checkpoint: new Map([["collect-root", output]]) } },
    );

    const valid = await executeReplay({ results: [3, 1, 2] }, "valid-collect-replay");
    expect(valid.ok).toBe(true);
    if (!valid.ok) throw new Error(valid.error.kind);
    const replayed = valid.value as Readonly<{ readonly results: readonly number[] }>;
    expect(replayed).toEqual({ results: [3, 1, 2] });
    expect(Object.getPrototypeOf(replayed)).toBe(Object.prototype);
    expect(Object.isFrozen(replayed)).toBe(true);
    expect(Object.isFrozen(replayed.results)).toBe(true);

    const malformed = await executeReplay({ results: [3, "bad"] }, "bad-collect-replay");
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) {
      expect(malformed.error).toMatchObject({ kind: "validation", nodeId: "collect-root" });
    }
  });

  it("contains hostile and malformed describe schemas behind null plus warnings", async () => {
    const generated = await importGeneratedDag(tmpRoot, mustParse(MAP_FIXTURE), "hostile-describe-schema");
    const getterFailure = new Error("parse getter exploded");
    const hostile = new Proxy(z.string(), {
      get(target, property, receiver) {
        if (property === "parse") throw getterFailure;
        return Reflect.get(target, property, receiver);
      },
    });
    for (const [schema, expected] of [[hostile, getterFailure], [42, "expected a Zod schema"]] as const) {
      const warnings: unknown[] = [];
      const described = buildDescribedDag({
        dag: generated,
        inputSchema: schema,
        route: "/hostile-schema",
        description: "hostile schema",
        version: "1.0.0",
        warningSink: {
          onSchemaSerializationError: (_where, error) => warnings.push(error),
        },
      });
      expect(described.ok).toBe(true);
      if (!described.ok) throw new Error(described.error.kind);
      expect(described.value.inputSchema).toBeNull();
      expect(warnings).toHaveLength(1);
      expect(expected instanceof Error ? warnings[0] : (warnings[0] as Error).message).toEqual(expected);
    }
  });

  it("survives generate/import/lint/describe and renders exactly one bounded plate", async () => {
    const result = await runGauntlet(mustParse(MAP_FIXTURE), join(tmpRoot, "gauntlet"));
    if (!result.ok) throw new Error(JSON.stringify(result.errors, null, 2));

    const maps = result.described.nodes.filter((node) => node.kind === "map");
    expect(maps).toHaveLength(1);
    expect(maps[0]).toMatchObject({
      id: "score-items",
      mapping: {
        widthFrom: "items",
        maxWidth: 25,
        childDagId: "score-item-child",
        gather: { kind: "collect", field: "results" },
        childNodes: [{ id: "score-item" }],
      },
    });
    expect(result.described.nodes.some((node) => node.id === "score-item")).toBe(false);

    const mermaid = describedToMermaid(result.described);
    expect(mermaid.match(/n_score_ditems\[\[/g)).toHaveLength(1);
    expect(mermaid).toContain("width: items × n (0 ≤ n ≤ 25)");
    expect(mermaid).toContain("child: score-item-child");
    expect(mermaid).toContain("gather: collect → results");
    expect(mermaid).not.toContain("score-item<br/>");
  });
});


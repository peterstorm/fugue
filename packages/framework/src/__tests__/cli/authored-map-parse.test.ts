import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import * as fc from "fast-check";
import { parseAuthoredDag, parseAuthoredDagJson, type AuthoredDag } from "../../cli/authored.js";
import { runCompose, type ComposeTurn } from "../../cli/compose.js";
import { buildAuthoredScaffold, structuralProjection } from "../../cli/authored-codegen.js";
import { runGauntlet } from "../../cli/gauntlet.js";
import { writeAuthoredScaffold } from "../../cli/new.js";
import { z } from "zod";
import { FakeLlmClient } from "../../llm/fake-client.js";
import { tokensOnly } from "../../types/token-usage.js";
import {
  createCollectMapNode,
  createMapNode,
  type CollectedMapOutput,
} from "../../nodes/map.js";
import { makeNodeContext } from "../../shared/make-node-context.js";
import { type Result, ok } from "../../types/result.js";
import { InMemoryCheckpointer } from "../../checkpoint/checkpointer.js";
import { runDag } from "../../executor/run-dag.js";
import { validateDagShape, withRetryLimits } from "../../shared/validate-dag.js";
import { createTransformNode } from "../../nodes/transform.js";
import type { DagDef, DagDefInput } from "../../types/dag.js";
import { DAG_INPUT, ID_MAX_LENGTH } from "../../types/ids.js";
import { resourceName } from "../../types/witness.js";
import type { FrameworkError } from "../../types/errors.js";
import type { LlmClient, LlmRequest, LlmResponse } from "../../types/llm.js";
import {
  MAP_FIXTURE,
  childNodesOf,
  childOf,
  createAuthoredMapTempRoot,
  deeplyNestedDraft,
  draft,
  fields,
  implementGeneratedBodies,
  importGeneratedDag,
  mapOf,
  mustIntent,
  mustParse,
  nodesOf,
  scalar,
  type JsonObject,
} from "./_authored-map-fixtures.js";

const tmpRoot = createAuthoredMapTempRoot("parse");

const assertAuthoredDagReadonly = (dag: AuthoredDag): void => {
  // @ts-expect-error AuthoredDag owns a readonly node array.
  dag.nodes[0] = dag.nodes[0]!;
  const map = dag.nodes.find((node) => node.kind === "map");
  if (map?.kind !== "map") return;
  // @ts-expect-error Validated map bounds cannot be reassigned.
  map.maxWidth = 0;
  // @ts-expect-error Nested child definitions are deeply readonly too.
  map.child.nodes[0]!.purpose = "changed";
};
void assertAuthoredDagReadonly;

const assertCollectOutputTypes = (
  unionOutput: CollectedMapOutput<"left" | "right", number>,
  literalOutput: CollectedMapOutput<"results", number>,
  prototypeNamedOutput: CollectedMapOutput<"toString", number>,
  widenedOutput: CollectedMapOutput<string, number>,
  patternedOutput: CollectedMapOutput<`results_${string}`, number>,
): void => {
  if ("left" in unionOutput) {
    const left: readonly number[] = unionOutput.left;
    void left;
  }
  const possiblyMissing: readonly number[] | undefined = widenedOutput.anyField;
  const literal: readonly number[] = literalOutput.results;
  const gatheredPrototypeName: readonly number[] = prototypeNamedOutput.toString;
  const patternedPossiblyMissing: readonly number[] | undefined = patternedOutput.results_other;
  void [possiblyMissing, literal];
  void [gatheredPrototypeName, patternedPossiblyMissing];
  // @ts-expect-error A union-selected field is not present in every output arm.
  const notAlwaysLeft: readonly number[] = unionOutput.left;
  // @ts-expect-error An infinite template-literal domain cannot promise every matching key.
  const notAlwaysPatterned: readonly number[] = patternedOutput.results_other;
  void notAlwaysLeft;
  void notAlwaysPatterned;
};
void assertCollectOutputTypes;

const assertMapTypePolicies = (child: DagDef): void => {
  const inputSchema = z.object({ items: z.array(z.number()), scalar: z.string() });
  const valid = createMapNode({
    id: "typed-map",
    inputSchema,
    outputSchema: z.array(z.number()),
    widthFrom: "items",
    maxWidth: 3,
    child,
    childOutputSchema: z.number(),
    reduce: (values) => ok([...values]),
  });
  createMapNode({
    id: "invalid-typed-map",
    inputSchema,
    outputSchema: z.array(z.number()),
    // @ts-expect-error A known scalar input field cannot determine map width.
    widthFrom: "scalar",
    maxWidth: 3,
    child,
    childOutputSchema: z.number(),
    reduce: (values) => ok([...values]),
  });
  createCollectMapNode({
    id: "typed-collect",
    inputSchema,
    widthFrom: "items",
    maxWidth: 3,
    child,
    childOutputSchema: z.string().transform(Number),
    collectedItemSchema: z.number(),
    gather: { kind: "collect", field: "results" },
  });
  createCollectMapNode({
    id: "invalid-typed-collect",
    inputSchema,
    widthFrom: "items",
    maxWidth: 3,
    child,
    childOutputSchema: z.string().transform(Number),
    // @ts-expect-error The collect schema consumes parsed numbers, not raw strings.
    collectedItemSchema: z.string().transform(Number),
    gather: { kind: "collect", field: "results" },
  });
  const forgedSource: typeof valid = {
    ...valid,
    // @ts-expect-error A map consumes upstream input and cannot be a source.
    isSource: true,
  };
  const forgedSideEffects: typeof valid = {
    ...valid,
    // @ts-expect-error Mapped fan completion persistence is always a write.
    sideEffects: { kind: "none" },
  };
  const forgedResource: typeof valid = {
    ...valid,
    sideEffects: {
      ...valid.sideEffects,
      // @ts-expect-error Only the constructor-owned fan resource is valid for a map.
      resource: resourceName("checkpoint:other"),
    },
  };
  const forgedConfidence: typeof valid = {
    ...valid,
    // @ts-expect-error Maps do not emit a confidence value.
    confidence: { mode: "value", extract: () => ({ bucket: "high", source: "heuristic" }) },
  };
  void [valid, forgedSource, forgedSideEffects, forgedResource, forgedConfidence];
};
void assertMapTypePolicies;


describe("AuthoredDag map node (FR-F1-010)", () => {
  it("typechecks and executes a fully body-implemented generated map", async () => {
    const authored = mustParse(MAP_FIXTURE);
    const original = buildAuthoredScaffold(authored).dagTs;
    const bodies = [
      'fetch: async (_input) => $fugue.ok({ requestId: _input.requestId, items: [{ recordId: "b", amount: 2 }, { recordId: "a", amount: 1 }] }),',
      'transform: (_input) => $fugue.ok({ recordId: _input.recordId, score: _input.amount }),',
    ];
    const implemented = implementGeneratedBodies(original, bodies);
    expect(structuralProjection(implemented)).toBe(structuralProjection(original));
    const compileDir = join(tmpRoot, "implemented-compile");
    await mkdir(compileDir, { recursive: true });
    await writeFile(join(compileDir, "dag.ts"), implemented, "utf-8");

    const repoRoot = resolve(__dirname, "../../../../..");
    const compiled = Bun.spawnSync([
      process.execPath,
      "./node_modules/typescript/bin/tsc",
      "--noEmit",
      "-p",
      "packages/framework/tsconfig.json",
    ], {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = `${new TextDecoder().decode(compiled.stdout)}${new TextDecoder().decode(compiled.stderr)}`;
    expect(compiled.exitCode, output).toBe(0);

    const runtime = await importGeneratedDag(tmpRoot, authored, "implemented-runtime", implemented);
    const execution = await runDag(runtime, { requestId: "request-1" }, makeNodeContext({
      runId: "implemented-authored-map",
      dagId: runtime.id,
      capabilities: { checkpointer: new InMemoryCheckpointer() },
    }));
    expect(execution.ok).toBe(true);
    if (!execution.ok) throw new Error(execution.error.kind);
    expect(execution.value).toEqual({
      results: [{ recordId: "b", score: 2 }, { recordId: "a", score: 1 }],
    });
    const collected = execution.value as Readonly<Record<string, unknown>>;
    expect(Object.getPrototypeOf(collected)).toBe(Object.prototype);
    expect(Object.isFrozen(collected)).toBe(true);
    expect(Object.isFrozen(collected.results)).toBe(true);
    // Typechecks the whole framework, beside the other suites in CI.
  }, 120_000);

  it("parses an inline child and derives the collected output", () => {
    const dag = mustParse(MAP_FIXTURE);
    const map = dag.nodes.find((node) => node.kind === "map");
    expect(map?.kind).toBe("map");
    if (map?.kind !== "map") throw new Error("expected map node");
    expect(map.widthFrom).toBe("items");
    expect(map.maxWidth).toBe(25);
    expect(map.gather).toEqual({ kind: "collect", field: "results" });
    expect(map.child.nodes.map((node) => String(node.id))).toEqual(["score-item"]);
  });

  it("supports every static map role with direct input and rejects fan-in roles", async () => {
    const mapNode = (): JsonObject => structuredClone(mapOf(draft()));
    const itemInput = (): JsonObject => structuredClone(nodesOf(draft())[0]!.output as JsonObject);
    const transform = (id: string): JsonObject => ({
      id,
      kind: "transform",
      purpose: `Run ${id}`,
      output: fields(["value", scalar("string")]),
    });
    const scope = (): JsonObject => structuredClone(nodesOf(draft())[0]!);

    const validRoles: readonly JsonObject[] = [
      {
        fugueAuthored: 1,
        name: "map-linear-entry",
        team: "demo",
        description: "Map at the linear entry",
        input: itemInput(),
        nodes: [mapNode(), transform("finish")],
        structure: { shape: "linear", order: ["score-items", "finish"] },
      },
      {
        fugueAuthored: 1,
        name: "map-fan-source",
        team: "demo",
        description: "Map as the fan source",
        input: itemInput(),
        nodes: [mapNode(), transform("left"), transform("right"), transform("fan-join")],
        structure: {
          shape: "fan-out",
          source: "score-items",
          branches: ["left", "right"],
          join: "fan-join",
        },
      },
      {
        fugueAuthored: 1,
        name: "map-fan-branch",
        team: "demo",
        description: "Map as a fan branch",
        input: fields(["requestId", scalar("string")]),
        nodes: [scope(), mapNode(), transform("other-branch"), transform("fan-join")],
        structure: {
          shape: "fan-out",
          source: "scope-records",
          branches: ["score-items", "other-branch"],
          join: "fan-join",
        },
      },
      {
        fugueAuthored: 1,
        name: "map-router-handler",
        team: "demo",
        description: "Map as a router case handler",
        input: fields(["requestId", scalar("string")]),
        nodes: [
          {
            ...scope(),
            id: "classify",
            output: {
              fields: [
                ...((scope().output as JsonObject).fields as JsonObject[]),
                { name: "route", type: { kind: "enum", values: ["map", "other"] } },
              ],
            },
          },
          mapNode(),
          transform("fallback"),
        ],
        structure: {
          shape: "router",
          classifier: "classify",
          cases: [{ label: "map", when: { field: "route", equals: "map" }, to: "score-items" }],
          default: "fallback",
        },
      },
      {
        fugueAuthored: 1,
        name: "map-router-default",
        team: "demo",
        description: "Map as the router default handler",
        input: fields(["requestId", scalar("string")]),
        nodes: [
          {
            ...scope(),
            id: "classify",
            output: {
              fields: [
                ...((scope().output as JsonObject).fields as JsonObject[]),
                { name: "route", type: { kind: "enum", values: ["map", "other"] } },
              ],
            },
          },
          mapNode(),
          transform("other-handler"),
        ],
        structure: {
          shape: "router",
          classifier: "classify",
          cases: [{ label: "other", when: { field: "route", equals: "other" }, to: "other-handler" }],
          default: "score-items",
        },
      },
    ];

    const childBody = "transform: (_input) => $fugue.ok({ recordId: _input.recordId, score: _input.amount }),";
    const roleBodies: Readonly<Record<string, readonly string[]>> = {
      "map-fan-source": [
        childBody,
        'transform: (_input) => $fugue.ok({ value: `left:${_input.results.map((entry) => entry.score).join(",")}` }),',
        'transform: (_input) => $fugue.ok({ value: `right:${_input.results.map((entry) => entry.score).join(",")}` }),',
        'transform: (_input) => $fugue.ok({ value: `${_input.left.value}|${_input.right.value}` }),',
      ],
      "map-fan-branch": [
        'fetch: async (_input) => $fugue.ok({ requestId: _input.requestId, items: [{ recordId: "a", amount: 1 }, { recordId: "b", amount: 2 }] }),',
        childBody,
        'transform: (_input) => $fugue.ok({ value: "other" }),',
        'transform: (_input) => $fugue.ok({ value: `${_input["score-items"].results.map((entry) => entry.score).join(",")}:${_input["other-branch"].value}` }),',
      ],
      "map-router-handler": [
        'fetch: async (_input) => $fugue.ok({ requestId: _input.requestId, items: [{ recordId: "a", amount: 1 }], route: "map" }),',
        childBody,
        'transform: (_input) => $fugue.ok({ value: "fallback" }),',
      ],
      "map-router-default": [
        'fetch: async (_input) => $fugue.ok({ requestId: _input.requestId, items: [{ recordId: "a", amount: 1 }], route: "map" }),',
        'transform: (_input) => $fugue.ok({ value: "other" }),',
        childBody,
      ],
    };
    const expectedRoleOutputs: Readonly<Record<string, unknown>> = {
      "map-fan-source": { value: "left:1,2|right:1,2" },
      "map-fan-branch": { value: "1,2:other" },
      "map-router-handler": { results: [{ recordId: "a", score: 1 }] },
      "map-router-default": { results: [{ recordId: "a", score: 1 }] },
    };

    for (const candidate of validRoles) {
      const parsed = mustParse(candidate);
      const role = String(candidate.name);
      const verdict = await runGauntlet(parsed, join(tmpRoot, role));
      if (!verdict.ok) throw new Error(JSON.stringify(verdict.errors, null, 2));
      expect(verdict.described.nodes.some((node) => node.kind === "map")).toBe(true);

      const bodies = roleBodies[role];
      if (bodies === undefined) continue;
      const implemented = implementGeneratedBodies(buildAuthoredScaffold(parsed).dagTs, bodies);
      const runtime = await importGeneratedDag(tmpRoot, parsed, `${role}-runtime`, implemented);
      const input = role === "map-fan-source"
        ? {
            requestId: "request-1",
            items: [{ recordId: "a", amount: 1 }, { recordId: "b", amount: 2 }],
          }
        : { requestId: "request-1" };
      const execution = await runDag(runtime, input, makeNodeContext({
        runId: `${role}-runtime`,
        dagId: runtime.id,
        capabilities: { checkpointer: new InMemoryCheckpointer() },
      }), { suppressRoutingWarnings: true });
      if (!execution.ok) throw new Error(`${role}: ${JSON.stringify(execution.error)}`);
      expect(execution.ok, role).toBe(true);
      expect(execution.value, role).toEqual(expectedRoleOutputs[role]);
    }

    const fanIn = validRoles[2]!;
    const fanJoin = structuredClone(fanIn);
    fanJoin.name = "map-fan-join-refused";
    (fanJoin.nodes as JsonObject[]).push(transform("second-branch"));
    fanJoin.structure = {
      shape: "diamond",
      source: "scope-records",
      branches: ["other-branch", "second-branch"],
      join: "score-items",
    };
    const refusedJoin = parseAuthoredDag(fanJoin);
    expect(refusedJoin.ok).toBe(false);
    if (!refusedJoin.ok) expect(refusedJoin.problems.join("\n")).toContain("fan-in/source role");

    const sourcesJoin: JsonObject = {
      fugueAuthored: 1,
      name: "map-sources-join-refused",
      team: "demo",
      description: "A sources fan-in cannot expose one direct width field",
      input: fields(["requestId", scalar("string")]),
      nodes: [
        { id: "source-a", kind: "source", purpose: "Read A", output: itemInput() },
        { id: "source-b", kind: "source", purpose: "Read B", output: itemInput() },
        mapNode(),
        transform("finish"),
      ],
      structure: {
        shape: "sources",
        sources: ["source-a", "source-b"],
        join: "score-items",
        assemble: "finish",
      },
    };
    const refusedSourcesJoin = parseAuthoredDag(sourcesJoin);
    expect(refusedSourcesJoin.ok).toBe(false);
    if (!refusedSourcesJoin.ok) {
      expect(refusedSourcesJoin.problems.join("\n")).toContain("fan-in/source role");
    }

    const routerClassifier = structuredClone(validRoles[3]!);
    routerClassifier.name = "map-router-classifier-refused";
    routerClassifier.structure = {
      shape: "router",
      classifier: "score-items",
      cases: [{ label: "map", when: { field: "results", equals: "map" }, to: "classify" }],
      default: "fallback",
    };
    const refusedClassifier = parseAuthoredDag(routerClassifier);
    expect(refusedClassifier.ok).toBe(false);
    if (!refusedClassifier.ok) {
      const problems = refusedClassifier.problems.join("\n");
      expect(problems).toContain("must be an enum");
      expect(problems).not.toContain("fan-in/source role");
    }
  });

  it("rejects non-field width references, non-array fields, and invalid bounds", () => {
    const cases: readonly [string, (value: JsonObject) => void, string][] = [
      ["path", (value) => { mapOf(value).widthFrom = "payload.items"; }, "field"],
      ["prototype", (value) => { mapOf(value).widthFrom = "__proto__"; }, "field"],
      ["scalar", (value) => { mapOf(value).widthFrom = "requestId"; }, "array"],
      ["missing", (value) => { mapOf(value).widthFrom = "missing"; }, "not a field"],
      ["zero", (value) => { mapOf(value).maxWidth = 0; }, ">0"],
      ["fraction", (value) => { mapOf(value).maxWidth = 1.5; }, "expected int"],
    ];
    for (const [label, mutate, message] of cases) {
      const value = draft();
      mutate(value);
      const parsed = parseAuthoredDag(value);
      expect(parsed.ok, label).toBe(false);
      if (!parsed.ok) expect(parsed.problems.join("\n"), label).toContain(message);
    }
  });

  it("rejects executable/unsupported child and gather forms", () => {
    const nested = draft();
    const itemElement = ((((nodesOf(nested)[0]!.output as JsonObject).fields as JsonObject[])[1]!
      .type as JsonObject).element as JsonObject);
    (itemElement.fields as JsonObject[]).push({
      name: "nestedItems",
      type: {
        kind: "array",
        element: fields(["value", scalar("number")]),
      },
    });
    childNodesOf(nested)[0] = {
      id: "score-item",
      kind: "map",
      purpose: "Map a nested item",
      widthFrom: "nestedItems",
      maxWidth: 2,
      child: {
        id: "nested-item-child",
        nodes: [{
          id: "finish-nested-item",
          kind: "transform",
          purpose: "Finish a nested item",
          output: fields(["value", scalar("number")]),
        }],
        structure: { shape: "linear", order: ["finish-nested-item"] },
      },
      gather: { kind: "collect", field: "nestedResults" },
    };
    const parsedNested = parseAuthoredDag(nested);
    expect(parsedNested.ok).toBe(false);
    if (!parsedNested.ok) {
      expect(parsedNested.problems.join("\n")).toContain("nested maps and human-review are unsupported");
    }

    const review = draft();
    childNodesOf(review)[0] = {
      id: "score-item",
      kind: "human-review",
      purpose: "Approve one item",
    };
    const parsedReview = parseAuthoredDag(review);
    expect(parsedReview.ok).toBe(false);
    if (!parsedReview.ok) {
      expect(parsedReview.problems.join("\n")).toContain("gather, then review at root level");
    }

    // The third '__proto__' emission surface: its two siblings (schema field
    // names, widthFrom) are pinned by tests — a gather field named '__proto__'
    // must be refused at parse time with the precise gather-field rule.
    const gatherField = draft();
    (mapOf(gatherField).gather as Record<string, unknown>).field = "__proto__";
    const refusedGatherField = parseAuthoredDag(gatherField);
    expect(refusedGatherField.ok).toBe(false);
    if (!refusedGatherField.ok) {
      expect(refusedGatherField.problems.join("\n")).toContain("gather field '__proto__' is not allowed");
    }

    const reducer = draft();
    mapOf(reducer).gather = { kind: "expression", source: "results => results" };
    expect(parseAuthoredDag(reducer).ok).toBe(false);

    const output = draft();
    mapOf(output).output = fields(["forged", scalar("string")]);
    const parsedOutput = parseAuthoredDag(output);
    expect(parsedOutput.ok).toBe(false);
    if (!parsedOutput.ok) {
      expect(parsedOutput.problems.join("\n")).toContain("collect gather derives it");
    }
  });

  it("accepts gather-then-review as one root human gate", async () => {
    const value = draft();
    nodesOf(value).push({
      id: "review-results",
      kind: "human-review",
      purpose: "Approve the collected results",
    });
    (value.structure as JsonObject).order = ["scope-records", "score-items", "review-results"];

    const authored = mustParse(value);
    const verdict = await runGauntlet(authored, join(tmpRoot, "gather-then-review"));
    if (!verdict.ok) throw new Error(JSON.stringify(verdict.errors, null, 2));
    expect(verdict.described.nodes.find((node) => node.id === "review-results")?.humanReview).toBe(true);

    const runtime = await importGeneratedDag(tmpRoot, authored, "gather-then-review");
    const review = runtime.nodes.find((node) => node.id === "review-results");
    if (review === undefined) throw new Error("missing generated review node");
    expect(review.inputSchema.safeParse({
      results: [{ recordId: "r-1", score: 1 }],
    }).success).toBe(true);
    expect(review.inputSchema.safeParse({ recordId: "r-1", score: 1 }).success).toBe(false);
  });

  it("enforces the runtime identifier limit on every authored identifier role", async () => {
    const boundary = draft();
    const name = "a".repeat(ID_MAX_LENGTH);
    const scopeId = "b".repeat(ID_MAX_LENGTH);
    const mapId = "c".repeat(ID_MAX_LENGTH);
    const childId = "d".repeat(ID_MAX_LENGTH);
    const childNodeId = "e".repeat(ID_MAX_LENGTH);
    boundary.name = name;
    nodesOf(boundary)[0]!.id = scopeId;
    mapOf(boundary).id = mapId;
    childOf(boundary).id = childId;
    childNodesOf(boundary)[0]!.id = childNodeId;
    (boundary.structure as JsonObject).order = [scopeId, mapId];
    (childOf(boundary).structure as JsonObject).order = [childNodeId];
    const accepted = mustParse(boundary);
    const verdict = await runGauntlet(accepted, join(tmpRoot, "max-authored-identifiers"));
    if (!verdict.ok) throw new Error(JSON.stringify(verdict.errors, null, 2));

    const cases: readonly [string, (value: JsonObject, id: string) => void][] = [
      ["name", (value, id) => { value.name = id; }],
      ["node and reference", (value, id) => {
        nodesOf(value)[0]!.id = id;
        (value.structure as JsonObject).order = [id, "score-items"];
      }],
      ["child DAG", (value, id) => { childOf(value).id = id; }],
      ["child node and reference", (value, id) => {
        childNodesOf(value)[0]!.id = id;
        (childOf(value).structure as JsonObject).order = [id];
      }],
    ];
    for (const [label, mutate] of cases) {
      const overlong = draft();
      mutate(overlong, "z".repeat(ID_MAX_LENGTH + 1));
      const refused = parseAuthoredDag(overlong);
      expect(refused.ok, label).toBe(false);
      if (!refused.ok) {
        expect(refused.problems.join("\n"), label).toContain("at most 128 characters");
      }
    }
  });

  it("bounds ordinary and mapped-child prompt filenames without losing identity", async () => {
    const value = draft();
    const dagName = "a".repeat(ID_MAX_LENGTH);
    const scopeId = "b".repeat(ID_MAX_LENGTH);
    const mapId = "c".repeat(ID_MAX_LENGTH);
    const childNodeId = "d".repeat(ID_MAX_LENGTH);
    const outerLlmId = "e".repeat(ID_MAX_LENGTH);
    value.name = dagName;
    nodesOf(value)[0]!.id = scopeId;
    mapOf(value).id = mapId;
    childNodesOf(value)[0]!.id = childNodeId;
    childNodesOf(value)[0]!.kind = "llm";
    nodesOf(value).push({
      id: outerLlmId,
      kind: "llm",
      purpose: "Summarize collected scores",
      output: fields(["summary", scalar("string")]),
    });
    (value.structure as JsonObject).order = [scopeId, mapId, outerLlmId];
    (childOf(value).structure as JsonObject).order = [childNodeId];

    const authored = mustParse(value);
    const logicalNames = [
      `${dagName}-${mapId}@${childNodeId}`,
      `${dagName}-${outerLlmId}`,
    ];
    const promptNameMaxLength = 255 - ".txt".length;
    const expectedNames = logicalNames.map((logicalName) => {
      const suffix = `~${createHash("sha256").update(logicalName, "utf-8").digest("hex")}`;
      return `${logicalName.slice(0, promptNameMaxLength - suffix.length)}${suffix}`;
    });
    const first = buildAuthoredScaffold(authored);
    const second = buildAuthoredScaffold(authored);
    expect(first.prompts.map((prompt) => prompt.name)).toEqual(expectedNames);
    expect(second.prompts).toEqual(first.prompts);
    expect(new Set(expectedNames).size).toBe(expectedNames.length);
    for (const name of expectedNames) {
      expect(name).toHaveLength(promptNameMaxLength);
      expect(`${name}.txt`).toHaveLength(255);
      expect(name).toMatch(/~[0-9a-f]{64}$/);
    }

    const written = await writeAuthoredScaffold(
      authored,
      { root: join(tmpRoot, "bounded-prompt-write"), force: false },
      [],
      [],
    );
    expect(written.ok).toBe(true);
    if (!written.ok) throw new Error(written.problems.join("; "));
    for (const name of expectedNames) {
      expect(written.files.some((file) => file.endsWith(`/prompts/${name}.txt`))).toBe(true);
    }
  });

  it("accepts sampled and boundary positive safe maxWidth values", async () => {
    const assertAccepted = (bound: number): void => {
      const value = draft();
      mapOf(value).maxWidth = bound;
      const map = mustParse(value).nodes.find((node) => node.kind === "map");
      if (map?.kind !== "map") throw new Error("expected map node");
      expect(map.maxWidth).toBe(bound);
    };
    await fc.assert(fc.property(fc.integer({ min: 1, max: 100_000 }), assertAccepted));
    assertAccepted(Number.MAX_SAFE_INTEGER);

    const unsafe = draft();
    mapOf(unsafe).maxWidth = Number.MAX_SAFE_INTEGER + 1;
    expect(parseAuthoredDag(unsafe).ok).toBe(false);
  });

  it("returns structured problems for over-deep authored values", () => {
    const nested = deeplyNestedDraft();
    const parsed = parseAuthoredDag(nested);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.problems).toEqual([
      "authored DAG exceeds the maximum supported value depth of 64",
    ]);
    expect(parseAuthoredDagJson(JSON.stringify(nested)).ok).toBe(false);
  });

  it("rejects cycles without rejecting shared acyclic authored values", () => {
    const cyclic = draft();
    cyclic.self = cyclic;
    const refused = parseAuthoredDag(cyclic);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.problems).toEqual([
      "authored DAG must be an acyclic JSON value",
    ]);

    const sharedType = { kind: "string" };
    const aliased = draft();
    (aliased.input as JsonObject).fields = [
      { name: "requestId", type: sharedType },
      { name: "traceId", type: sharedType },
    ];
    expect(parseAuthoredDag(aliased).ok).toBe(true);
  });

  it("repairs an over-deep refinement without losing the last proven draft", async () => {
    const turns: ComposeTurn[] = [
      { action: "draft", dag: MAP_FIXTURE },
      { action: "draft", dag: deeplyNestedDraft() },
      { action: "questions", questions: ["unexpected repair question"] },
    ];
    const client: LlmClient = {
      async sendStructured<O>(request: LlmRequest<O>): Promise<Result<LlmResponse<O>, FrameworkError>> {
        const turn = turns.shift();
        if (turn === undefined) throw new Error("scripted LLM ran out of turns");
        const parsed = request.schema.safeParse(turn);
        if (!parsed.success) throw new Error(parsed.error.message);
        return ok({ output: parsed.data, ...tokensOnly(0, 0), rawText: JSON.stringify(turn) });
      },
      async sendWithTools(): Promise<never> {
        throw new Error("compose never uses tools");
      },
    };
    const answers = ["make it deeply nested"];
    const outcome = await runCompose(
      {
        intent: mustIntent("score records"),
        team: mustParse(MAP_FIXTURE).team,
        root: join(tmpRoot, "deep-compose"),
        maxRepairRounds: 1,
      },
      client,
      {
        ask: async () => ({ kind: "answer", text: answers.shift() ?? "abort" }),
        say: () => {},
      },
    );

    expect(outcome.ok).toBe(false);
    if (outcome.ok || outcome.reason !== "llm-error") throw new Error("expected bounded llm-error");
    expect(outcome.rounds).toEqual({ questions: 0, repairs: 1, refinements: 1 });
    expect(outcome.draft).toEqual(mustParse(MAP_FIXTURE));
  });

  it("contains hostile compose gauntlet rejections and preserves the authored draft", async () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const cases: readonly (readonly [string, unknown, string])[] = [
      ["null-prototype", Object.create(null), "[object Object]"],
      ["revoked-proxy", revoked.proxy, "<unprintable error>"],
    ];

    for (const [label, rejection, diagnostic] of cases) {
      const outcome = await runCompose(
        {
          intent: mustIntent("score records"),
          team: mustParse(MAP_FIXTURE).team,
          root: join(tmpRoot, `hostile-gauntlet-${label}`),
        },
        new FakeLlmClient(() => ({ action: "draft", dag: MAP_FIXTURE })),
        { ask: async () => ({ kind: "answer", text: "abort" }), say: () => {} },
        async (): Promise<never> => { throw rejection; },
      );
      expect(outcome.ok, label).toBe(false);
      if (outcome.ok || outcome.reason !== "gauntlet-failed") {
        throw new Error(`expected gauntlet-failed for ${label}`);
      }
      expect(outcome.cause).toBe("threw");
      expect(outcome.problems).toEqual([diagnostic]);
      expect(outcome.draft).toEqual(mustParse(MAP_FIXTURE));
    }
  });

  it("rejects unsafe compose round budgets before any effect", async () => {
    let effects = 0;
    const client: LlmClient = {
      async sendStructured(): Promise<never> {
        effects++;
        throw new Error("LLM must not run");
      },
      async sendWithTools(): Promise<never> {
        effects++;
        throw new Error("tools must not run");
      },
    };
    const io = {
      ask: async () => {
        effects++;
        return { kind: "answer" as const, text: "yes" };
      },
      say: () => { effects++; },
    };
    const common = {
      intent: mustIntent("score records"),
      team: mustParse(MAP_FIXTURE).team,
      root: join(tmpRoot, "unsafe-budget"),
    };
    await expect(runCompose({ ...common, maxQuestionRounds: Number.MAX_SAFE_INTEGER + 1 }, client, io))
      .rejects.toThrow("non-negative integer within the safe range");
    await expect(runCompose({ ...common, maxRepairRounds: Number.MAX_SAFE_INTEGER + 1 }, client, io))
      .rejects.toThrow("non-negative integer within the safe range");
    expect(effects).toBe(0);
  });

  it("returns typed validation errors for malformed raw DAG identifiers", () => {
    const work = createTransformNode({
      id: "work",
      inputSchema: z.unknown(),
      outputSchema: z.unknown(),
      transform: (value) => ok(value),
    });
    const base: DagDefInput = {
      id: "valid-dag",
      nodes: { work },
      edges: [{ from: DAG_INPUT, to: "work" }],
      outputNodeId: "work",
    };
    const cases: readonly DagDefInput[] = [
      { ...base, id: "bad id" },
      { ...base, outputNodeId: "bad id" },
      { ...base, edges: [{ from: "bad id", to: "work" }] },
      { ...base, edges: [{ from: DAG_INPUT, to: "bad id" }] },
    ];
    for (const candidate of cases) {
      const parsed = validateDagShape(candidate);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error.kind).toBe("validation");
    }
  });

  it("contains hostile retry overrides and source schema callbacks in typed validation", () => {
    const work = createTransformNode({
      id: "work",
      inputSchema: z.unknown(),
      outputSchema: z.unknown(),
      transform: (value) => ok(value),
    });
    const parsed = validateDagShape({
      id: "validation-totality",
      nodes: { work },
      edges: [{ from: DAG_INPUT, to: "work" }],
    });
    if (!parsed.ok) throw new Error(parsed.error.kind);

    const hostileLimits: readonly Readonly<Record<string, number>>[] = [
      {
        get work(): number {
          throw new Error("retry getter exploded");
        },
      },
      new Proxy({ work: 1 }, {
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
        expect(result.error.kind === "validation" && result.error.message).toContain("invalid retryLimits override capture");
      }
    }

    const throwingSchema = z.unknown().superRefine(() => {
      throw new Error("source refinement exploded");
    });
    const source = validateDagShape({
      id: "source-schema-totality",
      nodes: { work: { ...work, isSource: true, inputSchema: throwingSchema } },
      edges: [],
    });
    expect(source.ok).toBe(false);
    if (!source.ok) {
      expect(source.error).toMatchObject({ kind: "validation", nodeId: "work" });
      expect(source.error.kind === "validation" && source.error.message).toContain("source refinement exploded");
    }
  });

  it("returns an owned deeply immutable proof whose generated bytes stay stable", () => {
    const dag = mustParse(MAP_FIXTURE);
    const before = buildAuthoredScaffold(dag).dagTs;
    const map = dag.nodes.find((node) => node.kind === "map");
    if (map?.kind !== "map") throw new Error("expected map node");

    expect(Object.isFrozen(dag)).toBe(true);
    expect(Object.isFrozen(dag.nodes)).toBe(true);
    expect(Object.isFrozen(map)).toBe(true);
    expect(Object.isFrozen(map.child)).toBe(true);
    expect(Object.isFrozen(map.child.nodes[0])).toBe(true);
    expect(Reflect.set(map, "maxWidth", 0)).toBe(false);
    expect(Reflect.set(map.child.nodes[0]!, "purpose", "changed")).toBe(false);
    expect(buildAuthoredScaffold(dag).dagTs).toBe(before);
  });

  it("canonicalizes child nodes independently of outer node order", () => {
    const value = draft();
    const first = childNodesOf(value)[0]!;
    childOf(value).nodes = [
      {
        id: "finish-score",
        kind: "transform",
        purpose: "Finish the score",
        output: fields(["verdict", scalar("string")]),
      },
      first,
    ];
    (childOf(value).structure as JsonObject).order = ["score-item", "finish-score"];
    const parsed = mustParse(value);
    const map = parsed.nodes.find((node) => node.kind === "map");
    if (map?.kind !== "map") throw new Error("expected map node");
    expect(map.child.nodes.map((node) => String(node.id))).toEqual(["score-item", "finish-score"]);
  });

  it("rejects a child fan-out without a join and router terminals with different schemas", () => {
    const noJoin = draft();
    childOf(noJoin).nodes = [
      { id: "start", kind: "fetch", purpose: "Start", output: fields(["id", scalar("string")]) },
      { id: "left", kind: "transform", purpose: "Left", output: fields(["value", scalar("string")]) },
      { id: "right", kind: "transform", purpose: "Right", output: fields(["value", scalar("string")]) },
    ];
    childOf(noJoin).structure = { shape: "fan-out", source: "start", branches: ["left", "right"] };
    const noJoinParsed = parseAuthoredDag(noJoin);
    expect(noJoinParsed.ok).toBe(false);
    if (!noJoinParsed.ok) expect(noJoinParsed.problems.join("\n")).toContain("requires a join");

    const router = draft();
    childOf(router).nodes = [
      {
        id: "classify",
        kind: "fetch",
        purpose: "Classify",
        output: { fields: [{ name: "route", type: { kind: "enum", values: ["left", "right"] } }] },
      },
      { id: "left", kind: "transform", purpose: "Left", output: fields(["value", scalar("string")]) },
      { id: "right", kind: "transform", purpose: "Right", output: fields(["score", scalar("number")]) },
    ];
    childOf(router).structure = {
      shape: "router",
      classifier: "classify",
      cases: [{ label: "left", when: { field: "route", equals: "left" }, to: "left" }],
      default: "right",
    };
    const routerParsed = parseAuthoredDag(router);
    expect(routerParsed.ok).toBe(false);
    if (!routerParsed.ok) expect(routerParsed.problems.join("\n")).toContain("output must match");
  });

  it("accepts JS-reserved and module-reserved child ids in the prefixed child namespace", async () => {
    for (const id of ["default", "input"] as const) {
      const value = draft();
      childNodesOf(value)[0]!.id = id;
      (childOf(value).structure as JsonObject).order = [id];
      const parsed = mustParse(value);
      const scaffold = buildAuthoredScaffold(parsed);
      expect(scaffold.dagTs).toContain(`const $child_${id} =`);
      const verdict = await runGauntlet(parsed, join(tmpRoot, `child-reserved-${id}`));
      if (!verdict.ok) throw new Error(JSON.stringify(verdict.errors, null, 2));
    }
  });

  it("compares mapped-router terminal schemas independent of field and enum order", () => {
    const router = draft();
    childOf(router).nodes = [
      {
        id: "classify",
        kind: "fetch",
        purpose: "Classify",
        output: { fields: [{ name: "route", type: { kind: "enum", values: ["left", "right"] } }] },
      },
      {
        id: "left",
        kind: "transform",
        purpose: "Left",
        output: {
          fields: [
            { name: "value", type: scalar("string") },
            { name: "state", type: { kind: "enum", values: ["open", "closed"] } },
            {
              name: "items",
              type: {
                kind: "array",
                element: fields(["first", scalar("string")], ["second", scalar("number")]),
              },
            },
          ],
        },
      },
      {
        id: "right",
        kind: "transform",
        purpose: "Right",
        output: {
          fields: [
            {
              name: "items",
              type: {
                kind: "array",
                element: fields(["second", scalar("number")], ["first", scalar("string")]),
              },
            },
            { name: "state", type: { kind: "enum", values: ["closed", "open"] } },
            { name: "value", type: scalar("string") },
          ],
        },
      },
    ];
    childOf(router).structure = {
      shape: "router",
      classifier: "classify",
      cases: [{ label: "left", when: { field: "route", equals: "left" }, to: "left" }],
      default: "right",
    };

    expect(parseAuthoredDag(router).ok).toBe(true);
  });
});


import { afterAll, beforeAll } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseAuthoredDag, type AuthoredDag } from "../../cli/authored.js";
import { parseIntent } from "../../cli/compose.js";
import { buildAuthoredScaffold } from "../../cli/authored-codegen.js";
import { FakeLlmClient } from "../../llm/fake-client.js";
import { makeNodeContext } from "../../shared/make-node-context.js";
import type { FrameworkError } from "../../types/errors.js";
import type { DagDef } from "../../types/dag.js";
import { dagId, runId } from "../../types/ids.js";
import type { NodeDef, TypedNodeContext } from "../../types/node.js";

export const scalar = (kind: "string" | "number" | "boolean") => ({ kind });
export const fields = (...entries: readonly (readonly [string, ReturnType<typeof scalar>])[]) => ({
  fields: entries.map(([name, type]) => ({ name, type })),
});

export const MAP_FIXTURE = {
  fugueAuthored: 1,
  name: "authored-map",
  team: "demo",
  description: "Scope records and score each one",
  input: fields(["requestId", scalar("string")]),
  nodes: [
    {
      id: "scope-records",
      kind: "fetch",
      purpose: "Load records",
      output: {
        fields: [
          { name: "requestId", type: scalar("string") },
          {
            name: "items",
            type: {
              kind: "array",
              element: fields(
                ["recordId", scalar("string")],
                ["amount", scalar("number")],
              ),
            },
          },
        ],
      },
    },
    {
      id: "score-items",
      kind: "map",
      purpose: "Score every record",
      widthFrom: "items",
      maxWidth: 25,
      child: {
        id: "score-item-child",
        nodes: [
          {
            id: "score-item",
            kind: "transform",
            purpose: "Score one record",
            output: fields(
              ["recordId", scalar("string")],
              ["score", scalar("number")],
            ),
          },
        ],
        structure: { shape: "linear", order: ["score-item"] },
      },
      gather: { kind: "collect", field: "results" },
    },
  ],
  structure: { shape: "linear", order: ["scope-records", "score-items"] },
} as const;

export const mustParse = (raw: unknown): AuthoredDag => {
  const parsed = parseAuthoredDag(raw);
  if (!parsed.ok) throw new Error(parsed.problems.join("; "));
  return parsed.dag;
};

export const mustIntent = (raw: string) => {
  const parsed = parseIntent(raw);
  if (parsed === null) throw new Error("expected non-empty intent");
  return parsed;
};

export type JsonObject = Record<string, unknown>;
export const draft = (): JsonObject => structuredClone(MAP_FIXTURE) as unknown as JsonObject;
export const nodesOf = (value: JsonObject): JsonObject[] => value.nodes as JsonObject[];
export const mapOf = (value: JsonObject): JsonObject => nodesOf(value)[1]!;
export const childOf = (value: JsonObject): JsonObject => mapOf(value).child as JsonObject;
export const childNodesOf = (value: JsonObject): JsonObject[] => childOf(value).nodes as JsonObject[];

export const deeplyNestedDraft = (levels = 100): JsonObject => {
  const value = draft();
  let type: JsonObject = { kind: "string" };
  for (let index = 0; index < levels; index++) {
    type = {
      kind: "array",
      element: { fields: [{ name: "nested", type }] },
    };
  }
  const input = value.input as JsonObject;
  const inputFields = input.fields as JsonObject[];
  inputFields[0]!.type = type;
  return value;
};

/** Register the temp-root lifecycle for one split test file and return its path. */
export const createAuthoredMapTempRoot = (suite: string): string => {
  const tmpRoot = resolve(__dirname, `.tmp-authored-map-${suite}`);
  beforeAll(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
    await mkdir(tmpRoot, { recursive: true });
  });
  afterAll(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });
  return tmpRoot;
};

export const importGeneratedDag = async (
  tmpRoot: string,
  dag: AuthoredDag,
  name: string,
  source = buildAuthoredScaffold(dag).dagTs,
): Promise<DagDef> => {
  const dir = join(tmpRoot, `import-${name}`);
  await mkdir(dir, { recursive: true });
  const path = join(dir, "dag.ts");
  await writeFile(path, source, "utf-8");
  const loaded: unknown = await import(pathToFileURL(path).href);
  const registration = (loaded as { readonly default?: unknown }).default;
  if (typeof registration !== "object" || registration === null || !("dag" in registration)) {
    throw new Error("generated module did not default-export a DAG registration");
  }
  return registration.dag as DagDef;
};

export const implementGeneratedBodies = (
  source: string,
  bodies: readonly string[],
): string => {
  let bodyIndex = 0;
  const implemented = source.replace(
    /^(\s*)\/\/ @fugue-body-start[\s\S]*?^\s*\/\/ @fugue-body-end/gm,
    (_region, indentation: string) => {
      const body = bodies[bodyIndex++];
      if (body === undefined) throw new Error("generated more body regions than expected");
      return `${indentation}// @fugue-body-start\n${indentation}${body}\n${indentation}// @fugue-body-end`;
    },
  );
  if (bodyIndex !== bodies.length) {
    throw new Error(`implemented ${bodyIndex} generated bodies, expected ${bodies.length}`);
  }
  return implemented;
};

export const runGeneratedLlm = async (
  node: DagDef["nodes"][number],
  input: unknown,
  prompt: string,
  output: unknown,
): Promise<string> => {
  if (node.kind !== "llm") throw new Error("expected a generated LLM node");
  let rendered = "";
  const llm = new FakeLlmClient((request) => {
    rendered = request.user;
    return output;
  });
  const runnable = node as NodeDef<unknown, unknown, FrameworkError, readonly ["llm", "prompts"]>;
  const context = makeNodeContext({
    runId: runId("authored-map-prompt"),
    dagId: dagId("authored-map"),
    llm,
    prompts: { get: () => prompt },
  }) as TypedNodeContext<readonly ["llm", "prompts"]>;
  const result = await runnable.run(input, context);
  if (!result.ok) throw new Error(`generated LLM failed: ${result.error.kind}`);
  return rendered;
};

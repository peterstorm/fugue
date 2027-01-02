/**
 * The two offline LLM clients a host can boot with (#238):
 *
 * - `LLM_PROVIDER=none`: every call is a non-retriable node crash saying no
 *   model is configured. A host with no LLM DAGs needs no dummy key.
 * - `LLM_PROVIDER=stub`: a deterministic, offline stand-in. It synthesizes a
 *   value from the request's schema (enum first option, empty array, minimal
 *   string/number/object), validates it with the schema, and returns it with
 *   zero token usage. Local harnesses and tests run without a provider or an
 *   HTTP stand-in; a schema no minimal value satisfies is a clear crash.
 */

import { ok, err, NO_TOKENS, zodToJsonSchema } from "@fuguejs/framework";
import type { FrameworkError, LlmClient, LlmRequest, LlmResponse, NodeId, Result, SendWithToolsRequest } from "@fuguejs/framework";
import type { z } from "zod";

const crash = (nodeId: NodeId, message: string): FrameworkError => ({
  kind: "node-crash",
  nodeId,
  message,
  retriability: "non-retriable",
});

/** `LLM_PROVIDER=none`: every request fails with a message naming the provider. */
export const createNoneLlmClient = (): LlmClient => ({
  sendStructured: async <O>(req: LlmRequest<O>): Promise<Result<LlmResponse<O>, FrameworkError>> =>
    err(crash(req.nodeId, "LLM_PROVIDER is 'none': this DAG calls an LLM; set LLM_PROVIDER to a provider or stub")),
  sendWithTools: async <O>(req: SendWithToolsRequest<O>): Promise<Result<LlmResponse<O>, FrameworkError>> =>
    err(crash(req.nodeId, "LLM_PROVIDER is 'none': this DAG calls an LLM; set LLM_PROVIDER to a provider or stub")),
});

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function stringValueOfSchema(raw: JsonObject): string {
  const min = typeof raw.minLength === "number" ? raw.minLength : 0;
  const format = typeof raw.format === "string" ? raw.format : undefined;
  if (format === "email") return "stub@example.com";
  if (format === "uri" || format === "url") return "https://example.com/";
  if (format === "uuid" || format === "guid") return "00000000-0000-4000-8000-000000000000";
  return "stub".padEnd(min, "x").slice(0, typeof raw.maxLength === "number" ? raw.maxLength : undefined);
}

function branchValueOfSchema(branches: readonly unknown[], depth: number, merge: boolean): unknown {
  if (merge) {
    return branches.reduce<unknown>((merged, part) => {
      const value = valueOfSchema(part, depth);
      return isObject(merged) && isObject(value) ? { ...merged, ...value } : (merged ?? value);
    }, undefined);
  }
  for (const branch of branches) {
    const value = valueOfSchema(branch, depth);
    if (value !== undefined) return value;
  }
  return undefined;
}

function objectValueOfSchema(raw: JsonObject, depth: number): unknown {
  const properties = isObject(raw.properties) ? raw.properties : {};
  const required = new Set(Array.isArray(raw.required) ? raw.required.filter((key): key is string => typeof key === "string") : Object.keys(properties));
  const result: JsonObject = {};
  for (const [key, property] of Object.entries(properties)) {
    const value = valueOfSchema(property, depth + 1);
    if (value !== undefined) result[key] = value;
    else if (required.has(key)) return undefined;
  }
  return result;
}

/** A minimal value the rendered JSON Schema admits, or undefined when this shape cannot be synthesized. */
function valueOfSchema(raw: unknown, depth: number): unknown {
  if (depth > 32 || !isObject(raw)) return undefined;
  if ("const" in raw) return raw.const;
  if (Array.isArray(raw.enum) && raw.enum.length > 0) return raw.enum[0];
  if (Array.isArray(raw.anyOf) && raw.anyOf.length > 0) return branchValueOfSchema(raw.anyOf, depth + 1, false);
  if (Array.isArray(raw.oneOf) && raw.oneOf.length > 0) return branchValueOfSchema(raw.oneOf, depth + 1, false);
  if (Array.isArray(raw.allOf) && raw.allOf.length > 0) return branchValueOfSchema(raw.allOf, depth + 1, true);
  const type = raw.type;
  if (type === "null") return null;
  if (type === "boolean") return false;
  if (type === "number" || type === "integer") {
    const value = typeof raw.minimum === "number" ? raw.minimum : 0;
    return type === "integer" ? Math.ceil(value) : value;
  }
  if (type === "string") return stringValueOfSchema(raw);
  if (type === "array") {
    const min = typeof raw.minItems === "number" ? raw.minItems : 0;
    if (min === 0) return [];
    const item = raw.items === undefined ? {} : valueOfSchema(raw.items, depth + 1);
    return item === undefined ? undefined : Array.from({ length: min }, () => item);
  }
  if (type === "object" || raw.properties !== undefined) return objectValueOfSchema(raw, depth);
  // A bare `{}` accepts anything.
  return null;
}

/** A schema-valid deterministic answer, or a typed non-retriable crash naming the node. */
const stubAnswer = <O>(schema: z.ZodType<O>, nodeId: NodeId): Result<LlmResponse<O>, FrameworkError> => {
  let json: Record<string, unknown>;
  try {
    json = zodToJsonSchema(schema as z.ZodType<unknown>);
  } catch (error) {
    return err(crash(nodeId, `LLM_PROVIDER is 'stub': the output schema cannot be rendered (${error instanceof Error ? error.message : String(error)})`));
  }
  const candidate = valueOfSchema(json, 0);
  if (candidate === undefined) return err(crash(nodeId, "LLM_PROVIDER is 'stub': the output schema has no minimal value to synthesize"));
  const parsed = schema.safeParse(candidate);
  if (!parsed.success) {
    return err(crash(nodeId, "LLM_PROVIDER is 'stub': the synthesized value does not satisfy the output schema"));
  }
  let rawText: string;
  try {
    rawText = JSON.stringify(parsed.data);
  } catch (error) {
    return err(crash(nodeId, `LLM_PROVIDER is 'stub': the answer cannot be serialized (${error instanceof Error ? error.message : String(error)})`));
  }
  if (rawText === undefined) return err(crash(nodeId, "LLM_PROVIDER is 'stub': the answer cannot be serialized"));
  return ok({ output: parsed.data, rawText, ...NO_TOKENS });
};

/** `LLM_PROVIDER=stub`: a deterministic offline client that answers with a schema-valid minimal value. */
export const createStubLlmClient = (): LlmClient => ({
  sendStructured: async <O>(req: LlmRequest<O>): Promise<Result<LlmResponse<O>, FrameworkError>> => stubAnswer(req.schema, req.nodeId),
  sendWithTools: async <O>(req: SendWithToolsRequest<O>): Promise<Result<LlmResponse<O>, FrameworkError>> => stubAnswer(req.schema, req.nodeId),
});

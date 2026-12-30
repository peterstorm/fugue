// Which answers Claude can be held to while it writes them. `output_config.format`
// accepts part of JSON Schema and refuses the rest with a 400, so a rendered
// schema is translated here, or found not to be expressible (ADR-0141).

import type Anthropic from "@anthropic-ai/sdk";

type JsonSchema = Readonly<Record<string, unknown>>;

const SCALAR_TYPES: ReadonlySet<unknown> = new Set(["string", "number", "integer", "boolean", "null"]);

const STRING_FORMATS: ReadonlySet<unknown> = new Set([
  "date-time", "time", "date", "duration", "email", "hostname", "uri", "ipv4", "ipv6", "uuid",
]);

/**
 * Keywords that say which values exist, and that the API refuses or can only
 * answer wrongly: a reference may be recursive, and a tuple has no equivalent.
 */
const NOT_EXPRESSIBLE = ["$ref", "allOf", "not", "prefixItems"] as const;

/** Keywords that a shape always carries itself, or refuses. `isNote` decides about the others. */
const CARRIED: ReadonlySet<string> = new Set([
  "type", "enum", "const", "properties", "required", "additionalProperties", "items", "anyOf", "oneOf",
  "title", "description", "default",
]);

const isSchema = (value: unknown): value is JsonSchema =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isScalar = (value: unknown): boolean =>
  value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";

const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [value]);

const isPresent = <T>(value: T | undefined): value is T => value !== undefined;

const pick = (schema: JsonSchema, keys: readonly string[]): JsonSchema =>
  Object.fromEntries(keys.filter((key) => key in schema).map((key) => [key, schema[key]]));

/** Zod writes the safe-integer range on every `int()`; as a note it is noise. */
const isSafeIntegerBound = (key: string, value: unknown): boolean =>
  (key === "minimum" && value === Number.MIN_SAFE_INTEGER) || (key === "maximum" && value === Number.MAX_SAFE_INTEGER);

const isEnforced = (schema: JsonSchema, key: string): boolean =>
  (key === "format" && STRING_FORMATS.has(schema.format)) ||
  (key === "minItems" && (schema.minItems === 0 || schema.minItems === 1));

const isNote = (schema: JsonSchema, key: string): boolean =>
  !CARRIED.has(key) && !isSafeIntegerBound(key, schema[key]) && !isEnforced(schema, key);

/**
 * What the model must know but the API does not enforce goes into the
 * description. Zod still checks it on the answer.
 */
const annotationsOf = (schema: JsonSchema): JsonSchema => {
  const notes = Object.keys(schema)
    .filter((key) => isNote(schema, key))
    .map((key) => `${key}: ${JSON.stringify(schema[key])}`);
  const description = [
    ...(typeof schema.description === "string" ? [schema.description] : []),
    ...(notes.length === 0 ? [] : [`Constraints: ${notes.join(", ")}`]),
  ].join("\n");
  return { ...pick(schema, ["title", "default"]), ...(description === "" ? {} : { description }) };
};

const unionShape = (schema: JsonSchema, branches: readonly unknown[]): JsonSchema | undefined => {
  if ("type" in schema || "properties" in schema || ("anyOf" in schema && "oneOf" in schema)) return undefined;
  const anyOf = branches.map(translate).filter(isPresent);
  return anyOf.length === branches.length ? { anyOf } : undefined;
};

const objectShape = (schema: JsonSchema): JsonSchema | undefined => {
  // An object with open keys could only be answered with `{}`.
  if (schema.additionalProperties !== false || !isSchema(schema.properties)) return undefined;
  const entries = Object.entries(schema.properties).map(([key, value]) => [key, translate(value)] as const);
  if (entries.some(([, value]) => value === undefined)) return undefined;
  return {
    type: "object",
    properties: Object.fromEntries(entries),
    ...pick(schema, ["required"]),
    additionalProperties: false,
  };
};

const arrayShape = (schema: JsonSchema): JsonSchema | undefined => {
  const items = translate(schema.items);
  return items === undefined
    ? undefined
    : { type: "array", items, ...(isEnforced(schema, "minItems") ? { minItems: schema.minItems } : {}) };
};

const scalarShape = (schema: JsonSchema): JsonSchema | undefined => {
  const closed = "enum" in schema || "const" in schema;
  if (!closed && !("type" in schema)) return undefined;
  if ("type" in schema && !listOf(schema.type).every((type) => SCALAR_TYPES.has(type))) return undefined;
  if (closed && ![...listOf(schema.enum ?? []), schema.const ?? null].every(isScalar)) return undefined;
  return pick(schema, ["type", "enum", "const", ...(isEnforced(schema, "format") ? ["format"] : [])]);
};

const shapeOf = (schema: JsonSchema): JsonSchema | undefined => {
  const branches = schema.anyOf ?? schema.oneOf;
  if (branches !== undefined) return unionShape(schema, listOf(branches));
  if (schema.type === "object") return objectShape(schema);
  return schema.type === "array" ? arrayShape(schema) : scalarShape(schema);
};

/** A function declaration, because a schema contains schemas. */
function translate(schema: unknown): JsonSchema | undefined {
  if (!isSchema(schema) || NOT_EXPRESSIBLE.some((key) => key in schema)) return undefined;
  const shape = shapeOf(schema);
  return shape === undefined ? undefined : { ...shape, ...annotationsOf(schema) };
}

/**
 * The output format that holds Claude to `jsonSchema`, or `undefined` when a
 * part of it cannot be expressed (an untyped value, a record, a tuple, a
 * reference). It never rules out a value that `jsonSchema` accepts.
 */
export const anthropicOutputFormat = (jsonSchema: JsonSchema): Anthropic.JSONOutputFormat | undefined => {
  const schema = translate(jsonSchema);
  return schema === undefined ? undefined : { type: "json_schema", schema };
};

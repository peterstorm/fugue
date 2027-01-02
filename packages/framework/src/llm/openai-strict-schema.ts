// OpenAI strict structured-output schemas: OpenAI requires every object key in
// `required` and rejects several JSON Schema keywords that Zod emits. This
// module translates a rendered written schema to that subset, or reports that
// part of it cannot be expressed, in which case the client falls back to the
// same prompt-only schema instruction Anthropic uses (ADR-0141).
//
// Pure, total on untrusted values, never rules out a value the original schema
// accepts: optional fields become nullable in the wire schema, and nulls for
// optional keys are removed before Zod validates the answer.

import {
  isJsonScalar,
  isJsonSchemaObject as isSchema,
  pickSchemaKeys as pick,
  schemaListOf as listOf,
  shapeOfSchema,
  translateSchemaNode,
  type JsonSchema,
} from "./json-schema-shared.js";

const SCALAR_TYPES: ReadonlySet<unknown> = new Set(["string", "number", "integer", "boolean", "null"]);

/** Keywords that cannot be represented in OpenAI strict mode. */
const NOT_EXPRESSIBLE = [
  "$ref",
  "$defs",
  "definitions",
  "allOf",
  "not",
  "prefixItems",
  "patternProperties",
  "dependentSchemas",
  "if",
  "then",
  "else",
  "contains",
  "propertyNames",
] as const;

/** Shape keywords carried into the translated schema. */
const CARRIED: ReadonlySet<string> = new Set([
  "type",
  "enum",
  "const",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "anyOf",
  "oneOf",
  "description",
]);

/**
 * What the model must know but strict mode does not enforce goes into the
 * description. Zod still checks every constraint on the answer.
 */
const annotationsOf = (schema: JsonSchema): JsonSchema => {
  const notes = Object.keys(schema)
    .filter((key) => !CARRIED.has(key) && key !== "title" && key !== "default")
    .map((key) => `${key}: ${JSON.stringify(schema[key])}`);
  const description = [
    ...(typeof schema.description === "string" ? [schema.description] : []),
    ...(notes.length === 0 ? [] : [`Constraints: ${notes.join(", ")}`]),
  ].join("\n");
  return description === "" ? {} : { description };
};

const makeNullable = (schema: JsonSchema): JsonSchema => {
  if ("anyOf" in schema && Array.isArray(schema.anyOf)) {
    const branches = schema.anyOf as readonly unknown[];
    const hasNull = branches.some((branch) => isSchema(branch) && branch.type === "null");
    return hasNull ? schema : { ...schema, anyOf: [...branches, { type: "null" }] };
  }
  const type = schema.type;
  if (typeof type === "string") {
    return { ...schema, type: [type, "null"] };
  }
  if (Array.isArray(type)) {
    const types = type.filter((entry): entry is string => typeof entry === "string");
    return { ...schema, type: types.includes("null") ? types : [...types, "null"] };
  }
  return { ...schema, anyOf: [schema, { type: "null" }] };
};

const objectShape = (schema: JsonSchema): JsonSchema | undefined => {
  // A record's open keys cannot be expressed: strict mode would ask for `{}`.
  if (schema.additionalProperties !== false || !isSchema(schema.properties)) return undefined;
  const rawRequired = Array.isArray(schema.required) ? schema.required : [];
  const required = new Set(rawRequired.filter((key): key is string => typeof key === "string"));
  const entries: [string, JsonSchema][] = [];
  for (const [key, value] of Object.entries(schema.properties)) {
    const translated = translate(value);
    if (translated === undefined) return undefined;
    entries.push([key, required.has(key) ? translated : makeNullable(translated)]);
  }
  return {
    type: "object",
    properties: Object.fromEntries(entries),
    // Strict mode requires every declared property in `required`.
    required: Object.keys(schema.properties),
    additionalProperties: false,
  };
};

const arrayShape = (schema: JsonSchema): JsonSchema | undefined => {
  const items = translate(schema.items);
  return items === undefined ? undefined : { type: "array", items };
};

const scalarShape = (schema: JsonSchema): JsonSchema | undefined => {
  const closed = "enum" in schema || "const" in schema;
  if (!closed && !("type" in schema)) return undefined;
  if ("type" in schema && !listOf(schema.type).every((type) => SCALAR_TYPES.has(type))) return undefined;
  const enumValues = schema.enum !== undefined ? listOf(schema.enum) : schema.const !== undefined ? [schema.const] : undefined;
  if (enumValues !== undefined && !enumValues.every(isJsonScalar)) return undefined;
  const picked = pick(schema, [
    "type",
    ...(schema.enum !== undefined ? ["enum"] : []),
    ...(schema.const !== undefined ? ["enum"] : []),
  ]);
  // OpenAI supports enum, not const; literal values become a singleton enum.
  if (schema.const !== undefined && schema.enum === undefined) {
    return { ...picked, enum: [schema.const] };
  }
  return picked;
};

const unionShape = (schema: JsonSchema, branches: readonly unknown[]): JsonSchema | undefined => {
  if ("type" in schema || "properties" in schema || ("anyOf" in schema && "oneOf" in schema)) return undefined;
  const translated = branches.map(translate);
  if (translated.some((branch) => branch === undefined)) return undefined;
  return { anyOf: translated };
};

const shapeOf = (schema: JsonSchema): JsonSchema | undefined =>
  shapeOfSchema(schema, unionShape, objectShape, arrayShape, scalarShape);

const translate = (schema: unknown): JsonSchema | undefined =>
  translateSchemaNode(schema, NOT_EXPRESSIBLE, shapeOf, annotationsOf);

/**
 * The strict-mode schema for `jsonSchema`, or `undefined` when a part cannot be
 * expressed (a record, a tuple, a reference, an untyped value). The returned
 * schema accepts every value the original accepts, with optional fields made
 * nullable and promoted into `required`.
 */
export const openaiStrictSchema = (jsonSchema: JsonSchema): JsonSchema | undefined => translate(jsonSchema);

/**
 * Remove keys whose value is `null` when the original written schema did not
 * require them. Only nulls at optional property positions are removed; every
 * other value and key passes through unchanged.
 */
export const omitOptionalNulls = (writtenSchema: unknown, value: unknown): unknown => {
  if (!isSchema(writtenSchema)) return value;
  if (Array.isArray(value)) {
    return isSchema(writtenSchema.items)
      ? value.map((entry) => omitOptionalNulls(writtenSchema.items, entry))
      : value;
  }
  if (value === null || typeof value !== "object") return value;
  const properties = isSchema(writtenSchema.properties) ? writtenSchema.properties : undefined;
  if (properties === undefined) return value;
  const required = new Set(
    (Array.isArray(writtenSchema.required) ? writtenSchema.required : [])
      .filter((key): key is string => typeof key === "string"),
  );
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const propertySchema = properties[key];
    if (propertySchema === undefined) {
      out[key] = entry;
      continue;
    }
    if (!required.has(key) && entry === null) continue;
    out[key] = omitOptionalNulls(propertySchema, entry);
  }
  return out;
};

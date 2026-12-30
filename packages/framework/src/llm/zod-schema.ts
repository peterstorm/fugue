import { z } from "zod";
import { logFrameworkWithoutThrowing } from "../logger.js";

/**
 * Convert a Zod schema to a JSON Schema object for LLM API calls, without the
 * `$schema` meta-key. `ZodType<any>` because Zod v4's `toJSONSchema` requires
 * it; sound, since the schema is only read.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const zodToJsonSchema = (schema: z.ZodType<any>): Record<string, unknown> => {
  // `unrepresentable: "any"`: zod's default throws on `z.date()` (and z.map,
  // z.set, z.void) at any depth, which would make a renderable object schema
  // unverifiable and hard-fail structured output. Such types render as `{}`
  // (peterstorm/fugue#36).
  const { $schema: _, ...json } = z.toJSONSchema(schema, { unrepresentable: "any" }) as Record<string, unknown>;
  return json;
};

/**
 * The JSON Schema of what a model has to write for `schema`: its input. The
 * output of a schema that converts is another type, and Zod would refuse it: a
 * string-to-number transform takes only the string. For a schema that converts
 * nothing this equals `zodToJsonSchema`: Zod's own input rendering leaves
 * objects open and makes a field with a default optional, but the model is
 * asked for exactly the declared fields.
 */
export const zodToWrittenSchema = (schema: z.ZodType): Record<string, unknown> => {
  const { $schema: _, ...json } = z.toJSONSchema(schema, {
    unrepresentable: "any",
    io: "input",
    override: ({ zodSchema, jsonSchema }) => {
      const { def } = zodSchema._zod;
      if (def.type !== "object") return;
      const asked = Object.entries(def.shape)
        .filter(([, { _zod }]) => _zod.optin === undefined || _zod.optout === undefined)
        .map(([key]) => key);
      if (asked.length > 0) jsonSchema.required = asked;
      // Set again, because key order is part of the prompt that a cache matches.
      const { additionalProperties = false } = jsonSchema;
      delete jsonSchema.additionalProperties;
      jsonSchema.additionalProperties = additionalProperties;
    },
  }) as Record<string, unknown>;
  return json;
};

/**
 * Render a value to its JSON Schema iff it is an introspectable Zod object
 * schema, else `null` (a non-object schema, a non-schema, or a render
 * failure). Callers treat `null` as "can't verify, skip", never risking a
 * false positive. Shared by `objectSchemaKeys` and `objectSchemaRequiredKeys`
 * so they cannot disagree.
 */
const renderObjectSchema = (schema: unknown): Record<string, unknown> | null => {
  if (
    schema === null ||
    typeof schema !== "object" ||
    typeof (schema as { parse?: unknown }).parse !== "function"
  ) {
    return null;
  }
  let json: Record<string, unknown>;
  try {
    json = zodToJsonSchema(schema as z.ZodType<unknown>);
  } catch (e) {
    // A render failure on a real object schema would silently defer a fan-in
    // key mismatch to the runtime parse; log it so a regression is visible.
    logFrameworkWithoutThrowing(
      "debug",
      "renderObjectSchema: schema introspection threw, treating as unverifiable",
      { error: e instanceof Error ? e.message : String(e) },
    );
    return null;
  }
  if (json.type !== "object") return null;
  return json;
};

/**
 * Top-level property names (required and optional) of a Zod object schema, or
 * `null` when it isn't an introspectable object.
 */
export const objectSchemaKeys = (schema: unknown): readonly string[] | null => {
  const json = renderObjectSchema(schema);
  if (json === null) return null;
  const props = json.properties;
  if (props === null || typeof props !== "object") return null;
  return Object.keys(props as Record<string, unknown>);
};

/**
 * The required top-level property names of a Zod object schema: `[]` when none,
 * `null` when unverifiable. Used to enforce that a `"$input"` fan-in key is
 * required (the DAG request is always delivered).
 */
export const objectSchemaRequiredKeys = (schema: unknown): readonly string[] | null => {
  const json = renderObjectSchema(schema);
  if (json === null) return null;
  const required = json.required;
  if (required === undefined) return []; // object schema, no required keys
  if (!Array.isArray(required)) return null;
  return required.filter((k): k is string => typeof k === "string");
};

const mapSchemaRecord = (record: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(record as Record<string, Record<string, unknown>>)
      .map(([k, v]) => [k, v && typeof v === "object" ? withAdditionalPropertiesFalse(v) : v]),
  );

/**
 * Add `additionalProperties: false` to every object schema, recursing through
 * `properties`, `items`, `anyOf`/`oneOf`/`allOf` (how Zod v4 renders unions and
 * optionals) and `$defs`/`definitions`. Required by Azure OpenAI strict
 * structured output. Returns a new object.
 */
export function withAdditionalPropertiesFalse(schema: Record<string, unknown>): Record<string, unknown> {
  const result = { ...schema };
  if (result.type === "object" && result.properties) {
    result.additionalProperties = false;
    result.properties = mapSchemaRecord(result.properties as Record<string, unknown>);
  }
  if (result.items && typeof result.items === "object") {
    result.items = withAdditionalPropertiesFalse(result.items as Record<string, unknown>);
  }
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    if (Array.isArray(result[key])) {
      result[key] = (result[key] as Record<string, unknown>[]).map(withAdditionalPropertiesFalse);
    }
  }
  for (const key of ["$defs", "definitions"] as const) {
    if (result[key] && typeof result[key] === "object" && !Array.isArray(result[key])) {
      result[key] = mapSchemaRecord(result[key] as Record<string, unknown>);
    }
  }
  return result;
}

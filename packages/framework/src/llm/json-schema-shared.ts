// Small pure helpers shared by the provider JSON-Schema translators. Keeping
// them in one place prevents the two clients' acceptance rules from drifting.

export type JsonSchema = Readonly<Record<string, unknown>>;

export const isJsonSchemaObject = (value: unknown): value is JsonSchema =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isJsonScalar = (value: unknown): boolean =>
  value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";

export const schemaListOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [value]);

export const pickSchemaKeys = (schema: JsonSchema, keys: readonly string[]): JsonSchema =>
  Object.fromEntries(keys.filter((key) => key in schema).map((key) => [key, schema[key]]));

export const shapeOfSchema = (
  schema: JsonSchema,
  unionShape: (schema: JsonSchema, branches: readonly unknown[]) => JsonSchema | undefined,
  objectShape: (schema: JsonSchema) => JsonSchema | undefined,
  arrayShape: (schema: JsonSchema) => JsonSchema | undefined,
  scalarShape: (schema: JsonSchema) => JsonSchema | undefined,
): JsonSchema | undefined => {
  const branches = schema.anyOf ?? schema.oneOf;
  if (branches !== undefined) return unionShape(schema, schemaListOf(branches));
  if (schema.type === "object") return objectShape(schema);
  return schema.type === "array" ? arrayShape(schema) : scalarShape(schema);
};

/** Translate one schema node with a provider's expressibility and shape rules. */
export function translateSchemaNode(
  schema: unknown,
  notExpressible: readonly string[],
  shapeOf: (schema: JsonSchema) => JsonSchema | undefined,
  annotationsOf: (schema: JsonSchema) => JsonSchema,
): JsonSchema | undefined {
  if (!isJsonSchemaObject(schema) || notExpressible.some((key) => key in schema)) return undefined;
  const shape = shapeOf(schema);
  return shape === undefined ? undefined : { ...shape, ...annotationsOf(schema) };
}

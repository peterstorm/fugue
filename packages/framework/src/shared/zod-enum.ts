/** The literal string values of a Zod enum schema, or `undefined` for any other schema. */
export const enumValuesOf = (schema: unknown): readonly string[] | undefined => {
  if (typeof schema !== "object" || schema === null) return undefined;
  const options = (schema as { readonly options?: unknown }).options;
  if (!Array.isArray(options) || options.length === 0) return undefined;
  return options.every((value): value is string => typeof value === "string")
    ? Object.freeze([...options])
    : undefined;
};

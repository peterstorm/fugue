/** The one reading of "a JSON object" for HITL wire data: not `null`, not an array, not a scalar. */
export const isJsonObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

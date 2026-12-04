/**
 * The one reading of "a JSON object" for HITL wire data (a bot activity, a
 * stored run record, a deserialized kernel checkpoint): an object that is
 * neither `null` nor an array. Pure. The HITL adapters and the run-store job's
 * checkpoint parser narrow untrusted wire values through this predicate, so
 * they cannot disagree on what an object is.
 */

/** A JSON object off the wire: an array, `null` or a scalar is not one. */
export const isJsonObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

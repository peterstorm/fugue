/**
 * The one reading of "a JSON object" for the HITL adapters' wire data (a bot
 * activity, a stored run record): an object that is neither `null` nor an
 * array. Pure. Every HITL adapter narrows untrusted wire values through this
 * predicate, so the adapters cannot disagree on what an object is.
 */

/** A JSON object off the wire: an array, `null` or a scalar is not one. */
export const isJsonObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

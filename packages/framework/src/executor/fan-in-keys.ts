// Fan-in key comparison: a node fed by ≥2 sources receives an object keyed by
// their ids, so its object-schema keys must equal that set. Shared by
// `defineSources` and `fugue lint` B1 so the two never disagree.

import { objectSchemaKeys } from "../llm/zod-schema.js";

type FanInKeyCheck =
  /** Keys match the incoming source ids exactly. */
  | { readonly kind: "ok" }
  /** Schema isn't an introspectable object schema — can't verify, skip. */
  | { readonly kind: "unverifiable" }
  /** Keys disagree with the incoming source ids. */
  | {
      readonly kind: "mismatch";
      /** Incoming source ids with no matching schema key. */
      readonly missing: readonly string[];
      /** Schema keys with no matching incoming source. */
      readonly extra: readonly string[];
      /** The schema's actual top-level keys (for diagnostics). */
      readonly schemaKeys: readonly string[];
    };

/** Compare a fan-in node's object-schema keys against its incoming source ids. */
export const fanInKeyCheck = (
  schema: unknown,
  sourceIds: readonly string[],
): FanInKeyCheck => {
  const keys = objectSchemaKeys(schema);
  if (keys === null) return { kind: "unverifiable" };
  const keySet = new Set(keys);
  const sourceSet = new Set(sourceIds);
  const missing = sourceIds.filter((s) => !keySet.has(s));
  const extra = keys.filter((k) => !sourceSet.has(k));
  if (missing.length === 0 && extra.length === 0) return { kind: "ok" };
  return { kind: "mismatch", missing, extra, schemaKeys: keys };
};

/** Human-readable fan-in key mismatch, shared by the definition-time and lint errors. */
export const describeFanInKeyMismatch = (
  nodeId: string,
  sourceIds: readonly string[],
  mismatch: Extract<FanInKeyCheck, { kind: "mismatch" }>,
): string => {
  const parts: string[] = [];
  if (mismatch.missing.length > 0) {
    parts.push(`missing key(s) for incoming source(s): ${mismatch.missing.join(", ")}`);
  }
  if (mismatch.extra.length > 0) {
    parts.push(`extra key(s) with no incoming source: ${mismatch.extra.join(", ")}`);
  }
  return (
    `Fan-in node '${nodeId}' receives an object keyed by its incoming ` +
    `node ids {${[...sourceIds].sort().join(", ")}}, but its inputSchema keys are ` +
    `{${[...mismatch.schemaKeys].sort().join(", ")}} — ${parts.join("; ")}.`
  );
};

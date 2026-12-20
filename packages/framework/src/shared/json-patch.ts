import { fwLogger } from "../logger.js";

export type { JsonPatchOp, JsonPatch } from "../types/json-patch.js";
import type { JsonPatchOp, JsonPatch } from "../types/json-patch.js";

/**
 * Lightweight RFC 6902 diff: primitives and arrays get one root `replace`;
 * objects get per-key `add`/`remove`/`replace`. Comparison is deep (JSON
 * serialization) but granularity is one level — enough for human-edit forensics,
 * which cares which fields changed.
 */
export const computeJsonPatch = (
  original: unknown,
  replacement: unknown,
): JsonPatch => {
  if (original === replacement) return [];

  if (
    original === null ||
    replacement === null ||
    typeof original !== "object" ||
    typeof replacement !== "object" ||
    Array.isArray(original) ||
    Array.isArray(replacement)
  ) {
    return [{ op: "replace", path: "/", value: replacement }];
  }

  const ops: JsonPatchOp[] = [];
  const origRecord = original as Record<string, unknown>;
  const replRecord = replacement as Record<string, unknown>;
  const allKeys = new Set([...Object.keys(origRecord), ...Object.keys(replRecord)]);

  for (const key of allKeys) {
    const escapedKey = key.replace(/~/g, "~0").replace(/\//g, "~1");
    const path = `/${escapedKey}`;
    const inOrig = key in origRecord;
    const inRepl = key in replRecord;

    if (inOrig && !inRepl) {
      ops.push({ op: "remove", path });
    } else if (!inOrig && inRepl) {
      ops.push({ op: "add", path, value: replRecord[key] });
    } else if (inOrig && inRepl) {
      const origVal = origRecord[key];
      const replVal = replRecord[key];
      if (origVal !== replVal) {
        try {
          if (JSON.stringify(origVal) !== JSON.stringify(replVal)) {
            ops.push({ op: "replace", path, value: replVal });
          }
        } catch (e) {
          fwLogger().warn(
            `[computeJsonPatch] JSON.stringify comparison failed for key '${key}': ${e instanceof Error ? e.message : e}; treating as changed`,
          );
          ops.push({ op: "replace", path, value: replVal });
        }
      }
    }
  }

  return ops;
};

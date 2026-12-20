// Stable JSON hashing — deterministic regardless of key order

import { createHash } from "node:crypto";

/** Canonical JSON: sorted object keys, ordered arrays, `-0` as `0`. */
const canonicalize = (value: unknown): string => {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number") return Object.is(value, -0) ? "0" : String(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  if (typeof value === "object") {
    const sorted = Object.keys(value as Record<string, unknown>)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalize((value as Record<string, unknown>)[k])}`);
    return `{${sorted.join(",")}}`;
  }
  return String(value);
};

/** A stable sha256 hash (16 hex chars), equal across key order. */
export const stableHash = (value: unknown): string =>
  createHash("sha256").update(canonicalize(value)).digest("hex").slice(0, 16);

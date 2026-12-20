// `MapIndex` — a child instance's position within a `map` node's fan. A leaf
// module, which keeps `map-width.ts`'s imports out of a cycle.

import { safeDiagnosticRender } from "./safe-error.js";

declare const __mapIndexBrand: unique symbol;

/**
 * A child's position within a fan: a non-negative safe integer. Part of a
 * durable checkpoint address, where `NaN` or `1.5` would mint a key no resume
 * matches.
 */
export type MapIndex = number & { readonly [__mapIndexBrand]: void };

/** Option-returning gateway to {@link MapIndex}. */
export const asMapIndex = (raw: number): MapIndex | undefined =>
  // `typeof` first: `>=` coerces a forged `"3"` or a hostile `valueOf`.
  typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? (raw as MapIndex) : undefined;

/** Throwing gateway to {@link MapIndex}; indices come from the fan's own loop, so a rejection is a framework bug. */

export const mapIndex = (raw: number): MapIndex => {
  const parsed = asMapIndex(raw);
  if (parsed === undefined) {
    throw new Error(
      `mapIndex: expected a non-negative safe integer, got ${safeDiagnosticRender(raw)}`,
    );
  }
  return parsed;
};

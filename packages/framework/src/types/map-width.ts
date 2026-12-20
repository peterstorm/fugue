// Runtime-width fan-out: the width value types and the parser that turns an
// untrusted upstream output into the items a fan is driven from. Pure.
//
//   - not an array        → `map-width-invalid`, fail closed           (FR-F1-005)
//   - length > maxWidth   → `map-width-exceeded`, never truncated      (FR-F1-003)
//   - length === 0        → success with an empty fan, not an error    (FR-F1-004)
//
// Zero is legal: "nothing matched" is the common outcome of a scoping node.
// Truncation is unrepresentable: a truncated fan is a plausible, wrong,
// cheaper answer nothing downstream can tell from a correct one.

import type { FrameworkError } from "./errors.js";
import type { NodeId } from "./ids.js";
import type { Result } from "./result.js";
import { err, ok } from "./result.js";
import { frameworkError } from "./error-factories.js";
import { safeDiagnosticRender } from "./safe-error.js";

export type { MapIndex } from "./map-index.js";
export { asMapIndex, mapIndex } from "./map-index.js";

// `widthFrom` names one key on the upstream output: a JS identifier, not a path.
const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

declare const __widthFromBrand: unique symbol;
declare const __maxWidthBrand: unique symbol;

/** The upstream output field a map node reads its items from. */
export type WidthFrom = string & { readonly [__widthFromBrand]: void };

/**
 * An author-declared maximum fan width: a positive safe integer, which makes
 * the node's worst-case spend statically knowable. (A resolved width of 0 is
 * legal; a max of 0 is an authoring mistake.)
 */
export type MaxWidth = number & { readonly [__maxWidthBrand]: void };

/** Option-returning gateway to {@link WidthFrom}. `undefined` ⇒ not an identifier. */
export const asWidthFrom = (raw: string): WidthFrom | undefined => {
  // Reading `__proto__` reaches the prototype, not a data field.
  if (raw === "__proto__") return undefined;
  return IDENT.test(raw) ? (raw as WidthFrom) : undefined;
};

/** Throwing gateway to {@link WidthFrom}, for authoring call sites. */
export const widthFrom = (raw: string): WidthFrom => {
  const parsed = asWidthFrom(raw);
  if (parsed === undefined) {
    throw new Error(
      `widthFrom: '${raw}' is not a valid field reference — it must be a JS identifier (and not '__proto__')`,
    );
  }
  return parsed;
};

/** Option-returning gateway to {@link MaxWidth}. `undefined` ⇒ not a positive safe integer. */
export const asMaxWidth = (raw: number): MaxWidth | undefined =>
  // `typeof` first: reject before any comparison coerces a forged value.
  typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0 ? (raw as MaxWidth) : undefined;

/** Throwing gateway to {@link MaxWidth}: rejected at module load (FR-F1-002). */
export const maxWidth = (raw: number): MaxWidth => {
  const parsed = asMaxWidth(raw);
  if (parsed === undefined) {
    throw new Error(
      `maxWidth: expected a positive safe integer, got ${safeDiagnosticRender(raw)}`,
    );
  }
  return parsed;
};

/** An array proven within its map node's declared bound; `width` is `items.length`. */
export interface MappedItems {
  readonly items: readonly unknown[];
  readonly width: number;
}

/** A read of untrusted upstream data threw: the typed refusal every read site shares. */
const readThrew = (
  nodeId: NodeId,
  from: WidthFrom,
  what: string,
  error: unknown,
): Result<never, FrameworkError> =>
  err(
    frameworkError.mapWidthInvalid(
      nodeId,
      from,
      `reading ${what} threw: ${safeDiagnosticRender(error)}`,
    ),
  );

/**
 * Read a map node's items off the upstream output and prove them within bound.
 *
 * `upstream` is untrusted. Every access survives a hostile value (throwing
 * getter, Proxy, non-object) with a typed refusal rather than a raw throw.
 */
export const resolveMappedItems = (
  nodeId: NodeId,
  upstream: unknown,
  from: WidthFrom,
  max: MaxWidth,
): Result<MappedItems, FrameworkError> => {
  if (typeof upstream !== "object" || upstream === null) {
    return err(frameworkError.mapWidthInvalid(nodeId, from, safeDiagnosticRender(upstream)));
  }

  let field: unknown;
  try {
    field = (upstream as Record<string, unknown>)[from];
  } catch (error) {
    return readThrew(nodeId, from, "the field", error);
  }

  // IsArray itself throws on a revoked proxy, before any length/index read.
  let array: readonly unknown[];
  try {
    if (!Array.isArray(field)) {
      return err(frameworkError.mapWidthInvalid(nodeId, from, safeDiagnosticRender(field)));
    }
    array = field;
  } catch (error) {
    return readThrew(nodeId, from, "the array shape", error);
  }

  // `length` is read once: `Array.isArray` unwraps a Proxy without invoking
  // its traps, so each read may throw or return something different. Typed
  // `unknown` so it must pass the guard below before any comparison.
  let width: unknown;
  try {
    width = array.length;
  } catch (error) {
    return readThrew(nodeId, from, "the width", error);
  }

  // A primitive: an object with a stateful `valueOf` would pass `width > max`
  // once and then lengthen the loop below on every re-coercion.
  if (typeof width !== "number" || !Number.isSafeInteger(width) || width < 0) {
    return err(frameworkError.mapWidthInvalid(nodeId, from, safeDiagnosticRender(width)));
  }
  if (width > max) {
    return err(frameworkError.mapWidthExceeded(nodeId, width, max));
  }

  // Copied by bounded index, not spread: the iterator re-reads `length`, so a
  // growing array would bypass `maxWidth`. A copy, not an alias, so later
  // mutation cannot change the fan.
  const
 items: unknown[] = [];
  try {
    for (let i = 0; i < width; i++) items.push(array[i]);
  } catch (error) {
    return readThrew(nodeId, from, "an element", error);
  }

  return ok({ items, width });
};

/**
 * The domain's shared type shapes: nominal types, non-empty collections, and
 * the identity subsystem's instant and span. Types only, and no imports, so a
 * module needing one depends on nothing else. EpochMs and DurationMs are built
 * only by duration.ts.
 */

// ── Brands and collection shapes ─────────────────────────────────────────────

declare const brand: unique symbol;

/** A nominal type: `T` minted only by the builder its declaration names. */
export type Brand<T, B extends string> = T & { readonly [brand]: B };

export type NonEmptyArray<T> = readonly [T, ...T[]];

/** `undefined` when there is no element. */
export const nonEmpty = <T>(xs: readonly T[]): NonEmptyArray<T> | undefined => {
  const [first, ...rest] = xs;
  return first === undefined ? undefined : [first, ...rest];
};

/** size ≥ 1; branded only by the builder of the type that holds it. */
export type NonEmptyReadonlySet<T> = Brand<ReadonlySet<T>, "NonEmptySet">;
/** size ≥ 1; branded only inside RunAccess's builders (accessOf, parseRunAccess). */
export type NonEmptyReadonlyMap<K, V> = Brand<ReadonlyMap<K, V>, "NonEmpty">;

// ── Time ─────────────────────────────────────────────────────────────────────

/** An instant, ms since the epoch. Every identity-subsystem clock is `() => EpochMs`. */
export type EpochMs = Brand<number, "EpochMs">;
/** A non-negative span of ms. No arithmetic mixes it with a bare number. */
export type DurationMs = Brand<number, "DurationMs">;

/** A branded value minus its brand, arm by arm (a plain Omit over a union would merge the arms). */
export type Unbranded<T> = T extends unknown ? Omit<T, keyof Brand<object, string>> : never;

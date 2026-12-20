declare const __nonEmptyStringBrand: unique symbol;

/** A string proven non-blank (≥1 non-whitespace character). */
export type NonEmptyString = string & { readonly [__nonEmptyStringBrand]: void };

/** The original (untrimmed) string when it is non-blank, else `undefined`. */
export const asNonEmptyString = (s: string): NonEmptyString | undefined =>
  s.trim() !== "" ? (s as NonEmptyString) : undefined;

/** Throwing form of `asNonEmptyString`, for callers asserting a precondition. */

export const nonEmptyString = (s: string): NonEmptyString => {
  const parsed = asNonEmptyString(s);
  if (parsed === undefined) {
    throw new Error("nonEmptyString: value must contain at least one non-whitespace character");
  }
  return parsed;
};

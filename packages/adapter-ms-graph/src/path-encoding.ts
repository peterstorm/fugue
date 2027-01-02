/**
 * Graph path encoding, in a leaf module so `index.ts` and `path-resolving.ts`
 * (which re-export across each other) share one definition: a divergence would
 * surface as mismatched 404s between adapters that must address items identically.
 */

/**
 * Percent-encode each path segment while preserving `/` separators. Whole-string
 * encoding would escape the separators and Graph would read one literal segment
 * containing `%2F`. Empty segments are dropped.
 */
export const encodePathSegments = (p: string): string =>
  p
    .split("/")
    .filter((seg) => seg.length > 0)
    .map(encodeURIComponent)
    .join("/");

/** Encode one Graph identifier as a single path segment. */
export const encodePathSegment = (segment: string): string => encodeURIComponent(segment);

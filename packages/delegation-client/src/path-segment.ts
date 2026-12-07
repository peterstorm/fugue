/**
 * One path segment of a host URL: a DAG or run id the client puts in a path,
 * and the run id of a re-authorization endpoint the host publishes. A segment
 * holds only RFC 3986 path characters (unreserved, sub-delimiters, `:`, `@`)
 * and percent escapes, so a URL parser keeps it exactly as written: no `/`,
 * no `\` (which WHATWG URL reads as `/`), no `?` or `#`, and never `.` or
 * `..`, plain or percent-encoded, which resolve the path elsewhere. Pure.
 */

export type PathSegment = string & { readonly __brand: "PathSegment" };

const SEGMENT = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@]|%[0-9A-Fa-f]{2})+$/;

const isDotSegment = (segment: string): boolean => {
  const dots = segment.replace(/%2e/gi, ".");
  return dots === "." || dots === "..";
};

/** `segment`, already encoded as the host wrote it, when a URL keeps it as one segment; otherwise undefined. */
export const parseSegment = (segment: string): PathSegment | undefined =>
  SEGMENT.test(segment) && !isDotSegment(segment) ? (segment as PathSegment) : undefined;

/** `id` encoded as one path segment; undefined when none can carry it (empty, `.`, `..`, or a lone surrogate encoding cannot represent). */
export const segmentOf = (id: string): PathSegment | undefined => {
  try {
    return parseSegment(encodeURIComponent(id));
  } catch (e) {
    if (e instanceof URIError) return undefined; // a lone surrogate
    throw e;
  }
};

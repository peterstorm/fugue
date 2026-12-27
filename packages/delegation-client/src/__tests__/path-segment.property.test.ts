/**
 * One path segment (src/path-segment.ts):
 *
 *   - any id: encoded, it is one segment a URL keeps exactly as written, and
 *     decodes back to the id; only an empty id, `.`, `..` or a lone surrogate
 *     has none
 *   - any string the host might publish: accepted only when a URL keeps it
 *     as one segment, as written
 *   - the escapes are refused: dot segments plain or percent-encoded, a
 *     backslash (WHATWG URL reads it as `/`), `/`, `?`, `#`, and the empty id
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { parseSegment, segmentOf } from "../path-segment.js";

const BASE = "https://host.example";
/** Whether a URL keeps `segment` as written, as the one segment between /runs/ and /x. */
const keptAsWritten = (segment: string): boolean => new URL(`/runs/${segment}/x`, BASE).pathname === `/runs/${segment}/x`;

describe("segmentOf", () => {
  test("any id is one segment kept as written, decoding back to the id; only empty, dots or a lone surrogate have none", async () => {
    await fc.assert(
      fc.property(fc.oneof(fc.string(), fc.string({ unit: "binary" }), fc.constantFrom("", ".", "..", "a/b", "..\\admin", "%2e%2e", "\uD800")), (id) => {
        const segment = segmentOf(id);
        if (segment === undefined) {
          expect(id === "" || id === "." || id === ".." || /[\uD800-\uDFFF]/.test(id)).toBe(true);
          return;
        }
        expect(keptAsWritten(segment)).toBe(true);
        expect(decodeURIComponent(segment)).toBe(id);
      }),
    );
  });
});

describe("parseSegment", () => {
  test("anything accepted is kept by a URL as one segment, as written", async () => {
    await fc.assert(
      fc.property(fc.oneof(fc.string(), fc.string({ unit: "binary" }), fc.stringMatching(/^[.%2eE\\/a]{1,6}$/)), (published) => {
        if (parseSegment(published) !== undefined) expect(keptAsWritten(published)).toBe(true);
      }),
    );
  });

  test("dot segments, a backslash, a slash, ? and # are refused; plain and percent-escaped ids pass", () => {
    for (const escape of ["", ".", "..", "%2e", "%2E%2e", ".%2e", "%2e.", "..\\admin", "a\\b", "a/b", "a?b", "a#b", "a b"]) expect(parseSegment(escape)).toBeUndefined();
    for (const id of ["run-7", "a%2Fb", "a%5Cb", "...", "%2e%2e%2e", "r~1_x.y"]) expect<unknown>(parseSegment(id)).toBe(id);
  });
});

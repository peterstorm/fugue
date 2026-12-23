/** How an output under review is written for a reviewer, on a card and by the review route alike. */

import { toJson } from "@fuguejs/framework";

/**
 * The checkpoint's own encoding: plain JSON as it is, and a `Map`, `Set` or
 * `Date` tagged, where `JSON.stringify` would empty the first two and flatten
 * the last to a string. Throws where `toJson` does.
 */
export const encodeReviewedOutput = (output: unknown): unknown => {
  const encoded: unknown = JSON.parse(toJson(output));
  return encoded;
};

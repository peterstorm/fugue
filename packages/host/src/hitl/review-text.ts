/**
 * The reviewer's text for a gate (ADR-0148): the `show` function a DAG declared,
 * called once when the review parks. A throw or a non-string is not a failed
 * run: the JSON output is the fallback, exactly as if no `show` were declared.
 */

/** A DAG's pure output-to-reviewer-text function, as the host sees it. */
export type ShowReviewText = (output: unknown) => string;

/** Run `show` once; `undefined` means the caller keeps showing the JSON output. */
export const shownReviewTextOf = (show: ShowReviewText | undefined, output: unknown): string | undefined => {
  if (typeof show !== "function") return undefined;
  try {
    const text = show(output);
    return typeof text === "string" ? text : undefined;
  } catch { // unread-failure: a throwing show falls back to the output's JSON
    return undefined;
  }
};

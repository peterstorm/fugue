declare const reviewWindowMsBrand: unique symbol;

/** How long a review can be decided: whole milliseconds, at least a second. */
export type ReviewWindowMs = number & { readonly [reviewWindowMsBrand]: void };

const SHORTEST_MS = 1_000;

export const asReviewWindowMs = (ms: number): ReviewWindowMs | undefined =>
  Number.isSafeInteger(ms) && ms >= SHORTEST_MS ? (ms as ReviewWindowMs) : undefined;

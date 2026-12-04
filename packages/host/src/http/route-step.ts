/**
 * A route step's outcome: its value, or the response that already answers the
 * request. The HTTP layer's one short-circuit shape: a handler runs its steps
 * in order and returns the first step's `response` that is not ok.
 */
export type RouteStep<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly response: Response };

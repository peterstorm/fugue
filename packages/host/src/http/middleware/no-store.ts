/**
 * `Cache-Control: no-store` on every host response (#59).
 *
 * Run results, run status polls, manifests, DAG listings and error bodies can
 * carry user data or DAG output. An `Authorization`-bearing request does not
 * stop a non-compliant shared cache, a proxy or a browser's history cache from
 * keeping the answer, and no host response is meant to be reused, so every one
 * says so. No handler sets its own `Cache-Control`; one that ever needs to
 * would have to be exempted here.
 *
 * Two surfaces answer HTTP, and both use this module:
 *   - the Hono app (`createRouter`: the single-tenant host and each
 *     multi-tenant worker) registers `noStoreMiddleware` first. It sets the
 *     header after `next()`: Hono assigns the `app.onError` answer for a thrown
 *     `Error`, and the `notFound` answer, to `c.res` before control returns to
 *     the outermost middleware, so both pass through it;
 *   - the supervisor's raw `Bun.serve` listener wraps every answer, proxied
 *     worker responses included, with `withNoStore`.
 */

import type { Context, Next } from "hono";

const CACHE_CONTROL = "Cache-Control";
const NO_STORE = "no-store";

/** Hono middleware: register it first, so it wraps every route, the error handler's answer and the 404. */
export const noStoreMiddleware = async (c: Context, next: Next): Promise<void> => {
  await next();
  c.header(CACHE_CONTROL, NO_STORE);
};

/**
 * The same response, marked `no-store`. A copy, never an in-place edit: the
 * Fetch standard guards a fetched (proxied) response's headers as immutable,
 * which undici enforces and Bun does not yet, and the caller's response object
 * stays as it was.
 */
export const withNoStore = (response: Response): Response => {
  const marked = new Response(response.body, response);
  marked.headers.set(CACHE_CONTROL, NO_STORE);
  return marked;
};

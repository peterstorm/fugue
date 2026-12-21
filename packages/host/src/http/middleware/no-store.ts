/**
 * `Cache-Control: no-store` on every host response (#59).
 *
 * Responses can carry user data or DAG output, and a non-compliant shared
 * cache, proxy or browser history may keep them despite `Authorization`. No
 * handler sets its own `Cache-Control`.
 *
 * The Hono app registers `noStoreMiddleware` first; the supervisor's raw
 * `Bun.serve` listener wraps every answer (proxied ones included) with
 * `withNoStore`.
 */

import type { Context, Next } from "hono";

const CACHE_CONTROL = "Cache-Control";
const NO_STORE = "no-store";

/**
 * Register it first. It sets the header after `next()`: Hono assigns the
 * `onError` and `notFound` answers to `c.res` before control returns here.
 */
export const noStoreMiddleware = async (c: Context, next: Next): Promise<void> => {
  await next();
  c.header(CACHE_CONTROL, NO_STORE);
};

/**
 * A copy, never an in-place edit: the Fetch standard makes a fetched
 * (proxied) response's headers immutable (undici enforces it, Bun not yet).
 */
export const withNoStore = (response: Response): Response => {
  const marked = new Response(response.body, response);
  marked.headers.set(CACHE_CONTROL, NO_STORE);
  return marked;
};

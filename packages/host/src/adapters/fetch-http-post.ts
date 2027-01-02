/**
 * The one live `fetch`-backed transport behind every OAuth form-POST egress: the
 * Keycloak realm token endpoint and the Entra v2.0 token endpoint (AD-2). Only this
 * module touches the network.
 *
 * Contract (NFR-020):
 *   - A settled response (any status) resolves to `{ status, json }`; a non-JSON body
 *     yields `json = {}` so the caller still reads it by status.
 *   - A transport failure or deadline abort rejects, unclassified: the per-egress
 *     caller knows its hop and owns the network/timeout mapping.
 *
 * @satisfies FR-002, AD-2, NFR-020
 */

import type { TokenEndpointTransport } from "../domain/run-authority-contract.js";
import { parseJsonObject } from "./parse-json-object.js";

/** An alias, not a second declaration, so the two can never drift. */
export type HttpPost = TokenEndpointTransport;

export type HttpPostResponse = Awaited<ReturnType<HttpPost["post"]>>;

/** Injected for network-free tests. */
export type FetchLike = (
  input: string,
  init: {
    readonly method: "POST";
    readonly headers: Record<string, string>;
    readonly body: string;
    // Optional so a recording fake can ignore it; the live impl always passes one.
    readonly signal?: AbortSignal;
    readonly redirect?: RequestRedirect;
  },
) => Promise<{
  readonly status: number;
  readonly text: () => Promise<string>;
}>;

/** Bounds a black-holed endpoint so it cannot stall every single-flight waiter behind it. */
const DEFAULT_HTTP_POST_TIMEOUT_MS = 30_000;

export const createFetchHttpPost = (
  fetchImpl: FetchLike = globalThis.fetch as FetchLike,
  timeoutMs: number = DEFAULT_HTTP_POST_TIMEOUT_MS,
): TokenEndpointTransport => ({
  post: async (url: string, body: string): Promise<HttpPostResponse> => {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    const text = await res.text();
    return { status: res.status, json: parseJsonObject(text) };
  },
});

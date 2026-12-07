/**
 * The production identity transports: what the host composes when
 * `HostDeps.identityTransports` is unset. The token endpoints ride the
 * form-POST fetch transport (fetch-http-post.ts), Graph the Graph fetch
 * transport (fetch-graph-http.ts), and Entra's signing keys the JWKS transport
 * below. Each resolves on a settled HTTP response and rejects on a transport
 * fault, which the adapters above them map to `unreachable`.
 */

import type { IdentityTransports, JwksTransport } from "../domain/run-authority-contract.js";
import { logWithoutThrowing } from "../hitl/diagnostic-logging.js";
import type { LogPort } from "../ports.js";
import { createFetchGraphHttp } from "./fetch-graph-http.js";
import { createFetchHttpPost } from "./fetch-http-post.js";

/** A response body as JSON, or `undefined` when it is not JSON. */
const jsonBodyOf = (text: string): { readonly json: unknown } | undefined => {
  try {
    return { json: JSON.parse(text) };
  } catch {
    return undefined;
  }
};

/**
 * Entra's signing-key endpoint over `fetch`. Settles on a response whose body
 * is JSON, at any status (the key-set reader judges a non-200). Rejects on a
 * transport fault, the caller's abort, or a body that is not JSON: an HTML
 * captive-portal or proxy page, even under a 200, means the key endpoint was
 * not reached. Read as an empty key set it would refuse a valid token as a
 * bad signature, blaming the token; as a rejection it is answered as the
 * outage it is, and logged.
 */
const fetchJwksTransport =
  (logger: LogPort): JwksTransport =>
  async (url, init) => {
    const res = await fetch(url, {
      headers: { Accept: "application/json" },
      ...(init?.signal !== undefined ? { signal: init.signal } : {}),
    });
    const body = jsonBodyOf(await res.text());
    if (body === undefined) {
      logWithoutThrowing(logger, "error", "Entra signing-key response is not JSON — answering it as a key-endpoint outage", {
        url,
        status: res.status,
      });
      throw new Error(`Entra signing-key response from ${url} is not JSON (HTTP ${res.status})`);
    }
    return { status: res.status, json: body.json };
  };

/**
 * The production identity transports. The signing-key transport also rejects,
 * logged on `logger`, on a response body that is not JSON; the Graph transport
 * logs each non-2xx answer's upstream code and message on `logger`.
 */
export const fetchIdentityTransports = (logger: LogPort): IdentityTransports => ({
  realmToken: createFetchHttpPost(),
  entraToken: createFetchHttpPost(),
  entraJwks: fetchJwksTransport(logger),
  graph: createFetchGraphHttp(logger),
});

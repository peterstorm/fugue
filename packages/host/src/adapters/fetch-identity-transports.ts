/**
 * The production identity transports, composed when `HostDeps.identityTransports`
 * is unset. Each resolves on a settled HTTP response and rejects on a transport
 * fault, which the adapters above map to `unreachable`.
 */

import type { IdentityTransports, JwksTransport } from "../domain/run-authority-contract.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import type { LogPort } from "../ports.js";
import { createFetchGraphHttp } from "./fetch-graph-http.js";
import { createFetchHttpPost } from "./fetch-http-post.js";

const jsonBodyOf = (text: string): { readonly json: unknown } | undefined => {
  try {
    return { json: JSON.parse(text) };
  } catch { // unread-failure: a non-JSON body is reported to the caller as undefined
    return undefined;
  }
};

/**
 * Settles on a JSON body at any status (the key-set reader judges a non-200).
 * A non-JSON body, e.g. a captive-portal page under a 200, rejects and is logged:
 * read as an empty key set it would blame a valid token for a bad signature.
 */
const fetchJwksTransport =
  (logger: LogPort): JwksTransport =>
  async (url, init) => {
    const res = await fetch(url, {
      headers: { Accept: "application/json" },
      redirect: "error",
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

export const fetchIdentityTransports = (logger: LogPort): IdentityTransports => ({
  realmToken: createFetchHttpPost(),
  entraToken: createFetchHttpPost(),
  entraJwks: fetchJwksTransport(logger),
  graph: createFetchGraphHttp(logger),
});

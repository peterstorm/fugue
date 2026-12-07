/**
 * createFetchGraphHttp — the live `fetch`-backed transport behind the Graph
 * capability handles (`adapters/graph-capability.ts`). Unlike the form-POST
 * transport (AD-2), Graph gets its OWN transport (AD-4 split): it presents a
 * BEARER token, does GET *and* POST, sends/receives JSON bodies, and targets the
 * ABSOLUTE URLs the handle builders compute (`https://graph.microsoft.com/...`).
 * It implements the existing `GraphHttp` port so the operation bodies'
 * bearer-presentation + 4xx→`downstream-denied` mapping stay provable against a
 * recorded fake — ONLY this module touches the network.
 *
 * `fetch` is INJECTED (defaulting to the global) so this module's tests are
 * network-free.
 *
 * CONTRACT WITH THE CALLER (mirrors `createFetchHttpPost`, NFR-020):
 *   - A SETTLED HTTP response RESOLVES to `{ status, json }`; a non-JSON / empty
 *     body resolves with `json = {}` so `runGraph`/`mapGraphError` classify by
 *     STATUS (4xx → denied, 5xx → unreachable) — a parse hiccup never looks like
 *     a transport fault.
 *   - A TRANSPORT-LEVEL fault REJECTS (per the port docs) so `runGraph`'s
 *     try/catch maps it to `infra-unreachable`. The bearer is presented as
 *     `Authorization: Bearer <token>` and a POST body is JSON-encoded with the
 *     matching `Content-Type`.
 *   - A non-2xx answer is logged on an operator line (#59): the request's
 *     method and path, the status, and the upstream error code and message,
 *     each cut to 500 characters (`readGraphError`). The caller's refusal
 *     carries only the status and a bounded code, so this line is where the
 *     upstream's own words go. Never the bearer, the request body, the query
 *     string or the rest of the response body.
 *
 * @satisfies FR-002 — a live transport for downstream Graph calls.
 * @satisfies AD-4 — Graph's own bearer GET/POST transport over absolute URLs,
 *   distinct from the shared form-POST `HttpPost`.
 * @satisfies NFR-020 — settled responses surface as typed `{ status, json }`; a
 *   transport fault propagates for `runGraph`'s typed mapping.
 */

import type { GraphHttp, GraphRequest, GraphResponse } from "./graph-capability.js";
import { isGraphSuccess, readGraphError } from "./graph-capability.js";
import { parseJsonObject } from "./parse-json-object.js";
import { logWithoutThrowing, type DiagnosticLogger } from "../hitl/diagnostic-logging.js";

/** The minimal `fetch` surface the Graph transport uses — injected for network-free tests. */
export type GraphFetchLike = (
  input: string,
  init: {
    readonly method: "GET" | "POST";
    readonly headers: Record<string, string>;
    readonly body?: string;
    // A request-deadline signal. Optional so a recording fake can ignore it; the
    // live impl always passes `AbortSignal.timeout(...)` (see `createFetchGraphHttp`).
    readonly signal?: AbortSignal;
  },
) => Promise<{
  readonly status: number;
  readonly text: () => Promise<string>;
}>;

/**
 * The default request deadline (ms) for a downstream Graph call. Bounds the
 * `await` so a hung Graph endpoint can never wedge the broker indefinitely; the
 * resulting `AbortError` rejection is mapped by `runGraph`'s try/catch to the
 * retriable `infra-unreachable` (NFR-020) — same channel as a DNS/socket fault.
 */
const DEFAULT_GRAPH_HTTP_TIMEOUT_MS = 30_000;

/**
 * The operator line for a non-2xx answer. A logger that throws cannot replace
 * the answer (`logWithoutThrowing`).
 */
const logUpstreamError = (logger: DiagnosticLogger, req: GraphRequest, res: GraphResponse): void =>
  logWithoutThrowing(logger, "warn", "Downstream answered with an error status; the caller reads only the status and a bounded code", {
    method: req.method,
    path: URL.parse(req.url)?.pathname,
    ...readGraphError(res.status, res.json).upstream,
  });

/**
 * Build the live `GraphHttp` transport over an injected `fetch` (default: global
 * `fetch`). The bearer is presented as `Authorization: Bearer <token>`; a POST
 * carries its JSON body with `Content-Type: application/json`; a GET sends no
 * body. RESOLVES on any settled response, REJECTS only on a transport fault (or a
 * `timeoutMs` deadline abort, mapped to `infra-unreachable`). A non-2xx answer
 * is logged on `logger` for the operator.
 */
export const createFetchGraphHttp = (
  logger: DiagnosticLogger,
  fetchImpl: GraphFetchLike = globalThis.fetch as GraphFetchLike,
  timeoutMs: number = DEFAULT_GRAPH_HTTP_TIMEOUT_MS,
): GraphHttp => ({
  request: async (req: GraphRequest): Promise<GraphResponse> => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${req.bearer}`,
      Accept: "application/json",
    };
    // A request-deadline signal bounds every Graph call (success path is unchanged;
    // a hung endpoint aborts and propagates as `infra-unreachable`).
    const signal = AbortSignal.timeout(timeoutMs);
    // Only a POST carries a body; encode it as JSON with the matching content
    // type. A GET sends none (Graph rejects a GET with a body on some paths).
    const init =
      req.method === "POST" && req.body !== undefined
        ? {
            method: req.method,
            headers: { ...headers, "Content-Type": "application/json" },
            body: JSON.stringify(req.body),
            signal,
          }
        : { method: req.method, headers, signal };

    // Transport-level fault (or timeout abort) propagates untouched — `runGraph`
    // owns the `infra-unreachable` mapping (NFR-020).
    const res = await fetchImpl(req.url, init);
    const settled: GraphResponse = { status: res.status, json: parseJsonObject(await res.text()) };
    if (!isGraphSuccess(settled.status)) logUpstreamError(logger, req, settled);
    return settled;
  },
});

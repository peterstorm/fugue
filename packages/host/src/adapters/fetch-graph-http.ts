/**
 * The live `fetch`-backed `GraphHttp` transport behind the Graph capability handles.
 * Graph gets its own transport rather than the form-POST one (AD-4): bearer token,
 * GET and POST, JSON bodies, absolute URLs. Only this module touches the network.
 *
 * Contract (NFR-020):
 *   - A settled response resolves to `{ status, json }`; a non-JSON body yields
 *     `json = {}` so `runGraph` classifies by status, never as a transport fault.
 *   - A transport fault or deadline abort rejects, mapped by `runGraph` to
 *     `infra-unreachable`.
 *   - A non-2xx answer is logged (#59) with method, path, status and the bounded
 *     upstream error code (`readGraphError`): the caller's refusal carries only
 *     status and a bounded code. Never the upstream message/body, bearer, request
 *     body, query string or rest of the response body.
 *
 * @satisfies FR-002, AD-4, NFR-020
 */

import type { GraphHttp, GraphRequest, GraphResponse } from "./graph-capability.js";
import { isGraphSuccess, readGraphError } from "./graph-capability.js";
import { parseJsonObject } from "./parse-json-object.js";
import { logWithoutThrowing, type DiagnosticLogger } from "../diagnostic-logging.js";

/** Injected for network-free tests. */
export type GraphFetchLike = (
  input: string,
  init: {
    readonly method: "GET" | "POST";
    readonly headers: Record<string, string>;
    readonly body?: string;
    // Optional so a recording fake can ignore it; the live impl always passes one.
    readonly signal?: AbortSignal;
    readonly redirect?: RequestRedirect;
  },
) => Promise<{
  readonly status: number;
  readonly text: () => Promise<string>;
}>;

/** Bounds a hung Graph endpoint; the abort becomes `infra-unreachable` like a socket fault. */
const DEFAULT_GRAPH_HTTP_TIMEOUT_MS = 30_000;

const logUpstreamError = (logger: DiagnosticLogger, req: GraphRequest, res: GraphResponse): void => {
  const { code } = readGraphError(res.status, res.json);
  logWithoutThrowing(logger, "warn", "Downstream answered with an error status; the caller reads only the status and a bounded code", {
    method: req.method,
    path: URL.parse(req.url)?.pathname,
    status: res.status,
    ...(code === undefined ? {} : { code }),
  });
};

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
    const signal = AbortSignal.timeout(timeoutMs);
    // Graph rejects a GET with a body on some paths.
    const init =
      req.method === "POST" && req.body !== undefined
        ? {
            method: req.method,
            headers: { ...headers, "Content-Type": "application/json" },
            body: JSON.stringify(req.body),
            signal,
            redirect: "error" as const,
          }
        : { method: req.method, headers, signal, redirect: "error" as const };

    const res = await fetchImpl(req.url, init);
    const settled: GraphResponse = { status: res.status, json: parseJsonObject(await res.text()) };
    if (!isGraphSuccess(settled.status)) logUpstreamError(logger, req, settled);
    return settled;
  },
});

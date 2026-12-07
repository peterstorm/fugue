/**
 * The same-origin proxy: the host sends no CORS headers, so the browser talks
 * to this app's origin and the server forwards the host's run API.
 *
 * Only /dags/... and /runs/... are forwarded (the manifest, run start, run
 * status, approval and re-authorization). Only the headers the host reads
 * travel; the browser's cookies for this origin never reach the host. A host
 * redirect is passed back as it came, never followed, and only the answer's
 * content type travels back. `upstreamOf` and `forwardedHeaders` are the pure
 * decisions; `forwardToHost` is the forward, over an injected fetch.
 */

const FORWARDED_PATHS = /^\/(dags|runs)\/[^]*$/;

/** The headers the host's run API reads. */
export const FORWARDED_HEADERS = ["authorization", "x-fugue-delegated-authorization", "content-type", "accept"] as const;

/** The host URL a request to this app forwards to, or undefined when the path is not the host's run API. */
export const upstreamOf = (requested: URL, host: URL): URL | undefined => {
  if (!FORWARDED_PATHS.test(requested.pathname) || requested.pathname.split("/").includes("..")) return undefined;
  const upstream = new URL(host);
  upstream.pathname = `${host.pathname.replace(/\/$/, "")}${requested.pathname}`;
  upstream.search = requested.search;
  return upstream;
};

/** The request headers that travel to the host: the allowlist, nothing else. */
export const forwardedHeaders = (headers: Headers): Headers => {
  const out = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = headers.get(name);
    if (value !== null) out.set(name, value);
  }
  return out;
};

export type Fetch = (url: URL, init: RequestInit) => Promise<Response>;

/**
 * `req` forwarded to `host`: 404 for a path that is not the host's run API,
 * the host's status and body (with its content type) for one that is, and a
 * 502 `host-unreachable` answer, in the host's error shape, when the host does
 * not answer.
 */
export const forwardToHost = async (req: Request, host: URL, fetchImpl: Fetch): Promise<Response> => {
  const upstream = upstreamOf(new URL(req.url), host);
  if (upstream === undefined) return new Response("not found", { status: 404 });
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  try {
    const init: RequestInit = { method: req.method, headers: forwardedHeaders(req.headers), redirect: "manual", ...(hasBody ? { body: await req.arrayBuffer() } : {}) };
    const answer = await fetchImpl(upstream, init);
    return new Response(answer.body, { status: answer.status, headers: { "content-type": answer.headers.get("content-type") ?? "application/json" } });
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return Response.json({ ok: false, error: "host-unreachable", message: `the host did not answer: ${why}` }, { status: 502 });
  }
};

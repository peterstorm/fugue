/**
 * The same-origin proxy's decisions: the host sends no CORS headers, so the
 * browser talks to this app's origin and the server forwards the host's run
 * API. Pure: which paths go to the host, and which request headers travel.
 *
 * Only /dags/... and /runs/... are forwarded (the manifest, run start, run
 * status, approval and re-authorization). Only the headers the host reads
 * travel; the browser's cookies for this origin never reach the host.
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

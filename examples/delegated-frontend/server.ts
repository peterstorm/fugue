/**
 * Serves the reference app and proxies the host's run API from one origin
 * (the host sends no CORS headers). Bun bundles the pages' TypeScript on
 * start.
 *
 * Env: FUGUE_HOST (the host's base URL, default http://127.0.0.1:3077), PORT
 * (default 5173), and the app's configuration (src/config.ts):
 * KEYCLOAK_URL, KEYCLOAK_REALM, KEYCLOAK_CLIENT_ID, KEYCLOAK_IDP_HINT,
 * ENTRA_TENANT_ID, ENTRA_SPA_CLIENT_ID, MSAL_FALLBACK, DEFAULT_DAG,
 * DEFAULT_INPUT. None of it is secret: the browser is a public client.
 */

import index from "./index.html";
import redirect from "./redirect.html";
import { frontendConfigFromEnv } from "./src/config.js";
import { forwardToHost } from "./src/proxy.js";

const config = frontendConfigFromEnv(process.env);
if (!config.ok) {
  console.error(`delegated-frontend: ${config.error.why}`);
  process.exit(2);
}
const host = new URL(process.env["FUGUE_HOST"] ?? "http://127.0.0.1:3077");

const proxy = (req: Request): Promise<Response> => forwardToHost(req, host, (url, init) => fetch(url, init));

const server = Bun.serve({
  port: Number(process.env["PORT"] ?? 5173),
  hostname: "127.0.0.1",
  development: false,
  routes: {
    "/": index,
    "/redirect.html": redirect,
    "/favicon.ico": new Response(null, { status: 204 }),
    "/config.json": Response.json(config.value),
    "/dags/*": proxy,
    "/runs/*": proxy,
  },
  fetch: () => new Response("not found", { status: 404 }),
});

console.log(`delegated-frontend on http://localhost:${server.port}, proxying the run API to ${host.origin}`);

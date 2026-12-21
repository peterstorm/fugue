/**
 * @fuguejs/http-auth — generic authenticated-REST capability for Fugue.
 *
 * A DAG that calls a token-auth'd REST API declares `requires: ["authedHttp"]`
 * and reads `ctx.authedHttp`. The capability mints and caches a boot-scoped
 * bearer token (OAuth2-style grant), injects it into every request, and
 * validates responses with Zod, returning `Result`. All auth and location
 * config arrives via the factory (FR-060); nothing is read from `process.env`.
 *
 * ```ts
 * const authedHttp = createHttpAuthAdapter({
 *   baseUrl: "https://api.example.com",
 *   defaultHeaders: { Accept: "application/json" },
 *   timeoutMs: 10_000,
 *   auth: {
 *     tokenUrl: "https://auth.example.com/oauth/token",
 *     grantType: "operator_password",
 *     params: { brand_key: "acme" },
 *     basicAuth: { username: "client-id", password: "client-secret" },
 *     credentials: { username: "operator", password: "s3cret" },
 *   },
 * });
 * // in a node:
 * fetch: (input, ctx) => ctx.authedHttp.get(`/customers/${input.id}`, { schema: CustomerSchema }),
 * ```
 *
 * @satisfies FR-060, NFR-001/SC-001 (boot-scoped token cache), NFR-010 (no token leak)
 */

import type { Result, FrameworkError, CapabilityHandle } from "@fuguejs/framework";
import { ok, err, nodeId, formatFrameworkError } from "@fuguejs/framework";

import {
  createTokenProvider,
  type AuthConfig,
  type BasicAuth,
  type GrantCredentials,
  type FetchLike,
  type FetchResponseLike,
  type TokenProvider,
} from "./auth.js";
import {
  createAuthedHttpClient,
  type AuthedHttpCapability,
  type AuthedRequestOpts,
  type AuthedBodyRequestOpts,
} from "./client.js";
import { isRetriableHttpStatus } from "./http-status.js";

declare module "@fuguejs/framework" {
  interface CapabilityRegistry {
    /** Authenticated REST capability. */
    readonly authedHttp: AuthedHttpCapability;
  }
}

export {
  createTokenProvider,
  createAuthedHttpClient,
};
export type {
  AuthedHttpCapability,
  AuthedRequestOpts,
  AuthedBodyRequestOpts,
  AuthConfig,
  BasicAuth,
  GrantCredentials,
  FetchLike,
  FetchResponseLike,
  TokenProvider,
};
// `BearerToken` is deliberately not exported: the token never crosses the
// capability boundary (NFR-010).
export { buildUrl, type AuthedClientConfig } from "./client.js";

/** Nothing hardcoded, nothing read from the environment (FR-060). */
export interface HttpAuthConfig {
  /** Prepended to relative request paths. */
  readonly baseUrl: string;
  /** Per-call overridable. */
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  /** Per-call overridable. */
  readonly timeoutMs?: number;
  readonly auth: AuthConfig;
  /** Defaults to the platform `fetch`. */
  readonly fetch?: FetchLike;
  /** Epoch-ms clock for token expiry; defaults to `Date.now`. */
  readonly now?: () => number;
}

/** The platform `fetch`, confined to this adapter behind `FetchLike`. */
const platformFetch: FetchLike = async (url, init) => {
  const response = await fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    signal: init.signal,
  });
  return {
    ok: response.ok,
    status: response.status,
    statusText: response.statusText,
    text: () => response.text(),
    json: () => response.json(),
  };
};

const HEALTH_CHECK_TIMEOUT_MS = 5_000;

/**
 * `connect()` mints the first token so bad credentials fail boot;
 * `healthCheck()` runs an uncached token probe under a 5s deadline; `close()` is
 * a no-op. Steady-state requests reuse the cached token (NFR-001/SC-001).
 */
export const createHttpAuthAdapter = (config: HttpAuthConfig): CapabilityHandle<"authedHttp"> => {
  const doFetch = config.fetch ?? platformFetch;

  const tokens = createTokenProvider({
    auth: config.auth,
    fetch: doFetch,
    now: config.now,
    defaultTimeoutMs: config.timeoutMs,
  });

  const client = createAuthedHttpClient({
    config: {
      baseUrl: config.baseUrl,
      defaultHeaders: config.defaultHeaders,
      timeoutMs: config.timeoutMs,
    },
    tokens,
    fetch: doFetch,
  });

  return {
    name: "authedHttp",
    client,

    connect: async () => {
      const minted = await tokens.get();
      if (!minted.ok) {
        // Secret-free by construction (NFR-010).
        throw new Error(`http-auth connect failed: ${formatFrameworkError(minted.error)}`);
      }
    },

    close: async () => {},

    healthCheck: () => healthCheckWithTimeout(tokens, HEALTH_CHECK_TIMEOUT_MS),
  };
};

/**
 * Run an uncached token probe against a hard deadline that settles
 * independently of fetch cancellation, so a fetch that ignores `AbortSignal`
 * cannot stall readiness. Exported for testing.
 */
export const healthCheckWithTimeout = async (
  tokens: TokenProvider,
  timeoutMs: number,
): Promise<Result<void, string>> => {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const deadline = new Promise<Result<void, string>>((resolve) => {
    timer = setTimeout(() => {
      controller.abort(new Error(`health check timed out after ${timeoutMs}ms`));
      resolve(err(`health check timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  // `Promise.resolve().then(...)` so a provider that throws synchronously lands
  // on the same `Err` as a rejection instead of escaping the readiness endpoint.
  // Its thrown message is not interpolated: it may carry a credential, and this
  // string reaches an unauthenticated readiness response.
  const probe = Promise.resolve()
    .then(() => tokens.probe(controller.signal))
    .then(
      (result): Result<void, string> =>
        result.ok ? ok(undefined) : err(formatFrameworkError(result.error)),
      (): Result<void, string> => err("token provider probe failed outside its Result contract"),
    );

  try {
    return await Promise.race([probe, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

/**
 * A canned route. A non-2xx `status` is classified like the real client; a
 * `matchBody` returning `false` fails the route. Build with {@link shapedRoute}.
 */
interface FakeAuthedHttpRoute {
  readonly status?: number;
  readonly body: unknown;
  readonly matchBody?: (body: unknown) => boolean;
}

/** A unique symbol, not a shape heuristic, so a raw payload can never look shaped. */
const SHAPED_ROUTE: unique symbol = Symbol("fuguejs.http-auth.shapedRoute");

type ShapedAuthedHttpRoute = FakeAuthedHttpRoute & { readonly [SHAPED_ROUTE]: true };

/**
 * Mark a route as control metadata (status / matchBody / body). Any other route
 * value is returned verbatim, so payloads with a top-level `body` round-trip.
 *
 * ```ts
 * createFakeAuthedHttpCapability({
 *   "GET /customers/123": { id: "123", name: "Alice" },          // raw — returned verbatim
 *   "GET /raw": { id: "1", body: "note" },                       // raw — `body` field preserved
 *   "POST /orders": shapedRoute({ body: { orderId: "ord-1" } }), // shaped — `body` is the response
 *   "GET /missing": shapedRoute({ status: 404, body: "Not Found" }),
 * });
 * ```
 */
export const shapedRoute = (route: FakeAuthedHttpRoute): ShapedAuthedHttpRoute => ({
  ...route,
  [SHAPED_ROUTE]: true,
});

const isShapedRoute = (route: unknown): route is ShapedAuthedHttpRoute =>
  typeof route === "object" && route !== null && (route as Record<symbol, unknown>)[SHAPED_ROUTE] === true;

/**
 * In-memory fake `AuthedHttpCapability` for DAG-node tests. Routes match on
 * `"METHOD /path"` or the bare path; use {@link shapedRoute} for control
 * metadata such as status and body matching.
 */
export const createFakeAuthedHttpCapability = (
  routes: Readonly<Record<string, unknown>>,
): CapabilityHandle<"authedHttp"> => {
  const client: AuthedHttpCapability = {
    get: async (path, opts) => matchRoute("GET", path, undefined, opts.schema, routes),
    post: async (path, opts) => matchRoute("POST", path, opts.body, opts.schema, routes),
    put: async (path, opts) => matchRoute("PUT", path, opts.body, opts.schema, routes),
    patch: async (path, opts) => matchRoute("PATCH", path, opts.body, opts.schema, routes),
    delete: async (path, opts) => matchRoute("DELETE", path, undefined, opts.schema, routes),
  };
  return { name: "authedHttp", client };
};

const FAKE_NODE_ID = nodeId("http-auth-fake");

const fakeCrash = (message: string): FrameworkError => ({
  kind: "node-crash",
  nodeId: FAKE_NODE_ID,
  message,
  retriability: "non-retriable",
});

const matchRoute = <T>(
  method: string,
  path: string,
  requestBody: unknown,
  schema: import("zod").z.ZodType<T>,
  routes: Readonly<Record<string, unknown>>,
): Result<T, FrameworkError> => {
  const key = `${method} ${path}`;
  const route = routes[key] ?? routes[path];
  if (route == null) {
    return err({ kind: "transient", nodeId: FAKE_NODE_ID, message: `No fake route matched: ${key}` });
  }

  const shaped = isShapedRoute(route);

  if (shaped) {
    const matchBody = route.matchBody;
    if (matchBody && !matchBody(requestBody)) {
      return err({ kind: "transient", nodeId: FAKE_NODE_ID, message: `Fake route ${key}: request body did not match matchBody` });
    }
    const status = route.status;
    if (status != null && (status < 200 || status >= 300)) {
      const bodyText = String(route.body ?? "");
      if (isRetriableHttpStatus(status)) {
        return err({ kind: "transient", nodeId: FAKE_NODE_ID, message: `HTTP ${status}: ${bodyText.slice(0, 500)}`, httpStatus: status });
      }
      return err(fakeCrash(`HTTP ${status}: ${bodyText.slice(0, 500)}`));
    }
  }

  const body = shaped ? route.body : route;
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return err(fakeCrash(`Fake route response validation failed: ${parsed.error.message}`));
  }
  return ok(parsed.data);
};

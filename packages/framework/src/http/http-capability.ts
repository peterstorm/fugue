/**
 * Built-in HTTP capability over native `fetch`: Zod-validated response bodies,
 * Result-based errors (no exceptions escape). Timeout/network → `transient`;
 * caller-abort → `aborted`; invalid JSON or schema mismatch → non-retriable
 * `node-crash`.
 */

import type { z } from "zod";
import type { Result } from "../types/result.js";
import type { FrameworkError } from "../types/errors.js";
import { ok, err } from "../types/result.js";
import type { HttpCapability, HttpRequestOpts, HttpBodyRequestOpts } from "../types/http-capability.js";
import type { CapabilityHandle } from "../types/capability-handle.js";
import { nodeId } from "../types/ids.js";
import { frameworkError } from "../types/error-factories.js";

export interface HttpCapabilityConfig {
  /** Base URL prepended to all relative paths. */
  readonly baseUrl?: string;
  /** Default headers applied to every request (overridable per-call). */
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  /** Default timeout in ms (overridable per-call). Default: 30000. */
  readonly timeoutMs?: number;
  /** When present, only these hostnames (exact, or `*.suffix`) may be requested. */
  readonly allowedHosts?: readonly string[];
  /** Permit loopback, private, link-local and reserved addresses. Default false. */
  readonly allowPrivateNetworks?: boolean;
}

const DEFAULT_HTTP_TIMEOUT_MS = 30_000;

/** Parse a dotted IPv4 literal, never coercing invalid octets. */
const parseIpv4 = (host: string): readonly [number, number, number, number] | undefined => {
  const parts = host.split(".");
  if (parts.length !== 4) return undefined;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const n = Number(part);
    if (n > 255) return undefined;
    nums.push(n);
  }
  return nums as [number, number, number, number];
};

const isPrivateIpv4 = ([a, b]: readonly [number, number, number, number]): boolean =>
  a === 0 || a === 10 || a === 127 ||
  (a === 100 && b >= 64 && b <= 127) ||
  (a === 169 && b === 254) ||
  (a === 172 && b >= 16 && b <= 31) ||
  (a === 192 && b === 0) ||
  (a === 192 && b === 168) ||
  (a === 198 && (b === 18 || b === 19)) ||
  a >= 224;

const isPrivateIpv6 = (host: string): boolean => {
  const lower = host.toLowerCase();
  if (lower === "::" || lower === "::1") return true;
  const mapped = /^::ffff:(.+)$/.exec(lower);
  if (mapped !== null) {
    const suffix = mapped[1]!;
    const v4 = parseIpv4(suffix);
    if (v4 !== undefined) return isPrivateIpv4(v4);
    const groups = suffix.split(":");
    if (groups.length === 2 && groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) {
      const hi = Number.parseInt(groups[0]!, 16);
      const lo = Number.parseInt(groups[1]!, 16);
      return isPrivateIpv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
    }
  }
  const first = lower.split(":")[0] ?? "";
  if (/^f[cd][0-9a-f]{0,2}$/.test(first)) return true;
  if (/^fe[89ab][0-9a-f]{0,2}$/.test(first)) return true;
  return /^ff[0-9a-f]{0,2}$/.test(first);
};

const isPrivateOrReservedHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "metadata.google.internal" || host === "metadata") {
    return true;
  }
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const v4 = parseIpv4(bare);
  if (v4 !== undefined) return isPrivateIpv4(v4);
  if (bare.includes(":")) return isPrivateIpv6(bare);
  return false;
};

const hostMatches = (host: string, allowed: string): boolean => {
  const pattern = allowed.toLowerCase().replace(/\.$/, "");
  if (pattern.startsWith("*.")) return host.endsWith(`.${pattern.slice(2)}`);
  return host === pattern;
};

/** Why a URL may not be fetched, or undefined when the target is permitted. */
const targetRefusal = (rawUrl: string, config: HttpCapabilityConfig): string | undefined => {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return "URL is invalid";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `protocol '${parsed.protocol}' is not allowed`;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return "URL must not contain credentials";
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (config.allowedHosts !== undefined) {
    return config.allowedHosts.some((allowed) => hostMatches(host, allowed))
      ? undefined
      : `host '${host}' is not in allowedHosts`;
  }
  return config.allowPrivateNetworks === true || !isPrivateOrReservedHost(host)
    ? undefined
    : `host '${host}' is a private or reserved address`;
};

/** Sentinel node ID for HTTP capability errors (not tied to a specific DAG node). */
const HTTP_NODE_ID = nodeId("http-capability");

const buildUrl = (baseUrl: string | undefined, url: string): string => {
  if (!baseUrl || url.startsWith("http://") || url.startsWith("https://")) return url;
  const base = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  const path = url.startsWith("/") ? url : `/${url}`;
  return `${base}${path}`;
};

const makeTransientError = (message: string, httpStatus?: number): FrameworkError =>
  frameworkError.transient(HTTP_NODE_ID, message, httpStatus);

const makeNodeCrashError = (message: string): FrameworkError => ({
  kind: "node-crash",
  nodeId: HTTP_NODE_ID,
  message,
  retriability: "non-retriable",
});

async function executeRequest<T>(
  method: string,
  url: string,
  body: unknown | undefined,
  opts: HttpRequestOpts<T> | HttpBodyRequestOpts<T>,
  config: HttpCapabilityConfig,
): Promise<Result<T, FrameworkError>> {
  const fullUrl = buildUrl(config.baseUrl, url);
  const refusal = targetRefusal(fullUrl, config);
  if (refusal !== undefined) {
    return err(makeNodeCrashError(`HTTP request refused: ${refusal}`));
  }
  const timeoutMs = opts.timeoutMs ?? config.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;

  const headers: Record<string, string> = {
    ...config.defaultHeaders,
    ...opts.headers,
  };

  if (body !== undefined && !headers["Content-Type"] && !headers["content-type"]) {
    headers["Content-Type"] = (opts as HttpBodyRequestOpts<T>).contentType ?? "application/json";
  }

  let controller: AbortController | undefined;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let onExternalAbort: (() => void) | undefined;
  const signal = opts.signal;

  if (timeoutMs != null || signal) {
    controller = new AbortController();
    const ctrl = controller;

    if (signal?.aborted) {
      return err({ kind: "aborted", reason: `HTTP request aborted: ${method} ${fullUrl}` });
    }

    if (timeoutMs != null) {
      // The catch below tells a timeout from a caller-abort by this sentinel
      // reason's message; keep them in sync. A runtime that does not forward
      // the reason reports a timeout as `aborted` (acceptable degradation).
      timeoutId = setTimeout(() => ctrl.abort(new Error("timeout")), timeoutMs);
    }
    if (signal) {
      onExternalAbort = () => ctrl.abort(signal.reason);
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  try {
    const response = await fetch(fullUrl, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: controller?.signal ?? null,
      redirect: "manual",
    });

    if (response.status >= 300 && response.status < 400) {
      return err(makeNodeCrashError(
        `HTTP redirect refused (status ${response.status}): ${method} ${fullUrl}`,
      ));
    }

    if (!response.ok) {
      // Best-effort body read for diagnostics — the status code is the signal.
      const text = await response.text().catch(() => "<body unreadable>");
      return err(makeTransientError(
        `HTTP ${response.status} ${response.statusText}: ${text.slice(0, 500)}`,
        response.status,
      ));
    }

    // A malformed body (truncated JSON, HTML gateway page) must not become
    // `null` and pass a nullable schema.
    let responseBody: unknown;
    try {
      responseBody = await response.json();
    } catch (parseError) {
      return err(makeNodeCrashError(
        `Response body was not valid JSON: ${parseError instanceof Error ? parseError.message : String(parseError)} (${method} ${fullUrl})`,
      ));
    }

    const parsed = opts.schema.safeParse(responseBody);

    if (!parsed.success) {
      return err(makeNodeCrashError(
        `Response validation failed: ${parsed.error.message}`,
      ));
    }

    return ok(parsed.data);
  } catch (error: unknown) {
    if (error instanceof Error) {
      if (error.message === "timeout" || error.name === "TimeoutError") {
        return err(makeTransientError(`HTTP request timed out after ${timeoutMs}ms: ${method} ${fullUrl}`));
      }
      if (error.name === "AbortError") {
        return err({ kind: "aborted", reason: `HTTP request aborted: ${method} ${fullUrl}` });
      }
      return err(makeTransientError(`HTTP request failed: ${error.message}`));
    }
    return err(makeTransientError(`HTTP request failed: ${String(error)}`));
  } finally {
    // Without this, a long-lived shared parent signal accumulates listeners.
    if (timeoutId != null) clearTimeout(timeoutId);
    if (signal && onExternalAbort) signal.removeEventListener("abort", onExternalAbort);
  }
}

const createHttpClient = (config: HttpCapabilityConfig): HttpCapability => ({
  get: <T>(url: string, opts: HttpRequestOpts<T>) =>
    executeRequest("GET", url, undefined, opts, config),

  post: <T>(url: string, body: unknown, opts: HttpBodyRequestOpts<T>) =>
    executeRequest("POST", url, body, opts, config),

  put: <T>(url: string, body: unknown, opts: HttpBodyRequestOpts<T>) =>
    executeRequest("PUT", url, body, opts, config),

  patch: <T>(url: string, body: unknown, opts: HttpBodyRequestOpts<T>) =>
    executeRequest("PATCH", url, body, opts, config),

  delete: <T>(url: string, opts: HttpRequestOpts<T>) =>
    executeRequest("DELETE", url, undefined, opts, config),
});

/**
 * Create the built-in HTTP capability handle (stateless: no connect/close).
 *
 * @example
 * ```ts
 * const http = createHttpCapability({
 *   baseUrl: "https://api.example.com",
 *   defaultHeaders: { Authorization: `Bearer ${token}` },
 *   timeoutMs: 10_000,
 * });
 * ```
 */
export const createHttpCapability = (
  config: HttpCapabilityConfig = {},
): CapabilityHandle<"http"> => ({
  name: "http",
  client: createHttpClient(config),
});

/**
 * A shaped route for `createFakeHttpCapability`. A `status` outside 2xx produces
 * the same `transient` error (with `httpStatus`) as the real capability.
 *
 * @example
 * ```ts
 * const fakeHttp = createFakeHttpCapability({
 *   "GET /users/123": { id: "123", name: "Alice" },
 *   "POST /orders": { body: { orderId: "ord-1" } },
 *   "GET /users/999": { status: 404, body: "Not Found" },
 *   // Assert the node POSTed the expected payload:
 *   "POST /events": {
 *     body: { ok: true },
 *     matchBody: (b) => (b as { type?: string }).type === "click",
 *   },
 * });
 * ```
 */
export interface FakeHttpRoute {
  readonly status?: number;
  readonly body: unknown;
  /** Assertion on the request body; `false` fails the route with a transient error. */
  readonly matchBody?: (body: unknown) => boolean;
}

/** A fake HTTP capability for tests; route values are a raw body or a `FakeHttpRoute`. */
export const createFakeHttpCapability = (
  routes: Readonly<Record<string, unknown>>,
): CapabilityHandle<"http"> => {
  const client: HttpCapability = {
    get: async <T>(url: string, opts: HttpRequestOpts<T>) =>
      matchRoute("GET", url, undefined, opts.schema, routes),
    post: async <T>(url: string, body: unknown, opts: HttpBodyRequestOpts<T>) =>
      matchRoute("POST", url, body, opts.schema, routes),
    put: async <T>(url: string, body: unknown, opts: HttpBodyRequestOpts<T>) =>
      matchRoute("PUT", url, body, opts.schema, routes),
    patch: async <T>(url: string, body: unknown, opts: HttpBodyRequestOpts<T>) =>
      matchRoute("PATCH", url, body, opts.schema, routes),
    delete: async <T>(url: string, opts: HttpRequestOpts<T>) =>
      matchRoute("DELETE", url, undefined, opts.schema, routes),
  };

  return { name: "http", client };
};

/** A route value with a `body` key is a `FakeHttpRoute`; anything else is a raw body. */
const isFakeHttpRoute = (route: unknown): route is FakeHttpRoute =>
  typeof route === "object" && route !== null && "body" in route;

function matchRoute<T>(
  method: string,
  url: string,
  requestBody: unknown,
  schema: z.ZodType<T>,
  routes: Readonly<Record<string, unknown>>,
): Result<T, FrameworkError> {
  const key = `${method} ${url}`;
  const route = routes[key] ?? routes[url];
  if (route == null) {
    return err(makeTransientError(`No fake route matched: ${key}`));
  }

  if (isFakeHttpRoute(route)) {
    const { matchBody, status } = route;
    if (matchBody && !matchBody(requestBody)) {
      return err(makeTransientError(`Fake route ${key}: request body did not match matchBody`));
    }
    if (status != null && (status < 200 || status >= 300)) {
      return err(makeTransientError(`HTTP ${status}: ${String(route.body ?? "").slice(0, 500)}`, status));
    }
  }

  const body = isFakeHttpRoute(route) ? route.body : route;

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return err(makeNodeCrashError(`Fake route response validation failed: ${parsed.error.message}`));
  }
  return ok(parsed.data);
}

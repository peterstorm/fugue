/**
 * Authenticated REST client for `@fuguejs/http-auth`: injects the managed
 * bearer token, validates every response with Zod, maps failures like the
 * framework's HTTP capability (timeout/network/408/429/5xx → `transient`;
 * invalid JSON/other 4xx/schema mismatch → non-retriable `node-crash`), and on
 * a `401` invalidates, re-mints and retries exactly once.
 *
 * NFR-010: the token goes only into the outbound header — never logged nor returned.
 */

import type { z } from "zod";
import type { Result, FrameworkError } from "@fuguejs/framework";
import { ok, err, nodeId, frameworkError } from "@fuguejs/framework";
import type { TokenProvider, FetchLike } from "./auth.js";
import { classifyAbort } from "./abort-classification.js";
import { isRetriableHttpStatus } from "./http-status.js";

const CLIENT_NODE_ID = nodeId("http-auth-client");

/** Bounds an authenticated request even when the caller configures no explicit timeout. */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** Options for GET/DELETE. */
export interface AuthedRequestOpts<T> {
  readonly schema: z.ZodType<T>;
  /** Merged over the configured defaults. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Falls back to the client default. */
  readonly timeoutMs?: number;
  /** Cancels this request and its token-wait; never poisons other callers. */
  readonly signal?: AbortSignal;
}

/** Options for POST/PUT/PATCH; only these verbs can carry a `body`. */
export interface AuthedBodyRequestOpts<T> extends AuthedRequestOpts<T> {
  /** The request payload; always JSON-stringified. Omit for a body-less action. */
  readonly body?: unknown;
  /** Content-Type override (header only); the body is always JSON-stringified. */
  readonly contentType?: string;
}

/** What nodes see on `ctx.authedHttp`. Every method returns `Result`; nothing throws. */
export interface AuthedHttpCapability {
  get<T>(path: string, opts: AuthedRequestOpts<T>): Promise<Result<T, FrameworkError>>;
  post<T>(path: string, opts: AuthedBodyRequestOpts<T>): Promise<Result<T, FrameworkError>>;
  put<T>(path: string, opts: AuthedBodyRequestOpts<T>): Promise<Result<T, FrameworkError>>;
  patch<T>(path: string, opts: AuthedBodyRequestOpts<T>): Promise<Result<T, FrameworkError>>;
  delete<T>(path: string, opts: AuthedRequestOpts<T>): Promise<Result<T, FrameworkError>>;
}

/** Join base URL and path, treating an absolute `path` as already complete. */
export const buildUrl = (baseUrl: string, path: string): string => {
  if (path.startsWith("http://") || path.startsWith("https://")) return path;
  const base = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${base}${suffix}`;
};

interface RequestTarget {
  readonly url: string;
  /** Trusted diagnostic label: origin + pathname, never query/user-info. */
  readonly label: string;
}

/** Resolve and confine a request before the managed token is acquired. */
const resolveRequestTarget = (
  baseUrl: string,
  path: string,
): Result<RequestTarget, FrameworkError> => {
  try {
    const base = new URL(baseUrl);
    const url = new URL(buildUrl(baseUrl, path));
    if (url.origin !== base.origin) {
      return err(makeNodeCrashError(
        `Authenticated request origin '${url.origin}' does not match configured origin '${base.origin}'`,
      ));
    }
    return ok({ url: url.href, label: `${url.origin}${url.pathname}` });
  } catch {
    return err(makeNodeCrashError("Authenticated request URL is invalid"));
  }
};

const makeTransientError = (message: string, httpStatus?: number): FrameworkError =>
  frameworkError.transient(CLIENT_NODE_ID, message, httpStatus);

const makeNodeCrashError = (message: string): FrameworkError => ({
  kind: "node-crash",
  nodeId: CLIENT_NODE_ID,
  message,
  retriability: "non-retriable",
});

const requestOptionsContractError = (): FrameworkError =>
  makeNodeCrashError("Authenticated request options violated their runtime contract");

/** One fetch attempt; `401` is surfaced distinctly so `execute` owns the retry. */
type SendOutcome<T> =
  | { readonly tag: "ok"; readonly value: T }
  | { readonly tag: "unauthorized" }
  | { readonly tag: "error"; readonly error: FrameworkError };

export interface AuthedClientConfig {
  readonly baseUrl: string;
  readonly defaultHeaders?: Readonly<Record<string, string>> | undefined;
  readonly timeoutMs?: number | undefined;
}

interface AuthedClientDeps {
  readonly config: AuthedClientConfig;
  readonly tokens: TokenProvider;
  readonly fetch: FetchLike;
}

/** `body === undefined` means a body-less request. */
interface RequestBody {
  readonly body: unknown | undefined;
  readonly contentType?: string | undefined;
}

const NO_BODY: RequestBody = { body: undefined };

const serializeRequestBody = (body: unknown | undefined): Result<string | undefined, FrameworkError> => {
  if (body === undefined) return ok(undefined);
  try {
    const serialized = JSON.stringify(body);
    return serialized === undefined
      ? err(makeNodeCrashError("Request body was not JSON-serializable"))
      : ok(serialized);
  } catch {
    return err(makeNodeCrashError("Request body was not JSON-serializable"));
  }
};

/**
 * A `TokenProvider` that throws violated its Result contract. The thrown value
 * is deliberately discarded: a provider mints credentials, so it may carry one.
 * Pinned by `client.test.ts`; do not echo the error.
 */
const tokenProviderContractError = (operation: string): FrameworkError =>
  makeNodeCrashError(
    `Token provider failed outside its Result contract during ${operation}`,
  );

const getToken = async (tokens: TokenProvider, signal?: AbortSignal): ReturnType<TokenProvider["get"]> => {
  try {
    return await tokens.get(signal);
  } catch {
    return err(tokenProviderContractError("get"));
  }
};

const invalidateToken = (tokens: TokenProvider): Result<void, FrameworkError> => {
  try {
    tokens.invalidate();
    return ok(undefined);
  } catch {
    return err(tokenProviderContractError("invalidate"));
  }
};

const sendOnce = async <T>(
  deps: AuthedClientDeps,
  method: string,
  target: RequestTarget,
  token: string,
  payload: RequestBody,
  opts: AuthedRequestOpts<T>,
): Promise<SendOutcome<T>> => {
  const fullUrl = target.url;
  const timeoutMs = opts.timeoutMs ?? deps.config.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const serializedBody = serializeRequestBody(payload.body);
  if (!serializedBody.ok) return { tag: "error", error: serializedBody.error };

  // Strip every casing of authorization first, then set the one managed header:
  // an object with both `authorization` and `Authorization` can reach fetch as
  // two values and leak/misorder the bearer.
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...deps.config.defaultHeaders, ...opts.headers })) {
    if (key.toLowerCase() === "authorization") continue;
    headers[key] = value;
  }
  headers.Authorization = `Bearer ${token}`;
  if (serializedBody.value !== undefined && !headers["Content-Type"] && !headers["content-type"]) {
    headers["Content-Type"] = payload.contentType ?? "application/json";
  }

  const externalSignal = opts.signal;
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onExternalAbort: (() => void) | undefined;
  if (timeoutMs != null || externalSignal !== undefined) {
    controller = new AbortController();
    const ctrl = controller;
    if (externalSignal?.aborted) {
      return { tag: "error", error: makeNodeCrashError(`HTTP request cancelled: ${method} ${target.label}`) };
    }
    if (timeoutMs != null) {
      timer = setTimeout(() => ctrl.abort(new Error("timeout")), timeoutMs);
    }
    if (externalSignal !== undefined) {
      onExternalAbort = () => ctrl.abort(externalSignal.reason);
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  try {
    const response = await deps.fetch(fullUrl, {
      method,
      headers,
      ...(serializedBody.value !== undefined ? { body: serializedBody.value } : {}),
      ...(controller !== undefined ? { signal: controller.signal } : {}),
      redirect: "error",
    });

    if (response.status === 401) {
      await response.text().catch(() => ""); // unread-failure: draining for keep-alive only; the body is never surfaced
      return { tag: "unauthorized" };
    }

    if (!response.ok) {
      // Drain best-effort for connection reuse, but never copy an authenticated
      // peer's response body into our error: it may echo the bearer token.
      await response.text().catch(() => ""); // unread-failure: draining for keep-alive only; the body is never surfaced
      const message = `HTTP ${response.status} from ${method} ${target.label}`;
      if (isRetriableHttpStatus(response.status)) {
        return { tag: "error", error: makeTransientError(message, response.status) };
      }
      return { tag: "error", error: makeNodeCrashError(message) };
    }

    let responseBody: unknown;
    try {
      responseBody = await response.json();
    } catch {
      return {
        tag: "error",
        error: makeNodeCrashError(`Response body was not valid JSON for ${method} ${target.label}`),
      };
    }

    const parsed = opts.schema.safeParse(responseBody);
    if (!parsed.success) {
      // Even issue paths can be derived from attacker-controlled response keys.
      // Keep the diagnostic entirely trusted at this credential-bearing seam.
      return { tag: "error", error: makeNodeCrashError(`Response validation failed for ${method} ${target.label}`) };
    }
    return { tag: "ok", value: parsed.data };
  } catch (error: unknown) {
    const abort = classifyAbort(controller?.signal, error);
    if (abort === "timeout") {
      return { tag: "error", error: makeTransientError(`HTTP request timed out after ${timeoutMs}ms: ${method} ${target.label}`) };
    }
    // Auto-retrying cancelled work would defeat the cancel.
    if (abort === "abort") {
      return { tag: "error", error: makeNodeCrashError(`HTTP request cancelled: ${method} ${target.label}`) };
    }
    return {
      tag: "error",
      // The fetch seam saw the Authorization header. Its rejection text is
      // therefore untrusted and may reflect the managed bearer token.
      error: makeTransientError(`HTTP request failed: ${method} ${target.label}`),
    };
  } finally {
    if (timer != null) clearTimeout(timer);
    if (externalSignal !== undefined && onExternalAbort !== undefined) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
};

/** Mint, send; on `401` invalidate, re-mint and send once more. No exception escapes. */
const execute = async <T>(
  deps: AuthedClientDeps,
  method: string,
  path: string,
  payload: RequestBody,
  opts: AuthedRequestOpts<T>,
): Promise<Result<T, FrameworkError>> => {
  try {
    const target = resolveRequestTarget(deps.config.baseUrl, path);
    if (!target.ok) return err(target.error);
    if (opts.signal?.aborted === true) {
      return err(makeNodeCrashError(`HTTP request cancelled: ${method} ${target.value.label}`));
    }

    const first = await getToken(deps.tokens, opts.signal);
    if (!first.ok) return err(first.error);

    const outcome = await sendOnce(deps, method, target.value, first.value, payload, opts);
    if (outcome.tag === "ok") return ok(outcome.value);
    if (outcome.tag === "error") return err(outcome.error);

    // outcome.tag === "unauthorized": invalidate, re-mint, retry exactly once.
    const invalidated = invalidateToken(deps.tokens);
    if (!invalidated.ok) return err(invalidated.error);
    const second = await getToken(deps.tokens, opts.signal);
    if (!second.ok) return err(second.error);

    const retry = await sendOnce(deps, method, target.value, second.value, payload, opts);
    if (retry.tag === "ok") return ok(retry.value);
    if (retry.tag === "error") return err(retry.error);
    return err(makeNodeCrashError(`Authentication failed after token refresh: ${method} ${target.value.label} returned 401`));
  } catch {
    // Request options are a public runtime boundary: a hostile accessor stays in
    // the Result channel, and its thrown text (possibly a token or payload) is discarded.
    return err(requestOptionsContractError());
  }
};

/** Extract body-only options inside the same secret-free Result boundary. */
const executeBodyRequest = async <T>(
  deps: AuthedClientDeps,
  method: "POST" | "PUT" | "PATCH",
  path: string,
  opts: AuthedBodyRequestOpts<T>,
): Promise<Result<T, FrameworkError>> => {
  try {
    return await execute(
      deps,
      method,
      path,
      { body: opts.body, contentType: opts.contentType },
      opts,
    );
  } catch {
    return err(requestOptionsContractError());
  }
};

/**
 * Build an `AuthedHttpCapability` over an injected token provider and fetch.
 * `createHttpAuthAdapter` is the production entry point.
 */
export const createAuthedHttpClient = (deps: AuthedClientDeps): AuthedHttpCapability => ({
  get: <T>(path: string, opts: AuthedRequestOpts<T>) =>
    execute(deps, "GET", path, NO_BODY, opts),
  post: <T>(path: string, opts: AuthedBodyRequestOpts<T>) =>
    executeBodyRequest(deps, "POST", path, opts),
  put: <T>(path: string, opts: AuthedBodyRequestOpts<T>) =>
    executeBodyRequest(deps, "PUT", path, opts),
  patch: <T>(path: string, opts: AuthedBodyRequestOpts<T>) =>
    executeBodyRequest(deps, "PATCH", path, opts),
  delete: <T>(path: string, opts: AuthedRequestOpts<T>) =>
    execute(deps, "DELETE", path, NO_BODY, opts),
});

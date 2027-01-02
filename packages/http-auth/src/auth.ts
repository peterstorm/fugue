/**
 * Generic OAuth2-style token provider for `@fuguejs/http-auth`.
 *
 * Mints one boot-scoped bearer token via a form-encoded grant (resource-owner
 * credentials optional, so `client_credentials` works), lazily on first use,
 * refreshed when absent or expired, and invalidated on a `401`. A burst of
 * callers after expiry mints exactly one token (single-flight refresh).
 *
 * NFR-010: `get()` hands the token only to the client that puts it in an
 * `Authorization` header; nothing here logs the token or credentials.
 *
 * @see FR-060 — all credentials/locations arrive via config; nothing read from env here.
 */

import { z } from "zod";
import type { Result, FrameworkError } from "@fuguejs/framework";
import { ok, err, nodeId } from "@fuguejs/framework";
import { classifyAbort } from "./abort-classification.js";
import { isRetriableHttpStatus } from "./http-status.js";

declare const __bearerBrand: unique symbol;

export type BearerToken = string & { readonly [__bearerBrand]: "BearerToken" };

const asBearerToken = (raw: string): BearerToken => raw as BearerToken;

/** The slice of the Fetch API the package uses. */
export type FetchLike = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body?: string;
    readonly signal?: AbortSignal;
    readonly redirect?: RequestRedirect;
  },
) => Promise<FetchResponseLike>;

/** The slice of `Response` the package reads. */
export interface FetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText: string;
  readonly text: () => Promise<string>;
  readonly json: () => Promise<unknown>;
}

/** Form-field credentials for the password/operator grant. */
export interface GrantCredentials {
  readonly username: string;
  readonly password: string;
  /** Any further static credential fields (e.g. a second factor). */
  readonly extra?: Readonly<Record<string, string>>;
}

/** Optional HTTP Basic auth applied to the token request itself. */
export interface BasicAuth {
  readonly username: string;
  readonly password: string;
}

/** All values arrive via config — nothing hardcoded or read from `process.env` (FR-060). */
export interface AuthConfig {
  readonly tokenUrl: string;
  /** e.g. `"password"`, `"operator_password"`. */
  readonly grantType: string;
  /** Static extra form fields merged into the grant body (e.g. a brand key). */
  readonly params?: Readonly<Record<string, string>>;
  readonly basicAuth?: BasicAuth;
  /**
   * Resource-owner credentials. Omit for a two-legged `client_credentials`
   * grant, which authenticates via `basicAuth` alone.
   */
  readonly credentials?: GrantCredentials;
  /** Token mint timeout in ms; falls back to the client default. */
  readonly timeoutMs?: number;
}

/**
 * `get()` returns the cached token or mints one; its signal cancels only that
 * caller's wait, never the shared mint. `invalidate()` makes the next `get()`
 * re-mint (used on a `401`). `probe()` always performs a private, uncached mint
 * and never touches the request cache.
 */
export interface TokenProvider {
  get(signal?: AbortSignal): Promise<Result<BearerToken, FrameworkError>>;
  probe(signal?: AbortSignal): Promise<Result<void, FrameworkError>>;
  invalidate(): void;
}

const AUTH_NODE_ID = nodeId("http-auth-token");

/** Bounds a token mint even when the caller configures no explicit timeout. */
const DEFAULT_TOKEN_MINT_TIMEOUT_MS = 30_000;

/** How long before real expiry a token counts as stale (clock skew). */
const EXPIRY_SKEW_MS = 30_000;

/** Without `expires_in` the token is non-expiring within the boot scope. */
const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().optional(),
});

const basicAuthHeader = (basic: BasicAuth): string => {
  const raw = `${basic.username}:${basic.password}`;
  // `Buffer` exists under Node and Bun; `btoa` is the browser/edge fallback.
  const encoded =
    typeof Buffer !== "undefined"
      ? Buffer.from(raw, "utf8").toString("base64")
      : btoa(raw);
  return `Basic ${encoded}`;
};

/** Trusted endpoint label for diagnostics; excludes URL user-info, path, and query. */
const tokenEndpointOrigin = (tokenUrl: string): string => {
  try {
    return new URL(tokenUrl).origin;
  } catch {
    return "configured token endpoint";
  }
};

const buildGrantBody = (auth: AuthConfig): string => {
  const params = new URLSearchParams();
  params.set("grant_type", auth.grantType);
  // Omitted entirely for `client_credentials`: empty `username=`/`password=`
  // would make a compliant endpoint reject the request as `invalid_request`.
  if (auth.credentials) {
    params.set("username", auth.credentials.username);
    params.set("password", auth.credentials.password);
    if (auth.credentials.extra)
      for (const [k, v] of Object.entries(auth.credentials.extra)) params.set(k, v);
  }
  if (auth.params) for (const [k, v] of Object.entries(auth.params)) params.set(k, v);
  return params.toString();
};

/**
 * Map a token-mint failure to a `FrameworkError`; the token and credentials are
 * never in the message (NFR-010). Network, our own timeout, and retriable HTTP
 * statuses are `transient`; a caller cancel must not auto-retry the work it
 * stopped, and other 4xx or a bad body are deterministic, so those are
 * non-retriable `node-crash` (README error-mapping table).
 */
const mapTokenError = (
  kind: "network" | "timeout" | "abort" | "http" | "parse",
  detail: string,
  status?: number,
): FrameworkError => {
  if (kind === "network" || kind === "timeout") {
    return { kind: "transient", nodeId: AUTH_NODE_ID, message: `Token mint ${kind}: ${detail}` };
  }
  if (kind === "abort") {
    return {
      kind: "node-crash",
      nodeId: AUTH_NODE_ID,
      message: `Token mint aborted: ${detail}`,
      retriability: "non-retriable",
    };
  }
  if (kind === "http" && status !== undefined && isRetriableHttpStatus(status)) {
    return { kind: "transient", nodeId: AUTH_NODE_ID, message: `Token mint HTTP ${status}`, httpStatus: status };
  }
  if (kind === "http") {
    return {
      kind: "node-crash",
      nodeId: AUTH_NODE_ID,
      message: `Token mint rejected: HTTP ${status ?? "?"}`,
      retriability: "non-retriable",
    };
  }
  return {
    kind: "node-crash",
    nodeId: AUTH_NODE_ID,
    message: `Token mint response invalid: ${detail}`,
    retriability: "non-retriable",
  };
};

/** `expiresAtMs` is `null` for a non-expiring token. */
interface CachedToken {
  readonly token: BearerToken;
  readonly expiresAtMs: number | null;
}

const tokenClockError = (detail: string): FrameworkError => ({
  kind: "node-crash",
  nodeId: AUTH_NODE_ID,
  message: `Token provider clock invalid: ${detail}`,
  retriability: "non-retriable",
});

/** Parse the injected clock at its boundary so invalid time never enters cache state. */
const readTokenClock = (now: () => number): Result<number, FrameworkError> => {
  try {
    const value = now();
    return Number.isFinite(value)
      ? ok(value)
      : err(tokenClockError("expected a finite epoch-ms value"));
  } catch {
    return err(tokenClockError("clock threw while reading epoch milliseconds"));
  }
};

const mintToken = async (
  auth: AuthConfig,
  doFetch: FetchLike,
  now: () => number,
  defaultTimeoutMs: number | undefined,
  externalSignal?: AbortSignal,
): Promise<Result<CachedToken, FrameworkError>> => {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/x-www-form-urlencoded",
  };
  if (auth.basicAuth) headers.Authorization = basicAuthHeader(auth.basicAuth);

  const timeoutMs = auth.timeoutMs ?? defaultTimeoutMs ?? DEFAULT_TOKEN_MINT_TIMEOUT_MS;
  // One controller drives both the timeout (aborts with Error("timeout") →
  // transient) and external cancellation (plain abort → non-retriable), so
  // `classifyAbort` can tell them apart.
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onExternalAbort: (() => void) | undefined;
  if (timeoutMs != null || externalSignal) {
    controller = new AbortController();
    const ctrl = controller;
    if (timeoutMs != null) {
      timer = setTimeout(() => ctrl.abort(new Error("timeout")), timeoutMs);
    }
    if (externalSignal) {
      if (externalSignal.aborted) ctrl.abort();
      else {
        onExternalAbort = () => ctrl.abort();
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
  }

  try {
    const response = await doFetch(auth.tokenUrl, {
      method: "POST",
      headers,
      body: buildGrantBody(auth),
      redirect: "error",
      ...(controller !== undefined ? { signal: controller.signal } : {}),
    });

    if (!response.ok) {
      // Drain for keep-alive; the body is not surfaced, as it may hold secrets.
      await response.text().catch(() => ""); // unread-failure: draining for keep-alive only; the body is never surfaced
      return err(mapTokenError("http", "non-2xx", response.status));
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      // Parse errors echo a snippet of the body, which may carry the access_token.
      return err(mapTokenError("parse", "malformed JSON response"));
    }

    const parsed = TokenResponseSchema.safeParse(body);
    if (!parsed.success) {
      // Field paths only: zod's message can interpolate received (secret) values.
      const paths = parsed.error.issues
        .map((i) => (i.path.length > 0 ? i.path.join(".") : "(root)"))
        .join(", ");
      return err(mapTokenError("parse", `unexpected token response shape (${paths})`));
    }

    let expiresAtMs: number | null = null;
    if (parsed.data.expires_in !== undefined) {
      const clock = readTokenClock(now);
      if (!clock.ok) return err(clock.error);
      const computedExpiry = clock.value + parsed.data.expires_in * 1000 - EXPIRY_SKEW_MS;
      if (!Number.isFinite(computedExpiry)) {
        return err(tokenClockError("computed token expiry was not finite"));
      }
      expiresAtMs = computedExpiry;
    }

    return ok({ token: asBearerToken(parsed.data.access_token), expiresAtMs });
  } catch (error) {
    const abort = classifyAbort(controller?.signal, error);
    if (abort === "timeout") {
      return err(mapTokenError("timeout", `after ${timeoutMs}ms`));
    }
    if (abort === "abort") {
      return err(mapTokenError("abort", "request cancelled"));
    }
    // The fetch seam saw Basic auth and the credentials; its rejection text may
    // reflect either, so it is discarded.
    return err(mapTokenError("network", `request failed contacting ${tokenEndpointOrigin(auth.tokenUrl)}`));
  } finally {
    if (timer != null) clearTimeout(timer);
    if (onExternalAbort && externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
  }
};

interface TokenProviderDeps {
  readonly auth: AuthConfig;
  readonly fetch: FetchLike;
  /** Epoch-ms clock; defaults to `Date.now`. */
  readonly now?: (() => number) | undefined;
  /** Default mint timeout when `auth.timeoutMs` is absent. */
  readonly defaultTimeoutMs?: number | undefined;
}

const isTokenFresh = (entry: CachedToken, now: () => number): Result<boolean, FrameworkError> => {
  if (entry.expiresAtMs === null) return ok(true);
  const clock = readTokenClock(now);
  return clock.ok ? ok(entry.expiresAtMs > clock.value) : err(clock.error);
};

type RefreshResult = Result<CachedToken, FrameworkError>;

/**
 * Wait for a shared refresh; a caller's `signal` stops only its own wait, so
 * one aborted request cannot poison unrelated waiters.
 */
const awaitRefresh = (
  pending: Promise<RefreshResult>,
  signal: AbortSignal | undefined,
): Promise<RefreshResult> => {
  if (signal === undefined) return pending;
  if (signal.aborted) return Promise.resolve(err(mapTokenError("abort", "request cancelled")));

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: RefreshResult): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = (): void => finish(err(mapTokenError("abort", "request cancelled")));
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(finish);
  });
};

interface TokenCache {
  readonly peek: () => CachedToken | null;
  readonly refresh: () => Promise<RefreshResult>;
  readonly invalidate: () => void;
}

/** The cached token and the single-flight refresh are the only mutable state; neither escapes. */
const createTokenCache = (mint: () => Promise<RefreshResult>): TokenCache => {
  let cached: CachedToken | null = null;
  let inflight: Promise<RefreshResult> | null = null;
  // Bumped by `invalidate()`. A mint writes `cached` only if the generation is
  // unchanged since it started, so an invalidate during an in-flight mint wins
  // instead of the mint resurrecting the dropped token.
  let generation = 0;

  const refresh = (): Promise<RefreshResult> => {
    if (inflight) return inflight;
    const startedGeneration = generation;
    const p = mint()
      .then((result) => {
        if (result.ok && generation === startedGeneration) cached = result.value;
        return result;
      })
      .finally(() => {
        inflight = null;
      });
    inflight = p;
    return p;
  };

  const invalidate = (): void => {
    cached = null;
    generation += 1;
  };

  return { peek: () => cached, refresh, invalidate };
};

/** Build a boot-scoped `TokenProvider`. */
export const createTokenProvider = (deps: TokenProviderDeps): TokenProvider => {
  const now = deps.now ?? (() => Date.now());
  const cache = createTokenCache(() => mintToken(deps.auth, deps.fetch, now, deps.defaultTimeoutMs));

  return {
    get: async (signal?: AbortSignal): Promise<Result<BearerToken, FrameworkError>> => {
      const cached = cache.peek();
      if (cached) {
        const freshness = isTokenFresh(cached, now);
        if (!freshness.ok) return err(freshness.error);
        if (freshness.value) return ok(cached.token);
      }
      const result = await awaitRefresh(cache.refresh(), signal);
      return result.ok ? ok(result.value.token) : err(result.error);
    },

    probe: async (signal?: AbortSignal): Promise<Result<void, FrameworkError>> => {
      const result = await mintToken(
        deps.auth,
        deps.fetch,
        now,
        deps.defaultTimeoutMs,
        signal,
      );
      return result.ok ? ok(undefined) : err(result.error);
    },

    invalidate: cache.invalidate,
  };
};

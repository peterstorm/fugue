/**
 * Microsoft Graph app-only token provider (client credentials, v2.0 endpoint)
 * for the `@fuguejs/ms-graph` adapter's `getAccessToken` seam: fetch on
 * demand, cache until shortly before expiry, single-flight so concurrent reads
 * share one token request. No env, global fetch or wall clock unless defaulted.
 *
 * Failures carry the HTTP status and endpoint host only: token-endpoint error
 * bodies can echo the request, including the client secret.
 */

export interface TokenEndpointResponse {
  readonly status: number;
  json(): Promise<unknown>;
}

export type TokenFetch = (
  url: string,
  init: {
    readonly method: "POST";
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
    readonly signal?: AbortSignal;
    readonly redirect?: RequestRedirect;
  },
) => Promise<TokenEndpointResponse>;

export interface MsGraphTokenProviderConfig {
  readonly tenantId: string;
  readonly clientId: string;
  readonly clientSecret: string;
  /** Override for sovereign clouds / tests. */
  readonly tokenUrl?: string | undefined;
  /** A sovereign-cloud host entry derives the matching `<origin>/.default`. */
  readonly scope?: string | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly refreshLeadMs?: number;
  readonly fetchImpl?: TokenFetch;
  readonly now?: () => number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_REFRESH_LEAD_MS = 60_000;
const DEFAULT_SCOPE = "https://graph.microsoft.com/.default";
const FALLBACK_LIFETIME_MS = 3_600_000; // v2.0 always sends expires_in; 1 h keeps the cache honest
const defaultTokenUrl = (tenantId: string): string =>
  `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`;

/**
 * The token's lifetime in ms: absent falls back to an hour; anything but a
 * positive finite number of seconds is malformed (undefined), since a token
 * already expired on arrival could never be served from the cache.
 */
const lifetimeMsOf = (expiresIn: unknown): number | undefined => {
  if (expiresIn === undefined) return FALLBACK_LIFETIME_MS;
  return typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : undefined;
};

/** One field of an untrusted JSON body; undefined when the body is not an object. */
const fieldOf = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

interface CachedToken {
  readonly accessToken: string;
  readonly expiresAtMs: number;
}

/** Throws on any acquisition failure: the adapter maps a throw to a retriable `transient` FrameworkError. */
export const createMsGraphTokenProvider = (
  config: MsGraphTokenProviderConfig,
): (() => Promise<string>) => {
  const tokenUrl = config.tokenUrl ?? defaultTokenUrl(config.tenantId);
  const scope = config.scope ?? DEFAULT_SCOPE;
  const timeoutMs = config.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const refreshLeadMs = config.refreshLeadMs ?? DEFAULT_REFRESH_LEAD_MS;
  const fetchImpl: TokenFetch =
    config.fetchImpl ??
    (async (url, init) => {
      const r = await fetch(url, init);
      return { status: r.status, json: () => r.json() };
    });
  const now: () => number = config.now ?? Date.now;
  const endpointHost = tokenUrl.split("/")[2] ?? "token endpoint";

  let cached: CachedToken | undefined;
  let inflight: Promise<string> | undefined;

  const doFetch = async (): Promise<string> => {
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: config.clientId,
      client_secret: config.clientSecret,
      scope,
    }).toString();
    let res: TokenEndpointResponse;
    try {
      res = await fetchImpl(tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error",
      });
    } catch {
      // A transport error may echo the form body, credentials included: keep only the endpoint host.
      throw new Error(`MS Graph token request to ${endpointHost} failed`);
    }
    if (res.status !== 200) {
      throw new Error(`MS Graph token endpoint ${endpointHost} returned ${res.status}`);
    }
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      // A parser error can echo the POST body: keep only the endpoint host.
      throw new Error(`MS Graph token endpoint ${endpointHost} returned a non-JSON body`);
    }
    const rawToken = fieldOf(json, "access_token");
    const accessToken = typeof rawToken === "string" ? rawToken : "";
    if (accessToken.length === 0) {
      throw new Error(`MS Graph token endpoint ${endpointHost} returned no access_token`);
    }
    const expiresInMs = lifetimeMsOf(fieldOf(json, "expires_in"));
    if (expiresInMs === undefined) {
      throw new Error(`MS Graph token endpoint ${endpointHost} returned a malformed expires_in`);
    }
    cached = { accessToken, expiresAtMs: now() + expiresInMs };
    return accessToken;
  };

  return async (): Promise<string> => {
    if (cached !== undefined && now() + refreshLeadMs < cached.expiresAtMs) {
      return cached.accessToken;
    }
    // A failure clears the in-flight guard but not the cache: a still-valid token stays usable.
    if (inflight !== undefined) return inflight;
    inflight = doFetch().finally(() => {
      inflight = undefined;
    });
    return inflight;
  };
};

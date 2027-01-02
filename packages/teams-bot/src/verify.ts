/**
 * Production Bot Framework token verifier: verifies the inbound bearer JWT
 * against the Bot Framework JWKS (from its OpenID metadata), enforcing issuer,
 * audience (the bot's app id) and an asymmetric algorithm allowlist. Fails
 * closed: any token problem is `invalid`; a JWKS/metadata fetch failure is
 * `unavailable` (503, retriable). `jose` is imported dynamically, on the first
 * token verification, so a host that gets none never loads it.
 */

import { z } from "zod";
import { err, ok } from "./result.js";
import type { Result } from "./result.js";
import { safeErrorMessage } from "./logging.js";
import { joseFaultKind } from "./jose-fault.js";
import { lazyJwks } from "./lazy-jwks.js";
import type { BotAuthError, VerifiedBotOf, VerifyBotToken } from "./ports.js";

const BOT_ISSUER = "https://api.botframework.com";
const DEFAULT_OPENID_CONFIG_URL = "https://login.botframework.com/v1/.well-known/openidconfiguration";
/** Pinned: defence-in-depth against HS256/`alg:none` confusion, not relying on the JWKS resolver alone. */
const BOT_TOKEN_ALGS = ["RS256"] as const;
const CLOCK_TOLERANCE = "60s";
const KEY_FETCH_TIMEOUT_MS = 5_000;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const openIdMetadataSchema = z.object({ jwks_uri: z.string() });

/** A fetch implementation compatible with the platform and with jose's remote JWKS fetch. */
export type BotFetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Why one request found the signing keys out of reach; never carries the token. */
export type SigningKeysUnavailable = Readonly<{
  readonly step: "metadata" | "key-set";
  readonly reason: string;
}>;

export interface BotTokenVerifierOptions {
  /** Injected HTTP transport for metadata and key-set fetches; defaults to the global fetch at call time. */
  readonly fetch?: BotFetch | undefined;
  /** Injected clock in epoch milliseconds (token time checks); defaults to `Date.now`. */
  readonly clock?: (() => number) | undefined;
  readonly openIdMetadataUrl?: string | undefined;
  readonly onKeysUnavailable?: ((failure: SigningKeysUnavailable) => void) | undefined;
}

/** Exported for tests. */
export const bearer = (authHeader: string | undefined): string | null => {
  if (!authHeader) return null;
  const m = /^Bearer (.+)$/i.exec(authHeader.trim());
  return m ? m[1]! : null;
};

type Verify = (token: string, audience: string) => Promise<Result<void, BotAuthError>>;

type RemoteJwksOptions = {
  readonly headers: Headers;
  readonly method: "GET";
  readonly redirect: "manual";
  readonly signal: AbortSignal;
};

type RemoteJwks = (protectedHeader: unknown, token: unknown) => Promise<unknown>;

const fetchOpenIdMetadata = async (deps: BotTokenVerifierOptions): Promise<{ readonly jwks_uri: string }> => {
  const metadataUrl = deps.openIdMetadataUrl ?? DEFAULT_OPENID_CONFIG_URL;
  const fetchMetadata: BotFetch = deps.fetch ?? ((url, init) => fetch(url, init));
  let meta: Response;
  try {
    meta = await fetchMetadata(metadataUrl, {
      method: "GET",
      signal: AbortSignal.timeout(KEY_FETCH_TIMEOUT_MS),
    });
  } catch (e) {
    throw new Error(`openid metadata unreachable: ${safeErrorMessage(e)}`);
  }
  if (!meta.ok) throw new Error(`openid metadata HTTP ${meta.status}`);
  const raw: unknown = await meta.json().catch((e: unknown) => {
    throw new Error(`openid metadata not JSON: ${safeErrorMessage(e)}`);
  });
  const metadata = openIdMetadataSchema.safeParse(raw);
  if (!metadata.success) throw new Error("openid metadata missing jwks_uri");
  return metadata.data;
};

const createRemoteJwks = async (deps: BotTokenVerifierOptions): Promise<RemoteJwks> => {
  const jose = await import("jose");
  const metadata = await fetchOpenIdMetadata(deps);
  const injectedFetch = deps.fetch;
  const remoteJwks = jose.createRemoteJWKSet(new URL(metadata.jwks_uri), {
    ...(injectedFetch !== undefined
      ? { [jose.customFetch]: (url: string, options: RemoteJwksOptions) => injectedFetch(url, options) }
      : {}),
  });
  return (protectedHeader, token) => remoteJwks(protectedHeader as never, token as never);
};

const createVerify = (deps: BotTokenVerifierOptions = {}): Verify => {
  // Single-flight, reset on failure (`lazyJwks`); `jose` refreshes keys on rotation.
  const getJwks = lazyJwks(async () => createRemoteJwks(deps));

  return async (token, audience) => {
    let jwks: RemoteJwks;
    try {
      jwks = await getJwks();
    } catch (e) {
      const reason = safeErrorMessage(e);
      deps.onKeysUnavailable?.({ step: "metadata", reason });
      return err({ kind: "unavailable", reason: `JWKS unavailable: ${reason}` });
    }

    try {
      const jose = await import("jose");
      const currentDate = deps.clock === undefined ? undefined : new Date(deps.clock());
      await jose.jwtVerify(token, jwks as never, {
        issuer: BOT_ISSUER,
        audience,
        algorithms: [...BOT_TOKEN_ALGS],
        clockTolerance: CLOCK_TOLERANCE,
        ...(currentDate !== undefined ? { currentDate } : {}),
      });
      return ok(undefined);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      const kind = joseFaultKind(e);
      if (kind === "unavailable") deps.onKeysUnavailable?.({ step: "key-set", reason });
      return err({ kind, reason });
    }
  };
};

const NO_BEARER: BotAuthError = { kind: "invalid", reason: "missing or malformed Authorization bearer token" };

/** `appId`: the audience the inbound token must carry. */
export const createBotTokenVerifier = (
  { appId }: { readonly appId: string },
  deps?: BotTokenVerifierOptions,
): VerifyBotToken => {
  const verify = createVerify(deps);
  return async (authHeader) => {
    const token = bearer(authHeader);
    return token === null ? err(NO_BEARER) : verify(token, appId);
  };
};

/** Unverified: only good for choosing the audience to verify against. */
const claimedBot = async (token: string): Promise<string | undefined> => {
  const jose = await import("jose");
  try {
    const raw: unknown = jose.decodeJwt(token).aud;
    if (typeof raw !== "string" || !GUID.test(raw)) return undefined;
    return raw.toLowerCase();
  } catch {
    // unread-failure: a malformed token names no bot and is refused by the verifier
    return undefined;
  }
};

export const createVerifiedBotOf = (deps?: BotTokenVerifierOptions): VerifiedBotOf => {
  const verify = createVerify(deps);
  return async (authHeader) => {
    const token = bearer(authHeader);
    if (token === null) return err(NO_BEARER);
    const appId = await claimedBot(token);
    if (appId === undefined) return err({ kind: "invalid", reason: "the token names no bot" });
    const verified = await verify(token, appId);
    return verified.ok ? ok(appId) : verified;
  };
};

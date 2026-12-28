/**
 * Production Bot Framework token verifier (ADR-0060): verifies the inbound
 * bearer JWT against the Bot Framework JWKS (from its OpenID metadata),
 * enforcing issuer, audience (the bot's app id) and an asymmetric algorithm
 * allowlist. Fails closed: any token problem is `invalid`; a JWKS/metadata
 * fetch failure is `unavailable` (503, retriable) so a key-rotation window does
 * not look like a forged token. `jose` is imported dynamically, on the first
 * message with a bearer token, so a host that gets none never loads it.
 */

import { lazyJwks } from "../../../adapters/lazy-jwks.js";
import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { z } from "zod";
import { parseEntraClientId } from "../../../domain/entra-guid.js";
import type { EntraClientId } from "../../../domain/run-authority-contract.js";
import type { BotAuthError, VerifiedBotOf, VerifyBotToken } from "./ports.js";

const BOT_ISSUER = "https://api.botframework.com";
const OPENID_CONFIG_URL = "https://login.botframework.com/v1/.well-known/openidconfiguration";
/** Pinned: defence-in-depth against HS256/`alg:none` confusion, not relying on the JWKS resolver alone. */
const BOT_TOKEN_ALGS = ["RS256"] as const;
const CLOCK_TOLERANCE = "60s";

const openIdMetadataSchema = z.object({ jwks_uri: z.string() });

/** Exported for tests. */
export const bearer = (authHeader: string | undefined): string | null => {
  if (!authHeader) return null;
  const m = /^Bearer (.+)$/i.exec(authHeader.trim());
  return m ? m[1]! : null;
};

/**
 * `createRemoteJWKSet` fetches the JWKS lazily inside `jwtVerify`, so a JWKS
 * outage surfaces here and must be `unavailable` (503), not `invalid` (401):
 * a timeout, or the generic error jose throws for a non-200 or non-JSON answer
 * (every fault of the token itself has a code of its own). Only clear infra
 * signals map to `unavailable`; everything else fails closed.
 * Exported for tests.
 */
export const classifyJoseError = (e: unknown): BotAuthError["kind"] => {
  const code = (e as { code?: unknown })?.code;
  const name = (e as { name?: unknown })?.name;
  const message = e instanceof Error ? e.message : String(e);
  const isJwksAnswerFault = code === "ERR_JOSE_GENERIC" || code === "ERR_JWKS_INVALID";
  const isJwksTimeout = code === "ERR_JWKS_TIMEOUT" || name === "JWKSTimeout";
  // Bun/Node `fetch` rejects with a TypeError ("fetch failed") on a network
  // fault; jose lets it propagate out of the lazy JWKS fetch.
  const isFetchFailure = e instanceof TypeError || /fetch failed|network|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|timed? ?out/i.test(message);
  return isJwksAnswerFault || isJwksTimeout || isFetchFailure ? "unavailable" : "invalid";
};

type Verify = (token: string, audience: EntraClientId) => Promise<Result<void, BotAuthError>>;

const createVerify = (): Verify => {
  // Single-flight, reset on failure (`lazyJwks`); `jose` refreshes keys on rotation.
  const getJwks = lazyJwks(async () => {
    const jose = await import("jose");
    const meta = await fetch(OPENID_CONFIG_URL);
    if (!meta.ok) throw new Error(`openid metadata HTTP ${meta.status}`);
    const raw: unknown = await meta.json();
    const metadata = openIdMetadataSchema.safeParse(raw);
    if (!metadata.success) throw new Error("openid metadata missing jwks_uri");
    // A wrapper, not `as unknown as`: if jose's resolver shape drifts, this fails to compile.
    const remoteJwks = jose.createRemoteJWKSet(new URL(metadata.data.jwks_uri));
    return (protectedHeader, token) => remoteJwks(protectedHeader as never, token as never);
  });

  return async (token, audience) => {
    let jwks: (p: unknown, t: unknown) => Promise<unknown>;
    try {
      jwks = await getJwks();
    } catch (e) {
      return err({ kind: "unavailable", reason: `JWKS unavailable: ${e instanceof Error ? e.message : String(e)}` });
    }

    try {
      const jose = await import("jose");
      await jose.jwtVerify(token, jwks as never, {
        issuer: BOT_ISSUER,
        audience,
        algorithms: [...BOT_TOKEN_ALGS],
        clockTolerance: CLOCK_TOLERANCE,
      });
      return ok(undefined);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      return err({ kind: classifyJoseError(e), reason });
    }
  };
};

const NO_BEARER: BotAuthError = { kind: "invalid", reason: "missing or malformed Authorization bearer token" };

/** `appId`: the audience the inbound token must carry. */
export const createBotTokenVerifier = ({ appId }: { readonly appId: EntraClientId }): VerifyBotToken => {
  const verify = createVerify();
  return async (authHeader) => {
    const token = bearer(authHeader);
    return token === null ? err(NO_BEARER) : verify(token, appId);
  };
};

/** Unverified: only good for choosing the audience to verify against. */
const claimedBot = async (token: string): Promise<EntraClientId | undefined> => {
  const jose = await import("jose");
  try {
    const appId = parseEntraClientId(jose.decodeJwt(token).aud);
    return appId.ok ? appId.value : undefined;
  } catch {
    // Not a JWT: it names no bot.
    return undefined;
  }
};

export const createVerifiedBotOf = (): VerifiedBotOf => {
  const verify = createVerify();
  return async (authHeader) => {
    const token = bearer(authHeader);
    if (token === null) return err(NO_BEARER);
    const appId = await claimedBot(token);
    if (appId === undefined) return err({ kind: "invalid", reason: "the token names no bot" });
    const verified = await verify(token, appId);
    return verified.ok ? ok(appId) : verified;
  };
};

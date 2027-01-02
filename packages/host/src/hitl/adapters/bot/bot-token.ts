/**
 * App-only tokens for the bot's app (client_credentials), each cached until
 * shortly before it expires. The bot's credential (`bot-credential.ts`) is
 * never logged.
 */

import { ok, err, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { z } from "zod";
import { thrownNameOf } from "../../../adapters/token-endpoint-call.js";
import type { BotCredential } from "../../../domain/bot-credential.js";
import { tokenRefusalOf } from "../../../domain/token-refusal.js";
import type { LogPort } from "../../../ports.js";
import type { BotTokenUnavailable } from "../../ports.js";
import { clientProofOf, describeUnusableCertificate } from "./bot-credential.js";

/** The bot's app, and where it signs in. */
export interface BotSignIn {
  readonly appId: string;
  readonly credential: BotCredential;
  /**
   * Token endpoint. Default is the multi-tenant Bot Framework login. For a
   * single-tenant bot, pass `https://login.microsoftonline.com/<tenant>/oauth2/v2.0/token`.
   */
  readonly tokenUrl?: string;
}

interface BotTokenConfig extends BotSignIn {
  /** The resource the token is for, as `<resource>/.default`. */
  readonly scope: string;
  /** How long one request may take, its answer included. Default: 30000. */
  readonly timeoutMs?: number;
  /** Defaults to `Date.now`. */
  readonly now?: () => number;
}

export interface BotTokenSource {
  readonly read: () => Promise<Result<string, BotTokenUnavailable>>;
  /** The resource refused `token`: the next read signs in again, unless another read already has. */
  readonly drop: (token: string) => void;
}

const DEFAULT_TOKEN_URL = "https://login.microsoftonline.com/botframework.com/oauth2/v2.0/token";
const DEFAULT_TIMEOUT_MS = 30_000;

const tokenResponseSchema = z.object({
  access_token: z.string(),
  // A non-positive value would mint a permanently stale grant; a non-integer/Infinity a never-expiring one.
  expires_in: z.number().int().positive(),
});

type TokenResponse = z.infer<typeof tokenResponseSchema>;

type TokenGrant = { readonly token: string; readonly expiresAtMs: number };

/**
 * Refresh 60s early, capped at half the lifetime: a token with `expires_in < 60`
 * would otherwise be stale on write and refetched on every call.
 */
const grantFrom = (response: TokenResponse, nowMs: number): TokenGrant => {
  const skewSeconds = Math.min(60, response.expires_in / 2);
  return {
    token: response.access_token,
    expiresAtMs: nowMs + (response.expires_in - skewSeconds) * 1000,
  };
};

const unavailable = (reason: string): Result<never, BotTokenUnavailable> => err({ kind: "bot-token-unavailable", reason });

/** The refusal's codes, which tell a certificate Entra does not know from an outage; empty when the answer names none. */
const refusalSuffixOf = async (res: Response): Promise<string> => {
  const body: unknown = await res.json().catch(() => undefined); // unread-failure: a non-JSON refusal body names no codes
  const { error, errorCodes } = tokenRefusalOf(body);
  const codes = [...(error === undefined ? [] : [error]), ...errorCodes.map((code) => `AADSTS${code}`)];
  return codes.length === 0 ? "" : ` (${codes.join(", ")})`;
};

const fetchTokenResponse = async (config: BotTokenConfig, nowMs: number, logger?: LogPort): Promise<Result<TokenResponse, BotTokenUnavailable>> => {
  const { appId, credential, tokenUrl = DEFAULT_TOKEN_URL, scope, timeoutMs } = config;
  const proof = await clientProofOf(credential, { appId, tokenUrl }, nowMs, logger);
  if (!proof.ok) return unavailable(`bot token: ${describeUnusableCertificate(proof.error)}`);
  const body = new URLSearchParams({ grant_type: "client_credentials", client_id: appId, ...proof.value, scope });
  let res: Response;
  try {
    res = await fetch(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(timeoutMs ?? DEFAULT_TIMEOUT_MS),
      redirect: "error",
    });
  } catch (e) {
    return unavailable(`bot token fetch: ${safeErrorMessage(e)}`);
  }
  if (!res.ok) return unavailable(`bot token endpoint HTTP ${res.status}${await refusalSuffixOf(res)}`);
  let raw: unknown;
  try {
    // A malformed 200 body is a value, not an `onHumanReview` hook crash (which
    // would burn the hook retry budget).
    raw = await res.json();
  } catch (e) {
    return unavailable(`bot token response not valid JSON (${thrownNameOf(e)})`);
  }
  const parsed = tokenResponseSchema.safeParse(raw);
  return parsed.success ? ok(parsed.data) : unavailable("bot token response missing access_token/expires_in");
};

export const createBotTokenSource = (config: BotTokenConfig, logger?: LogPort): BotTokenSource => {
  const now = config.now ?? Date.now;
  let cached: TokenGrant | null = null;
  return {
    read: async () => {
      if (cached !== null && now() < cached.expiresAtMs) return ok(cached.token);
      const response = await fetchTokenResponse(config, now(), logger);
      if (!response.ok) return response;
      cached = grantFrom(response.value, now());
      return ok(cached.token);
    },
    drop: (token) => {
      if (cached?.token === token) cached = null;
    },
  };
};

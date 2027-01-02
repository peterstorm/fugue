/** Why a token endpoint refused, as far as its answer may be repeated: closed codes, never its text. */

import { z } from "zod";

const OAUTH_ERROR_CODES: ReadonlySet<unknown> = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "invalid_resource",
  "access_denied",
  "interaction_required",
  "consent_required",
  "login_required",
  "temporarily_unavailable",
  "server_error",
]);

export type OAuthErrorCode =
  | "invalid_request"
  | "invalid_client"
  | "invalid_grant"
  | "unauthorized_client"
  | "unsupported_grant_type"
  | "invalid_scope"
  | "invalid_resource"
  | "access_denied"
  | "interaction_required"
  | "consent_required"
  | "login_required"
  | "temporarily_unavailable"
  | "server_error";

const isOAuthErrorCode = (value: unknown): value is OAuthErrorCode => OAUTH_ERROR_CODES.has(value);

export type TokenRefusal = { readonly error?: OAuthErrorCode; readonly errorCodes: readonly number[] };

const refusalSchema = z
  .object({ error: z.unknown().optional(), error_codes: z.array(z.unknown()).catch([]) })
  .catch({ error_codes: [] });

/** Total: every body is some refusal. */
export const tokenRefusalOf = (body: unknown): TokenRefusal => {
  const { error, error_codes } = refusalSchema.parse(body);
  const errorCodes = error_codes.filter((entry): entry is number => typeof entry === "number");
  return isOAuthErrorCode(error) ? { error, errorCodes } : { errorCodes };
};

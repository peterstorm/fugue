/**
 * Why a token endpoint refused, as far as its answer may be repeated: an OAuth
 * error code of the closed set and Entra's numeric codes, never its text.
 */

import { z } from "zod";
import type { OAuthErrorCode } from "./capability-authority-contract.js";
import { isOAuthErrorCode } from "./oauth-error-code.js";

export type TokenRefusal = { readonly error?: OAuthErrorCode; readonly errorCodes: readonly number[] };

/** Entra leaves out what does not apply. A body that is no object has neither field. */
const refusalSchema = z
  .object({ error: z.unknown().optional(), error_codes: z.array(z.unknown()).catch([]) })
  .catch({ error_codes: [] });

/** Total: every body is some refusal. */
export const tokenRefusalOf = (body: unknown): TokenRefusal => {
  const { error, error_codes } = refusalSchema.parse(body);
  const errorCodes = error_codes.filter((entry): entry is number => typeof entry === "number");
  return isOAuthErrorCode(error) ? { error, errorCodes } : { errorCodes };
};

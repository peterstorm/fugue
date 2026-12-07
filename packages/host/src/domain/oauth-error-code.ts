/**
 * The one guard of the closed OAuthErrorCode set (capability-authority-contract.ts):
 * pure. A token endpoint's `error` is wire data, carried only once this guard
 * holds; any other value is never carried.
 */

import type { OAuthErrorCode } from "./capability-authority-contract.js";

/** Every code, listed once as itself: `satisfies` refuses a missing, an extra or a misspelt code. */
const OAUTH_ERROR_CODES: ReadonlySet<unknown> = new Set(
  Object.values({
    invalid_request: "invalid_request",
    invalid_client: "invalid_client",
    invalid_grant: "invalid_grant",
    unauthorized_client: "unauthorized_client",
    unsupported_grant_type: "unsupported_grant_type",
    invalid_scope: "invalid_scope",
    invalid_resource: "invalid_resource",
    access_denied: "access_denied",
    interaction_required: "interaction_required",
    consent_required: "consent_required",
    login_required: "login_required",
    temporarily_unavailable: "temporarily_unavailable",
    server_error: "server_error",
  } as const satisfies { readonly [C in OAuthErrorCode]: C }),
);

/** Set membership, so a name an object inherits (`toString`, `__proto__`) is no code. */
export const isOAuthErrorCode = (value: unknown): value is OAuthErrorCode => OAUTH_ERROR_CODES.has(value);

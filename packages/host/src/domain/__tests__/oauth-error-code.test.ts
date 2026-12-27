/**
 * Tests for oauth-error-code.ts: the one guard of the closed OAuthErrorCode set.
 *
 * - every code of the closed set is recognised
 * - anything else is not: a non-string, an unknown or near-miss code, a
 *   differently-cased code, and the names an object inherits from its prototype
 * - property: isOAuthErrorCode holds iff the value is one of the listed codes
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { isOAuthErrorCode } from "../oauth-error-code.js";
import type { OAuthErrorCode } from "../capability-authority-contract.js";

/** The closed set, listed independently of the module: `satisfies` refuses a missing or an extra code. */
const CODES = Object.keys({
  invalid_request: true,
  invalid_client: true,
  invalid_grant: true,
  unauthorized_client: true,
  unsupported_grant_type: true,
  invalid_scope: true,
  invalid_resource: true,
  access_denied: true,
  interaction_required: true,
  consent_required: true,
  login_required: true,
  temporarily_unavailable: true,
  server_error: true,
} as const satisfies { readonly [C in OAuthErrorCode]: true });

const NOT_CODES: readonly unknown[] = [
  undefined,
  null,
  0,
  true,
  {},
  ["invalid_grant"],
  { toString: () => "invalid_grant" },
  "",
  "invalid",
  "invalid_grant ",
  " invalid_grant",
  "INVALID_GRANT",
  "Invalid_Grant",
  "invalid-grant",
  "slow_down",
  "authorization_pending",
  "toString",
  "constructor",
  "hasOwnProperty",
  "__proto__",
  "valueOf",
];

describe("isOAuthErrorCode", () => {
  test.each(CODES)("recognises %s", (code) => {
    expect(isOAuthErrorCode(code)).toBe(true);
  });

  test("recognises nothing outside the closed set, prototype names included", () => {
    for (const value of NOT_CODES) expect(isOAuthErrorCode(value)).toBe(false);
  });

  test("property: holds iff the value is one of the listed codes", async () => {
    const known = new Set<unknown>(CODES);
    await fc.assert(
      fc.property(fc.oneof(fc.constantFrom(...CODES), fc.string(), fc.anything()), (value) => {
        expect(isOAuthErrorCode(value)).toBe(known.has(value));
      }),
    );
  });
});

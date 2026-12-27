// token-refusal.test.ts — what of a token endpoint's refusal may be repeated:
// closed OAuth codes and numbers, whatever the body is.

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { isOAuthErrorCode } from "../oauth-error-code.js";
import { tokenRefusalOf } from "../token-refusal.js";

describe("tokenRefusalOf", () => {
  it.each([
    ["Entra's refusal", { error: "invalid_client", error_description: "text", error_codes: [700027, 7000222] }, { error: "invalid_client", errorCodes: [700027, 7000222] }],
    ["a code outside the set", { error: "made_up", error_codes: [1] }, { errorCodes: [1] }],
    ["codes that are no numbers", { error: "invalid_client", error_codes: ["700027", 5, null] }, { error: "invalid_client", errorCodes: [5] }],
    ["codes that are no list", { error: "invalid_client", error_codes: "700027" }, { error: "invalid_client", errorCodes: [] }],
    ["no body", undefined, { errorCodes: [] }],
  ] as const)("reads %s", (_case, body, refusal) => {
    expect(tokenRefusalOf(body)).toEqual({ ...refusal, errorCodes: [...refusal.errorCodes] });
  });

  it("answers any body, and repeats only known codes and numbers", async () => {
    await fc.assert(fc.property(fc.anything(), (body) => {
      const { error, errorCodes, ...rest } = tokenRefusalOf(body);
      return Object.keys(rest).length === 0 && (error === undefined || isOAuthErrorCode(error)) && errorCodes.every((code) => typeof code === "number");
    }));
  });
});

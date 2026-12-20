// `AadstsCode` — an Entra AADSTS error code (AADSTS700212 is 700212), carried
// on a `federation-rejected` cause for the operator (ADR-0114); fugue's host
// does not show it to callers (ADR-0112). Only the number is kept, never the
// error description; `parseAadstsCode` is the one builder.

import { z } from "zod";

declare const __aadstsCodeBrand: unique symbol;

/** An AADSTS code read by {@link parseAadstsCode}: a positive safe integer. */
export type AadstsCode = number & { readonly [__aadstsCodeBrand]: void };

/** `code` as an AadstsCode, or `undefined` when it is not a positive safe integer. Pure; idempotent. */
export const parseAadstsCode = (code: number): AadstsCode | undefined =>
  Number.isSafeInteger(code) && code > 0 ? (code as AadstsCode) : undefined;

/** An AADSTS code on the wire: a number `parseAadstsCode` accepts, else the parse fails. */
export const aadstsCodeSchema: z.ZodType<AadstsCode, number> = z.number().transform((code, context) => {
  const parsed = parseAadstsCode(code);
  if (parsed !== undefined) return parsed;
  context.addIssue({ code: "custom", message: "not an AADSTS code" });
  return z.NEVER;
});

/** `T` with its `aadsts` key omitted, distributive over a union: what a caller may read of a value that carries Entra's code. */
export type WithoutAadsts<T> = T extends unknown ? Omit<T, "aadsts"> : never;

/**
 * `value` without its `aadsts` key, every other field kept. `kind` keeps the
 * constraint from being a weak type, so a variant with no code is accepted.
 */

export const omitAadsts = <T extends { readonly kind: string; readonly aadsts?: AadstsCode }>({ aadsts: _omitted, ...rest }: T): Omit<T, "aadsts"> =>
  rest;

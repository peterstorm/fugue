// `AadstsCode` — an Entra AADSTS error code, the number Entra puts in a token
// endpoint error's `error_codes` (AADSTS700212 is 700212). It rides on a
// `federation-rejected` cause (#73, ADR-0114) so the operator reading a failed
// run, its persisted record or a log line can tell which federation check
// Entra failed beyond the closed reason. A host decides whether its caller
// reads it; fugue's host does not (ADR-0112: a federation rejection is the
// operator's to fix).
//
// Only the number is ever kept, never the error description. A code is a
// positive safe integer; anything else is no code. `parseAadstsCode` is the one
// builder, and the persisted schema reads through it, so a fractional,
// non-positive, unsafe or textual value never survives recovery.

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

/**
 * A federation rejection's code as an own `aadsts` key, or no key at all.
 * `isFrameworkError` compares an error's own data exactly, so a cause with no
 * code must never hold an own `aadsts: undefined`: spread this in instead.
 */
export const aadstsField = (aadsts: AadstsCode | undefined): { readonly aadsts?: AadstsCode } =>
  aadsts === undefined ? {} : { aadsts };

/** `T` with its `aadsts` key omitted, distributive over a union: what a caller may read of a value that carries Entra's code. */
export type WithoutAadsts<T> = T extends unknown ? Omit<T, "aadsts"> : never;

/**
 * `value` with its `aadsts` key omitted and every other field kept, by key,
 * never by rebuilding it: a field added beside the code later rides along
 * unless it is omitted here too, a decision made in one place, never a silent
 * drop. The one omission of the code (the framework's caller-safe view,
 * callerSafeAuthorityUnavailable, applies it).
 */
export const omitAadsts = <T extends { readonly aadsts?: AadstsCode }>({ aadsts: _omitted, ...rest }: T): Omit<T, "aadsts"> => rest;

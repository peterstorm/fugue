/**
 * The readers every HostError snapshot parser shares (host-error.ts and
 * run-authority-refusal.ts): a snapshot is an untrusted, already-copied value
 * crossing the throwing HTTP seam, so each field is read through one of these,
 * never cast. Pure.
 */

import type { NonEmptyArray } from "./run-authority-contract.js";

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const isString = (value: unknown): value is string => typeof value === "string";

/** Every required key present, and no key outside the required and optional ones. */
export const hasExactOwnStringKeys = (
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean => {
  const allowed = new Set([...required, ...optional]);
  const actual = Object.keys(value);
  return required.every((key) => Object.hasOwn(value, key)) &&
    actual.every((key) => allowed.has(key));
};

/**
 * Rebuild a branded id from an untrusted wire value through its own smart
 * constructor — the only way a brand is minted at this authority boundary, so
 * an erased brand cannot be forged.
 */
export const parseBranded = <B>(
  parse: (raw: string) => { readonly ok: true; readonly value: B } | { readonly ok: false },
) => (value: unknown): B | undefined => {
  if (!isString(value)) return undefined;
  const parsed = parse(value);
  return parsed.ok ? parsed.value : undefined;
};

/** A typed array predicate: `Array.isArray` alone would widen `unknown` to `any[]`. */
export const isUnknownArray = (value: unknown): value is readonly unknown[] => Array.isArray(value);

/** A closed string union as data: every member, keyed by and mapped to itself. */
export type MemberTable<T extends string> = { readonly [K in T]: K };

/** A member of a closed union, answered with the table's own canonical literal, never the wire string. */
export const memberOf = <T extends string>(members: MemberTable<T>) => {
  const table: Readonly<Record<string, T>> = members;
  return (value: unknown): T | undefined =>
    isString(value) && Object.hasOwn(table, value) ? table[value] : undefined;
};

/** Every item parsed, at least one; a fresh frozen array. */
export const parseNonEmpty = <T>(
  value: unknown,
  parseItem: (item: unknown) => T | undefined,
): NonEmptyArray<T> | undefined => {
  if (!isUnknownArray(value)) return undefined;
  const parsed = value.map(parseItem);
  if (!parsed.every((item): item is T => item !== undefined)) return undefined;
  const [first, ...rest] = parsed;
  return first === undefined ? undefined : Object.freeze([first, ...rest]);
};

/**
 * The acceptance suites' parsing primitives, defined once: every support module
 * and acceptance file reads a Result, an object or a wire shape through these.
 */

import type { z } from "zod";

export const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The value of an ok Result; an error Result fails the testcase, naming `what` and the error. */
export const unwrap = <T, E>(r: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E }, what: string): T => {
  if (!r.ok) throw new Error(`${what}: ${JSON.stringify(r.error)}`);
  return r.value;
};

/** `raw` parsed by `schema`; a value of any other shape fails the testcase, naming `what`, every issue and the value. */
export const parseOrFail = <T>(schema: z.ZodType<T>, raw: unknown, what: string): T => {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`${what} does not have the decided shape: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}\n${JSON.stringify(raw)}`);
  }
  return parsed.data;
};

import { z } from "zod";
import { tryNodeId } from "./ids.js";

/** Wire schema of a branded id, parsed by the id's own smart constructor. */
export const persistedBrandedId = <T>(parse: (raw: string) => { readonly ok: true; readonly value: T } | { readonly ok: false }): z.ZodType<T> =>
  z.string().transform((value, context) => {
    const parsed = parse(value);
    if (parsed.ok) return parsed.value;
    context.addIssue({ code: "custom", message: "value is not a valid branded id" });
    return z.NEVER;
  });

export const PersistedNodeIdSchema = persistedBrandedId(tryNodeId);

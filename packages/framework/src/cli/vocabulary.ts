// Closed authoring vocabulary for the AuthoredDag pipeline. The bucketed-
// confidence channel must agree byte-for-byte across the authoring schema
// (`authored.ts`), codegen (`authored-codegen.ts`) and the compose system
// prompt (`compose.ts`); this module is their single source. No runtime
// imports: the `import type` is erased, so the dependency points one way.

import type { FieldSpec } from "./authored.js";

/**
 * Order matters: codegen emits `z.enum([...])` in this order, and an
 * explicitly authored `confidence` field must match it exactly.
 */
export const CONFIDENCE_BUCKET = ["high", "medium", "low"] as const;

/**
 * The `confidence` output field codegen injects on every LLM node, and the
 * exact shape an explicitly declared `confidence` field must carry. Deep-frozen
 * so a mutation of the shared singleton throws instead of corrupting consumers.
 */
export const CONFIDENCE_FIELD = Object.freeze({
  name: "confidence",
  type: Object.freeze({ kind: "enum" as const, values: Object.freeze([...CONFIDENCE_BUCKET]) }),
}) satisfies FieldSpec;

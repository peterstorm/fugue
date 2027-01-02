import { z } from "zod";
import { PersistedNodeIdSchema } from "./persisted-id.js";

/** One persisted difference between the manifest a checkpoint was stamped with and the live one. */
export const BehaviourChangeSchema = z.object({
  nodeId: PersistedNodeIdSchema,
  /** The manifest field; a mapped child's is prefixed `map.<childNodeId>.`. */
  field: z.string(),
  from: z.string(),
  to: z.string(),
  /** Present when the schema change is only a `z.enum` widening, so no stored value became outdated (#238). */
  widening: z.literal("enum").optional(),
});

/** Values are names or hashes, never prompt text. */
export type BehaviourChange = Readonly<z.infer<typeof BehaviourChangeSchema>>;

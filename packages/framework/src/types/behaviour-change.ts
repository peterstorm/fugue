import { z } from "zod";
import { type NodeId, tryNodeId } from "./ids.js";

/** Parses a stored node id. */
export const NodeIdSchema = z.custom<NodeId>((value) => typeof value === "string" && tryNodeId(value).ok);

/** One persisted difference between the manifest a checkpoint was stamped with and the live one. */
export const BehaviourChangeSchema = z.object({
  nodeId: NodeIdSchema,
  /** The manifest field; a mapped child's is prefixed `map.<childNodeId>.`. */
  field: z.string(),
  from: z.string(),
  to: z.string(),
});

/** Values are names or hashes, never prompt text. */
export type BehaviourChange = Readonly<z.infer<typeof BehaviourChangeSchema>>;

// SHA-256 dedup key injected into the state-machine kernel. Lives in the DAG
// runtime shell so the kernel stays runtime-agnostic: it owns the preimage only.

import { createHash } from "node:crypto";
import {
  transitionDedupPreimage,
  type TransitionOrdinal,
} from "../state-machine/transition-ordinal.js";

/**
 * Deterministic per-transition key: 16 hex chars of the SHA-256 of the kernel's
 * `transitionDedupPreimage`. A crash between `appendEvent` and `updateData`
 * restarts from the same ordinal and re-derives the same key, while a resumed
 * slice never re-derives an earlier one's. `[0-9a-f]` satisfies the file
 * journal's dedup-key grammar.
 */
export const sha256DedupKey = (
  ordinal: TransitionOrdinal,
  prevStateKey: string,
  event: unknown,
): string =>
  createHash("sha256")
    .update(transitionDedupPreimage(ordinal, prevStateKey, event))
    .digest("hex")
    .slice(0, 16);

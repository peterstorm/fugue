// The kernel's default dedup key: a bounded digest of the transition preimage.
// Every durable adapter's key grammar accepts it, so no caller has to know one.

import { createHash } from "node:crypto";
import { transitionDedupPreimage, type TransitionOrdinal } from "./transition-ordinal.js";

/**
 * Deterministic per-transition key: 16 hex chars of the SHA-256 of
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

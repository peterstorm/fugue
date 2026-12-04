// SHA-256 based dedup key — injected into the state-machine kernel by the DAG runtime shell.
// Lives in the DAG runtime shell (not state-machine/) so the kernel stays
// runtime-agnostic: the kernel owns the preimage, this module only digests it.

import { createHash } from "node:crypto";
import {
  transitionDedupPreimage,
  type TransitionOrdinal,
} from "../state-machine/transition-ordinal.js";

/**
 * Deterministic per-transition key: the first 16 hex chars of the SHA-256 of
 * the kernel's `transitionDedupPreimage` (the prior checkpoint's transition
 * ordinal, the prior `stateKey`, and the event type tag). Stamped on every
 * `appendEvent` call so adapters can dedup if the worker crashes between
 * `appendEvent` and `updateData` (the restart resumes from the same ordinal
 * and re-derives the same key), while a resumed slice — which continues from
 * a larger persisted ordinal — never re-derives an earlier slice's key.
 *
 * The digest is bounded and charset-safe (`[0-9a-f]`), as the file journal's
 * dedup-key grammar requires. 16 hex chars is plenty for collision resistance
 * within a single job's stream.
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

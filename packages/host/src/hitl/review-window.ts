/**
 * How long a review stays open, and how much longer its run is kept so that a
 * host can still end it and say so (ADR-0137). Pure.
 */

import { addDuration, epochMsOf } from "../domain/duration.js";
import type { DurationMs, EpochMs } from "../domain/primitives.js";
import type { RunMetadata } from "./types.js";

/**
 * One day. Redis forgets a record without telling anyone, so a run that expired
 * with its review would vanish. It outlives the review by this long: enough for
 * a host that was down when the review closed to come back and settle it.
 */
const SETTLE_WINDOW_SEC = 86_400;

/** The TTL of everything a durable run keeps in Redis, from its review window (`HITL_RUN_TTL_SEC`). */
export const runRetentionSecOf = (reviewWindowSec: number): number => reviewWindowSec + SETTLE_WINDOW_SEC;

/** Whether the run waits at a review whose window has passed. The window starts when the run parks. */
export const reviewWindowClosed = (
  { status, updatedAtMs }: Pick<RunMetadata, "status" | "updatedAtMs">,
  reviewWindow: DurationMs,
  nowMs: EpochMs,
): boolean => status.kind === "suspended" && nowMs >= addDuration(epochMsOf(updatedAtMs), reviewWindow);

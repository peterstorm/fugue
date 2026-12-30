/**
 * How long a review stays open, and how much longer its run is kept so that a
 * host can still end it and say so (ADR-0137). Pure.
 */

import type { NodeId } from "@fuguejs/framework";
import { addDuration, epochMsOf } from "../domain/duration.js";
import type { DurationMs, EpochMs } from "../domain/primitives.js";
import type { RunMetadata } from "./types.js";

/**
 * One day. Redis forgets a record without telling anyone, so a run that expired
 * with its review would vanish. It outlives the review by this long: enough for
 * a host that was down when the review closed to come back and settle it.
 */
const SETTLE_WINDOW_SEC = 86_400;

/**
 * The TTL of what a durable run keeps in Redis, from its review window
 * (`HITL_RUN_TTL_SEC`): its record, checkpoint, gates, card positions and spend.
 * A delegated credential in custody keeps its own, shorter expiry.
 */
export const runRetentionSecOf = (reviewWindowSec: number): number => reviewWindowSec + SETTLE_WINDOW_SEC;

/** When a review that opened at `sinceMs` closes. */
export const reviewClosesAt = (sinceMs: RunMetadata["updatedAtMs"], reviewWindow: DurationMs): EpochMs => addDuration(epochMsOf(sinceMs), reviewWindow);

type Suspension = Pick<RunMetadata, "status" | "updatedAtMs">;

const gateOf = ({ status }: Suspension): NodeId | undefined => (status.kind === "suspended" ? status.nodeId : undefined);

/** Whether two records read one status write: a run sent back into its gate is suspended there anew. */
export const sameSuspension = (a: Suspension, b: Suspension): boolean => gateOf(a) === gateOf(b) && a.updatedAtMs === b.updatedAtMs;

/** Whether the run waits at a review whose window has passed. It starts when the run parks, and is the one configured now: a changed setting applies to runs already waiting. */
export const reviewWindowClosed = (
  { status, updatedAtMs }: Suspension,
  reviewWindow: DurationMs,
  nowMs: EpochMs,
): boolean => status.kind === "suspended" && nowMs >= reviewClosesAt(updatedAtMs, reviewWindow);

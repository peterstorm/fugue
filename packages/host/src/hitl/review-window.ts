/**
 * How long a review stays open, and how much longer its run is kept so that a
 * host can still end it and say so (ADR-0137). Pure.
 */

import type { NodeId, ReviewWindowMs } from "@fuguejs/framework";
import { addDuration, durationOfMs, epochMsOf } from "../domain/duration.js";
import type { DurationMs, EpochMs } from "../domain/primitives.js";
import type { SuspendedStatus } from "./run-status.js";
import type { RunMetadata } from "./types.js";

/**
 * One day. Redis forgets a record without telling anyone, so a run that expired
 * with its review would vanish. It outlives the longest review the host allows
 * by this long: enough for a host that was down when the review closed to come
 * back and settle it. A gate's own, shorter deadline does not shorten it.
 */
const SETTLE_WINDOW_SEC = 86_400;

/**
 * The TTL of what a durable run keeps in Redis, from the host's review window
 * (`HITL_RUN_TTL_SEC`): its record, checkpoint, gates, card positions and spend.
 * A delegated credential in custody keeps its own, shorter expiry.
 */
export const runRetentionSecOf = (hostWindowSec: number): number => hostWindowSec + SETTLE_WINDOW_SEC;

/** How long a review is open: as long as its gate asks (ADR-0144), but never longer than the host keeps one open. */
export const reviewWindowOf = (hostWindow: DurationMs, decideWithinMs: ReviewWindowMs | undefined): DurationMs =>
  decideWithinMs === undefined ? hostWindow : durationOfMs(Math.min(decideWithinMs, hostWindow));

/**
 * When a waiting review closes. Its window starts when the run parks. The
 * effective window was stored then (ADR-0144, amended), so the supervisor
 * closes at the tenant's deadline without the DAG or the tenant's settings; a
 * record from an older host falls back to the host's window now.
 */
export const reviewClosesAt = (
  { status, updatedAtMs }: { readonly status: SuspendedStatus; readonly updatedAtMs: RunMetadata["updatedAtMs"] },
  hostWindow: DurationMs,
): EpochMs =>
  addDuration(
    epochMsOf(updatedAtMs),
    status.reviewWindowMs === undefined
      ? reviewWindowOf(hostWindow, status.decideWithinMs)
      : durationOfMs(status.reviewWindowMs),
  );

type Suspension = Pick<RunMetadata, "status" | "updatedAtMs">;

const gateOf = ({ status }: Suspension): NodeId | undefined => (status.kind === "suspended" ? status.nodeId : undefined);

/** Whether two records read one status write: a run sent back into its gate is suspended there anew. */
export const sameSuspension = (a: Suspension, b: Suspension): boolean => gateOf(a) === gateOf(b) && a.updatedAtMs === b.updatedAtMs;

/** Whether the run waits at a review whose window has passed. */
export const reviewWindowClosed = ({ status, updatedAtMs }: Suspension, hostWindow: DurationMs, nowMs: EpochMs): boolean =>
  status.kind === "suspended" && nowMs >= reviewClosesAt({ status, updatedAtMs }, hostWindow);

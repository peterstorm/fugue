// spend-window — one fan child's measured spend (AD-3, FR-018's M).
//
// The shell samples the run-wide `budget.spent()` before `executeChild` and
// after `saveNode`; the sample is the per-axis delta of that window. Under
// concurrency a child's own cost is unobservable, but the delta is never less
// than it (sibling spend only adds) and exact at concurrency 1, so projection can
// only refuse earlier and every bound against M stays sound. A replayed index
// produces no sample. Pure.

import type { SpendSample } from "../../types/fan-scheduling.js";
import { costFloor, microUsd, type Spend } from "../../types/spend.js";

/**
 * True when a snapshot's figures are known to under-count: unknown usage
 * (tokens and cost are lower bounds) or an unpriced model (cost is the priced
 * floor only).
 */
const undercounts = (s: Spend): boolean => s.usage === "unknown" || s.usd.kind === "unpriced";

/**
 * The window sample `after − before`, per axis, floored at 0. Tokens and calls
 * are integer counts; USD is the difference of the known cost floors in
 * MicroUsd, flagged `lowerBound` when either end of the window under-counts.
 */
export const spendDelta = (before: Spend, after: Spend): SpendSample =>
  Object.freeze({
    tokens: Math.max(0, after.tokens - before.tokens),
    calls: Math.max(0, after.calls - before.calls),
    usdMicros: microUsd(Math.max(0, costFloor(after.usd) - costFloor(before.usd))),
    lowerBound: undercounts(before) || undercounts(after),
  });

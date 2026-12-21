// Catch-up decision — missed-fire recovery (pure)

import type { CatchUpDecision } from "./types.js";

/**
 * What to do for a task after a scheduler restart (FR-063): skip an in-flight
 * task, enqueue the dependents of one completed within its window, enqueue a
 * missed fire still within its window, else skip. SC-007: 100% branch coverage.
 */
export function decideCatchUp(
  fired: boolean,
  completed: boolean,
  withinValidity: boolean,
  dependentIds: readonly string[],
): CatchUpDecision {
  if (fired && !completed) {
    return { kind: "skip", reason: "task is in-flight; worker will complete it" };
  }
  if (fired && completed && withinValidity && dependentIds.length > 0) {
    return { kind: "enqueue-dependents", dependentIds };
  }
  if (!fired && withinValidity) {
    return { kind: "enqueue-standalone" };
  }
  return { kind: "skip", reason: "outside validity window or no actionable catch-up needed" };
}

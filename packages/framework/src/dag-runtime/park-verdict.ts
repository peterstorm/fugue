// park-verdict.ts — THE one consultation of the caller's park predicate
// (AD-13, ADR 0096).
//
// The predicate is consulted at two seams: by the wave, to decide whether a
// failed wave parks (`wave-execution.ts`), and by the parked terminal, which
// re-applies it to narrow the persisted error to the caller's `P`
// (`run-dag-stateful.ts`). Both go through `parkVerdict`, so the predicate has
// one totality contract wherever it is called: a throw from it is a defect in
// the caller's classification and becomes a non-retriable `node-crash` at the
// failed node, never an escaping exception.

import { messageOf, retriabilityOf, type FrameworkError } from "../types/errors.js";
import type { NodeId } from "../types/ids.js";
import { safeErrorMessage } from "../types/safe-error.js";

/**
 * The caller's park predicate: a type guard over the framework's error union.
 * The framework stays vendor-neutral: it knows only that `P` is a
 * `FrameworkError`; the caller's guard decides which ones a remedy can clear.
 */
export type ParkOn<P extends FrameworkError> = (error: FrameworkError) => error is P;

/** The non-retriable crash a throwing park predicate becomes. */
export type ParkGuardCrash = Extract<FrameworkError, { kind: "node-crash" }>;

/**
 * What the park predicate made of one node's failure.
 *
 * - `parkable`: the failure is non-retriable and the guard holds; `error` is
 *   the guard-narrowed `P`.
 * - `not-parkable`: there is no guard, the failure is retriable (the retry
 *   machinery owns it and the guard never sees it), or the guard refused.
 * - `guard-threw`: the guard threw; `crash` names the throw and the failure it
 *   was classifying.
 */
export type ParkVerdict<P extends FrameworkError> =
  | { readonly kind: "parkable"; readonly error: P }
  | { readonly kind: "not-parkable" }
  | { readonly kind: "guard-threw"; readonly crash: ParkGuardCrash };

/**
 * Classify `error`, the failure of node `nodeId`, against `parkOn`. Total: a
 * throw from the guard is returned as `guard-threw`, never rethrown. Pure apart
 * from calling the caller's guard.
 */
export const parkVerdict = <P extends FrameworkError>(
  parkOn: ParkOn<P> | undefined,
  nodeId: NodeId,
  error: FrameworkError,
): ParkVerdict<P> => {
  if (parkOn === undefined || retriabilityOf(error) !== "non-retriable") return { kind: "not-parkable" };
  try {
    return parkOn(error) ? { kind: "parkable", error } : { kind: "not-parkable" };
  } catch (thrown) {
    return {
      kind: "guard-threw",
      crash: {
        kind: "node-crash",
        nodeId,
        retriability: "non-retriable",
        message: `parkOn threw while classifying the ${error.kind} failure of node '${nodeId}' ` +
          `(${messageOf(error)}): ${safeErrorMessage(thrown)}`,
      },
    };
  }
};

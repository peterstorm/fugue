// park-verdict.ts — the park policy (AD-13, ADR 0096): THE one consultation of
// the caller's park predicate, and the wave's park decision built on it.
//
// The predicate is consulted at two seams: by the wave, to decide whether a
// failed wave parks (`waveFailureVerdict`, which `wave-execution.ts` turns into
// the wave's event), and by the parked terminal, which re-applies it to narrow
// the persisted error to the caller's `P` (`run-dag-stateful.ts`). Both go
// through `parkVerdict`, so the predicate has one totality contract wherever it
// is called: a throw from it is a defect in the caller's classification and
// becomes a non-retriable `node-crash` at the failed node, never an escaping
// exception.
//
// Pure apart from calling the caller's guard: no I/O, no clock.

import { match } from "ts-pattern";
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

/** One failed node of a wave and its failure. */
export interface NodeFailure {
  readonly nodeId: NodeId;
  readonly error: FrameworkError;
}

/**
 * The wave's park decision. `primary` is the failure the wave's event names;
 * every other failed node is in `coFailedNodeIds`, in wave order.
 *
 * - `park`: every failure is parkable; `primary` is the first in wave order.
 * - `fail`: `primary` is the first NON-parkable failure in wave order, with a
 *   failure the guard threw on replaced by the guard's `node-crash`.
 */
export type WaveFailureVerdict =
  | { readonly kind: "park"; readonly primary: NodeFailure; readonly coFailedNodeIds: readonly NodeId[] }
  | { readonly kind: "fail"; readonly primary: NodeFailure; readonly coFailedNodeIds: readonly NodeId[] };

/**
 * The first non-parkable failure in wave order, or `undefined` when every
 * failure is parkable. A failure the guard threw on is replaced by the guard's
 * non-retriable `node-crash` at that node — like a throwing
 * `confidence.extract` in routing — never an escaping exception and never a
 * park. Stops at the first hard failure: the predicate is not consulted for
 * the failures after it.
 */
const firstHardFailure = (
  failures: readonly NodeFailure[],
  parkOn: ParkOn<FrameworkError> | undefined,
): NodeFailure | undefined => {
  for (const failure of failures) {
    const hard = match(parkVerdict(parkOn, failure.nodeId, failure.error))
      .returnType<NodeFailure | undefined>()
      .with({ kind: "parkable" }, () => undefined)
      .with({ kind: "not-parkable" }, () => failure)
      .with({ kind: "guard-threw" }, ({ crash }) => ({ nodeId: failure.nodeId, error: crash }))
      .exhaustive();
    if (hard !== undefined) return hard;
  }
  return undefined;
};

/**
 * Decide whether a failed wave parks, over its failures in wave order and the
 * run's park predicate (the AD-13 invariant).
 *
 * A failure is parkable only when it is non-retriable AND the predicate holds:
 * a retriable failure goes through the retry machinery and the predicate never
 * sees it. The wave parks only when EVERY failure is parkable, at the first in
 * wave order; otherwise it fails with the first NON-parkable failure in wave
 * order, so `parked` never holds a hard failure a resume would retry. A
 * predicate that throws makes that failure hard (a `node-crash`). Without a
 * predicate nothing is parkable and the first failure is primary.
 */
export const waveFailureVerdict = (
  failures: readonly [NodeFailure, ...NodeFailure[]],
  parkOn: ParkOn<FrameworkError> | undefined,
): WaveFailureVerdict => {
  const hard = firstHardFailure(failures, parkOn);
  const primary = hard ?? failures[0];
  // A wave names each node once, so the node id identifies the primary even
  // when `firstHardFailure` replaced its error.
  const coFailedNodeIds = failures.map((failure) => failure.nodeId).filter((id) => id !== primary.nodeId);
  return { kind: hard === undefined ? "park" : "fail", primary, coFailedNodeIds };
};

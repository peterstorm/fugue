// The park policy (AD-13, ADR 0096): the one consultation of the caller's park
// predicate — by the wave and by the parked terminal — and the wave's park
// decision built on it. A throwing predicate becomes a non-retriable
// `node-crash` at the failed node, never an escaping exception. Pure apart from
// calling the caller's guard.

import { match } from "ts-pattern";
import { isNonRetriable, messageOf, type FrameworkError, type NonRetriableError } from "../types/errors.js";
import type { NodeId } from "../types/ids.js";
import { safeErrorMessage } from "../types/safe-error.js";

/** The caller's park predicate: which failures an out-of-band remedy can clear. */
export type ParkOn<P extends FrameworkError> = (error: FrameworkError) => error is P;

/** The non-retriable crash a throwing park predicate becomes. */
export type ParkGuardCrash = Extract<FrameworkError, { kind: "node-crash" }>;

/**
 * What the park predicate made of one node's failure. `not-parkable` covers no
 * guard, a retriable failure (the retry machinery owns it), or a refusal.
 */
export type ParkVerdict<P extends FrameworkError> =
  | { readonly kind: "parkable"; readonly error: P & NonRetriableError }
  | { readonly kind: "not-parkable" }
  | { readonly kind: "guard-threw"; readonly crash: ParkGuardCrash };

/** Classify node `nodeId`'s failure against `parkOn`. Total: a throwing guard is `guard-threw`. */
export const parkVerdict = <P extends FrameworkError>(
  parkOn: ParkOn<P> | undefined,
  nodeId: NodeId,
  error: FrameworkError,
): ParkVerdict<P> => {
  if (parkOn === undefined || !isNonRetriable(error)) return { kind: "not-parkable" };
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

export interface NodeFailure<E extends FrameworkError = FrameworkError> {
  readonly nodeId: NodeId;
  readonly error: E;
}

/** The wave's park decision; `primary` is the failure the wave's event names. */
export type WaveFailureVerdict =
  | { readonly kind: "park"; readonly primary: NodeFailure<NonRetriableError>; readonly coFailedNodeIds: readonly NodeId[] }
  | { readonly kind: "fail"; readonly primary: NodeFailure; readonly coFailedNodeIds: readonly NodeId[] };

type ClassifiedFailure =
  | { readonly kind: "parkable"; readonly failure: NodeFailure<NonRetriableError> }
  | { readonly kind: "retriable"; readonly failure: NodeFailure }
  | { readonly kind: "hard"; readonly failure: NodeFailure };

/** One failure against `parkOn`; a throwing guard's failure becomes its `node-crash`. */
const classifiedFailureOf = ({ nodeId, error }: NodeFailure, parkOn: ParkOn<FrameworkError> | undefined): ClassifiedFailure =>
  match(parkVerdict(parkOn, nodeId, error))
    .returnType<ClassifiedFailure>()
    .with({ kind: "parkable" }, (v) => ({ kind: "parkable", failure: { nodeId, error: v.error } }))
    .with({ kind: "not-parkable" }, () => isNonRetriable(error)
      ? { kind: "hard", failure: { nodeId, error } }
      : { kind: "retriable", failure: { nodeId, error } })
    .with({ kind: "guard-threw" }, ({ crash }) => ({ kind: "hard", failure: { nodeId, error: crash } }))
    .exhaustive();

/**
 * AD-13: a wave fails at its first hard non-retriable failure in wave order,
 * else at its first retriable failure (the retry machinery owns that one),
 * and parks at its first failure only when every failure is parkable. A guard
 * is consulted only until a hard failure, or over the whole wave when none is
 * hard, so a retriable sibling never hides a deterministic one.
 */
export const waveFailureVerdict = (
  failures: readonly [NodeFailure, ...NodeFailure[]],
  parkOn: ParkOn<FrameworkError> | undefined,
): WaveFailureVerdict => {
  // A wave names each node once, so the id identifies the primary even with a replaced error.
  const coFailedWith = (primary: NodeFailure): readonly NodeId[] =>
    failures.map((failure) => failure.nodeId).filter((id) => id !== primary.nodeId);
  const failAt = (primary: NodeFailure): WaveFailureVerdict => ({ kind: "fail", primary, coFailedNodeIds: coFailedWith(primary) });
  let firstRetriable: NodeFailure | undefined;
  let firstParkable: NodeFailure<NonRetriableError> | undefined;
  for (const failure of failures) {
    const classified = classifiedFailureOf(failure, parkOn);
    if (classified.kind === "hard") return failAt(classified.failure);
    if (classified.kind === "retriable") {
      if (firstRetriable === undefined) firstRetriable = classified.failure;
      continue;
    }
    if (firstParkable === undefined) firstParkable = classified.failure;
  }
  if (firstRetriable !== undefined) return failAt(firstRetriable);
  if (firstParkable === undefined) return failAt(failures[0]);
  return { kind: "park", primary: firstParkable, coFailedNodeIds: coFailedWith(firstParkable) };
};

/**
 * Pure LLM spend meter — per-`runId` accumulator + budget decision. `RunSpendAuthority` owns
 * and threads the live meter plus reservation state.
 *
 * The accumulator is a `Spend` (every axis a ceiling can use), not tokens: under prompt
 * caching equal token counts can differ by an order of magnitude in cost. The framework's
 * `spendOfCall` is the one place a call is priced.
 *
 * @satisfies FR-004 — aggregate consumption by runId; DAG/node attribution
 *   belongs to Run Spend Authority diagnostics
 * @satisfies FR-102 — pre-call comparison of cumulative vs budget
 * @satisfies FR-104 — sequential pre-call admission permits the crossing call
 * @satisfies FR-105 — in-memory counter, no network
 * @satisfies FR-106 — absent budget never refuses
 * @satisfies SC-003 — concurrent admission accounts for a learned call estimate
 * @satisfies FR-B-002 — refuse when ANY declared ceiling is reached
 * @satisfies FR-B-013 — the refusal names the ceiling, basis, and observed figure
 */

import type { Breach, Ceilings, Result, RunId, Spend, UsdCeiling } from "@fuguejs/framework";
import {
  NO_SPEND,
  addSpend,
  costFloor,
  err,
  firstBreach,
  maxSpend,
  ok,
  scaleSpend,
  snapshotSpend,
  unpricedModel,
} from "@fuguejs/framework";

declare const __llmMeterBrand: unique symbol;

/** Immutable per-`runId` spend accumulator, constructed only by `meterOf`. An absent `runId` means zero spend. */
export type LlmMeter = Readonly<{
  readonly spendByRun: ReadonlyMap<RunId, Spend>;
  readonly [__llmMeterBrand]: "LlmMeter";
}>;

/** Runtime-read-only snapshot; no mutable `Map` methods escape the ADT. */
const meterOf = (entries: ReadonlyMap<RunId, Spend>): LlmMeter => {
  const snapshot = new Map(
    Array.from(entries, ([runId, spend]) => [runId, snapshotSpend(spend)] as const),
  );
  let view: ReadonlyMap<RunId, Spend>;
  const facade = {
    get size(): number { return snapshot.size; },
    get: (runId: RunId): Spend | undefined => snapshot.get(runId),
    has: (runId: RunId): boolean => snapshot.has(runId),
    entries: (): MapIterator<[RunId, Spend]> => snapshot.entries(),
    keys: (): MapIterator<RunId> => snapshot.keys(),
    values: (): MapIterator<Spend> => snapshot.values(),
    [Symbol.iterator]: (): MapIterator<[RunId, Spend]> => snapshot[Symbol.iterator](),
    forEach(
      callback: (spend: Spend, runId: RunId, map: ReadonlyMap<RunId, Spend>) => void,
      thisArg?: unknown,
    ): void {
      for (const [runId, spend] of snapshot) callback.call(thisArg, spend, runId, view);
    },
  } satisfies ReadonlyMap<RunId, Spend>;
  view = Object.freeze(facade);
  return Object.freeze({ spendByRun: view }) as LlmMeter;
};

export const emptyMeter = (): LlmMeter => meterOf(new Map());

/** Settled spend; an unmetered run reads as `NO_SPEND` (FR-102). */
export const spendFor = (meter: LlmMeter, runId: RunId): Spend =>
  meter.spendByRun.get(runId) ?? NO_SPEND;

/**
 * Add one settled call's spend to a run's total. Sanitization happens at `Spend` construction
 * in the framework, not here: a non-finite figure would make `NaN >= limit` false forever, a
 * budget that fails open.
 *
 * @satisfies FR-004
 */
export const accumulate = (meter: LlmMeter, runId: RunId, delta: Spend): LlmMeter => {
  const next = addSpend(spendFor(meter, runId), delta);
  const spendByRun = new Map(meter.spendByRun);
  spendByRun.set(runId, next);
  return meterOf(spendByRun);
};

// ---------------------------------------------------------------------------
// Admission (pure) — the SC-003 bound under parallel calls
// ---------------------------------------------------------------------------

/**
 * Reservation accounting for admitted-but-unsettled calls (SC-003). Spend settles after a call
 * returns, so N parallel calls would all pass the gate on the same figure. The projection is
 * `settled + inFlight x maxObservedCall`, where `maxObservedCall` is the per-axis largest call
 * seen. Not a one-call bound: a burst of calls larger than any seen can exceed it; settlement
 * then tightens later admissions.
 *
 * `inFlight` is a count, not a sum of reserved amounts: release is a decrement, every in-flight
 * call uses the current (largest) estimate, which fails closed, and `Spend` cannot be
 * subtracted honestly once an `unpriced` call is in it.
 */
declare const __reservationStateBrand: unique symbol;

/** Opaque state: only this module's legal transitions can construct it. */
export type ReservationState = Readonly<{
  readonly inFlight: number;
  readonly maxObservedCall: Spend;
  readonly [__reservationStateBrand]: "ReservationState";
}>;

const reservationState = (inFlight: number, maxObservedCall: Spend): ReservationState =>
  Object.freeze({
    inFlight,
    maxObservedCall: snapshotSpend(maxObservedCall),
  }) as ReservationState;

export const emptyReservation: ReservationState = reservationState(0, NO_SPEND);

/**
 * Shared by enforcement and the budget read model, so reservations are never shown as headroom
 * the gate already considers spent.
 */
export const projectedSpend = (
  meter: LlmMeter,
  runId: RunId,
  state: ReservationState,
): Spend => addSpend(spendFor(meter, runId), scaleSpend(state.maxObservedCall, state.inFlight));

/** Outcome of the reservation-aware pre-call gate. */
export type AdmitDecision =
  | { readonly kind: "admit"; readonly state: ReservationState }
  | {
      readonly kind: "refuse";
      readonly breach: Breach;
      /** Settled spend at decision time, so it reconciles against the metered totals. */
      readonly settled: Spend;
      /** Calls holding a reservation when this was decided — log-only. */
      readonly inFlight: number;
    };

const reserve = (state: ReservationState): ReservationState =>
  reservationState(state.inFlight + 1, state.maxObservedCall);

/**
 * Decide whether the next call for `runId` may proceed. Compared before the call against
 * settled spend (FR-102): sequentially, the crossing call is admitted and the next refused
 * (FR-104). Absent `limits` always admits (FR-106); a zero ceiling refuses the first call.
 *
 * The settled check runs before the projected one so a refusal reports the strongest reason (a
 * ceiling actually reached), which also makes `Breach.basis` correct by construction.
 *
 * @satisfies FR-102 FR-104 FR-106 SC-003 FR-B-002 FR-B-013
 */
export const admit = (
  meter: LlmMeter,
  runId: RunId,
  state: ReservationState,
  limits?: Ceilings,
): AdmitDecision => {
  const settled = spendFor(meter, runId);
  if (limits === undefined) return { kind: "admit", state: reserve(state) };

  const refusal = (breach: Breach): AdmitDecision => ({
    kind: "refuse",
    breach,
    settled,
    inFlight: state.inFlight,
  });

  const settledBreach = firstBreach(settled, limits, "settled");
  if (settledBreach !== undefined) return refusal(settledBreach);

  const projectedBreach = firstBreach(projectedSpend(meter, runId, state), limits, "projected");
  if (projectedBreach !== undefined) return refusal(projectedBreach);

  return { kind: "admit", state: reserve(state) };
};

export type CandidatePricing =
  | { readonly kind: "priced"; readonly model: string }
  | { readonly kind: "unpriced"; readonly model: string };

/**
 * Model-aware admission: an unpriced candidate under a USD ceiling is refused (fail closed).
 * That rule is projected, so it stays behind the settled check: reporting it first would mask
 * an already-reached ceiling and relabel settled spend as a projection.
 */
export const admitCandidate = (
  meter: LlmMeter,
  runId: RunId,
  state: ReservationState,
  limits: Ceilings | undefined,
  candidate: CandidatePricing,
): AdmitDecision => {
  if (limits === undefined || candidate.kind !== "unpriced") {
    return admit(meter, runId, state, limits);
  }
  const usdCeiling = limits.find((c): c is UsdCeiling => c.kind === "usd");
  if (usdCeiling === undefined) return admit(meter, runId, state, limits);

  const settled = spendFor(meter, runId);
  const settledBreach = firstBreach(settled, limits, "settled");
  const refusal = (breach: Breach): AdmitDecision =>
    ({ kind: "refuse", breach, settled, inFlight: state.inFlight });
  if (settledBreach !== undefined) return refusal(settledBreach);

  return refusal({
    kind: "unpriced",
    ceiling: usdCeiling,
    basis: "projected",
    models: unpricedModel(candidate.model),
    observedAtLeast: costFloor(settled.usd),
  });
};

export type ReservationInvariantError = {
  readonly kind: "reservation-underflow";
  readonly inFlight: number;
};

/**
 * Release one admitted call's reservation, once, on settle. Underflow is a typed failure with
 * no replacement state, so a double release cannot grant headroom.
 */
export const releaseReservation = (
  state: ReservationState,
): Result<ReservationState, ReservationInvariantError> =>
  state.inFlight <= 0
    ? err({ kind: "reservation-underflow", inFlight: state.inFlight })
    : ok(reservationState(state.inFlight - 1, state.maxObservedCall));

/** Widen the per-call estimate from a settled call (per-axis monotone max). */
export const learnObservedCall = (state: ReservationState, call: Spend): ReservationState =>
  reservationState(state.inFlight, maxSpend(state.maxObservedCall, call));

// effective-concurrency — how many of a fan's children may be in flight
// (FR-002, FR-033): the authored limit, clamped to the host maximum. Pure.

import {
  childConcurrency,
  type ChildConcurrency,
  type FanConcurrencyCap,
} from "../../types/fan-scheduling.js";

type EffectiveConcurrency = Readonly<{
  /** `min(authored, cap)` — a positive safe integer, so a fan can never stall at 0 slots. */
  effective: ChildConcurrency;
  /** True iff the host cap lowered the authored value. */
  clamped: boolean;
}>;

export const effectiveConcurrency = (
  authored: ChildConcurrency,
  cap: FanConcurrencyCap,
): EffectiveConcurrency =>
  Object.freeze({
    // Both operands are positive safe integers, so this cannot throw (INV-3).
    effective: childConcurrency(Math.min(authored, cap)),
    clamped: authored > cap,
  });

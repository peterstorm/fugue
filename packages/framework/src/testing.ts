// @fuguejs/framework/testing — the documented, stable subpath for test utilities.

export { FakeLlmClient } from "./llm/fake-client.js";
export { createFakeHttpCapability, type FakeHttpRoute } from "./http/http-capability.js";
export { crashMatrix, type CrashFailure, type CrashPoint, type CrashReport, type CrashScenario, type CrashSite } from "./testing/crash-matrix.js";
export { parseRunRecording, replayRun, type RunRecording, type ReplayedNode, type ReplayResult, type ReplayScenario } from "./testing/replay.js";

import type { BudgetCapability, CeilingHeadroom, Remaining } from "./types/budget-capability.js";
import { snapshotSpend } from "./types/budget-capability.js";
import type { MicroUsd, Spend } from "./types/spend.js";
import { NO_SPEND } from "./types/spend.js";

/**
 * `CeilingHeadroom`'s `unknown-usage` arm is a correlated union (`TokensCeiling`
 * with a plain `number` `observedAtLeast`, `UsdCeiling` with `MicroUsd`), and
 * TypeScript will not narrow from the nested `ceiling.kind`. This predicate keeps
 * them apart: the USD and tokens branches below look duplicated but collapsing
 * them fails the build.
 */
type UnknownUsdHeadroom = Extract<CeilingHeadroom, {
  readonly kind: "unknown-usage";
}> & {
  readonly ceiling: { readonly kind: "usd" };
  readonly observedAtLeast: MicroUsd;
};

const isUnknownUsdHeadroom = (headroom: CeilingHeadroom): headroom is UnknownUsdHeadroom =>
  headroom.kind === "unknown-usage" && headroom.ceiling.kind === "usd";

type AvailableHeadroom = Extract<CeilingHeadroom, { readonly kind: "available" }>;

// The three `available` arms differ only in their literal `unit`, which a
// spread carries through unchanged; the generic parameter keeps `unit`,
// `ceiling` and `amount` correlated, so no per-unit arm is needed.
const snapshotAvailable = <H extends AvailableHeadroom>(headroom: H): H => {
  const copy: H = { ...headroom, ceiling: Object.freeze({ ...headroom.ceiling }) };
  return Object.freeze(copy);
};

const snapshotHeadroom = (headroom: CeilingHeadroom): CeilingHeadroom => {
  if (headroom.kind === "unpriced") {
    return Object.freeze({
      ...headroom,
      ceiling: Object.freeze({ ...headroom.ceiling }),
      models: Object.freeze([...headroom.models]) as typeof headroom.models,
    });
  }
  if (isUnknownUsdHeadroom(headroom)) {
    return Object.freeze({
      kind: "unknown-usage",
      ceiling: Object.freeze({ ...headroom.ceiling }),
      observedAtLeast: headroom.observedAtLeast,
    });
  }
  if (headroom.kind === "unknown-usage") {
    return Object.freeze({
      kind: "unknown-usage",
      ceiling: Object.freeze({ ...headroom.ceiling }),
      observedAtLeast: headroom.observedAtLeast,
    });
  }
  return snapshotAvailable(headroom);
};

const snapshotRemaining = (remaining: Remaining): Remaining =>
  remaining.kind === "unbudgeted"
    ? Object.freeze({ kind: "unbudgeted" })
    : Object.freeze({
        kind: "budgeted",
        basis: "projected",
        headroom: Object.freeze(remaining.headroom.map(snapshotHeadroom)),
      });

/** Deterministic read-only budget fixture for node tests. */
export const fixedBudgetCapability = (
  spent: Spend = NO_SPEND,
  remaining: Remaining = { kind: "unbudgeted" },
): BudgetCapability => ({
  spent: () => snapshotSpend(spent),
  remaining: () => snapshotRemaining(remaining),
});

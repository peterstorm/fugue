/**
 * Property tests for custody-release.ts: releaseCauseOf, the pure derivation
 * of why a run's custody is released from what the lifecycle owner observed.
 *
 * - total over RunBracketEnding: every generated ending yields exactly one
 *   CustodyReleaseCause, and a cause is a plain value (no ending leaks into it)
 * - the cause follows the path: sync endings release as sync-ended, HITL
 *   endings as hitl-ended, abandonments as establishment-abandoned
 * - a rejected sync body releases exactly as a sync run settled failed
 * - a settled sync run and an ended HITL run keep their outcome
 * - an abandonment keeps its path and its step
 * - every CustodyReleaseCause variant, outcome and abandonment step is produced
 * - @ts-expect-error: a sync run has no persist step to abandon
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { releaseCauseOf } from "../custody-release.js";
import type { CustodyReleaseCause, HitlRunEnding, RunBracketEnding } from "../delegated-custody-contract.js";
import type { SyncRunEnding } from "../run-authority-contract.js";

// ── Generators: every RunBracketEnding the owner can observe ─────────────────

const SYNC_OUTCOMES = ["completed", "failed", "aborted"] as const satisfies readonly SyncRunEnding["outcome"][];
const HITL_OUTCOMES = [
  "completed",
  "failed",
  "corrupt-checkpoint",
  "record-evicted",
  "processing-abandoned",
] as const satisfies readonly HitlRunEnding["outcome"][];

const syncSettledArb: fc.Arbitrary<RunBracketEnding> = fc
  .constantFrom(...SYNC_OUTCOMES)
  .map((outcome) => ({ kind: "sync-settled", ending: { outcome } }));
const syncRejectedArb: fc.Arbitrary<RunBracketEnding> = fc.constant({ kind: "sync-rejected" });
const hitlEndedArb: fc.Arbitrary<RunBracketEnding> = fc
  .constantFrom(...HITL_OUTCOMES)
  .map((outcome) => ({ kind: "hitl-ended", ending: { outcome } }));
const abandonedArb: fc.Arbitrary<RunBracketEnding> = fc.constantFrom<RunBracketEnding>(
  { kind: "abandoned", path: "sync", step: "establish" },
  { kind: "abandoned", path: "hitl", step: "establish" },
  { kind: "abandoned", path: "hitl", step: "persist" },
);

const endingArb: fc.Arbitrary<RunBracketEnding> = fc.oneof(syncSettledArb, syncRejectedArb, hitlEndedArb, abandonedArb);

/** Every ending, enumerated: the generators' whole domain. */
const ALL_ENDINGS: readonly RunBracketEnding[] = [
  ...SYNC_OUTCOMES.map((outcome): RunBracketEnding => ({ kind: "sync-settled", ending: { outcome } })),
  { kind: "sync-rejected" },
  ...HITL_OUTCOMES.map((outcome): RunBracketEnding => ({ kind: "hitl-ended", ending: { outcome } })),
  { kind: "abandoned", path: "sync", step: "establish" },
  { kind: "abandoned", path: "hitl", step: "establish" },
  { kind: "abandoned", path: "hitl", step: "persist" },
];

/** The cause kind each ending's path releases under: the path decides it, never the outcome. */
const pathCauseKind = (ending: RunBracketEnding): CustodyReleaseCause["kind"] => {
  if (ending.kind === "abandoned") return "establishment-abandoned";
  return ending.kind === "hitl-ended" ? "hitl-ended" : "sync-ended";
};

// ── Properties ───────────────────────────────────────────────────────────────

describe("releaseCauseOf: total over RunBracketEnding", () => {
  test("every ending yields one cause of its path's kind", () => {
    fc.assert(
      fc.property(endingArb, (ending) => {
        const cause = releaseCauseOf(ending);
        expect(cause.kind).toBe(pathCauseKind(ending));
      }),
    );
  });

  test("the cause is deterministic and shares no structure with the ending", () => {
    fc.assert(
      fc.property(endingArb, (ending) => {
        const cause = releaseCauseOf(ending);
        expect(releaseCauseOf(ending)).toEqual(cause);
        expect(cause).not.toBe(ending as unknown as CustodyReleaseCause);
        if (ending.kind === "sync-settled" || ending.kind === "hitl-ended") {
          expect(Object.values(cause)).not.toContain(ending.ending);
        }
      }),
    );
  });

  test("a cause carries only its own fields: no ending wrapper, no extra key", () => {
    fc.assert(
      fc.property(endingArb, (ending) => {
        const cause = releaseCauseOf(ending);
        const keys = Object.keys(cause).sort();
        if (cause.kind === "establishment-abandoned") expect(keys).toEqual(["kind", "path", "step"]);
        else expect(keys).toEqual(["kind", "outcome"]);
      }),
    );
  });
});

describe("releaseCauseOf: what each path keeps", () => {
  test("a rejected sync body releases exactly as a sync run settled failed", () => {
    expect(releaseCauseOf({ kind: "sync-rejected" })).toEqual(
      releaseCauseOf({ kind: "sync-settled", ending: { outcome: "failed" } }),
    );
    expect(releaseCauseOf({ kind: "sync-rejected" })).toEqual({ kind: "sync-ended", outcome: "failed" });
  });

  test("a settled sync run keeps its outcome", () => {
    fc.assert(
      fc.property(fc.constantFrom(...SYNC_OUTCOMES), (outcome) => {
        expect(releaseCauseOf({ kind: "sync-settled", ending: { outcome } })).toEqual({ kind: "sync-ended", outcome });
      }),
    );
  });

  test("an ended HITL run keeps its outcome", () => {
    fc.assert(
      fc.property(fc.constantFrom(...HITL_OUTCOMES), (outcome) => {
        expect(releaseCauseOf({ kind: "hitl-ended", ending: { outcome } })).toEqual({ kind: "hitl-ended", outcome });
      }),
    );
  });

  test("an abandonment keeps its path and its step", () => {
    fc.assert(
      fc.property(abandonedArb, (ending) => {
        if (ending.kind !== "abandoned") throw new Error("abandonedArb generates abandonments only");
        const cause = releaseCauseOf(ending);
        expect(cause.kind).toBe("establishment-abandoned");
        expect(cause).toMatchObject({ path: ending.path, step: ending.step });
      }),
    );
  });

  test("distinct endings other than sync-rejected yield distinct causes", () => {
    const keyOf = (cause: CustodyReleaseCause): string => JSON.stringify(cause);
    const withoutRejected = ALL_ENDINGS.filter((e) => e.kind !== "sync-rejected");
    const causes = new Set(withoutRejected.map((e) => keyOf(releaseCauseOf(e))));
    expect(causes.size).toBe(withoutRejected.length);
  });
});

describe("releaseCauseOf: every cause is produced", () => {
  test("every cause kind, every outcome and every abandonment step appears over the endings", () => {
    const causes = ALL_ENDINGS.map(releaseCauseOf);
    expect(new Set(causes.map((c) => c.kind))).toEqual(new Set(["sync-ended", "hitl-ended", "establishment-abandoned"]));
    expect(causes.filter((c) => c.kind === "sync-ended")).toEqual(
      expect.arrayContaining(SYNC_OUTCOMES.map((outcome) => ({ kind: "sync-ended", outcome }))),
    );
    expect(causes.filter((c) => c.kind === "hitl-ended")).toEqual(HITL_OUTCOMES.map((outcome) => ({ kind: "hitl-ended", outcome })));
    expect(causes.filter((c) => c.kind === "establishment-abandoned")).toEqual([
      { kind: "establishment-abandoned", path: "sync", step: "establish" },
      { kind: "establishment-abandoned", path: "hitl", step: "establish" },
      { kind: "establishment-abandoned", path: "hitl", step: "persist" },
    ]);
  });

  test("a sync run has no persist step to abandon", () => {
    // @ts-expect-error — EstablishmentAbandonment: a sync run is abandoned only at establishment.
    const syncPersist: RunBracketEnding = { kind: "abandoned", path: "sync", step: "persist" };
    // @ts-expect-error — nor is a sync persist abandonment a release cause.
    const syncPersistCause: CustodyReleaseCause = { kind: "establishment-abandoned", path: "sync", step: "persist" };
    expect([syncPersist, syncPersistCause]).toHaveLength(2);
  });
});

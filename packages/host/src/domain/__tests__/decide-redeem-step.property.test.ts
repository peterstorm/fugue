/**
 * Property tests for the redeem protocol of delegated-custody.ts: beginRedeem
 * and decideRedeemStep, the outcome table the run's custody cell follows
 * (plan-reference.md#delegated-custody-redeem-sequencing). Pure: no fakes, no
 * store, no cipher, no Entra; each row is a RedeemAwaiting built as data.
 *
 * - the begin rows: past the binding expiry → reauthorization-required{custody-expired}
 *   with no effect at all; otherwise the one next effect is the read
 * - the outcome table, row by row
 * - every path finishes within four performed steps
 * - a store read fault only ever finishes unreachable{custody-store}
 * - a refused redeem never grants, and its only write is the revoke
 * - a refused redeem finishes with Entra's own refusal whatever the revoke
 *   answers: its claims challenge is never dropped (ADR-0111), and no other
 *   finish carries one
 * - held → open → redeem → redeemed is the only granting path
 * - no step ever writes a credential: the only write a step can name is the revoke
 * - an outcome of another progress does not compile (@ts-expect-error)
 * - decideRedeemStep's answer is typed as RedeemSuccessorTable's entry for its
 *   progress and outcome, and no other successor compiles (@ts-expect-error)
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { runId as runIdOf } from "@fuguejs/framework";
import type {
  DelegatedGrantFault,
  ReauthorizationReason,
  TransientStatus,
  UnreachableCause,
} from "../capability-authority-contract.js";
import type {
  CustodyBinding,
  CustodyLogEvent,
  DelegatedGrantRefusal,
  HeldRead,
  RedeemAwaiting,
  RedeemBegun,
  RedeemContext,
  RedeemFaulted,
  RedeemGranted,
  RedeemOutcomeOf,
  RedeemPerform,
  RedeemPerformOf,
  RedeemPerformStep,
  RedeemProgress,
  RedeemProgressKind,
  RedeemResult,
  RedeemStep,
  RedeemSuccessorAt,
} from "../delegated-custody-contract.js";
import { beginRedeem, decideRedeemStep } from "../delegated-custody.js";
import { epochMsOf } from "../duration.js";
import type { HostError } from "../host-error.js";
import { CA_CLAIMS, claimsChallengeArb } from "./fixtures/claims-challenge.js";
import { bindingOf, heldReadOf } from "./fixtures/custody.js";

// ── Fixtures: the values the store's get and the cell would hand the decision (fixtures/custody.ts builds each) ──

const T0 = 1_800_000_000_000;

const BINDING = bindingOf(T0 + 3_600_000, "run-1");
const NOW = epochMsOf(T0);
const CONTEXT: RedeemContext = { binding: BINDING, nowMs: NOW };
const HELD = heldReadOf(BINDING);

const status = (s: number): UnreachableCause => ({ kind: "status", status: s as TransientStatus });
const CAUSES: readonly UnreachableCause[] = [status(429), status(503), { kind: "timeout" }, { kind: "network" }];

const REFUSED: DelegatedGrantRefusal = { kind: "reauthorization-required", reason: "refused" };
/** Entra's refusal naming a claims challenge (ADR-0111): a Conditional Access step-up. */
const REFUSED_WITH_CLAIMS: DelegatedGrantRefusal = { kind: "reauthorization-required", reason: "refused", claims: CA_CLAIMS };
/** Both refusals the redeem can report. */
const REFUSALS: readonly DelegatedGrantRefusal[] = [REFUSED, REFUSED_WITH_CLAIMS];
const isRefusal = (fault: DelegatedGrantFault): fault is DelegatedGrantRefusal => fault.kind === "reauthorization-required";
/** Every DelegatedGrantFault shape other than Entra's refusal. */
const OTHER_GRANT_FAULTS: readonly DelegatedGrantFault[] = [
  { kind: "grant-missing", grants: [{ kind: "entra-exchange" }] },
  { kind: "unconfigured", why: "absent", keys: ["DELEGATED_SCOPE"] },
  { kind: "unconfigured", why: "rejected", keys: ["offline_access"] },
  // A refresh for a capability whose permissions the agent is not consented for: the operator's fault, so custody stays.
  { kind: "unconfigured", why: "rejected", keys: ["delegated-permission-consent"] },
  { kind: "federation-rejected", reason: "audience" },
  { kind: "unreachable", hop: "realm", cause: { kind: "timeout" } },
  { kind: "unreachable", hop: "entra", cause: status(500) },
];
const REVOKE_WRITE_ERRORS: readonly HostError["kind"][] = ["redis-unavailable", "internal-invariant-violated"];

/** Every outcome each progress can report, as the cell would, keyed by progress: the mapped type makes it total. */
const OUTCOMES_OF: { readonly [P in RedeemProgressKind]: (binding: CustodyBinding) => readonly RedeemOutcomeOf[P][] } = {
  read: (binding) => [
    { kind: "absent" },
    { kind: "revoked", reason: "refused" },
    heldReadOf(binding),
    ...CAUSES.map((cause) => (({
      kind: "store-failed",
      cause
    }) as const)),
  ],
  open: () => [{ kind: "opened" }, { kind: "unopenable" }],
  redeem: () => [
    { kind: "redeemed" },
    ...REFUSALS.map((fault) => (({
      kind: "redeem-failed",
      fault
    }) as const)),
    ...OTHER_GRANT_FAULTS.map((fault) => (({
      kind: "redeem-failed",
      fault
    }) as const)),
  ],
  revoke: () => [
    { kind: "revoked" },
    { kind: "not-current" },
    { kind: "skipped-aborted" },
    ...REVOKE_WRITE_ERRORS.map((error) => (({
      kind: "store-failed",
      error
    }) as const)),
  ],
};

/** Every outcome `progress` can report, as the cell would. */
const outcomesOf = (progress: RedeemProgress, binding: CustodyBinding): readonly RedeemAwaiting["outcome"][] =>
  OUTCOMES_OF[progress.kind](binding);

/** The awaiting value for a performed step: the step's own context and progress, plus one of its outcomes. */
const awaitingOf = (perform: RedeemPerform, outcome: RedeemAwaiting["outcome"]): RedeemAwaiting =>
  (({
    context: perform.context,
    progress: perform.progress,
    outcome
  }) as RedeemAwaiting);

type Path = { readonly performed: readonly RedeemAwaiting[]; readonly finish: Extract<RedeemStep, { kind: "finish" }> };

/** Every path the decision allows from `context`: each perform step branches over every outcome of its progress. */
const pathsFrom = (context: RedeemContext): readonly Path[] => {
  const walk = (step: RedeemStep, performed: readonly RedeemAwaiting[]): readonly Path[] => {
    if (step.kind === "finish") return [{ performed, finish: step }];
    if (performed.length > 8) throw new Error("a redeem path did not finish");
    return outcomesOf(step.progress, context.binding).flatMap((outcome) => {
      const awaiting = awaitingOf(step, outcome);
      return walk(decideRedeemStep(awaiting), [...performed, awaiting]);
    });
  };
  return walk(beginRedeem(context), []);
};

const finishOf = (step: RedeemStep): Extract<RedeemStep, { kind: "finish" }> => {
  if (step.kind !== "finish") throw new Error(`expected finish, got perform ${step.progress.kind}`);
  return step;
};

const reauthorizationRequired = (reason: ReauthorizationReason): Extract<RedeemResult, { kind: "fault" }> => ({
  kind: "fault",
  fault: { kind: "reauthorization-required", reason },
});

// ── Arbitraries ──────────────────────────────────────────────────────────────

const instantArb = fc.integer({ min: 1_600_000_000_000, max: 2_000_000_000_000 });
/** A redeem context and its binding, with the binding expiry anywhere around the redeem instant. */
const contextArb: fc.Arbitrary<RedeemContext> = fc
  .tuple(fc.stringMatching(/^[a-z0-9]{1,10}$/), instantArb, fc.integer({ min: -10_000_000, max: 10_000_000 }))
  .map(([id, now, offset]) => ({ binding: bindingOf(now + offset, `run-${id}`), nowMs: epochMsOf(now) }));
const liveContextArb = contextArb.filter((c) => c.nowMs < c.binding.expiresAtMs);

// ── The begin rows ───────────────────────────────────────────────────────────

describe("beginRedeem", () => {
  test("at or past the binding expiry the redeem finishes custody-expired with no effect at all", async () => {
    await fc.assert(
      fc.property(instantArb, fc.integer({ min: 0, max: 10_000_000 }), (expiry, late) => {
        const context = { binding: bindingOf(expiry, "run-x"), nowMs: epochMsOf(expiry + late) };
        const step = beginRedeem(context);
        expect(step).toEqual({ kind: "finish", result: reauthorizationRequired("custody-expired"), log: [] });
        // Zero store reads and zero Entra calls: no path has a single performed step.
        expect(pathsFrom(context).every((p) => p.performed.length === 0)).toBe(true);
      }),
    );
  });

  test("before the binding expiry the one next effect is the store read, under the redeem's own context", async () => {
    await fc.assert(
      fc.property(liveContextArb, (context) => {
        expect(beginRedeem(context)).toEqual({ kind: "perform", context, progress: { kind: "read" } });
      }),
    );
  });

  test("the boundary: one ms before the expiry reads, at the expiry it does not", () => {
    expect(beginRedeem({ binding: bindingOf(T0, "run-b"), nowMs: epochMsOf(T0 - 1) }).kind).toBe("perform");
    expect(beginRedeem({ binding: bindingOf(T0, "run-b"), nowMs: epochMsOf(T0) }).kind).toBe("finish");
  });
});

// ── The outcome table, row by row ────────────────────────────────────────────

describe("decideRedeemStep: the read rows", () => {
  const read = { context: CONTEXT, progress: { kind: "read" } } as const;

  test("store failed → unreachable{custody-store, cause}, the cause kept", () => {
    for (const cause of CAUSES) {
      expect(decideRedeemStep({ ...read, outcome: { kind: "store-failed", cause } })).toEqual({
        kind: "finish",
        result: { kind: "fault", fault: { kind: "unreachable", hop: "custody-store", cause } },
        log: [],
      });
    }
  });

  test("absent → custody-absent while the binding is live, custody-expired once it passed meanwhile", () => {
    expect(decideRedeemStep({ ...read, outcome: { kind: "absent" } })).toEqual({
      kind: "finish",
      result: reauthorizationRequired("custody-absent"),
      log: [],
    });
    const passed = { binding: BINDING, nowMs: BINDING.expiresAtMs };
    expect(decideRedeemStep({ context: passed, progress: { kind: "read" }, outcome: { kind: "absent" } })).toEqual({
      kind: "finish",
      result: reauthorizationRequired("custody-expired"),
      log: [],
    });
  });

  test("revoked → refused, with no further effect (zero Entra calls)", () => {
    expect(decideRedeemStep({ ...read, outcome: { kind: "revoked", reason: "refused" } })).toEqual({
      kind: "finish",
      result: reauthorizationRequired("refused"),
      log: [],
    });
  });

  test("held → open that very HeldRead, at the redeem's instant", () => {
    expect(decideRedeemStep({ ...read, outcome: HELD })).toEqual({
      kind: "perform",
      context: { nowMs: NOW },
      progress: { kind: "open", held: HELD },
    });
  });
});

describe("decideRedeemStep: the open rows", () => {
  const open = { context: { nowMs: NOW }, progress: { kind: "open", held: HELD } } as const;

  test("unopenable → custody-unopenable (#73: a present record that cannot be opened says so, never custody-absent), logged with the run id and kid only", () => {
    const held = heldReadOf(BINDING, "kid-7");
    const step = decideRedeemStep({ ...open, progress: { kind: "open", held }, outcome: { kind: "unopenable" } });
    expect(step).toEqual({
      kind: "finish",
      result: reauthorizationRequired("custody-unopenable"),
      log: [{ kind: "custody-unopenable", runId: BINDING.runId, kid: "kid-7" }],
    });
    expect(JSON.stringify(step)).not.toContain(held.sealed.ciphertext);
  });

  test("opened → redeem the same HeldRead", () => {
    expect(decideRedeemStep({ ...open, outcome: { kind: "opened" } })).toEqual({
      kind: "perform",
      context: { nowMs: NOW },
      progress: { kind: "redeem", held: HELD },
    });
  });
});

describe("decideRedeemStep: the redeem rows", () => {
  const redeem = { context: { nowMs: NOW }, progress: { kind: "redeem", held: HELD } } as const;

  test("redeemed → grant, nothing logged", () => {
    expect(decideRedeemStep({ ...redeem, outcome: { kind: "redeemed" } })).toEqual({
      kind: "finish",
      result: { kind: "grant" },
      log: [],
    });
  });

  test("refused → revoke the read it redeemed, guarded on that read's version, carrying Entra's refusal", () => {
    for (const fault of REFUSALS) {
      expect(decideRedeemStep({ ...redeem, outcome: { kind: "redeem-failed", fault } })).toEqual({
        kind: "perform",
        context: { nowMs: NOW },
        progress: { kind: "revoke", read: HELD, refusal: fault },
      });
    }
  });

  test("any other fault → that fault, unchanged, with no app fallback and no write", () => {
    for (const fault of OTHER_GRANT_FAULTS) {
      expect(decideRedeemStep({ ...redeem, outcome: { kind: "redeem-failed", fault } })).toEqual({
        kind: "finish",
        result: { kind: "fault", fault },
        log: [],
      });
    }
  });
});

describe("decideRedeemStep: the revoke rows", () => {
  const revoke = { context: { nowMs: NOW }, progress: { kind: "revoke", read: HELD, refusal: REFUSED } } as const;
  const revokeWithClaims = { ...revoke, progress: { ...revoke.progress, refusal: REFUSED_WITH_CLAIMS } } as const;

  test("revoked, not-current and skipped-aborted → refused, nothing logged", () => {
    for (const outcome of [{ kind: "revoked" }, { kind: "not-current" }, { kind: "skipped-aborted" }] as const) {
      expect(decideRedeemStep({ ...revoke, outcome })).toEqual({
        kind: "finish",
        result: reauthorizationRequired("refused"),
        log: [],
      });
    }
  });

  test("a failed revoke write → refused, logged custody-revocation-write-failed with the run id and error kind", () => {
    for (const error of REVOKE_WRITE_ERRORS) {
      expect(decideRedeemStep({ ...revoke, outcome: { kind: "store-failed", error } })).toEqual({
        kind: "finish",
        result: reauthorizationRequired("refused"),
        log: [{ kind: "custody-revocation-write-failed", runId: BINDING.runId, error }],
      });
    }
  });

  test("Entra's claims challenge survives every revoke answer: the finish is the refusal as Entra gave it (ADR-0111)", () => {
    const outcomes: readonly RedeemOutcomeOf["revoke"][] = [
      { kind: "revoked" },
      { kind: "not-current" },
      { kind: "skipped-aborted" },
      ...REVOKE_WRITE_ERRORS.map((error) => (({
        kind: "store-failed",
        error
      }) as const)),
    ];
    for (const outcome of outcomes) {
      expect(finishOf(decideRedeemStep({ ...revokeWithClaims, outcome })).result).toEqual({ kind: "fault", fault: REFUSED_WITH_CLAIMS });
    }
  });

  test("the log names the run the HeldRead was read under", () => {
    const other = heldReadOf(bindingOf(T0 + 1000, "run-other"));
    const step = finishOf(
      decideRedeemStep({
        context: { nowMs: NOW },
        progress: { kind: "revoke", read: other, refusal: REFUSED },
        outcome: { kind: "store-failed", error: "redis-unavailable" },
      }),
    );
    expect(step.log).toEqual([{ kind: "custody-revocation-write-failed", runId: runIdOf("run-other"), error: "redis-unavailable" }]);
  });
});

// ── The whole protocol, over every path ──────────────────────────────────────

describe("every redeem path", () => {
  test("finishes within four performed steps, from any context", async () => {
    await fc.assert(
      fc.property(contextArb, (context) => {
        for (const path of pathsFrom(context)) expect(path.performed.length).toBeLessThanOrEqual(4);
      }),
    );
  });

  test("the longest path is exactly read → open → redeem (refused) → revoke", () => {
    const longest = pathsFrom(CONTEXT).filter((p) => p.performed.length === 4);
    expect(longest.length).toBeGreaterThan(0);
    for (const path of longest) {
      expect(path.performed.map((a) => a.progress.kind)).toEqual(["read", "open", "redeem", "revoke"]);
      const redeemed = path.performed[2]?.outcome;
      expect(redeemed?.kind === "redeem-failed" && isRefusal(redeemed.fault)).toBe(true);
    }
  });

  test("a store read fault only ever finishes unreachable{custody-store}", async () => {
    await fc.assert(
      fc.property(liveContextArb, (context) => {
        for (const path of pathsFrom(context)) {
          const readFailed = path.performed.some((a) => a.progress.kind === "read" && a.outcome.kind === "store-failed");
          const custodyUnreachable =
            path.finish.result.kind === "fault" &&
            path.finish.result.fault.kind === "unreachable" &&
            path.finish.result.fault.hop === "custody-store";
          expect(custodyUnreachable).toBe(readFailed);
          if (readFailed) expect(path.performed).toHaveLength(1);
        }
      }),
    );
  });

  test("held → open (opened) → redeem (redeemed) is the only granting path", async () => {
    await fc.assert(
      fc.property(liveContextArb, (context) => {
        const granting = pathsFrom(context).filter((p) => p.finish.result.kind === "grant");
        expect(granting).toHaveLength(1);
        expect(granting[0]?.performed.map((a) => [a.progress.kind, a.outcome.kind])).toEqual([
          ["read", "held"],
          ["open", "opened"],
          ["redeem", "redeemed"],
        ]);
      }),
    );
  });

  test("a refused redeem never grants, and the revoke is its only write, performed once", async () => {
    await fc.assert(
      fc.property(liveContextArb, (context) => {
        const refused = pathsFrom(context).flatMap((path) =>
          path.performed.flatMap((a) =>
            a.progress.kind === "redeem" && a.outcome.kind === "redeem-failed" && isRefusal(a.outcome.fault)
              ? [{ path, refusal: a.outcome.fault }]
              : [],
          ),
        );
        expect(refused.length).toBeGreaterThan(0);
        for (const { path, refusal } of refused) {
          expect(path.finish.result).toEqual({ kind: "fault", fault: refusal });
          expect(path.performed.filter((a) => a.progress.kind === "revoke")).toHaveLength(1);
          expect(path.performed.at(-1)?.progress.kind).toBe("revoke");
        }
      }),
    );
  });

  test("no step ever writes a credential: the revoke is the only write, and it follows only Entra's refusal", async () => {
    await fc.assert(
      fc.property(contextArb, (context) => {
        for (const path of pathsFrom(context)) {
          path.performed.forEach((a, i) => {
            if (a.progress.kind === "revoke") {
              const previous = path.performed[i - 1];
              expect(previous?.progress.kind).toBe("redeem");
              expect(previous?.outcome).toEqual({ kind: "redeem-failed", fault: a.progress.refusal });
            }
          });
        }
      }),
    );
  });

  test("every later progress keeps the HeldRead the read returned: one binding source per redeem", async () => {
    await fc.assert(
      fc.property(liveContextArb, (context) => {
        for (const path of pathsFrom(context)) {
          const [first, ...rest] = path.performed;
          if (first?.outcome.kind !== "held") continue;
          for (const a of rest) {
            const held = a.progress.kind === "revoke" ? a.progress.read : a.progress.kind === "read" ? undefined : a.progress.held;
            expect(held).toBe(first.outcome as HeldRead);
            expect(a.context).toEqual({ nowMs: context.nowMs });
          }
        }
      }),
    );
  });

  test("a claims challenge finishes a redeem only when Entra's refusal named it: every other finish carries none", async () => {
    await fc.assert(
      fc.property(liveContextArb, claimsChallengeArb, (context, claims) => {
        const refusal: DelegatedGrantRefusal = { kind: "reauthorization-required", reason: "refused", claims };
        const outcomesWith = (progress: RedeemProgress): readonly RedeemAwaiting["outcome"][] =>
          progress.kind === "redeem"
            ? [{ kind: "redeemed" }, { kind: "redeem-failed", fault: refusal }, ...OTHER_GRANT_FAULTS.map((fault) => (({
            kind: "redeem-failed",
            fault
          }) as const))]
            : outcomesOf(progress, context.binding);
        const walk = (step: RedeemStep, named: boolean): void => {
          if (step.kind === "finish") {
            const fault = step.result.kind === "fault" ? step.result.fault : undefined;
            const carried = fault?.kind === "reauthorization-required" && fault.reason === "refused" ? fault.claims : undefined;
            expect(carried).toEqual(named ? claims : undefined);
            return;
          }
          for (const outcome of outcomesWith(step.progress)) {
            const naming = outcome.kind === "redeem-failed" && outcome.fault === refusal;
            walk(decideRedeemStep(awaitingOf(step, outcome)), named || naming);
          }
        };
        walk(beginRedeem(context), false);
      }),
      { numRuns: 50 },
    );
  });

  test("no finish carries credential material: results and logs hold kinds, run ids and kids only", () => {
    for (const path of pathsFrom(CONTEXT)) {
      const rendered = JSON.stringify(path.finish);
      expect(rendered).not.toContain(HELD.sealed.ciphertext);
      expect(rendered).not.toContain(HELD.sealed.iv);
      expect(rendered).not.toContain(HELD.version.raw);
    }
  });
});

// ── Every (progress, outcome) pair, walked at run time ───────────────────────

/**
 * The protocol's pairs, each with the step kinds its entry may answer. An
 * object literal under this annotation must name every outcome of every
 * progress, and only those, so the walk below cannot skip a pair the
 * contract adds.
 */
const EVERY_PAIR: { readonly [P in RedeemProgressKind]: { readonly [O in RedeemOutcomeOf[P]["kind"]]: readonly RedeemStep["kind"][] } } = {
  read: { "store-failed": ["finish"], absent: ["finish"], revoked: ["finish"], held: ["perform"] },
  open: { unopenable: ["finish"], opened: ["perform"] },
  redeem: { redeemed: ["finish"], "redeem-failed": ["perform", "finish"] },
  revoke: { revoked: ["finish"], "not-current": ["finish"], "store-failed": ["finish"], "skipped-aborted": ["finish"] },
};

/** One performed step of each progress, under that progress's own context. */
const PERFORMED: { readonly [P in RedeemProgressKind]: RedeemPerformOf<P> } = {
  read: { context: CONTEXT, progress: { kind: "read" } },
  open: { context: { nowMs: NOW }, progress: { kind: "open", held: HELD } },
  redeem: { context: { nowMs: NOW }, progress: { kind: "redeem", held: HELD } },
  revoke: { context: { nowMs: NOW }, progress: { kind: "revoke", read: HELD, refusal: REFUSED } },
};

/** Every progress kind, keyed by itself: the mapped type makes the list exhaustive. */
const PROGRESS_KINDS: { readonly [P in RedeemProgressKind]: P } = { read: "read", open: "open", redeem: "redeem", revoke: "revoke" };

/** An outcome's kind as its own type: a property read on a generic outcome would widen it to every progress's kinds. */
const kindOf = <O extends { readonly kind: string }>(outcome: O): O["kind"] => outcome.kind;

/**
 * Row `progress` walked: each of its outcomes answered by decideRedeemStep, the
 * step's kind one its EVERY_PAIR entry names. Generic in the progress, so the
 * entry is indexed by that progress's own outcome kinds, with no widening.
 * Answers the pairs it reached.
 */
const walkRow = <P extends RedeemProgressKind>(progress: P): readonly string[] =>
  OUTCOMES_OF[progress](BINDING).map((outcome) => {
    const kinds: readonly RedeemStep["kind"][] = EVERY_PAIR[progress][kindOf(outcome)];
    const step = decideRedeemStep(awaitingOf(PERFORMED[progress], outcome));
    expect(kinds).toContain(step.kind);
    return `${progress}/${outcome.kind}`;
  });

describe("decideRedeemStep: every (progress, outcome) pair", () => {
  test("each pair the contract declares is reached, and answers a step of a kind its entry names", () => {
    const reached = new Set(Object.values(PROGRESS_KINDS).flatMap(walkRow));
    const declared = Object.entries(EVERY_PAIR).flatMap(([progress, row]) => Object.keys(row).map((outcome) => `${progress}/${outcome}`));
    expect([...reached].sort()).toEqual(declared.sort());
  });
});

// ── The shared answers are frozen ────────────────────────────────────────────

describe("the redeem protocol's shared answers", () => {
  test("the one grant and the one empty log every finish without diagnostics shares are frozen, so no holder can change another's", () => {
    const granted = decideRedeemStep({ ...PERFORMED.redeem, outcome: { kind: "redeemed" } });
    const absent = finishOf(decideRedeemStep({ ...PERFORMED.read, outcome: { kind: "absent" } }));
    const expired = finishOf(beginRedeem({ binding: BINDING, nowMs: BINDING.expiresAtMs }));
    expect(decideRedeemStep({ ...PERFORMED.redeem, outcome: { kind: "redeemed" } })).toBe(granted);
    for (const shared of [granted, granted.result, granted.log, absent.log, expired.log]) expect(Object.isFrozen(shared)).toBe(true);
    expect(absent.log).toBe(granted.log);
    expect(() => (granted.log as CustodyLogEvent[]).push({ kind: "custody-unopenable", runId: BINDING.runId, kid: "k" })).toThrow();
    expect(granted.log).toEqual([]);
  });
});

// ── Compile-time: each progress admits only its own outcomes ─────────────────

describe("RedeemAwaiting pairs a progress with its own outcomes only", () => {
  test("an outcome of another progress does not compile", () => {
    // @ts-expect-error — `opened` is the open progress's outcome, never the read's.
    const _readWithOpenOutcome: RedeemAwaiting = { context: CONTEXT, progress: { kind: "read" }, outcome: { kind: "opened" } };
    // @ts-expect-error — `redeemed` is the redeem progress's outcome, never the revoke's.
    const _revokeWithRedeemOutcome: RedeemAwaiting = {
      context: { nowMs: NOW },
      progress: { kind: "revoke", read: HELD, refusal: REFUSED },
      outcome: { kind: "redeemed" },
    };
    // @ts-expect-error — `revoked` is the revoke progress's outcome, never the open's.
    const _openWithRevokeOutcome: RedeemAwaiting = { context: { nowMs: NOW }, progress: { kind: "open", held: HELD }, outcome: { kind: "revoked" } };
    const outcome: RedeemOutcomeOf["open"] = { kind: "unopenable" };
    expect([_readWithOpenOutcome, _revokeWithRedeemOutcome, _openWithRevokeOutcome, outcome]).toHaveLength(4);
  });
});

// ── Compile-time: decideRedeemStep returns exactly RedeemSuccessorTable's entry ──

describe("RedeemSuccessorTable: decideRedeemStep's answer is the entry its progress and outcome name", () => {
  const opened = { context: { nowMs: NOW }, progress: { kind: "open", held: HELD }, outcome: { kind: "opened" } } as const;
  const redeemed = { context: { nowMs: NOW }, progress: { kind: "redeem", held: HELD }, outcome: { kind: "redeemed" } } as const;
  const refused = { context: { nowMs: NOW }, progress: { kind: "redeem", held: HELD }, outcome: { kind: "redeem-failed", fault: REFUSED } } as const;
  const revoked = { context: { nowMs: NOW }, progress: { kind: "revoke", read: HELD, refusal: REFUSED }, outcome: { kind: "revoked" } } as const;

  test("each entry is its own type: held → open, opened → redeem, redeemed → grant, a revoke → a fault", () => {
    const heldNext: RedeemPerformStep<"open"> = decideRedeemStep({ context: CONTEXT, progress: { kind: "read" }, outcome: HELD });
    const openedNext: RedeemPerformStep<"redeem"> = decideRedeemStep(opened);
    const redeemedNext: RedeemGranted = decideRedeemStep(redeemed);
    const revokedNext: RedeemFaulted = decideRedeemStep(revoked);
    const begun: RedeemBegun = beginRedeem(CONTEXT);
    const entry: RedeemSuccessorAt<"redeem", "redeem-failed"> = decideRedeemStep(refused);
    expect([heldNext.progress.kind, openedNext.progress.kind, redeemedNext.result.kind, revokedNext.result.kind, begun.kind, entry.kind]).toEqual([
      "open",
      "redeem",
      "grant",
      "fault",
      "perform",
      "perform",
    ]);
  });

  test("a successor the table does not name for that outcome does not compile", () => {
    // @ts-expect-error — an opened custody is redeemed next: the open row's `opened` entry is never a finish.
    const _openedFinishes: RedeemFaulted = decideRedeemStep(opened);
    // @ts-expect-error — redeemed grants: the redeem row's `redeemed` entry is never a fault.
    const _redeemedFaults: RedeemFaulted = decideRedeemStep(redeemed);
    // @ts-expect-error — every revoke outcome finishes: the revoke row names no perform.
    const _revokedPerforms: RedeemPerformStep<"revoke"> = decideRedeemStep(revoked);
    // @ts-expect-error — a failed redeem revokes only when Entra refused, so its entry may also be a fault.
    const _failedAlwaysRevokes: RedeemPerformStep<"revoke"> = decideRedeemStep(refused);
    // @ts-expect-error — the redeem row has no `opened` entry.
    const _noSuchEntry: RedeemSuccessorAt<"redeem", "opened"> = decideRedeemStep(opened);
    expect([_openedFinishes, _redeemedFaults, _revokedPerforms, _failedAlwaysRevokes, _noSuchEntry]).toHaveLength(5);
  });
});

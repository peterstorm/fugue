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
 * - held → open → redeem → redeemed is the only granting path
 * - no step ever writes a credential: the only write a step can name is the revoke
 * - an outcome of another progress does not compile (@ts-expect-error)
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { runId as runIdOf } from "@fuguejs/framework";
import type { AgentClientId } from "../auth.js";
import type {
  DelegatedGrantFault,
  ReauthorizationReason,
  TransientStatus,
  UnreachableCause,
} from "../capability-authority-contract.js";
import type {
  CustodyBinding,
  CustodyVersion,
  HeldRead,
  RedeemAwaiting,
  RedeemContext,
  RedeemOutcomeOf,
  RedeemPerform,
  RedeemProgress,
  RedeemResult,
  RedeemStep,
} from "../delegated-custody-contract.js";
import { beginRedeem, decideRedeemStep } from "../delegated-custody.js";
import { epochMsOf } from "../duration.js";
import type { HostError } from "../host-error.js";
import type { EntraObjectId, EntraTenantId, EpochMs } from "../run-authority-contract.js";

// ── Fixtures: the values the store's get and the cell would hand the decision ──

const T0 = 1_800_000_000_000;

/** Stands in for custodyBindingOf(bound): the decision reads only runId and expiresAtMs. */
const bindingOf = (id: string, expiresAtMs: number): CustodyBinding =>
  ({
    runId: runIdOf(id),
    agentClientId: "agent-a" as AgentClientId,
    entra: { oid: "00000000-0000-4000-8000-000000000001" as EntraObjectId, tid: "00000000-0000-4000-8000-0000000000aa" as EntraTenantId },
    expiresAtMs: epochMsOf(expiresAtMs),
  }) as CustodyBinding;

/** Stands in for the store's get: a held record with its version and the binding it was read under. */
const heldReadOf = (binding: CustodyBinding, kid = "k1"): HeldRead =>
  ({
    kind: "held",
    sealed: { kid, iv: "aXY", ciphertext: "Y2lwaGVy" },
    version: { runId: binding.runId, raw: `{"kind":"held","kid":"${kid}"}` } as CustodyVersion,
    binding,
  }) as HeldRead;

const BINDING = bindingOf("run-1", T0 + 3_600_000);
const NOW = epochMsOf(T0);
const CONTEXT: RedeemContext = { binding: BINDING, nowMs: NOW };
const HELD = heldReadOf(BINDING);

const status = (s: number): UnreachableCause => ({ kind: "status", status: s as TransientStatus });
const CAUSES: readonly UnreachableCause[] = [status(429), status(503), { kind: "timeout" }, { kind: "network" }];

const REFUSED: DelegatedGrantFault = { kind: "reauthorization-required", reason: "refused" };
/** Every DelegatedGrantFault shape other than Entra's refusal. */
const OTHER_GRANT_FAULTS: readonly DelegatedGrantFault[] = [
  { kind: "grant-missing", grants: [{ kind: "entra-exchange" }] },
  { kind: "unconfigured", why: "absent", keys: ["DELEGATED_SCOPE"] },
  { kind: "unconfigured", why: "rejected", keys: ["offline_access"] },
  { kind: "federation-rejected", reason: "audience" },
  { kind: "unreachable", hop: "realm", cause: { kind: "timeout" } },
  { kind: "unreachable", hop: "entra", cause: status(500) },
];
const REVOKE_WRITE_ERRORS: readonly HostError["kind"][] = ["redis-unavailable", "internal-invariant-violated"];

/** Every outcome each progress can report, as the cell would. */
const outcomesOf = (progress: RedeemProgress, binding: CustodyBinding): readonly RedeemAwaiting["outcome"][] => {
  switch (progress.kind) {
    case "read":
      return [
        { kind: "absent" },
        { kind: "revoked", reason: "refused" },
        heldReadOf(binding),
        ...CAUSES.map((cause) => ({ kind: "store-failed", cause }) as const),
      ];
    case "open":
      return [{ kind: "opened" }, { kind: "unopenable" }];
    case "redeem":
      return [
        { kind: "redeemed" },
        { kind: "redeem-failed", fault: REFUSED },
        ...OTHER_GRANT_FAULTS.map((fault) => ({ kind: "redeem-failed", fault }) as const),
      ];
    case "revoke":
      return [
        { kind: "revoked" },
        { kind: "not-current" },
        { kind: "skipped-aborted" },
        ...REVOKE_WRITE_ERRORS.map((error) => ({ kind: "store-failed", error }) as const),
      ];
    default: {
      const unreachable: never = progress;
      return unreachable;
    }
  }
};

/** The awaiting value for a performed step: the step's own context and progress, plus one of its outcomes. */
const awaitingOf = (perform: RedeemPerform, outcome: RedeemAwaiting["outcome"]): RedeemAwaiting =>
  ({ context: perform.context, progress: perform.progress, outcome }) as RedeemAwaiting;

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
const performOf = (step: RedeemStep): Extract<RedeemStep, { kind: "perform" }> => {
  if (step.kind !== "perform") throw new Error(`expected perform, got finish ${JSON.stringify(step.result)}`);
  return step;
};

const reauthorizationRequired = (reason: ReauthorizationReason): RedeemResult => ({
  kind: "fault",
  fault: { kind: "reauthorization-required", reason },
});

// ── Arbitraries ──────────────────────────────────────────────────────────────

const instantArb = fc.integer({ min: 1_600_000_000_000, max: 2_000_000_000_000 });
/** A redeem context and its binding, with the binding expiry anywhere around the redeem instant. */
const contextArb: fc.Arbitrary<RedeemContext> = fc
  .tuple(fc.stringMatching(/^[a-z0-9]{1,10}$/), instantArb, fc.integer({ min: -10_000_000, max: 10_000_000 }))
  .map(([id, now, offset]) => ({ binding: bindingOf(`run-${id}`, now + offset), nowMs: epochMsOf(now) }));
const liveContextArb = contextArb.filter((c) => c.nowMs < c.binding.expiresAtMs);

// ── The begin rows ───────────────────────────────────────────────────────────

describe("beginRedeem", () => {
  test("at or past the binding expiry the redeem finishes custody-expired with no effect at all", () => {
    fc.assert(
      fc.property(instantArb, fc.integer({ min: 0, max: 10_000_000 }), (expiry, late) => {
        const context = { binding: bindingOf("run-x", expiry), nowMs: epochMsOf(expiry + late) };
        const step = beginRedeem(context);
        expect(step).toEqual({ kind: "finish", result: reauthorizationRequired("custody-expired"), log: [] });
        // Zero store reads and zero Entra calls: no path has a single performed step.
        expect(pathsFrom(context).every((p) => p.performed.length === 0)).toBe(true);
      }),
    );
  });

  test("before the binding expiry the one next effect is the store read, under the redeem's own context", () => {
    fc.assert(
      fc.property(liveContextArb, (context) => {
        expect(beginRedeem(context)).toEqual({ kind: "perform", context, progress: { kind: "read" } });
      }),
    );
  });

  test("the boundary: one ms before the expiry reads, at the expiry it does not", () => {
    expect(beginRedeem({ binding: bindingOf("run-b", T0), nowMs: epochMsOf(T0 - 1) }).kind).toBe("perform");
    expect(beginRedeem({ binding: bindingOf("run-b", T0), nowMs: epochMsOf(T0) }).kind).toBe("finish");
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

  test("unopenable → custody-absent, logged custody-unopenable with the run id and kid only", () => {
    const held = heldReadOf(BINDING, "kid-7");
    const step = decideRedeemStep({ ...open, progress: { kind: "open", held }, outcome: { kind: "unopenable" } });
    expect(step).toEqual({
      kind: "finish",
      result: reauthorizationRequired("custody-absent"),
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

  test("refused → revoke the read it redeemed, guarded on that read's version", () => {
    expect(decideRedeemStep({ ...redeem, outcome: { kind: "redeem-failed", fault: REFUSED } })).toEqual({
      kind: "perform",
      context: { nowMs: NOW },
      progress: { kind: "revoke", read: HELD },
    });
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
  const revoke = { context: { nowMs: NOW }, progress: { kind: "revoke", read: HELD } } as const;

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

  test("the log names the run the HeldRead was read under", () => {
    const other = heldReadOf(bindingOf("run-other", T0 + 1000));
    const step = finishOf(
      decideRedeemStep({ context: { nowMs: NOW }, progress: { kind: "revoke", read: other }, outcome: { kind: "store-failed", error: "redis-unavailable" } }),
    );
    expect(step.log).toEqual([{ kind: "custody-revocation-write-failed", runId: runIdOf("run-other"), error: "redis-unavailable" }]);
  });
});

// ── The whole protocol, over every path ──────────────────────────────────────

describe("every redeem path", () => {
  test("finishes within four performed steps, from any context", () => {
    fc.assert(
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
      expect(path.performed[2]?.outcome).toEqual({ kind: "redeem-failed", fault: REFUSED });
    }
  });

  test("a store read fault only ever finishes unreachable{custody-store}", () => {
    fc.assert(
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

  test("held → open (opened) → redeem (redeemed) is the only granting path", () => {
    fc.assert(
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

  test("a refused redeem never grants, and the revoke is its only write, performed once", () => {
    fc.assert(
      fc.property(liveContextArb, (context) => {
        const refused = pathsFrom(context).filter((p) =>
          p.performed.some((a) => a.progress.kind === "redeem" && a.outcome.kind === "redeem-failed" && a.outcome.fault === REFUSED),
        );
        expect(refused.length).toBeGreaterThan(0);
        for (const path of refused) {
          expect(path.finish.result).toEqual(reauthorizationRequired("refused"));
          expect(path.performed.filter((a) => a.progress.kind === "revoke")).toHaveLength(1);
          expect(path.performed.at(-1)?.progress.kind).toBe("revoke");
        }
      }),
    );
  });

  test("no step ever writes a credential: the revoke is the only write, and it follows only Entra's refusal", () => {
    fc.assert(
      fc.property(contextArb, (context) => {
        for (const path of pathsFrom(context)) {
          path.performed.forEach((a, i) => {
            expect(["read", "open", "redeem", "revoke"]).toContain(a.progress.kind);
            if (a.progress.kind === "revoke") {
              const previous = path.performed[i - 1];
              expect(previous?.progress.kind).toBe("redeem");
              expect(previous?.outcome).toEqual({ kind: "redeem-failed", fault: REFUSED });
            }
          });
        }
      }),
    );
  });

  test("every later progress keeps the HeldRead the read returned: one binding source per redeem", () => {
    fc.assert(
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

  test("no finish carries credential material: results and logs hold kinds, run ids and kids only", () => {
    for (const path of pathsFrom(CONTEXT)) {
      const rendered = JSON.stringify(path.finish);
      expect(rendered).not.toContain(HELD.sealed.ciphertext);
      expect(rendered).not.toContain(HELD.sealed.iv);
      expect(rendered).not.toContain(HELD.version.raw);
    }
  });
});

// ── Compile-time: each progress admits only its own outcomes ─────────────────

describe("RedeemAwaiting pairs a progress with its own outcomes only", () => {
  test("an outcome of another progress does not compile", () => {
    // @ts-expect-error — `opened` is the open progress's outcome, never the read's.
    const _readWithOpenOutcome: RedeemAwaiting = { context: CONTEXT, progress: { kind: "read" }, outcome: { kind: "opened" } };
    // @ts-expect-error — `redeemed` is the redeem progress's outcome, never the revoke's.
    const _revokeWithRedeemOutcome: RedeemAwaiting = { context: { nowMs: NOW }, progress: { kind: "revoke", read: HELD }, outcome: { kind: "redeemed" } };
    // @ts-expect-error — `revoked` is the revoke progress's outcome, never the open's.
    const _openWithRevokeOutcome: RedeemAwaiting = { context: { nowMs: NOW }, progress: { kind: "open", held: HELD }, outcome: { kind: "revoked" } };
    const outcome: RedeemOutcomeOf["open"] = { kind: "unopenable" };
    expect([_readWithOpenOutcome, _revokeWithRedeemOutcome, _openWithRevokeOutcome, outcome]).toHaveLength(4);
  });

  test("performOf/finishOf witnesses: a decision is either one effect or a finish", () => {
    expect(performOf(beginRedeem(CONTEXT)).progress).toEqual({ kind: "read" });
    const instant: EpochMs = NOW;
    expect(finishOf(beginRedeem({ binding: bindingOf("run-e", instant), nowMs: instant })).log).toEqual([]);
  });
});

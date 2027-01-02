// run-status.property.test.ts — LC-2, the HITL run-status machine.
//
// The oracle is the plan's LC-2 transition table, written out here by hand
// (never read from the machine): for each requested update, the states it may
// leave. The machine must accept exactly those (state, update) pairs, refuse
// every other one with a typed refusal, accept a terminal row only as a
// byte-equal rewrite, and admit no entry into `reauthorized` but from
// `awaiting-reauthorization`. `queued` is create-only: no update can name it.

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { nonEmptyString, REAUTHORIZATION_REASONS } from "@fuguejs/framework";
import type { FrameworkError } from "@fuguejs/framework";
import { describeRunStatusRefusal, isTerminalRunStatus, transitionRunStatus } from "../run-status.js";
import type { RunStatus, RunStatusUpdate } from "../run-status.js";
import { nodeIdArb } from "./fixtures/identity-generators.js";

type Kind = RunStatus["kind"];
type UpdateKind = RunStatusUpdate["kind"];

const KINDS: readonly Kind[] = [
  "queued",
  "running",
  "suspended",
  "awaiting-reauthorization",
  "reauthorized",
  "completed",
  "failed",
  "cancelled",
];
const UPDATE_KINDS: readonly UpdateKind[] = [
  "running",
  "suspended",
  "awaiting-reauthorization",
  "reauthorized",
  "completed",
  "failed",
  "cancelled",
];

/** LC-2 (plan › Lifecycles): event (the requested update) → the states it may leave. */
const LC2: { readonly [K in UpdateKind]: readonly Kind[] } = {
  running: ["queued", "running", "suspended", "reauthorized"],
  suspended: ["running"],
  "awaiting-reauthorization": ["running"],
  reauthorized: ["awaiting-reauthorization"],
  completed: ["running", "completed"],
  failed: ["running", "suspended", "awaiting-reauthorization", "failed"],
  cancelled: ["queued", "running", "suspended", "awaiting-reauthorization", "reauthorized", "cancelled"],
};

const TERMINAL: readonly Kind[] = ["completed", "failed", "cancelled"];
/** A waiting run fails without running again only because nobody decided its review (ADR-0137). */
const declared = (current: RunStatus, next: RunStatusUpdate): boolean =>
  LC2[next.kind].includes(current.kind)
  && !(current.kind === "suspended" && next.kind === "failed" && next.error.kind !== "review-expired");

// ── Generators: only valid statuses, built through the production constructors ──

const reasonArb = fc.constantFrom(...REAUTHORIZATION_REASONS);
const frameworkErrorArb: fc.Arbitrary<FrameworkError> = fc.oneof(
  fc.string().map((reason): FrameworkError => ({ kind: "aborted", reason })),
  fc.tuple(nodeIdArb, fc.string()).map(([id, message]): FrameworkError => ({
    kind: "node-crash",
    retriability: "non-retriable",
    nodeId: id,
    message,
  })),
  nodeIdArb.map((id): FrameworkError => ({ kind: "review-expired", nodeId: id })),
);

/**
 * Statuses as the stores hold them: plain objects, as a parsed record or an
 * object literal is (fast-check's records have a null prototype, which no
 * persisted or constructed status does).
 */
const plain = <T extends object>(arb: fc.Arbitrary<T>): fc.Arbitrary<T> =>
  arb.map((value) => structuredClone(value));

const statusArbOf = (kind: Kind): fc.Arbitrary<RunStatus> => {
  switch (kind) {
    case "queued":
    case "running":
    case "cancelled":
      return fc.constant({ kind });
    case "suspended":
      return plain(fc.record({
        kind: fc.constant(kind),
        nodeId: nodeIdArb,
        prompt: fc.string({ minLength: 1 }).filter((s) => s.trim().length > 0).map(nonEmptyString),
      }));
    case "awaiting-reauthorization":
      return plain(fc.record({
        kind: fc.constant(kind),
        nodeId: nodeIdArb,
        capability: fc.stringMatching(/^[a-z]+:[a-z.]+$/),
        reason: reasonArb,
      }));
    case "reauthorized":
      return plain(fc.record({ kind: fc.constant(kind), nodeId: nodeIdArb }));
    case "completed":
      return plain(fc.record({ kind: fc.constant(kind), output: fc.jsonValue() }));
    case "failed":
      return plain(fc.record({ kind: fc.constant(kind), error: frameworkErrorArb }));
    default:
      return kind satisfies never;
  }
};

const statusArb: fc.Arbitrary<RunStatus> = fc.constantFrom(...KINDS).chain(statusArbOf);
const updateArb: fc.Arbitrary<RunStatusUpdate> = fc
  .constantFrom(...UPDATE_KINDS)
  .chain((kind) => statusArbOf(kind) as fc.Arbitrary<RunStatusUpdate>);

/** A fresh structural copy: equal bytes, never the same reference. */
const copyOf = <T>(value: T): T => structuredClone(value);

// ── Properties ───────────────────────────────────────────────────────────────

describe("LC-2 transitionRunStatus: exactly the declared transitions", () => {
  test("every (kind, update kind) pair: accepted for some update iff LC-2 declares it (terminal self-rows as their byte-equal rewrite)", async () => {
    const accepted: string[] = [];
    for (const from of KINDS) {
      for (const to of UPDATE_KINDS) {
        const current = (await fc.sample(statusArbOf(from), { numRuns: 1, seed: 7 }))[0]!;
        const updates = from === to ? [copyOf(current)] : await fc.sample(statusArbOf(to), { numRuns: 50, seed: 11 });
        if (updates.some((next) => transitionRunStatus(current, next as RunStatusUpdate).ok)) accepted.push(`${from} -> ${to}`);
      }
    }
    expect(accepted.sort()).toEqual(
      UPDATE_KINDS.flatMap((to) => LC2[to].map((from) => `${from} -> ${to}`)).sort(),
    );
  });

  test("a declared pair from a live state accepts the requested update unchanged, whatever its fields", async () => {
    await fc.assert(
      fc.property(statusArb, updateArb, (current, next) => {
        fc.pre(!TERMINAL.includes(current.kind) && declared(current, next));
        expect(transitionRunStatus(current, next)).toEqual({ ok: true, value: next });
      }),
      { numRuns: 500 },
    );
  });

  test("an undeclared pair is an undeclared-transition refusal naming both kinds", async () => {
    await fc.assert(
      fc.property(statusArb, updateArb, (current, next) => {
        fc.pre(!declared(current, next));
        expect(transitionRunStatus(current, next)).toEqual({
          ok: false,
          error: { kind: "undeclared-transition", from: current.kind, to: next.kind },
        });
      }),
      { numRuns: 500 },
    );
  });

  test("the machine's verdict is the oracle's for every generated (state, update)", async () => {
    await fc.assert(
      fc.property(statusArb, updateArb, (current, next) => {
        const expected = declared(current, next)
          && (!TERMINAL.includes(current.kind) || JSON.stringify(current) === JSON.stringify(next));
        expect(transitionRunStatus(current, next).ok).toBe(expected);
      }),
      { numRuns: 1_000 },
    );
  });
});

describe("LC-2 terminal rows accept only a byte-equal rewrite", () => {
  const terminalArb = fc.constantFrom<Kind>(...TERMINAL).chain(statusArbOf);

  test("an equal copy of a terminal status is accepted and answered as written (idempotent settle)", async () => {
    await fc.assert(
      fc.property(terminalArb, (current) => {
        const rewrite = copyOf(current) as RunStatusUpdate;
        expect(transitionRunStatus(current, rewrite)).toEqual({ ok: true, value: rewrite });
      }),
    );
  });

  test("a different terminal of the same kind is a terminal-rewrite refusal", async () => {
    await fc.assert(
      fc.property(terminalArb, terminalArb, (current, next) => {
        fc.pre(current.kind === next.kind && JSON.stringify(current) !== JSON.stringify(next));
        expect<unknown>(transitionRunStatus(current, next as RunStatusUpdate)).toEqual({
          ok: false,
          error: { kind: "terminal-rewrite", status: current.kind },
        });
      }),
    );
  });

  test("no update leaves a terminal state for another state: resurrection is refused", async () => {
    await fc.assert(
      fc.property(terminalArb, updateArb, (current, next) => {
        fc.pre(next.kind !== current.kind);
        const result = transitionRunStatus(current, next);
        expect(result.ok).toBe(false);
      }),
      { numRuns: 300 },
    );
  });
});

describe("LC-2 re-authorization states", () => {
  test("no entry into reauthorized but from awaiting-reauthorization", async () => {
    await fc.assert(
      fc.property(statusArb, statusArbOf("reauthorized"), (current, next) => {
        expect(transitionRunStatus(current, next as RunStatusUpdate).ok).toBe(current.kind === "awaiting-reauthorization");
      }),
      { numRuns: 300 },
    );
  });

  test("a parked run leaves awaiting-reauthorization only by re-authorization, failure or cancellation", async () => {
    await fc.assert(
      fc.property(statusArbOf("awaiting-reauthorization"), updateArb, (current, next) => {
        expect(transitionRunStatus(current, next).ok).toBe(
          next.kind === "reauthorized" || next.kind === "failed" || next.kind === "cancelled",
        );
      }),
      { numRuns: 300 },
    );
  });

  test("a run parks awaiting-reauthorization only from running; a re-park of a parked run is refused", async () => {
    await fc.assert(
      fc.property(statusArb, statusArbOf("awaiting-reauthorization"), (current, next) => {
        expect(transitionRunStatus(current, next as RunStatusUpdate).ok).toBe(current.kind === "running");
      }),
      { numRuns: 300 },
    );
  });

  test("a reauthorized run leaves only for running (the resume slice) or cancellation", async () => {
    await fc.assert(
      fc.property(statusArbOf("reauthorized"), updateArb, (current, next) => {
        expect(transitionRunStatus(current, next).ok).toBe(next.kind === "running" || next.kind === "cancelled");
      }),
      { numRuns: 300 },
    );
  });
});

describe("LC-2 a waiting run", () => {
  test("fails without running again only as review-expired", async () => {
    await fc.assert(
      fc.property(statusArbOf("suspended"), frameworkErrorArb, (current, error) => {
        expect(transitionRunStatus(current, { kind: "failed", error }).ok).toBe(error.kind === "review-expired");
      }),
    );
  });
});

describe("LC-2 queued is create-only", () => {
  test("no update names queued: it is not a RunStatusUpdate", () => {
    // @ts-expect-error — `queued` is create-only, so it is not a requested update.
    const queued: RunStatusUpdate = { kind: "queued" };
    expect<string>(queued.kind).toBe("queued");
  });

  test("queued is left only for running or cancellation", async () => {
    await fc.assert(
      fc.property(updateArb, (next) => {
        expect(transitionRunStatus({ kind: "queued" }, next).ok).toBe(next.kind === "running" || next.kind === "cancelled");
      }),
    );
  });
});

describe("isTerminalRunStatus", () => {
  test("is true exactly for completed, failed and cancelled: the states no update leaves", async () => {
    await fc.assert(
      fc.property(statusArb, (status) => {
        expect(isTerminalRunStatus(status)).toBe(TERMINAL.includes(status.kind));
      }),
    );
  });
});

describe("describeRunStatusRefusal", () => {
  test("names the refused transition's kinds and whether the source was terminal", () => {
    expect(describeRunStatusRefusal({ kind: "undeclared-transition", from: "suspended", to: "completed" }))
      .toBe("cannot transition 'suspended' run directly to 'completed'");
    expect(describeRunStatusRefusal({ kind: "terminal-rewrite", status: "failed" }))
      .toBe("cannot rewrite terminal 'failed' run with a different 'failed' status");
  });
});

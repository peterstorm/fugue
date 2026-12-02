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
import { nodeId, nonEmptyString } from "@fuguejs/framework";
import type { FrameworkError } from "@fuguejs/framework";
import type { ReauthorizationReason } from "../../domain/capability-authority-contract.js";
import { describeRunStatusRefusal, isTerminalRunStatus, transitionRunStatus } from "../run-status.js";
import type { RunStatus, RunStatusUpdate } from "../run-status.js";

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
];
const UPDATE_KINDS: readonly UpdateKind[] = [
  "running",
  "suspended",
  "awaiting-reauthorization",
  "reauthorized",
  "completed",
  "failed",
];

/** LC-2 (plan › Lifecycles): event (the requested update) → the states it may leave. */
const LC2: { readonly [K in UpdateKind]: readonly Kind[] } = {
  running: ["queued", "running", "suspended", "reauthorized"],
  suspended: ["running"],
  "awaiting-reauthorization": ["running"],
  reauthorized: ["awaiting-reauthorization"],
  completed: ["running", "completed"],
  failed: ["running", "awaiting-reauthorization", "failed"],
};

const TERMINAL: readonly Kind[] = ["completed", "failed"];
const declared = (from: Kind, to: UpdateKind): boolean => LC2[to].includes(from);

// ── Generators: only valid statuses, built through the production constructors ──

const nodeIdArb = fc.stringMatching(/^[a-z][a-z0-9_-]{0,15}$/).map(nodeId);
const reasonArb = fc.constantFrom<ReauthorizationReason>("refused", "custody-expired", "custody-absent");
const frameworkErrorArb: fc.Arbitrary<FrameworkError> = fc.oneof(
  fc.string().map((reason): FrameworkError => ({ kind: "aborted", reason })),
  fc.tuple(nodeIdArb, fc.string()).map(([id, message]): FrameworkError => ({
    kind: "node-crash",
    retriability: "non-retriable",
    nodeId: id,
    message,
  })),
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
      return fc.constant({ kind });
    case "running":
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
  test("every (kind, update kind) pair: accepted iff LC-2 declares it (terminal self-rows as their byte-equal rewrite)", () => {
    const accepted: string[] = [];
    for (const from of KINDS) {
      for (const to of UPDATE_KINDS) {
        const current = fc.sample(statusArbOf(from), { numRuns: 1, seed: 7 })[0]!;
        const next = from === to ? (copyOf(current) as RunStatusUpdate) : (fc.sample(statusArbOf(to), { numRuns: 1, seed: 11 })[0] as RunStatusUpdate);
        if (transitionRunStatus(current, next).ok) accepted.push(`${from} -> ${to}`);
      }
    }
    expect(accepted.sort()).toEqual(
      UPDATE_KINDS.flatMap((to) => LC2[to].map((from) => `${from} -> ${to}`)).sort(),
    );
  });

  test("a declared pair from a live state accepts the requested update unchanged, whatever its fields", () => {
    fc.assert(
      fc.property(statusArb, updateArb, (current, next) => {
        fc.pre(!TERMINAL.includes(current.kind) && declared(current.kind, next.kind));
        expect(transitionRunStatus(current, next)).toEqual({ ok: true, value: next });
      }),
      { numRuns: 500 },
    );
  });

  test("an undeclared pair is an undeclared-transition refusal naming both kinds", () => {
    fc.assert(
      fc.property(statusArb, updateArb, (current, next) => {
        fc.pre(!declared(current.kind, next.kind));
        expect(transitionRunStatus(current, next)).toEqual({
          ok: false,
          error: { kind: "undeclared-transition", from: current.kind, to: next.kind },
        });
      }),
      { numRuns: 500 },
    );
  });

  test("the machine's verdict is the oracle's for every generated (state, update)", () => {
    fc.assert(
      fc.property(statusArb, updateArb, (current, next) => {
        const expected = declared(current.kind, next.kind)
          && (!TERMINAL.includes(current.kind) || JSON.stringify(current) === JSON.stringify(next));
        expect(transitionRunStatus(current, next).ok).toBe(expected);
      }),
      { numRuns: 1_000 },
    );
  });
});

describe("LC-2 terminal rows accept only a byte-equal rewrite", () => {
  const terminalArb = fc.constantFrom<Kind>(...TERMINAL).chain(statusArbOf);

  test("an equal copy of a terminal status is accepted and answered as written (idempotent settle)", () => {
    fc.assert(
      fc.property(terminalArb, (current) => {
        const rewrite = copyOf(current) as RunStatusUpdate;
        expect(transitionRunStatus(current, rewrite)).toEqual({ ok: true, value: rewrite });
      }),
    );
  });

  test("a different terminal of the same kind is a terminal-rewrite refusal", () => {
    fc.assert(
      fc.property(terminalArb, terminalArb, (current, next) => {
        fc.pre(current.kind === next.kind && JSON.stringify(current) !== JSON.stringify(next));
        expect<unknown>(transitionRunStatus(current, next as RunStatusUpdate)).toEqual({
          ok: false,
          error: { kind: "terminal-rewrite", from: current.kind, to: next.kind },
        });
      }),
    );
  });

  test("no update leaves a terminal state for another state: resurrection is refused", () => {
    fc.assert(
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
  test("no entry into reauthorized but from awaiting-reauthorization", () => {
    fc.assert(
      fc.property(statusArb, statusArbOf("reauthorized"), (current, next) => {
        expect(transitionRunStatus(current, next as RunStatusUpdate).ok).toBe(current.kind === "awaiting-reauthorization");
      }),
      { numRuns: 300 },
    );
  });

  test("a parked run leaves awaiting-reauthorization only by re-authorization or failure", () => {
    fc.assert(
      fc.property(statusArbOf("awaiting-reauthorization"), updateArb, (current, next) => {
        expect(transitionRunStatus(current, next).ok).toBe(next.kind === "reauthorized" || next.kind === "failed");
      }),
      { numRuns: 300 },
    );
  });

  test("a run parks awaiting-reauthorization only from running; a re-park of a parked run is refused", () => {
    fc.assert(
      fc.property(statusArb, statusArbOf("awaiting-reauthorization"), (current, next) => {
        expect(transitionRunStatus(current, next as RunStatusUpdate).ok).toBe(current.kind === "running");
      }),
      { numRuns: 300 },
    );
  });

  test("a reauthorized run leaves only for running (the resume slice)", () => {
    fc.assert(
      fc.property(statusArbOf("reauthorized"), updateArb, (current, next) => {
        expect(transitionRunStatus(current, next).ok).toBe(next.kind === "running");
      }),
      { numRuns: 300 },
    );
  });
});

describe("LC-2 queued is create-only", () => {
  test("no update names queued: it is not a RunStatusUpdate", () => {
    // @ts-expect-error — `queued` is create-only, so it is not a requested update.
    const queued: RunStatusUpdate = { kind: "queued" };
    expect<string>(queued.kind).toBe("queued");
  });

  test("queued is left only for running", () => {
    fc.assert(
      fc.property(updateArb, (next) => {
        expect(transitionRunStatus({ kind: "queued" }, next).ok).toBe(next.kind === "running");
      }),
    );
  });
});

describe("isTerminalRunStatus", () => {
  test("is true exactly for completed and failed: the two states no update leaves", () => {
    fc.assert(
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
    expect(describeRunStatusRefusal({ kind: "terminal-rewrite", from: "failed", to: "failed" }))
      .toBe("cannot rewrite terminal 'failed' run as a different 'failed'");
  });
});

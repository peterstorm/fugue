/**
 * `request-rejected`: the kind a DAG author returns to say "the caller's
 * request is wrong" — the request passed the DAG's `inputSchema`, but the
 * DAG's own logic refuses it (issue #59, item 2). Distinct from `validation`,
 * which the framework also raises for its own server-side faults.
 *
 * Pinned here, through the public barrel:
 *   - the factory's shape, and its refusal of a blank `field` (empty or all
 *     whitespace): `field` is a `NonEmptyString`;
 *   - the kinds list and the standalone kind marker know the kind;
 *   - it round-trips through the persisted wire schema for any node id, field
 *     and message, and the parse refuses a record whose field is missing or
 *     blank;
 *   - it is non-retriable: a node returning it runs once, even with a retry
 *     limit, and the run ends `Err` with exactly that error;
 *   - it formats to one line naming the node and the field.
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { z } from "zod";
import {
  asFrameworkError,
  asNonEmptyString,
  createTransformNode,
  defineDagFromArray,
  formatFrameworkError,
  frameworkError,
  isFrameworkError,
  isFrameworkErrorKind,
  nonEmptyString,
  PersistedFrameworkErrorSchema,
  runDag,
  type FrameworkError,
} from "../index.js";
import { FRAMEWORK_ERROR_KINDS, messageOf, retriabilityOf } from "../types/errors.js";
import { DAG_INPUT, ID_PATTERN, nodeId } from "../types/ids.js";
import { err, ok } from "../types/result.js";
import { testNodeContext } from "./_context-factories.js";

// ---------------------------------------------------------------------------
// Generators — valid domain values only, built through the production factory.
// ---------------------------------------------------------------------------

const nodeIdArb = fc.stringMatching(ID_PATTERN);
// Any string the brand's own parser admits, minted by its constructor.
const fieldArb = fc.string().filter((s) => asNonEmptyString(s) !== undefined).map(nonEmptyString);
// Empty or all whitespace: exactly the strings `asNonEmptyString` refuses.
const blankArb = fc.stringMatching(/^\s*$/);
const messageArb = fc.string();
const rejectionArb: fc.Arbitrary<FrameworkError> = fc
  .tuple(nodeIdArb, fieldArb, messageArb)
  .map(([nid, field, message]) => frameworkError.requestRejected(nid, field, message));

const viaWire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const example = frameworkError.requestRejected("score-one-lead", "cvr", "CVR 123 not found");

describe("request-rejected: the factory", () => {
  it("builds the kind with a branded node id, the field and the message", () => {
    expect(example).toEqual({
      kind: "request-rejected",
      nodeId: nodeId("score-one-lead"),
      field: nonEmptyString("cvr"),
      message: "CVR 123 not found",
    });
  });

  it("refuses an empty field: a refusal naming no field tells the caller nothing to fix", () => {
    expect(() => frameworkError.requestRejected("score-one-lead", "", "CVR 123 not found")).toThrow();
  });

  it("refuses a whitespace-only field", () => {
    expect(() => frameworkError.requestRejected("score-one-lead", " \t\n", "CVR 123 not found")).toThrow();
  });

  it("refuses every blank field, empty or all whitespace", async () => {
    await fc.assert(
      fc.property(blankArb, (field) => {
        expect(() => frameworkError.requestRejected("score-one-lead", field, "m")).toThrow();
      }),
    );
  });

  it("keeps the field byte for byte, surrounding whitespace included", async () => {
    await fc.assert(
      fc.property(fieldArb, (field) => {
        const e = frameworkError.requestRejected("score-one-lead", field, "m");
        expect(e.kind === "request-rejected" && e.field).toBe(field);
      }),
    );
  });

  it("is a kind of the compiler-checked taxonomy and a valid standalone kind marker", () => {
    expect(FRAMEWORK_ERROR_KINDS).toContain("request-rejected");
    expect(isFrameworkErrorKind("request-rejected")).toBe(true);
  });
});

describe("request-rejected: persisted wire schema", () => {
  it("round-trips through JSON and the persisted schema unchanged, for any node id, field and message", async () => {
    await fc.assert(
      fc.property(rejectionArb, (e) => {
        const parsed = PersistedFrameworkErrorSchema.safeParse(viaWire(e));
        expect(parsed.success).toBe(true);
        if (parsed.success) expect(parsed.data).toEqual(e);
        expect(isFrameworkError(e)).toBe(true);
        expect(asFrameworkError(viaWire(e))).toEqual(e);
      }),
    );
  });

  const refused: ReadonlyArray<readonly [string, unknown]> = [
    ["an empty field", { kind: "request-rejected", nodeId: "n", field: "", message: "m" }],
    ["a whitespace-only field", { kind: "request-rejected", nodeId: "n", field: " \t\n", message: "m" }],
    ["a missing field", { kind: "request-rejected", nodeId: "n", message: "m" }],
    ["a missing message", { kind: "request-rejected", nodeId: "n", field: "f" }],
    ["an invalid node id", { kind: "request-rejected", nodeId: "bad node id", field: "f", message: "m" }],
  ];
  for (const [label, record] of refused) {
    it(`refuses ${label}`, () => {
      expect(PersistedFrameworkErrorSchema.safeParse(record).success).toBe(false);
      expect(isFrameworkError(record)).toBe(false);
    });
  }

  it("refuses every blank field, empty or all whitespace", async () => {
    await fc.assert(
      fc.property(blankArb, (field) => {
        const record = { kind: "request-rejected", nodeId: "n", field, message: "m" };
        expect(PersistedFrameworkErrorSchema.safeParse(record).success).toBe(false);
        expect(asFrameworkError(record)).toBeUndefined();
      }),
    );
  });
});

describe("request-rejected: retriability", () => {
  it("is non-retriable for any rejection (the same request gets the same answer)", async () => {
    await fc.assert(fc.property(rejectionArb, (e) => retriabilityOf(e) === "non-retriable"));
  });
});

describe("request-rejected: formatting", () => {
  it("formatFrameworkError renders one line naming the node, the field and the message", () => {
    const line = formatFrameworkError(example);
    expect(line).toBe("node 'score-one-lead' rejected the request (field 'cvr'): CVR 123 not found");
  });

  it("messageOf keeps the whole structured payload (retry-exhausted lastError)", () => {
    expect(messageOf(example)).toBe(JSON.stringify(example));
  });
});

describe("request-rejected: through runDag", () => {
  const LeadSchema = z.object({ cvr: z.string() });
  const ScoreSchema = z.object({ score: z.number() });

  /** A one-node DAG whose node refuses every request, counting its runs. */
  const rejectingDag = (onRun: () => void) => {
    const score = createTransformNode({
      id: "score-one-lead",
      inputSchema: LeadSchema,
      outputSchema: ScoreSchema,
      transform: (lead) => {
        onRun();
        return lead.cvr === "known"
          ? ok({ score: 1 })
          : err(frameworkError.requestRejected("score-one-lead", "cvr", `CVR ${lead.cvr} not found`));
      },
    });
    return defineDagFromArray({
      id: "score-lead",
      nodes: [{ ...score, retry: { backoffMs: [1, 1, 1] } }],
      edges: [{ from: DAG_INPUT, to: "score-one-lead" }],
    });
  };

  it("ends Err with exactly the node's rejection", async () => {
    const result = await runDag(rejectingDag(() => {}), { cvr: "123" }, testNodeContext());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toEqual(
        frameworkError.requestRejected("score-one-lead", "cvr", "CVR 123 not found"),
      );
    }
  });

  it("is never retried, even when the node has a retry limit", async () => {
    let runs = 0;
    const result = await runDag(rejectingDag(() => { runs += 1; }), { cvr: "123" }, testNodeContext(), {
      retryLimits: { "score-one-lead": 3 },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("request-rejected");
    expect(runs).toBe(1);
  });
});

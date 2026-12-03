/**
 * Self-test of the refused run-authority parse point CT-1 and CT-3 check
 * refusal statuses through: refusalStatusOf answers each refusal kind's
 * status and, for delegation-not-established, each reason's; it throws on a
 * reason the table does not know; and runAuthorityRefusedSchema refuses an
 * unknown kind and a body that is not a run-authority refusal. The expected
 * statuses are written out here, from CT-1's refusal table, not read from the
 * table under test.
 */

import { describe, expect, test } from "bun:test";
import { RUN_AUTHORITY_REFUSAL_STATUS, refusalStatusOf, runAuthorityRefusedSchema, servedRefusalSchema } from "./hitl-wire-schemas.js";
import type { ServedRefusal } from "./hitl-wire-schemas.js";

/** CT-1's status for every refusal kind but delegation-not-established. */
const STATUS_BY_KIND: readonly (readonly [ServedRefusal["kind"], number])[] = [
  ["capability-unknown", 503],
  ["delegated-capability-requires-user", 403],
  ["delegated-token-required", 401],
  ["delegated-token-invalid", 401],
  ["identity-binding-mismatch", 403],
  ["reauthorization-initiator-mismatch", 403],
  ["reauthorization-window-closed", 410],
  ["reauthorization-agent-unmapped", 503],
  ["reauthorization-token-required", 401],
  ["delegated-token-unexpected", 400],
  ["delegation-unconfigured", 503],
  ["agent-client-unmapped", 503],
];

/** CT-1's status for each delegation-not-established reason. */
const STATUS_BY_DELEGATION_REASON: readonly (readonly [string, number])[] = [
  ["refused", 403],
  ["federation-rejected", 502],
  ["grant-missing", 403],
  ["unreachable", 503],
  ["unconfigured", 503],
  ["defect", 500],
  ["window-closed", 503],
];

const served = (refusal: Readonly<Record<string, unknown>>): ServedRefusal => {
  const parsed = servedRefusalSchema.safeParse(refusal);
  if (!parsed.success) throw new Error(`a served refusal the schema refuses: ${JSON.stringify(refusal)}`);
  return parsed.data;
};

describe("refusalStatusOf", () => {
  for (const [kind, status] of STATUS_BY_KIND) {
    test(`a ${kind} refusal is served at ${status}`, () => {
      expect(refusalStatusOf(served({ kind }))).toBe(status);
    });
  }

  for (const [reason, status] of STATUS_BY_DELEGATION_REASON) {
    test(`a delegation-not-established{${reason}} refusal is served at ${status}`, () => {
      expect(refusalStatusOf(served({ kind: "delegation-not-established", reason }))).toBe(status);
    });
  }

  test("the rows above cover every kind and every delegation-not-established reason the table holds", () => {
    const { "delegation-not-established": reasons, ...byKind } = RUN_AUTHORITY_REFUSAL_STATUS;
    expect(Object.keys(byKind).sort()).toEqual(STATUS_BY_KIND.map(([kind]) => kind).sort());
    expect(Object.keys(reasons).sort()).toEqual(STATUS_BY_DELEGATION_REASON.map(([reason]) => reason).sort());
  });

  test("throws on a delegation-not-established reason the table does not know, naming the refusal", () => {
    expect(() => refusalStatusOf(served({ kind: "delegation-not-established", reason: "unheard-of" }))).toThrow(
      "a delegation-not-established refusal with no reason the table knows",
    );
  });

  test("throws on a delegation-not-established refusal with no reason", () => {
    expect(() => refusalStatusOf(served({ kind: "delegation-not-established" }))).toThrow("no reason the table knows");
  });

  test("a reason inherited from Object.prototype is not a reason the table knows", () => {
    expect(() => refusalStatusOf(served({ kind: "delegation-not-established", reason: "constructor" }))).toThrow("no reason the table knows");
  });
});

describe("runAuthorityRefusedSchema", () => {
  const body = (overrides: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> => ({
    ok: false,
    error: "run-authority-refused",
    message: "refused",
    details: { refusal: { kind: "delegated-token-required" } },
    ...overrides,
  });

  test("parses a refused run authority, its typed refusal in details.refusal", () => {
    const parsed = runAuthorityRefusedSchema.safeParse(body({}));
    expect(parsed.success).toBe(true);
    expect(parsed.success ? parsed.data.details.refusal.kind : undefined).toBe("delegated-token-required");
  });

  test("refuses a refusal whose kind RunAuthorityRefusal does not name", () => {
    expect(runAuthorityRefusedSchema.safeParse(body({ details: { refusal: { kind: "made-up-refusal" } } })).success).toBe(false);
  });

  test("refuses a kind inherited from Object.prototype", () => {
    expect(runAuthorityRefusedSchema.safeParse(body({ details: { refusal: { kind: "toString" } } })).success).toBe(false);
  });

  test("refuses a body whose error is not run-authority-refused", () => {
    expect(runAuthorityRefusedSchema.safeParse(body({ error: "run-not-awaiting-reauthorization" })).success).toBe(false);
  });

  test("refuses a body that is not a refusal", () => {
    expect(runAuthorityRefusedSchema.safeParse(body({ ok: true })).success).toBe(false);
  });
});

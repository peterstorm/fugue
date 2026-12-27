/**
 * The UnbrokeredAccess constructor (domain/run-access.ts) holds the same
 * invariant as the app and delegating accesses: the access is frozen and its
 * passThrough is a frozen copy (frozen-collections.ts), on both of its paths,
 * unbrokeredAccessOf at admission and parseRunAccess at the run store. No
 * holder, and no alias of the set it was built from, can add, drop or clear a
 * name that checkAdmittedAuthority and routeRequirement read.
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { tryNodeId, type NodeId } from "@fuguejs/framework";
import { parseRunAccess, serializeRunAccess, unbrokeredAccessOf } from "../run-access.js";
import type { AdmittedAccess, RawCapabilityRequirement } from "../run-authority-contract.js";

const NODE: NodeId = (() => {
  const id = tryNodeId("node");
  if (!id.ok) throw new Error("fixture: node id");
  return id.value;
})();

const requirementsOf = (names: readonly string[]): readonly RawCapabilityRequirement[] =>
  names.map((capability) => ({ nodeId: NODE, capability }));

/** The passThrough as a writable Set would be cast: the calls a holder that reached past ReadonlySet could attempt. */
const writablePassThrough = (access: AdmittedAccess): Set<string> => access.passThrough as Set<string>;

const unbrokeredFromStore = (names: readonly string[]): AdmittedAccess => {
  const parsed = parseRunAccess({ kind: "unbrokered", passThrough: [...names] });
  if (!parsed.ok) throw new Error("expected an unbrokered record to parse");
  return parsed.value;
};

const expectImmutable = (access: AdmittedAccess, names: readonly string[]): void => {
  expect(access.kind).toBe("unbrokered");
  expect(Object.isFrozen(access)).toBe(true);
  expect(Object.isFrozen(access.passThrough)).toBe(true);
  const passThrough = writablePassThrough(access);
  expect(() => passThrough.add("injected:name")).toThrow(TypeError);
  expect(() => passThrough.delete(names[0] ?? "absent")).toThrow(TypeError);
  expect(() => passThrough.clear()).toThrow(TypeError);
  expect(Reflect.set(access, "passThrough", new Set(["injected:name"]))).toBe(false);
  expect([...access.passThrough]).toEqual([...names]);
};

const namesArb = fc.uniqueArray(fc.string({ minLength: 1 }), { minLength: 1, maxLength: 8 });

describe("UnbrokeredAccess is immutable in fact", () => {
  it("unbrokeredAccessOf builds a frozen access over a frozen passThrough", async () => {
    await fc.assert(
      fc.property(namesArb, (names) => {
        expectImmutable(unbrokeredAccessOf(requirementsOf(names)), names);
      }),
    );
  });

  it("parseRunAccess restores an unbrokered record as a frozen access over a frozen passThrough", async () => {
    await fc.assert(
      fc.property(namesArb, (names) => {
        expectImmutable(unbrokeredFromStore(names), names);
      }),
    );
  });

  it("the stored form still round-trips, by value", async () => {
    await fc.assert(
      fc.property(namesArb, (names) => {
        const access = unbrokeredAccessOf(requirementsOf(names));
        expect(parseRunAccess(serializeRunAccess(access))).toEqual({ ok: true, value: access });
      }),
    );
  });
});

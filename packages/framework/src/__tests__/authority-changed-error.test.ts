/**
 * `authorityChangedError`, the one construction of an `authority-changed`
 * failure: one drift is one failure, whatever order its changes were found in
 * (ADR-0130). The rest of the `authority-unavailable` kind is pinned in
 * `authority-unavailable-error.test.ts`.
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import {
  asFrameworkError,
  authorityChangedError,
  isFrameworkError,
  type AuthorityChangedCapability,
  type AuthorityUnavailableCause,
} from "../index.js";

const nameArb = fc.stringMatching(/^[a-z][a-z0-9.:-]{0,23}$/);
const changeArb: fc.Arbitrary<AuthorityChangedCapability> = fc.record({
  // Few names, so one capability often carries several changes and repeats occur.
  capability: fc.oneof(fc.constantFrom("a", "b", "c"), nameArb),
  change: fc.constantFrom("mode-changed", "removed", "newly-brokered", "resource-changed", "permissions-changed"),
});
const changesArb = fc
  .tuple(changeArb, fc.array(changeArb, { maxLength: 5 }))
  .map(([first, rest]): readonly [AuthorityChangedCapability, ...AuthorityChangedCapability[]] => [first, ...rest]);

describe("authorityChangedError — the one construction of an authority-changed failure", () => {
  const pairOf = ({ capability, change }: AuthorityChangedCapability): string => `${capability} ${change}`;

  it("keeps every change once, takes its scope from the first, and is a well-formed FrameworkError", async () => {
    await fc.assert(
      fc.property(nameArb, changesArb, (agent, changes) => {
        const e = authorityChangedError(agent, changes);
        const pairs = e.cause.changes.map(pairOf);
        expect(new Set(pairs)).toEqual(new Set(changes.map(pairOf)));
        expect(pairs).toHaveLength(new Set(pairs).size);
        expect<string>(e.scope).toBe(e.cause.changes[0].capability);
        // No capability sorts before the scope.
        expect(changes.every(({ capability }) => capability >= e.scope)).toBe(true);
        expect(e.agentClientId).toBe(agent);
        expect(isFrameworkError(e)).toBe(true);
      }),
    );
  });

  it("builds the same failure whatever order the changes were found in, and however often one was named", async () => {
    await fc.assert(
      fc.property(
        changesArb.chain((changes) => fc.tuple(fc.constant(changes), fc.shuffledSubarray([...changes, ...changes], { minLength: changes.length * 2 }))),
        ([changes, [first, ...rest]]) => {
          if (first === undefined) throw new Error("the generator yields non-empty lists");
          expect(authorityChangedError("agent", [first, ...rest])).toEqual(authorityChangedError("agent", changes));
        },
      ),
    );
  });

  it("is idempotent: rebuilding from its own changes changes nothing", async () => {
    await fc.assert(fc.property(changesArb, (changes) => {
      const e = authorityChangedError("agent", changes);
      expect(authorityChangedError("agent", e.cause.changes)).toEqual(e);
    }));
  });

  it("keeps only the declared fields of a richer change, so extras neither survive nor tell equal drifts apart", async () => {
    await fc.assert(fc.property(changesArb, fc.string(), fc.string(), ([first, ...rest], from, to) => {
      const enriched = authorityChangedError("agent", [{ ...first, ...{ from, to } }, ...rest.map((change) => ({ ...change, from }))]);
      expect(enriched).toEqual(authorityChangedError("agent", [first, ...rest]));
      expect(isFrameworkError(enriched)).toBe(true);
    }));
  });

  it("sorts by code unit, not by locale: the two disagree on punctuation", () => {
    expect("a.b".localeCompare("a:b", "en")).toBe(1);
    const e = authorityChangedError("agent", [{ capability: "a:b", change: "removed" }, { capability: "a.b", change: "removed" }]);
    expect(e.cause.changes.map(({ capability }) => capability)).toEqual(["a.b", "a:b"]);
    expect<string>(e.scope).toBe("a.b");
  });

  it("keeps both changes of one capability", () => {
    expect<unknown>(authorityChangedError("a", [
      { capability: "s", change: "resource-changed" },
      { capability: "r", change: "removed" },
      { capability: "s", change: "mode-changed" },
    ]).cause.changes).toEqual([
      { capability: "r", change: "removed" },
      { capability: "s", change: "mode-changed" },
      { capability: "s", change: "resource-changed" },
    ]);
  });

  it("recovers a failure stored in another order as the canonical one; as it stands it is no FrameworkError", () => {
    const stored = {
      kind: "authority-unavailable", scope: "z", agentClientId: "a",
      cause: { kind: "authority-changed", changes: [{ capability: "z", change: "removed" }, { capability: "b", change: "removed" }] },
    };
    expect(isFrameworkError(stored)).toBe(false);
    expect(asFrameworkError(stored)).toEqual(
      authorityChangedError("a", [{ capability: "b", change: "removed" }, { capability: "z", change: "removed" }]),
    );
  });

  it("a hand-written change list does not compile as a cause", () => {
    // @ts-expect-error only authorityChangedError puts the changes in canonical form
    const loose: AuthorityUnavailableCause = { kind: "authority-changed", changes: [{ capability: "s", change: "removed" }] };
    expect(loose.kind).toBe("authority-changed");
  });
});

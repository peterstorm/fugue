// identity.test.ts — the HITL approver projection (FR-041, ADR-0060).
//
// A durable run no longer carries a persisted caller identity: its record holds
// the RunAuthority admission decided (RunRecord.authority), so nothing here
// reconstructs a caller. What remains is the Teams approver's resolution to the
// fugue teams the button path authorizes against.

import { describe, it, expect } from "bun:test";
import fc from "fast-check";
import { canAccessDag, markTeam } from "../../domain/auth.js";
import { parseEntraObjectId } from "../../domain/entra-guid.js";
import type { EntraObjectId } from "../../domain/run-authority-contract.js";
import { approverTeamIdentity } from "../identity.js";

const oidOf = (raw: string): EntraObjectId => {
  const parsed = parseEntraObjectId(raw);
  if (!parsed.ok) throw new Error(`fixture oid ${raw} is not a GUID`);
  return parsed.value;
};

const ALICE = oidOf("aaaaaaaa-0000-4000-8000-00000000000a");
const BOB = oidOf("bbbbbbbb-0000-4000-8000-00000000000b");
const EMPTY = oidOf("eeeeeeee-0000-4000-8000-00000000000e");
const UNKNOWN = oidOf("99999999-0000-4000-8000-000000000009");

// ── approverTeamIdentity (FR-041, US5, SC-006) ───────────────────────────────
// Resolves a Teams approver's parsed aadObjectId to the TeamsApprover the HITL
// button path authorizes against — at parity with the HTTP path
// (`canAccessDag`), and never a fabricated realm principal.
describe("approverTeamIdentity — HITL approver resolution (FR-041, SC-006)", () => {
  const MAP = { [ALICE]: ["sales", "ops"], [BOB]: ["marketing"], [EMPTY]: [] };

  it("resolves a mapped approver to a TeamsApprover whose canAccessDag clears ONLY their teams", () => {
    const alice = approverTeamIdentity(MAP, ALICE);
    expect(alice).toBeDefined();
    if (alice === undefined) throw new Error("expected an approver");
    expect(alice.kind).toBe("teams-approver");
    expect(canAccessDag(alice, markTeam("sales"))).toBe(true);
    expect(canAccessDag(alice, markTeam("ops"))).toBe(true);
    expect(canAccessDag(alice, markTeam("marketing"))).toBe(false);
  });

  it("carries the approver's aadObjectId and NO realm principal (no sub, azp or entra)", () => {
    const bob = approverTeamIdentity(MAP, BOB);
    if (bob === undefined) throw new Error("expected an approver");
    expect(bob.aadObjectId).toBe(BOB);
    expect(Object.keys(bob).sort()).toEqual(["aadObjectId", "canRunDag", "kind"]);
    expect(bob).not.toHaveProperty("sub");
    expect(bob).not.toHaveProperty("entra");
  });

  it("matches a config key spelled in upper case: GUIDs compare without regard to case", () => {
    const upper = { [ALICE.toUpperCase()]: ["sales"] };
    const alice = approverTeamIdentity(upper, ALICE);
    if (alice === undefined) throw new Error("expected an approver");
    expect(alice.aadObjectId).toBe(ALICE);
    expect(canAccessDag(alice, markTeam("sales"))).toBe(true);
  });

  it("SC-006 fail-closed: an UNKNOWN aadObjectId resolves to undefined (authorizes nothing)", () => {
    expect(approverTeamIdentity(MAP, UNKNOWN)).toBeUndefined();
  });

  it("a config key that is not a GUID never matches anyone", () => {
    expect(approverTeamIdentity({ "aad-alice": ["sales"], toString: ["sales"] }, ALICE)).toBeUndefined();
  });

  it("a mapped approver with an EMPTY team set authorizes no team (fail-closed)", () => {
    const empty = approverTeamIdentity(MAP, EMPTY);
    if (empty === undefined) throw new Error("expected an approver");
    expect(canAccessDag(empty, markTeam("sales"))).toBe(false);
    expect(canAccessDag(empty, markTeam(""))).toBe(false);
  });

  it("does NOT resolve inherited Object.prototype keys to a membership (fail-closed)", () => {
    const polluted = Object.create({ [ALICE]: ["sales"] }) as Record<string, readonly string[]>;
    expect(approverTeamIdentity(polluted, ALICE)).toBeUndefined();
  });

  it("an empty map refuses every approver (no mappings → nothing authorized)", () => {
    expect(approverTeamIdentity({}, ALICE)).toBeUndefined();
  });

  it("∀ approver, dagTeam ∉ teams ⇒ canAccessDag(resolved, dagTeam) === false (SC-006 parity property)", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string()),
        fc.string().map(markTeam),
        (teams, dagTeam) => {
          fc.pre(!teams.includes(dagTeam));
          const id = approverTeamIdentity({ [ALICE]: teams }, ALICE);
          if (id === undefined) throw new Error("mapped approver must resolve");
          return canAccessDag(id, dagTeam) === false;
        },
      ),
      { numRuns: 500 },
    );
  });

  it("∀ approver, dagTeam ∈ teams ⇒ canAccessDag(resolved, dagTeam) === true (complement)", () => {
    fc.assert(
      fc.property(fc.array(fc.string(), { minLength: 1 }), fc.nat(), (teams, pick) => {
        const dagTeam = markTeam(teams[pick % teams.length] ?? "");
        const id = approverTeamIdentity({ [ALICE]: teams }, ALICE);
        if (id === undefined) throw new Error("mapped approver must resolve");
        return canAccessDag(id, dagTeam) === true;
      }),
      { numRuns: 200 },
    );
  });
});

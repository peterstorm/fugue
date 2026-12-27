/** HITL_APPROVER_GROUPS (ADR-0128): the group map parsed whole or refused whole, and the teams a membership gives. */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { parseApproverGroups, teamsOfGroups } from "../approver-groups.js";
import type { ApproverGroups } from "../approver-groups.js";
import { markTeam } from "../auth.js";
import type { EntraGroupId } from "../run-authority-contract.js";

const SALES = "aaaaaaaa-0000-4000-8000-00000000000a";
const OPS = "bbbbbbbb-0000-4000-8000-00000000000b";

const parsed = (raw: Readonly<Record<string, readonly string[]>>): ApproverGroups => {
  const groups = parseApproverGroups(raw);
  if (!groups.ok) throw new Error(groups.error);
  return groups.value;
};

const guidArb = fc.uuid().map((id) => id.toLowerCase());
const teamsArb = fc.uniqueArray(fc.constantFrom("sales", "ops", "marketing", "legal"), { minLength: 1 });
const mapArb = fc.dictionary(guidArb, teamsArb, { minKeys: 1, maxKeys: 6 });

describe("parseApproverGroups", () => {
  it("reads group ids in any letter case and team names as every other team name is read", () => {
    expect([...parsed({ [SALES.toUpperCase()]: [" Sales "], [OPS]: ["ops", "legal"] })]).toEqual([
      [SALES as EntraGroupId, [markTeam("sales")]],
      [OPS as EntraGroupId, [markTeam("ops"), markTeam("legal")]],
    ]);
  });

  it.each([
    ["no group", {}, "must name at least one group"],
    ["a group's name instead of its id", { approvers: ["sales"] }, "'approvers' is not an Entra group's object id (a GUID)"],
    ["a group for no team", { [SALES]: [] }, `'${SALES}' must name at least one team, and no blank one`],
    ["a blank team", { [SALES]: ["sales", " "] }, `'${SALES}' must name at least one team, and no blank one`],
    ["every fault at once", { x: ["sales"], [OPS]: [] }, `'x' is not an Entra group's object id (a GUID); '${OPS}' must name at least one team, and no blank one`],
    ["one group in two spellings", { [SALES]: ["sales"], [SALES.toUpperCase()]: ["ops"] }, "names one group twice, in different letter case"],
  ])("refuses %s", (_case, raw, error) => {
    expect(parseApproverGroups(raw)).toEqual({ ok: false, error });
  });
});

describe("teamsOfGroups", () => {
  it("gives each member exactly the teams of their own groups, and a stranger's group nothing", async () => {
    await fc.assert(fc.property(mapArb, fc.array(guidArb), fc.context(), (raw, strangers, ctx) => {
      const groups = parsed(raw);
      for (const [group, teams] of groups) {
        ctx.log(group);
        const others = strangers.filter((id) => !(id in raw)) as EntraGroupId[];
        expect(teamsOfGroups(groups, new Set([group, ...others]))).toEqual(teams);
      }
      expect(teamsOfGroups(groups, new Set())).toEqual([]);
    }));
  });

  it("never takes a team away when a person joins another group", async () => {
    await fc.assert(fc.property(mapArb, fc.iterator(fc.boolean(), { minLength: Number.POSITIVE_INFINITY }), (raw, coins) => {
      const groups = parsed(raw);
      const some = new Set([...groups.keys()].filter(() => coins.next().value));
      const more = teamsOfGroups(groups, new Set(groups.keys()));
      expect(teamsOfGroups(groups, some).every((team) => more.includes(team))).toBe(true);
    }));
  });
});

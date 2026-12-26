/** One source of Teams approvers (ADR-0128): groups at the tenant's sign-in, or the list, never both. */

import { describe, expect, it } from "bun:test";
import { parseApproverGroups } from "../approver-groups.js";
import { approverSourceOf } from "../approver-source.js";

describe("approverSourceOf", () => {
  const parsed = parseApproverGroups({ "aaaaaaaa-0000-4000-8000-00000000000a": ["sales"] });
  if (!parsed.ok) throw new Error(parsed.error);
  const groups = parsed.value;
  const LIST = { "11111111-1111-1111-1111-111111111111": ["sales"] };
  const TENANT_URL = "https://login.microsoftonline.com/3f2504e0-4f89-41d3-9a0c-0305e82c3301/oauth2/v2.0/token";
  const BY_GROUP = { HITL_APPROVER_GROUPS: groups, HITL_APPROVER_TEAMS: {}, BOT_TOKEN_URL: TENANT_URL };
  const BOTH = { field: "HITL_APPROVER_GROUPS", message: "Must not be set together with HITL_APPROVER_TEAMS: a person taken out of a group would keep the right the list gives" } as const;
  const SHARED = {
    field: "BOT_TOKEN_URL",
    message: "must be the tenant's own token endpoint (https://login.microsoftonline.com/<tenant>/oauth2/v2.0/token) when HITL_APPROVER_GROUPS is set: the groups are read as the bot's app in that tenant",
  } as const;

  it("is the list without groups, whatever the sign-in", () => {
    expect(approverSourceOf({ HITL_APPROVER_TEAMS: LIST })).toEqual({ ok: true, value: { kind: "list", teams: LIST } });
  });

  it("is the groups with the endpoint they are read through", () => {
    expect(approverSourceOf(BY_GROUP)).toEqual({ ok: true, value: { kind: "groups", groups, tokenUrl: TENANT_URL as never } });
  });

  it.each([
    ["groups beside the list", { ...BY_GROUP, HITL_APPROVER_TEAMS: LIST }, [BOTH]],
    ["groups over the default sign-in", { ...BY_GROUP, BOT_TOKEN_URL: undefined }, [SHARED]],
    ["groups over a shared sign-in", { ...BY_GROUP, BOT_TOKEN_URL: "https://login.microsoftonline.com/common/oauth2/v2.0/token" }, [SHARED]],
    ["both faults", { ...BY_GROUP, HITL_APPROVER_TEAMS: LIST, BOT_TOKEN_URL: undefined }, [BOTH, SHARED]],
  ])("refuses %s", (_case, settings, issues) => {
    expect(approverSourceOf(settings)).toEqual({ ok: false, error: issues });
  });
});

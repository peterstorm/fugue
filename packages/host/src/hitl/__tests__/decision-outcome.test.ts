// decision-outcome.test.ts — the outcome a decision resolves its gate with
// (AS-043): every approver kind and every action kind, on plain values.

import { describe, it, expect } from "bun:test";
import { ok } from "@fuguejs/framework";
import type { NodeId } from "@fuguejs/framework";
import { markTeam } from "../../domain/auth.js";
import { epochMsOf } from "../../domain/duration.js";
import { parseEntraPrincipal } from "../../domain/entra-guid.js";
import { parseRealmSubject } from "../../domain/jwt-validation.js";
import { outcomeOf } from "../decision.js";
import { parseActedBy, parseTeamsActivityId } from "../types.js";
import type { ApprovalChannel, DecidedAction } from "../types.js";
import { oidOf, unwrap } from "./fixtures/identity-generators.js";

const DECIDED_AT = epochMsOf(1_700_000_000_000);
const ALICE_SUB = unwrap(parseRealmSubject("realm-alice"));
const ALICE_ENTRA = unwrap(parseEntraPrincipal({ oid: "11111111-2222-4333-8444-555555555555", tid: "99999999-8888-4777-8666-555555555555" }));
const CLICKER_OID = oidOf("aaaaaaaa-0000-4000-8000-00000000000a");
const ACTIVITY = unwrap(parseTeamsActivityId("f:activity-1"));
const ACTED_BY = unwrap(parseActedBy("Alice in the bridge"));

/**
 * Every approver kind a decision can name, with the exact actor text the gate
 * resolves with: the framework records it as who decided.
 */
const APPROVERS: readonly { readonly channel: ApprovalChannel; readonly actor: string }[] = [
  { channel: { channel: "http", approver: { kind: "realm-user", realmSub: ALICE_SUB, entra: ALICE_ENTRA } }, actor: "realm user realm-alice" },
  { channel: { channel: "http", approver: { kind: "team", team: markTeam("sales") } }, actor: "team sales" },
  { channel: { channel: "http", approver: { kind: "admin" } }, actor: "admin" },
  { channel: { channel: "http", approver: { kind: "admin" }, actedBy: ACTED_BY }, actor: "Alice in the bridge" },
  {
    channel: { channel: "teams", approver: { kind: "teams-user", aadObjectId: CLICKER_OID }, teamsActivityId: ACTIVITY },
    actor: "teams user aaaaaaaa-0000-4000-8000-00000000000a",
  },
];

/** Every action kind, each carrying every field its kind can carry. */
const ACTIONS: readonly DecidedAction[] = [
  { kind: "approve" },
  { kind: "approve-with-edit", newOutput: { edited: true, recipients: ["ops"] } },
  { kind: "reject", reason: "wrong recipients" },
  { kind: "reroute", targetNodeId: "draft" as NodeId, reason: "redo the draft" },
];

describe("outcomeOf", () => {
  for (const { channel, actor } of APPROVERS) {
    for (const action of ACTIONS) {
      it(`AS-043: a ${action.kind} by the ${channel.approver.kind} approver is the whole action, its actor '${actor}'`, () => {
        // Every field of the action passes through (newOutput, reason, targetNodeId), plus the approver as actor.
        expect(outcomeOf({ ...channel, action, decidedAtMs: DECIDED_AT })).toEqual({ ...action, actor });
      });
    }
  }
});

describe("parseActedBy (#237)", () => {
  it("trims and bounds caller attribution, and refuses anything but a printable non-empty string up to 256 characters", () => {
    expect(parseActedBy("  Alice in the bridge  ")).toEqual(ok(ACTED_BY));
    expect(parseActedBy("a".repeat(256)).ok).toBe(true);
    for (const raw of [undefined, null, 7, {}, "", "   ", "a".repeat(257), "line\nbreak", "tab\there", "nul\u0000"]) {
      expect(parseActedBy(raw).ok, String(raw)).toBe(false);
    }
  });
});

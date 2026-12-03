// decision-retry.property.test.ts — a retried attempt is a duplicate of the
// decision it wrote (AS-043, IN-20), whatever its action carries.
//
// A decision's action names no actor: its approver is the one statement of
// who decided. That rule holds once, where approvalAttemptOf issues the
// DecideAttempt, so the attempt and the decision it writes carry the same
// actor-free action and classifyDecisionAttempt compares like with like. An
// HTTP retry whose action named an actor therefore classifies as the duplicate
// it is, never as not-pending.
//
// Generators build only valid domain values, through the production parsers;
// the action generator includes an `actor` the channel may hand the service.

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { nodeId } from "@fuguejs/framework";
import type { HumanAction, NodeId } from "@fuguejs/framework";
import { markTeam } from "../../domain/auth.js";
import type { AuthIdentity, Team } from "../../domain/auth.js";
import { epochMsOf } from "../../domain/duration.js";
import { classifyDecisionAttempt, decisionOf } from "../decision.js";
import { parseTeamsActivityId } from "../types.js";
import type { DecideAttempt, DecisionGate, TeamsActivityId, TeamsClicker } from "../types.js";
import { decideAttemptOf, oidArb, principalArb, realmSubArb, teamArb, unwrap } from "./fixtures/identity-generators.js";

// ── Generators ───────────────────────────────────────────────────────────────

const nodeIdArb: fc.Arbitrary<NodeId> = fc.stringMatching(/^[a-z][a-z0-9_-]{0,15}$/).map(nodeId);
const activityIdArb = fc.stringMatching(/^[A-Za-z0-9:-]{1,24}$/).map((s) => unwrap(parseTeamsActivityId(s)));

/** Who a channel verified the caller as: an HTTP identity of each kind, or a mapped Teams clicker. */
type Caller =
  | { readonly channel: "http"; readonly identity: AuthIdentity }
  | { readonly channel: "teams"; readonly clicker: TeamsClicker; readonly teamsActivityId: TeamsActivityId };

const httpCallerArb: fc.Arbitrary<Caller> = fc.oneof(
  fc.tuple(realmSubArb, principalArb).map(([sub, entra]): Caller => ({
    channel: "http",
    identity: { kind: "user", sub, azp: "frontend", entra, canRunDag: () => true },
  })),
  teamArb.map((team): Caller => ({ channel: "http", identity: { kind: "team", team, label: `team:${team}` } })),
  fc.constant<Caller>({ channel: "http", identity: { kind: "admin" } }),
);
const teamsCallerArb: fc.Arbitrary<Caller> = fc.tuple(oidArb, activityIdArb).map(([aadObjectId, teamsActivityId]): Caller => ({
  channel: "teams",
  clicker: { kind: "teams-approver", aadObjectId, canRunDag: () => true },
  teamsActivityId,
}));
const callerArb = fc.oneof(httpCallerArb, teamsCallerArb);

/** An action as a channel may hand the service: any kind, naming an actor or not. */
const actionArb: fc.Arbitrary<HumanAction> = fc
  .tuple(
    fc.oneof(
      fc.constant<HumanAction>({ kind: "approve" }),
      fc.string().map((reason): HumanAction => ({ kind: "reject", reason })),
      fc.oneof(fc.string(), fc.integer(), fc.record({ note: fc.string() })).map((newOutput): HumanAction => ({ kind: "approve-with-edit", newOutput })),
      fc.tuple(nodeIdArb, fc.option(fc.string(), { nil: undefined })).map(([targetNodeId, reason]): HumanAction =>
        reason === undefined ? { kind: "reroute", targetNodeId } : { kind: "reroute", targetNodeId, reason }),
    ),
    fc.option(fc.string(), { nil: undefined }),
  )
  .map(([action, actor]) => (actor === undefined ? action : { ...action, actor }));

const gateArb: fc.Arbitrary<DecisionGate> = fc.oneof(
  fc.constant<DecisionGate>({ kind: "current" }),
  nodeIdArb.map((n): DecisionGate => ({ kind: "card", nodeId: n })),
);

const atArb = fc.nat({ max: 2 ** 40 }).map(epochMsOf);

/** The team whose run admits `caller`: a team credential's own team, else sales (every other caller here may run any DAG). */
const admittingTeamOf = (caller: Caller): Team =>
  caller.channel === "http" && caller.identity.kind === "team" ? caller.identity.team : markTeam("sales");

/** The decide attempt `caller`'s request for `action` at `gate` is, through its one issuer. */
const attemptBy = (caller: Caller, action: HumanAction, gate: DecisionGate): DecideAttempt =>
  decideAttemptOf({ ...caller, gate, action }, admittingTeamOf(caller));

const attemptArb: fc.Arbitrary<DecideAttempt> = fc.tuple(callerArb, actionArb, gateArb).map(([c, a, g]) => attemptBy(c, a, g));

// ── Properties ───────────────────────────────────────────────────────────────

describe("classifyDecisionAttempt — the attempt that wrote a decision is its duplicate", () => {
  test("AS-043 / IN-20: for every attempt, the decision it wrote classifies the attempt again as duplicate", () => {
    fc.assert(fc.property(attemptArb, atArb, (attempt, at) => {
      expect(classifyDecisionAttempt(attempt, { kind: "already-resolved", stored: decisionOf(attempt, at) })).toBe("duplicate");
    }));
  });

  test("AS-043: an HTTP retry whose action names an actor is a duplicate of the decision its first try wrote", () => {
    const admin: Caller = { channel: "http", identity: { kind: "admin" } };
    const action: HumanAction = { kind: "reject", reason: "wrong tone", actor: "alice" };
    const stored = decisionOf(attemptBy(admin, action, { kind: "current" }), epochMsOf(0));
    const retry = attemptBy(admin, action, { kind: "current" });
    expect(classifyDecisionAttempt(retry, { kind: "already-resolved", stored })).toBe("duplicate");
  });

  test("AS-043: an attempt carries the actor-free action its decision stores: one value, normalized where the attempt is issued", () => {
    fc.assert(fc.property(attemptArb, atArb, (attempt, at) => {
      expect(attempt.action).not.toHaveProperty("actor");
      expect(decisionOf(attempt, at).action).toEqual(attempt.action);
    }));
  });

  test("an actor alone never makes two HTTP actions differ: the same approver and action with another actor is a duplicate", () => {
    fc.assert(fc.property(httpCallerArb, actionArb, fc.string(), gateArb, atArb, (caller, action, actor, gate, at) => {
      const stored = decisionOf(attemptBy(caller, action, gate), at);
      const other = attemptBy(caller, { ...action, actor }, gate);
      expect(classifyDecisionAttempt(other, { kind: "already-resolved", stored })).toBe("duplicate");
    }));
  });
});

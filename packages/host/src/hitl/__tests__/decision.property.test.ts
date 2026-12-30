// decision.property.test.ts — the pure approval decisions (AD-9, FR-028, AS-043).
//
// classifyDecisionAttempt is total over (attempt, resolvePending's answer):
// accepted iff the write won; duplicate iff the stored decision is the same
// click (equal teamsActivityId for Teams; equal approver and action for HTTP);
// not-pending otherwise. authorizeApproval agrees with canAccessDag, and
// approvalAttemptOf refuses exactly what it refuses at a known run.
// unknownRunAttemptOf, the attempt at a run the store does not hold, never
// issues a decide attempt: a request naming an approver is unknown-run, a
// Teams click naming none unauthorized.
// approverDisplayOf never renders an object id it was not given. The
// persisted-decision parser refuses every shape that is not one whole
// HitlDecision: an http decision with a teams-user approver, a teams decision
// without its activity id, a record without an approver.
//
// Generators build only valid domain values, through the production parsers.

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { match } from "ts-pattern";
import { fromJson, toJson } from "@fuguejs/framework";
import type { HumanAction } from "@fuguejs/framework";
import { canAccessDag, markTeam } from "../../domain/auth.js";
import type { AgentClientId, AuthIdentity, Team, TeamsApprover } from "../../domain/auth.js";
import { epochMsOf } from "../../domain/duration.js";
import type { ExecutesAs } from "../../domain/run-authority-contract.js";
import {
  approvalAttemptOf,
  approvalRecordOf,
  authorizeApproval,
  classifyDecisionAttempt,
  decisionOf,
  requestApproverOf,
  unknownRunAttemptOf,
} from "../decision.js";
import { approverDisplayOf, describeActingPrincipal } from "../approval-display.js";
import { httpApproverOf } from "../identity.js";
import { parseReviewOpening } from "../types.js";
import { unwrap } from "./fixtures/identity-generators.js";
import type {
  ApprovalChannel,
  ApprovalRequest,
  ApproverRef,
  ApprovalAttempt,
  DecideAttempt,
  DecideAttemptFields,
  DecidedAction,
  DecisionGate,
  HitlDecision,
  HttpApproverRef,
  TeamsApproverRef,
  TelegramApproverRef,
  UnauthorizedAttempt,
  UnknownRunAttempt,
} from "../types.js";
import { parseStoredDecision } from "../adapters/decision-store.js";
import {
  TEAMS,
  activityIdArb,
  admittedAttemptOf,
  atArb,
  attemptAtRunOf,
  nodeIdArb,
  oidArb,
  telegramPressIdArb,
  telegramUserIdArb,
  principalArb,
  realmSubArb,
  teamArb,
} from "./fixtures/identity-generators.js";
import { userIdentityOf } from "../../domain/__tests__/fixtures/user-identity.js";

// ── Generators ───────────────────────────────────────────────────────────────

const httpApproverArb: fc.Arbitrary<HttpApproverRef> = fc.oneof(
  fc.tuple(realmSubArb, principalArb).map(([realmSub, entra]): HttpApproverRef => ({ kind: "realm-user", realmSub, entra })),
  teamArb.map((team): HttpApproverRef => ({ kind: "team", team })),
  fc.constant<HttpApproverRef>({ kind: "admin" }),
);
const teamsApproverArb: fc.Arbitrary<TeamsApproverRef> = oidArb.map((aadObjectId) => ({ kind: "teams-user", aadObjectId }));
const telegramApproverArb: fc.Arbitrary<TelegramApproverRef> = telegramUserIdArb.map((telegramUserId) => ({ kind: "telegram-user", telegramUserId }));
const approverArb: fc.Arbitrary<ApproverRef> = fc.oneof(httpApproverArb, teamsApproverArb, telegramApproverArb);

const actionArb: fc.Arbitrary<DecidedAction> = fc.oneof(
  fc.constant<DecidedAction>({ kind: "approve" }),
  fc.string().map((reason): DecidedAction => ({ kind: "reject", reason })),
  fc.oneof(fc.string(), fc.integer(), fc.record({ note: fc.string() })).map((newOutput): DecidedAction => ({ kind: "approve-with-edit", newOutput })),
  fc.tuple(nodeIdArb, fc.option(fc.string(), { nil: undefined })).map(([targetNodeId, reason]): DecidedAction =>
    reason === undefined ? { kind: "reroute", targetNodeId } : { kind: "reroute", targetNodeId, reason }),
);

const httpChannelArb: fc.Arbitrary<ApprovalChannel> = httpApproverArb.map((approver) => ({ channel: "http", approver }));
const teamsChannelArb: fc.Arbitrary<ApprovalChannel> = fc
  .tuple(teamsApproverArb, activityIdArb)
  .map(([approver, teamsActivityId]) => ({ channel: "teams", approver, teamsActivityId }));
const telegramChannelArb: fc.Arbitrary<ApprovalChannel> = fc
  .tuple(telegramApproverArb, telegramPressIdArb)
  .map(([approver, telegramPressId]) => ({ channel: "telegram", approver, telegramPressId }));
const channelArb = fc.oneof(httpChannelArb, teamsChannelArb, telegramChannelArb);

const gateArb: fc.Arbitrary<DecisionGate> = fc.oneof(
  fc.constant<DecisionGate>({ kind: "current" }),
  nodeIdArb.map((n): DecisionGate => ({ kind: "named", nodeId: n })),
  fc.tuple(nodeIdArb, fc.uuid()).map(([n, id]): DecisionGate => ({ kind: "opening", nodeId: n, opening: unwrap(parseReviewOpening(id)) })),
);

/** A caller the run's owner team admits, named by `approver` exactly as its channel verifies it. */
const admittedIdentityOf = (approver: HttpApproverRef): AuthIdentity =>
  match(approver)
    .returnType<AuthIdentity>()
    .with({ kind: "realm-user" }, ({ realmSub, entra }) => userIdentityOf({ realmSub, entra }))
    .with({ kind: "team" }, ({ team }) => ({ kind: "team", team, label: `team:${team}` }))
    .with({ kind: "admin" }, () => ({ kind: "admin" }))
    .exhaustive();

/** The request a channel hands the service for `channel`'s admitted caller. */
const requestOf = (channel: ApprovalChannel, action: HumanAction, gate: DecisionGate): ApprovalRequest =>
  match(channel)
    .returnType<ApprovalRequest>()
    .with({ channel: "http" }, ({ approver }) => ({ channel: "http", identity: admittedIdentityOf(approver), gate, action }))
    .with({ channel: "teams" }, ({ approver: { aadObjectId }, teamsActivityId }) => ({
      channel: "teams",
      clicker: { kind: "teams-approver", aadObjectId, canRunDag: () => true },
      teamsActivityId,
      gate,
      action,
    }))
    .with({ channel: "telegram" }, ({ approver: { telegramUserId }, telegramPressId }) => ({
      channel: "telegram",
      presser: { kind: "telegram-approver", telegramUserId, canRunDag: () => true },
      telegramPressId,
      gate,
      action,
    }))
    .exhaustive();

/**
 * A decide attempt as the service obtains one: `approvalAttemptOf` over an
 * admitted caller's request, at the run of the team that admits it. The
 * brand leaves no other way to build one.
 */
const attemptFrom = (channel: ApprovalChannel, action: HumanAction, gate: DecisionGate): DecideAttempt =>
  admittedAttemptOf(requestOf(channel, action, gate));

const attemptOn = (channel: fc.Arbitrary<ApprovalChannel>): fc.Arbitrary<DecideAttempt> =>
  fc.tuple(channel, actionArb, gateArb).map(([c, action, gate]) => attemptFrom(c, action, gate));
const attemptArb = attemptOn(channelArb);
const decisionArb: fc.Arbitrary<HitlDecision> = fc.tuple(attemptArb, atArb).map(([a, t]) => decisionOf(a, t));

/** Two values are the same value, by their canonical JSON. */
const same = (a: unknown, b: unknown): boolean => toJson(a) === toJson(b);

// ── classifyDecisionAttempt ──────────────────────────────────────────────────

describe("classifyDecisionAttempt — accepted iff the write won, duplicate iff the same click", () => {
  test("AS-043: an attempt whose write won is accepted, whatever it carries", async () => {
    await fc.assert(fc.property(attemptArb, (attempt) => {
      expect(classifyDecisionAttempt(attempt, { kind: "accepted" })).toBe("accepted");
    }));
  });

  test("AS-043: an attempt on no pending gate (none open, or an unknown run) is not-pending", async () => {
    await fc.assert(fc.property(attemptArb, (attempt) => {
      expect(classifyDecisionAttempt(attempt, { kind: "not-pending" })).toBe("not-pending");
    }));
  });

  test("AS-043: the same attempt again, whenever it was first decided, is a duplicate", async () => {
    await fc.assert(fc.property(attemptArb, atArb, (attempt, at) => {
      expect(classifyDecisionAttempt(attempt, { kind: "already-resolved", stored: decisionOf(attempt, at) })).toBe("duplicate");
    }));
  });

  test("over any stored decision: duplicate exactly by the plan's equality rule, else not-pending", async () => {
    await fc.assert(fc.property(attemptArb, decisionArb, (attempt, stored) => {
      const sameClick = match(attempt)
        .with({ channel: "teams" }, ({ teamsActivityId }) => stored.channel === "teams" && stored.teamsActivityId === teamsActivityId)
        .with({ channel: "telegram" }, ({ telegramPressId }) => stored.channel === "telegram" && stored.telegramPressId === telegramPressId)
        .with({ channel: "http" }, ({ approver, action }) => stored.channel === "http" && same(stored.approver, approver) && same(stored.action, action))
        .exhaustive();
      expect(classifyDecisionAttempt(attempt, { kind: "already-resolved", stored })).toBe(sameClick ? "duplicate" : "not-pending");
    }));
  });

  test("Teams: a redelivered activity is a duplicate; another activity is not-pending, even with the same approver and action", async () => {
    await fc.assert(fc.property(attemptOn(teamsChannelArb), activityIdArb, atArb, (attempt, otherId, at) => {
      if (attempt.channel !== "teams") throw new Error("teams channel generator");
      const stored = decisionOf(attempt, at);
      const other = attemptFrom({ channel: "teams", approver: attempt.approver, teamsActivityId: otherId }, attempt.action, attempt.gate);
      expect(classifyDecisionAttempt(other, { kind: "already-resolved", stored })).toBe(
        otherId === attempt.teamsActivityId ? "duplicate" : "not-pending",
      );
    }));
  });

  test("HTTP: the same approver with another action, or another approver with the same action, is not-pending", async () => {
    await fc.assert(fc.property(attemptOn(httpChannelArb), httpApproverArb, actionArb, atArb, (attempt, approver, action, at) => {
      if (attempt.channel !== "http") throw new Error("http channel generator");
      const stored = decisionOf(attempt, at);
      const otherAction = attemptFrom({ channel: "http", approver: attempt.approver }, action, attempt.gate);
      const otherApprover = attemptFrom({ channel: "http", approver }, attempt.action, attempt.gate);
      expect(classifyDecisionAttempt(otherAction, { kind: "already-resolved", stored })).toBe(same(action, attempt.action) ? "duplicate" : "not-pending");
      expect(classifyDecisionAttempt(otherApprover, { kind: "already-resolved", stored })).toBe(same(approver, attempt.approver) ? "duplicate" : "not-pending");
    }));
  });

  test("AS-043: HTTP equality is by value: an equal edited output is the same action whatever its prototype or key order", () => {
    const bare: Record<string, unknown> = Object.create(null);
    bare["note"] = "";
    bare["n"] = 1;
    const channel: ApprovalChannel = { channel: "http", approver: { kind: "team", team: markTeam("sales") } };
    const edit = (newOutput: unknown): DecideAttempt => attemptFrom(channel, { kind: "approve-with-edit", newOutput }, { kind: "current" });
    const attempt = edit(bare);
    const stored = decisionOf(edit({ n: 1, note: "" }), epochMsOf(0));
    expect(classifyDecisionAttempt(attempt, { kind: "already-resolved", stored })).toBe("duplicate");
    const edited = decisionOf(edit({ n: 1, note: "", extra: null }), epochMsOf(0));
    expect(classifyDecisionAttempt(attempt, { kind: "already-resolved", stored: edited })).toBe("not-pending");
    const shorter = decisionOf(edit({ n: 1 }), epochMsOf(0));
    expect(classifyDecisionAttempt(attempt, { kind: "already-resolved", stored: shorter })).toBe("not-pending");
    const listed = decisionOf(edit([1, ""]), epochMsOf(0));
    expect(classifyDecisionAttempt(attempt, { kind: "already-resolved", stored: listed })).toBe("not-pending");
  });

  test("Telegram: a redelivered press is a duplicate; another press is not-pending, even with the same approver and action", async () => {
    await fc.assert(fc.property(attemptOn(telegramChannelArb), telegramPressIdArb, atArb, (attempt, otherId, at) => {
      if (attempt.channel !== "telegram") throw new Error("telegram channel generator");
      const other = attemptFrom({ channel: "telegram", approver: attempt.approver, telegramPressId: otherId }, attempt.action, attempt.gate);
      expect(classifyDecisionAttempt(other, { kind: "already-resolved", stored: decisionOf(attempt, at) })).toBe(
        otherId === attempt.telegramPressId ? "duplicate" : "not-pending",
      );
    }));
  });

  test("an attempt on one channel is never a duplicate of a decision stored from another", async () => {
    await fc.assert(fc.property(attemptArb, decisionArb, (attempt, stored) => {
      fc.pre(attempt.channel !== stored.channel);
      expect(classifyDecisionAttempt(attempt, { kind: "already-resolved", stored })).toBe("not-pending");
    }));
  });
});

/** The id a button press's redelivery carries, under its channel's own name; nothing over HTTP. */
const pressIdOf = (c: ApprovalChannel): Readonly<Record<string, string>> =>
  match(c)
    .returnType<Readonly<Record<string, string>>>()
    .with({ channel: "http" }, () => ({}))
    .with({ channel: "teams" }, ({ teamsActivityId }) => ({ teamsActivityId }))
    .with({ channel: "telegram" }, ({ telegramPressId }) => ({ telegramPressId }))
    .exhaustive();

// ── decisionOf and approvalRecordOf ──────────────────────────────────────────

describe("decisionOf and approvalRecordOf — one whole value, one equal record", () => {
  test("FR-028: the decision carries the attempt's channel, approver, press id and action, and the decision time", async () => {
    await fc.assert(fc.property(attemptArb, atArb, (attempt, at) => {
      const decision = decisionOf(attempt, at);
      expect(decision.channel).toBe(attempt.channel);
      expect(decision.approver).toEqual(attempt.approver);
      expect(decision.action).toEqual(attempt.action);
      expect(decision.decidedAtMs).toBe(at);
      expect(pressIdOf(decision)).toEqual(pressIdOf(attempt));
      expect(Object.keys(decision).sort()).toEqual(["action", "approver", "channel", "decidedAtMs", ...Object.keys(pressIdOf(attempt))].sort());
    }));
  });

  test("FR-028: the approval record is the decision's channel, approver and press id at the gate, with its action kind and time only", async () => {
    await fc.assert(fc.property(decisionArb, nodeIdArb, (decision, gate) => {
      const record = approvalRecordOf(gate, decision);
      const expected = {
        channel: decision.channel,
        approver: decision.approver,
        ...pressIdOf(decision),
        nodeId: gate,
        action: decision.action.kind,
        decidedAtMs: decision.decidedAtMs,
      };
      expect<unknown>(record).toEqual(expected);
      expect(Object.keys(record).sort()).toEqual(Object.keys(expected).sort());
    }));
  });
});

// ── authorizeApproval ────────────────────────────────────────────────────────

const membersOf = (teams: readonly Team[]) => (t: Team): boolean => teams.includes(t);

const identityArb: fc.Arbitrary<AuthIdentity | TeamsApprover> = fc.oneof(
  fc.constant<AuthIdentity>({ kind: "admin" }),
  teamArb.map((team): AuthIdentity => ({ kind: "team", team, label: `team:${team}` })),
  fc.tuple(realmSubArb, principalArb, fc.subarray([...TEAMS].map(markTeam))).map(([realmSub, entra, teams]): AuthIdentity =>
    userIdentityOf({ realmSub, entra }, { canRunDag: membersOf(teams) })),
  fc.tuple(oidArb, fc.subarray([...TEAMS].map(markTeam))).map(([aadObjectId, teams]): TeamsApprover => ({
    kind: "teams-approver",
    aadObjectId,
    canRunDag: membersOf(teams),
  })),
);

describe("authorizeApproval — agrees with canAccessDag", () => {
  test("AS-043: Ok exactly when canAccessDag admits the identity to the run's owner team, else unauthorized", async () => {
    await fc.assert(fc.property(identityArb, teamArb, (identity, owner) => {
      const decided = authorizeApproval(identity, owner);
      expect(decided.ok).toBe(canAccessDag(identity, owner));
      if (!decided.ok) expect(decided.error).toBe("unauthorized");
    }));
  });
});

// ── approvalAttemptOf and unknownRunAttemptOf ────────────────────────────────

const httpIdentityArb: fc.Arbitrary<AuthIdentity> = identityArb.filter((i): i is AuthIdentity => i.kind !== "teams-approver");
const teamsMemberArb: fc.Arbitrary<TeamsApprover> = identityArb.filter((i): i is TeamsApprover => i.kind === "teams-approver");
const ownerArb: fc.Arbitrary<Team | undefined> = fc.option(teamArb, { nil: undefined });

/** An attempt as plain fields: the brand is compile-time only, so it compares with a literal. */
const fieldsOf = (attempt: ApprovalAttempt): DecideAttemptFields | UnknownRunAttempt | UnauthorizedAttempt => attempt;

describe("approvalAttemptOf and unknownRunAttemptOf — the service's one authorization of a channel's request", () => {
  test("AS-043: over HTTP, unauthorized exactly when the run is known and canAccessDag refuses, unknown-run at an unknown run; always naming httpApproverOf", async () => {
    await fc.assert(fc.property(httpIdentityArb, ownerArb, gateArb, actionArb, (identity, owner, gate, action) => {
      const attempt = attemptAtRunOf({ channel: "http", identity, gate, action }, owner);
      const approver = httpApproverOf(identity);
      expect(fieldsOf(attempt)).toEqual(
        owner === undefined
          ? { kind: "unknown-run", channel: "http", approver }
          : canAccessDag(identity, owner)
            ? { kind: "decide", gate, action, channel: "http", approver }
            : { kind: "unauthorized", channel: "http", approver },
      );
    }));
  });

  test("AS-043: a mapped Teams clicker decides exactly when canAccessDag admits it to a known run's owner, named by object id and activity id only", async () => {
    await fc.assert(fc.property(teamsMemberArb, ownerArb, activityIdArb, gateArb, actionArb, (clicker, owner, teamsActivityId, gate, action) => {
      const attempt = attemptAtRunOf({ channel: "teams", clicker, teamsActivityId, gate, action }, owner);
      const approver: TeamsApproverRef = { kind: "teams-user", aadObjectId: clicker.aadObjectId };
      expect(fieldsOf(attempt)).toEqual(
        owner === undefined
          ? { kind: "unknown-run", channel: "teams", approver, teamsActivityId }
          : canAccessDag(clicker, owner)
            ? { kind: "decide", gate, action, channel: "teams", approver, teamsActivityId }
            : { kind: "unauthorized", channel: "teams", approver, teamsActivityId },
      );
    }));
  });

  test("at an unknown run no request is a decide attempt: one naming an approver is unknown-run, a click naming none unauthorized", async () => {
    await fc.assert(fc.property(httpIdentityArb, teamsMemberArb, oidArb, activityIdArb, gateArb, actionArb, (identity, clicker, aadObjectId, teamsActivityId, gate, action) => {
      const cases: readonly (readonly [ApprovalRequest, "unknown-run" | "unauthorized"])[] = [
        [{ channel: "http", identity, gate, action }, "unknown-run"],
        [{ channel: "teams", clicker, teamsActivityId, gate, action }, "unknown-run"],
        [{ channel: "teams", clicker: { kind: "unmapped", aadObjectId }, teamsActivityId, gate, action }, "unknown-run"],
        [{ channel: "teams", clicker: { kind: "unknown" }, teamsActivityId, gate, action }, "unauthorized"],
      ];
      for (const [request, kind] of cases) expect(unknownRunAttemptOf(request).kind).toBe(kind);
    }));
  });

  test("AS-043: an object id the approver-team map does not hold is refused at every known run, and a click with none at every run", async () => {
    await fc.assert(fc.property(oidArb, ownerArb, activityIdArb, gateArb, actionArb, (aadObjectId, owner, teamsActivityId, gate, action) => {
      const unmapped = attemptAtRunOf({ channel: "teams", clicker: { kind: "unmapped", aadObjectId }, teamsActivityId, gate, action }, owner);
      expect(unmapped.kind).toBe(owner === undefined ? "unknown-run" : "unauthorized");
      expect(unmapped.approver).toEqual({ kind: "teams-user", aadObjectId });
      const anonymousRequest: ApprovalRequest = { channel: "teams", clicker: { kind: "unknown" }, teamsActivityId, gate, action };
      const refused: UnauthorizedAttempt = { kind: "unauthorized", channel: "teams", approver: { kind: "unknown" }, teamsActivityId };
      expect(attemptAtRunOf(anonymousRequest, owner)).toEqual(refused);
      expect(unknownRunAttemptOf(anonymousRequest)).toEqual(refused);
    }));
  });

  test("ADR-0138: a listed Telegram presser decides exactly when canAccessDag admits it to a known run's owner; an unlisted one never", async () => {
    await fc.assert(fc.property(telegramUserIdArb, fc.subarray([...TEAMS].map(markTeam)), ownerArb, telegramPressIdArb, gateArb, actionArb, (telegramUserId, teams, owner, telegramPressId, gate, action) => {
      const named = { channel: "telegram", approver: { kind: "telegram-user", telegramUserId }, telegramPressId } as const;
      const listed = attemptAtRunOf({ channel: "telegram", presser: { kind: "telegram-approver", telegramUserId, canRunDag: membersOf(teams) }, telegramPressId, gate, action }, owner);
      expect(fieldsOf(listed)).toEqual(
        owner === undefined
          ? { kind: "unknown-run", ...named }
          : teams.includes(owner)
            ? { kind: "decide", gate, action, ...named }
            : { kind: "unauthorized", ...named },
      );
      const unlisted = attemptAtRunOf({ channel: "telegram", presser: { kind: "unlisted", telegramUserId }, telegramPressId, gate, action }, owner);
      expect(fieldsOf(unlisted)).toEqual({ kind: owner === undefined ? "unknown-run" : "unauthorized", ...named });
    }));
  });

  test("requestApproverOf names the approver the attempt names, authorized or not", async () => {
    await fc.assert(fc.property(httpIdentityArb, teamsMemberArb, ownerArb, activityIdArb, (identity, clicker, owner, teamsActivityId) => {
      const requests: readonly ApprovalRequest[] = [
        { channel: "http", identity, gate: { kind: "current" }, action: { kind: "approve" } },
        { channel: "teams", clicker, teamsActivityId, gate: { kind: "current" }, action: { kind: "approve" } },
        { channel: "teams", clicker: { kind: "unmapped", aadObjectId: clicker.aadObjectId }, teamsActivityId, gate: { kind: "current" }, action: { kind: "approve" } },
        { channel: "teams", clicker: { kind: "unknown" }, teamsActivityId, gate: { kind: "current" }, action: { kind: "approve" } },
      ];
      for (const request of requests) expect(requestApproverOf(request)).toEqual(attemptAtRunOf(request, owner).approver);
    }));
  });

  test("a decide attempt's action is a DecidedAction: the actor is stripped, and the type admits none", async () => {
    const named: HumanAction = { kind: "reject", reason: "no", actor: "mallory" };
    // @ts-expect-error a HumanAction may name an actor; a DecidedAction (what a decision stores) may not.
    const unstripped: DecidedAction = named;
    expect<unknown>(unstripped).toBe(named);
    await fc.assert(fc.property(teamArb, (owner) => {
      const attempt = approvalAttemptOf({ channel: "http", identity: { kind: "admin" }, gate: { kind: "current" }, action: named }, owner);
      const decided: DecidedAction | undefined = attempt.kind === "decide" ? attempt.action : undefined;
      expect(decided).toEqual({ kind: "reject", reason: "no" });
    }));
  });
});

// ── approverDisplayOf ────────────────────────────────────────────────────────

const GUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

describe("approverDisplayOf — never renders an object id it was not given", () => {
  test("every GUID the display shows is one the approver itself carries", async () => {
    await fc.assert(fc.property(approverArb, (approver) => {
      const display = approverDisplayOf(approver);
      expect(display.length).toBeGreaterThan(0);
      for (const shown of display.match(GUID_IN_TEXT) ?? []) expect(JSON.stringify(approver)).toContain(shown);
    }));
  });

  test("a realm user is shown by realm subject, never by Entra object id or tenant; a Teams user by object id; an unknown approver by no id", async () => {
    await fc.assert(fc.property(realmSubArb, principalArb, oidArb, (realmSub, entra, aadObjectId) => {
      const realm = approverDisplayOf({ kind: "realm-user", realmSub, entra });
      expect(realm).toContain(realmSub);
      expect(realm).not.toContain(entra.oid);
      expect(realm).not.toContain(entra.tid);
      expect(approverDisplayOf({ kind: "teams-user", aadObjectId })).toContain(aadObjectId);
      expect(approverDisplayOf({ kind: "unknown" }).match(GUID_IN_TEXT)).toBeNull();
    }));
  });
});

// ── describeActingPrincipal ──────────────────────────────────────────────────

const capabilityArb = fc.constantFrom("msgraph:mail.send", "msgraph:calendar.read", "msgraph:sites.read", "msgraph:files.read");
const agentArb = fc.stringMatching(/^agent-[a-z0-9]{1,8}$/).map((s) => s as AgentClientId);
const executesAsArb: fc.Arbitrary<ExecutesAs> = fc.oneof(
  fc.tuple(agentArb, fc.uniqueArray(capabilityArb)).map(([agent, asAgent]): ExecutesAs => ({ kind: "app", agent, asAgent })),
  fc
    .tuple(agentArb, fc.uniqueArray(capabilityArb), realmSubArb, principalArb, capabilityArb)
    .map(([agent, asAgent, realmSub, entra, delegated]): ExecutesAs => ({
      kind: "delegating",
      agent,
      asAgent,
      onBehalfOf: { initiator: { realmSub, entra }, capabilities: [delegated] },
    })),
);

describe("describeActingPrincipal — the acting principal as the approver is shown it", () => {
  test("AS-043: names the agent client and every capability it acts on as itself; the initiator and the delegated capabilities exactly when delegating", async () => {
    await fc.assert(fc.property(executesAsArb, (executesAs) => {
      const text = describeActingPrincipal(executesAs);
      expect(text).toContain(executesAs.agent);
      for (const capability of executesAs.asAgent) expect(text).toContain(capability);
      if (executesAs.kind === "delegating") {
        expect(text).toContain(executesAs.onBehalfOf.initiator.realmSub);
        for (const capability of executesAs.onBehalfOf.capabilities) expect(text).toContain(capability);
      } else {
        expect(text).not.toContain("on behalf of");
      }
    }));
  });

  test("an unbrokered run is shown as acting under no brokered authority", () => {
    expect(describeActingPrincipal({ kind: "unbrokered" })).toContain("unbrokered");
  });
});

// ── The persisted-decision parser ────────────────────────────────────────────

const stored = (value: unknown): unknown => fromJson(toJson(value));

describe("parseStoredDecision — one whole HitlDecision, or corrupt", () => {
  test("FR-028: every decision reads back as written", async () => {
    await fc.assert(fc.property(decisionArb, (decision) => {
      expect(parseStoredDecision(stored(decision))).toEqual({ ok: true, value: decision });
    }));
  });

  test("FR-028: an http decision with a teams-user approver, or a teams decision with an http approver, is corrupt", async () => {
    await fc.assert(fc.property(decisionArb, teamsApproverArb, httpApproverArb, (decision, teamsUser, httpUser) => {
      const mismatched = decision.channel === "http" ? { ...decision, approver: teamsUser } : { ...decision, approver: httpUser };
      expect(parseStoredDecision(stored(mismatched)).ok).toBe(false);
    }));
  });

  test("FR-028: a teams decision without its activity id, an http decision carrying one, and a record without an approver are corrupt", async () => {
    await fc.assert(fc.property(decisionArb, activityIdArb, (decision, activityId) => {
      const { approver: _approver, ...withoutApprover } = decision;
      expect(parseStoredDecision(stored(withoutApprover)).ok).toBe(false);
      if (decision.channel === "teams") {
        const { teamsActivityId: _id, ...withoutActivity } = decision;
        expect(parseStoredDecision(stored(withoutActivity)).ok).toBe(false);
      } else {
        expect(parseStoredDecision(stored({ ...decision, teamsActivityId: activityId })).ok).toBe(false);
      }
    }));
  });

  test("a bare HumanAction (the pre-approver decision value) is corrupt", async () => {
    await fc.assert(fc.property(actionArb, (action) => {
      expect(parseStoredDecision(stored(action)).ok).toBe(false);
    }));
  });

  test("AS-043: a stored decision whose action names an actor is corrupt: its approver is the one statement of who decided", async () => {
    await fc.assert(fc.property(decisionArb, fc.string(), (decision, actor) => {
      expect(parseStoredDecision(stored({ ...decision, action: { ...decision.action, actor } })).ok).toBe(false);
    }));
  });

  test("AS-043: the decision an attempt writes carries no actor, even when the attempt's action named one", async () => {
    await fc.assert(fc.property(channelArb, actionArb, gateArb, fc.string(), atArb, (channel, action, gate, actor, at) => {
      const decision = decisionOf(attemptFrom(channel, { ...action, actor }, gate), at);
      expect(decision.action).not.toHaveProperty("actor");
      expect(decision.action).toEqual(action);
      expect(parseStoredDecision(stored(decision))).toEqual({ ok: true, value: decision });
    }));
  });
});

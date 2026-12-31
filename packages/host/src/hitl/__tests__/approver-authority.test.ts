// approver-authority.test.ts — the approver an attempt names, and the audit
// record that names both the approver and the run's initiator (AD-9, FR-028,
// AS-043).
//
// Every AuthIdentity variant maps to the HTTP approver the decision stores
// (realm-user with its realm subject and Entra principal, team, admin); a
// Teams clicker is resolved through the approver-team map, parsed once, to the
// teams it approves for. The hitl-decision audit payload names the outcome, the run, the
// channel and approver (and the Teams activity id), the run's initiator when
// it has one, and the acting principal only when the attempt was accepted.

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { nodeId, runId as mkRunId } from "@fuguejs/framework";
import type { DagId } from "@fuguejs/framework";
import { markTeam } from "../../domain/auth.js";
import type { TeamsApprover } from "../../domain/auth.js";
import { parseEntraObjectId } from "../../domain/entra-guid.js";
import { durationOfSeconds, epochMsOf } from "../../domain/duration.js";
import { unbrokeredAccessOf } from "../../domain/run-access.js";
import type { Initiator, RunAuthority } from "../../domain/run-authority-contract.js";
import { tryRunTimestampMs, parseTeamsActivityId } from "../types.js";
import type { DecideAttempt, RunMetadata, RunView, UnauthorizedAttempt, UnknownRunAttempt } from "../types.js";
import { describeRejectedApproverKey, httpApproverOf, parseApproverTeams, teamsApproverIn } from "../identity.js";
import { approvalAuditOf } from "../decision.js";
import type { AttemptResolution } from "../decision.js";
import { runViewOf } from "../run-view.js";
import type { RunPresenter } from "../run-view.js";
import { recordedAs } from "../../domain/__tests__/fixtures/admitted-run.js";
import { userIdentityOf } from "../../domain/__tests__/fixtures/user-identity.js";
import { decideAttemptOf, guidArb, oidArb, principalArb, realmSubArb, teamArb, unwrap } from "./fixtures/identity-generators.js";

// ── The approver an identity names ───────────────────────────────────────────

describe("httpApproverOf — every AuthIdentity variant names its HTTP approver", () => {
  test("AS-043: a realm user is the realm-user approver with its realm subject and Entra principal, and nothing of its policy or client", async () => {
    await fc.assert(fc.property(realmSubArb, principalArb, (sub, entra) => {
      const approver = httpApproverOf(userIdentityOf({ realmSub: sub, entra }));
      expect(approver).toEqual({ kind: "realm-user", realmSub: sub, entra });
      expect(Object.keys(approver).sort()).toEqual(["entra", "kind", "realmSub"]);
    }));
  });

  test("a team credential is the team approver of its team; its label is not the approver", async () => {
    await fc.assert(fc.property(teamArb, (team) => {
      expect(httpApproverOf({ kind: "team", team, label: `token:${team}` })).toEqual({ kind: "team", team });
    }));
  });

  test("the admin is the admin approver", () => {
    expect(httpApproverOf({ kind: "admin" })).toEqual({ kind: "admin" });
  });
});

describe("parseApproverTeams / teamsApproverIn — the approver-team map, parsed once", () => {
  test("AS-043: a mapped Teams user is an approver for exactly its mapped teams, keyed by its parsed object id; mapped to none, it is no approver", async () => {
    await fc.assert(fc.property(oidArb, fc.uniqueArray(teamArb), teamArb, (aadObjectId, teams, probe) => {
      const { approvers, rejected } = parseApproverTeams({ [aadObjectId]: teams });
      const approver: TeamsApprover | undefined = teamsApproverIn(approvers, aadObjectId);
      expect(rejected).toEqual([]);
      expect(approver?.aadObjectId).toBe(teams.length === 0 ? undefined : aadObjectId);
      expect(approver?.canRunDag(probe) ?? false).toBe(teams.includes(probe));
    }));
  });

  test("AS-043: an object id the map does not hold is no approver (fail closed)", async () => {
    await fc.assert(fc.property(oidArb, oidArb, (mapped, other) => {
      fc.pre(mapped !== other);
      expect(teamsApproverIn(parseApproverTeams({ [mapped]: ["sales"] }).approvers, other)).toBeUndefined();
    }));
  });

  test("AS-043: a key that is no Entra object id names no approver and is returned as rejected; an upper-case key is the same object id", () => {
    const oid = unwrap(parseEntraObjectId("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"));
    const { approvers, rejected } = parseApproverTeams({ "not-a-guid": ["sales"], ["aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee".toUpperCase()]: ["ops"] });
    expect([...approvers.keys()]).toEqual([oid]);
    expect(teamsApproverIn(approvers, oid)?.canRunDag(markTeam("ops"))).toBe(true);
    expect(rejected).toEqual([{ kind: "not-an-entra-object-id", key: "not-a-guid" }]);
  });

  test("AS-043: two keys for one object id keep the first the config lists, and the second is returned as a rejected duplicate", () => {
    const lower = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const { approvers, rejected } = parseApproverTeams({ [lower.toUpperCase()]: ["ops"], [lower]: ["sales"] });
    expect([...approvers.values()]).toEqual([[markTeam("ops")]]);
    expect(rejected).toEqual([
      { kind: "duplicate-object-id", key: lower, objectId: unwrap(parseEntraObjectId(lower)), keptKey: lower.toUpperCase() },
    ]);
  });

  test("every own key is either an approver or rejected: none is dropped silently", async () => {
    const keyArb = fc.oneof(guidArb, guidArb.map((g) => g.toUpperCase()), fc.string());
    await fc.assert(fc.property(fc.dictionary(keyArb, fc.array(fc.string())), (raw) => {
      const { approvers, rejected } = parseApproverTeams(raw);
      expect(approvers.size + rejected.length).toBe(Object.keys(raw).length);
      expect(new Set(rejected.map((r) => r.key)).size).toBe(rejected.length);
    }));
  });

  test("AS-043: an inherited key is not an approver: only the map's own keys are parsed", () => {
    const inherited = Object.create({ "11111111-2222-3333-4444-555555555555": ["sales"] }) as Record<string, readonly string[]>;
    expect(parseApproverTeams(inherited)).toEqual({ approvers: new Map(), rejected: [] });
  });

  test("a rejected key's description names the key and why it authorizes no one", () => {
    const oid = unwrap(parseEntraObjectId("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"));
    expect(describeRejectedApproverKey({ kind: "not-an-entra-object-id", key: "aad-alice" })).toBe(
      "HITL_APPROVER_TEAMS key 'aad-alice' is not an Entra object id (a GUID): it names no approver, so no click can match it",
    );
    expect(describeRejectedApproverKey({ kind: "duplicate-object-id", key: "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE", objectId: oid, keptKey: String(oid) })).toBe(
      "HITL_APPROVER_TEAMS key 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE' names object id aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee already mapped by key 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee': its teams are ignored",
    );
  });
});

// ── The audit record names both ──────────────────────────────────────────────

const RUN_ID = mkRunId("run-approver-1");
const GATE = nodeId("review");
const AT = epochMsOf(1_700_000_000_000);
const ACTIVITY = unwrap(parseTeamsActivityId("f:activity-1"));

const OWNER_TEAM = markTeam("sales");

const metadataOf = (authority: RunAuthority): RunMetadata =>
  recordedAs({
    runId: RUN_ID,
    dagId: "approvals-dag" as DagId,
    ownerTeam: OWNER_TEAM,
    input: null,
    authority,
    status: { kind: "suspended", nodeId: GATE, prompt: "Approve?" as never },
    createdAtMs: unwrap(tryRunTimestampMs(1)),
    updatedAtMs: unwrap(tryRunTimestampMs(1)),
  });

/** What a view is computed at: the runs here are suspended at a gate, so no re-authorization view is presented. */
const PRESENTER: RunPresenter = { audienceOf: () => ({ kind: "delegation-unconfigured" }), nowMs: epochMsOf(1), hostWindow: durationOfSeconds(3_600) };

const initiatorArb: fc.Arbitrary<Initiator> =fc.tuple(realmSubArb, principalArb).map(([realmSub, entra]) => ({ realmSub, entra }));

/**
 * A user's run (its initiator recorded, here on an unbrokered host's user
 * principal), viewed through the view core's one `runViewOf`: approvalAuditOf
 * reads the initiator from the record's authority and the acting principal
 * from the view only.
 */
const userViewArb: fc.Arbitrary<{ readonly view: RunView; readonly initiator: Initiator }> = initiatorArb.map((initiator) => {
  const authority: RunAuthority = { kind: "unbrokered", principal: { kind: "user", initiator }, access: unbrokeredAccessOf([]) };
  return { view: unwrap(runViewOf(metadataOf(authority), PRESENTER)), initiator };
});

const agentView: RunView = unwrap(runViewOf(metadataOf({ kind: "unbrokered", principal: { kind: "agent" }, access: unbrokeredAccessOf([]) }), PRESENTER));

/** Decide attempts as the service obtains them: each by a caller the run's owner team admits. */
const decideArb: fc.Arbitrary<DecideAttempt> = fc.oneof(
  initiatorArb.map((initiator) =>
    decideAttemptOf({
      channel: "http",
      identity: userIdentityOf(initiator),
      gate: { kind: "current" },
      action: { kind: "approve" },
    }, OWNER_TEAM)),
  oidArb.map((aadObjectId) =>
    decideAttemptOf({
      channel: "teams",
      clicker: { kind: "teams-approver", aadObjectId, canRunDag: () => true },
      teamsActivityId: ACTIVITY,
      gate: { kind: "named", nodeId: GATE },
      action: { kind: "reject", reason: "no" },
    }, OWNER_TEAM)),
);

/** A click naming no approver: refused wherever it lands, and the only refusal at an unknown run (`unknownRunAttemptOf`). */
const unnamedClickArb: fc.Arbitrary<UnauthorizedAttempt> =
  fc.constant<UnauthorizedAttempt>({ kind: "unauthorized", channel: "teams", approver: { kind: "unknown" }, teamsActivityId: ACTIVITY });

/** Refusals at a known run: an unnamed click, or an approver its owning team does not admit. */
const refusedArb: fc.Arbitrary<UnauthorizedAttempt> = fc.oneof(
  unnamedClickArb,
  oidArb.map((aadObjectId): UnauthorizedAttempt => ({ kind: "unauthorized", channel: "teams", approver: { kind: "teams-user", aadObjectId }, teamsActivityId: ACTIVITY })),
  teamArb.map((team): UnauthorizedAttempt => ({ kind: "unauthorized", channel: "http", approver: { kind: "team", team } })),
);

/** Attempts at an unknown run that name an approver: there is no team to refuse them against. */
const unknownRunArb: fc.Arbitrary<UnknownRunAttempt> = fc.oneof(
  teamArb.map((team): UnknownRunAttempt => ({ kind: "unknown-run", channel: "http", approver: { kind: "team", team } })),
  oidArb.map((aadObjectId): UnknownRunAttempt => ({ kind: "unknown-run", channel: "teams", approver: { kind: "teams-user", aadObjectId }, teamsActivityId: ACTIVITY })),
);

/**
 * Every resolution an attempt can come to, at `view`: a decided attempt only
 * at the known run, and an unauthorized or not-pending one also at an unknown
 * run (an unknown-run attempt, never a decided one; an unnamed click, never
 * another refusal).
 */
const resolutionArb = (view: RunView): fc.Arbitrary<AttemptResolution> =>
  fc.oneof(
    decideArb.map((attempt): AttemptResolution => ({ outcome: "accepted", attempt, view, nodeId: GATE })),
    decideArb.map((attempt): AttemptResolution => ({ outcome: "duplicate", attempt, view, nodeId: GATE })),
    fc.tuple(decideArb, fc.constantFrom(GATE, undefined)).map(([attempt, nodeId]): AttemptResolution =>
      nodeId === undefined ? { outcome: "not-pending", attempt, view } : { outcome: "not-pending", attempt, view, nodeId }),
    unknownRunArb.map((attempt): AttemptResolution => ({ outcome: "not-pending", attempt, view: undefined })),
    refusedArb.map((attempt): AttemptResolution => ({ outcome: "unauthorized", attempt, view })),
    unnamedClickArb.map((attempt): AttemptResolution => ({ outcome: "unauthorized", attempt, view: undefined })),
  );

const withUserView = userViewArb.chain(({ view, initiator }) => resolutionArb(view).map((resolution) => ({ resolution, view, initiator })));

describe("approvalAuditOf — the hitl-decision record names the approver and the initiator", () => {
  test("AS-043: names the outcome, run, channel, approver and activity id, and a known run's initiator, for every attempt", async () => {
    await fc.assert(fc.property(withUserView, ({ resolution, initiator }) => {
      const audit = approvalAuditOf(RUN_ID, AT, resolution);
      const { attempt } = resolution;
      expect(audit.outcome).toBe(resolution.outcome);
      expect(audit.runId).toBe(RUN_ID);
      expect(audit.channel).toBe(attempt.channel);
      expect(audit.approver).toEqual(attempt.approver);
      expect(audit.channel === "teams" ? audit.teamsActivityId : "teamsActivityId" in audit).toBe(attempt.channel === "teams" ? attempt.teamsActivityId : false);
      expect(audit.initiator).toEqual(resolution.view === undefined ? undefined : initiator);
      expect(audit.atMs).toBe(AT);
    }));
  });

  test("AS-043: carries the acting principal exactly when the attempt was accepted, the one the run's view states", async () => {
    await fc.assert(fc.property(withUserView, ({ resolution, view }) => {
      const audit = approvalAuditOf(RUN_ID, AT, resolution);
      if (audit.outcome === "accepted") expect(audit.executesAs).toEqual(view.executesAs);
      else expect("executesAs" in audit).toBe(false);
    }));
  });

  test("a run with no initiator (an agent run), or no run at all, names no initiator", async () => {
    await fc.assert(fc.property(resolutionArb(agentView), (resolution) => {
      expect("initiator" in approvalAuditOf(RUN_ID, AT, resolution)).toBe(false);
    }));
    await fc.assert(fc.property(unnamedClickArb, unknownRunArb, (refused, unknownRun) => {
      for (const resolution of [
        { outcome: "unauthorized", attempt: refused, view: undefined },
        { outcome: "not-pending", attempt: unknownRun, view: undefined },
      ] satisfies AttemptResolution[]) {
        const audit = approvalAuditOf(RUN_ID, AT, resolution);
        expect("initiator" in audit).toBe(false);
        expect("executesAs" in audit).toBe(false);
      }
    }));
  });

  test("names the gate a decided attempt was decided at when one is known, and none on a refused attempt", async () => {
    await fc.assert(fc.property(withUserView, ({ resolution }) => {
      const audit = approvalAuditOf(RUN_ID, AT, resolution);
      const gate = "nodeId" in resolution ? resolution.nodeId : undefined;
      if (gate === undefined) expect("nodeId" in audit).toBe(false);
      else expect(audit.outcome !== "unauthorized" && audit.nodeId).toBe(gate);
    }));
  });
});

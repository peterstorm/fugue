// human-review-hook.test.ts — the host onHumanReview hook (ADR-0060).
//
// The hook is the fail-safe boundary between the kernel's human gate and the
// decision/notification stores. Its load-bearing invariants: an ERRORED decision
// lookup must NEVER be read as approval (re-park); and the hook is READ-ONLY —
// it returns a recorded decision WITHOUT consuming it. Consumption is deferred
// to makeOnDecisionConsumed, which the kernel calls only after the post-gate
// checkpoint is durable, so a crash mid-resume re-reads the decision instead of
// losing the approval. These unit-test those branches directly, which the
// full-loop service test never exercises.

import { describe, it, expect } from "bun:test";
import { nonEmptyString, ok, err } from "@fuguejs/framework";
import type { DagId, HumanAction, NodeId, RunId } from "@fuguejs/framework";
import type { DecisionStorePort, HumanReviewNotifierPort } from "../ports.js";
import { markTeam } from "../../domain/auth.js";
import type { AgentClientId } from "../../domain/auth.js";
import { epochMsOf } from "../../domain/duration.js";
import { parseEntraPrincipal, parseRealmSubject } from "../../domain/jwt-validation.js";
import { parseTeamsActivityId } from "../types.js";
import type { ActingPrincipal, ApprovalChannel, HitlDecision, ReviewNotification } from "../types.js";
import { makeOnHumanReview, makeOnDecisionConsumed } from "../human-review-hook.js";
import { createDeliveredDecisions } from "../run-store-job.js";
import { oidOf, unwrap } from "./fixtures/identity-generators.js";

const RUN = "run-1" as RunId;
const NODE = "review" as NodeId;
const DAG = "dag-1" as DagId;
const OWNER_TEAM = markTeam("test-team");
const req = { nodeId: NODE, output: { x: 1 }, prompt: nonEmptyString("ok?") };
const EXECUTES_AS: ActingPrincipal = { kind: "unbrokered" };
/**
 * What every hook needs beyond the run's identity: the acting principal and
 * where a decision is delivered. A factory, so each hook owns its own
 * delivered-decision store and no test sees a decision another one delivered.
 */
const gateDeps = () => ({ executesAs: EXECUTES_AS, delivered: createDeliveredDecisions() });

const DECIDED_AT = epochMsOf(1_700_000_000_000);
const ALICE_SUB = unwrap(parseRealmSubject("realm-alice"));
const ALICE_ENTRA = unwrap(parseEntraPrincipal({ oid: "11111111-2222-4333-8444-555555555555", tid: "99999999-8888-4777-8666-555555555555" }));
const CLICKER_OID = oidOf("aaaaaaaa-0000-4000-8000-00000000000a");
const ACTIVITY = unwrap(parseTeamsActivityId("f:activity-1"));

/**
 * Every approver kind a decision can name, with the exact actor text the gate
 * resolves with: the framework records it as who decided.
 */
const APPROVERS: readonly { readonly channel: ApprovalChannel; readonly actor: string }[] = [
  { channel: { channel: "http", approver: { kind: "realm-user", realmSub: ALICE_SUB, entra: ALICE_ENTRA } }, actor: "realm user realm-alice" },
  { channel: { channel: "http", approver: { kind: "team", team: markTeam("sales") } }, actor: "team sales" },
  { channel: { channel: "http", approver: { kind: "admin" } }, actor: "admin" },
  {
    channel: { channel: "teams", approver: { kind: "teams-user", aadObjectId: CLICKER_OID }, teamsActivityId: ACTIVITY },
    actor: "teams user aaaaaaaa-0000-4000-8000-00000000000a",
  },
];

/** Every action kind, each carrying every field its kind can carry. */
const ACTIONS: readonly HumanAction[] = [
  { kind: "approve" },
  { kind: "approve-with-edit", newOutput: { edited: true, recipients: ["ops"] } },
  { kind: "reject", reason: "wrong recipients" },
  { kind: "reroute", targetNodeId: "draft" as NodeId, reason: "redo the draft" },
];

const notifierSpy = () => {
  const sent: ReviewNotification[] = [];
  const port: HumanReviewNotifierPort = {
    async notify(n) {
      // The review hook sends review requests only; a re-authorization notice is the service's.
      if (n.kind === "reauthorization-required") throw new Error("the review hook sent a re-authorization notice");
      sent.push(n);
      return ok(undefined);
    },
  };
  return { port, sent };
};

/** A decision store whose operations are individually overridable for the branch under test. */
const decisionStore = (overrides: Partial<DecisionStorePort> = {}): DecisionStorePort => ({
  async preparePending() { return ok({ kind: "notification-required", marker: "marker-1" }); },
  async markNotified() { return ok(true); },
  async resolvePending() { return ok({ kind: "not-pending" }); },
  async getDecision() { return ok(null); },
  async clear() { return ok(undefined); },
  ...overrides,
});

describe("makeOnHumanReview", () => {
  it("retries the hook and does NOT notify when the decision lookup errors", async () => {
    const notifier = notifierSpy();
    const decisions = decisionStore({ async getDecision() { return err({ kind: "redis-unavailable", operation: "GET decision" }); } });
    const hook = makeOnHumanReview({ decisions, notifier: notifier.port, runId: RUN, dagId: DAG, ownerTeam: OWNER_TEAM, ...gateDeps() });

    await expect(hook(req)).rejects.toThrow("decision lookup failed");

    // An errored lookup must never be fabricated into an approval or suspend a
    // run before its actionable pending marker exists.
    expect(notifier.sent).toHaveLength(0);
  });

  for (const { channel, actor } of APPROVERS) {
    for (const action of ACTIONS) {
      it(`AS-043: a ${action.kind} by the ${channel.approver.kind} approver resolves the gate with the whole action, its actor '${actor}', WITHOUT consuming it (read-only — clear is deferred)`, async () => {
        const decision: HitlDecision = { ...channel, action, decidedAtMs: DECIDED_AT };
        let clearCalls = 0;
        const decisions = decisionStore({
          async getDecision() { return ok(decision); },
          async clear() { clearCalls += 1; return ok(undefined); },
        });
        const deps = gateDeps();
        const hook = makeOnHumanReview({ decisions, notifier: notifierSpy().port, runId: RUN, dagId: DAG, ownerTeam: OWNER_TEAM, ...deps });

        const outcome = await hook(req);

        // Every field of the action passes through (newOutput, reason, targetNodeId), plus the approver as actor.
        expect(outcome).toEqual({ ...action, actor });
        // The job records exactly the decision the gate resolved with.
        expect(deps.delivered.deliveredAt(NODE)).toEqual(decision);
        // The hook must NOT clear here — consumption is deferred to onDecisionConsumed
        // so a crash before the durable post-gate checkpoint re-reads the decision.
        expect(clearCalls).toBe(0);
      });
    }
  }

  it("AS-043: the review notification states the principal the gated step acts as", async () => {
    const notifier = notifierSpy();
    const executesAs: ActingPrincipal = { kind: "app", agent: "agent-mail" as AgentClientId, asAgent: ["mail.send"] };
    const hook = makeOnHumanReview({ decisions: decisionStore(), notifier: notifier.port, runId: RUN, dagId: DAG, ownerTeam: OWNER_TEAM, ...gateDeps(), executesAs });

    await hook(req);

    expect(notifier.sent.map((n) => n.executesAs)).toEqual([executesAs]);
  });

  it("delivers no decision when there is none to resolve the gate with", async () => {
    const deps = gateDeps();
    const hook = makeOnHumanReview({ decisions: decisionStore(), notifier: notifierSpy().port, runId: RUN, dagId: DAG, ownerTeam: OWNER_TEAM, ...deps });

    expect(await hook(req)).toEqual({ kind: "pending" });
    expect(deps.delivered.deliveredAt(NODE)).toBeUndefined();
  });

  it("parks and notifies on the FIRST park, then re-parks without re-notifying", async () => {
    const notifier = notifierSpy();
    let delivered = false;
    const decisions = decisionStore({
      async preparePending() {
        return ok(delivered
          ? { kind: "notified" }
          : { kind: "notification-required", marker: "marker-1" });
      },
      async markNotified() { delivered = true; return ok(true); },
    });
    const hook = makeOnHumanReview({ decisions, notifier: notifier.port, runId: RUN, dagId: DAG, ownerTeam: OWNER_TEAM, ...gateDeps() });

    expect(await hook(req)).toEqual({ kind: "pending" });
    expect(await hook(req)).toEqual({ kind: "pending" });
    expect(notifier.sent).toHaveLength(1); // notified once, not on the re-park
    expect(notifier.sent[0]!.nodeId).toBe(NODE);
  });

  it("retries a failed first notification and parks only after delivery is committed", async () => {
    let notifyCalls = 0;
    let delivered = false;
    const decisions = decisionStore({
      async preparePending() {
        return ok(delivered
          ? { kind: "notified" }
          : { kind: "notification-required", marker: "marker-1" });
      },
      async markNotified() { delivered = true; return ok(true); },
    });
    const notifier: HumanReviewNotifierPort = {
      async notify() {
        notifyCalls += 1;
        return notifyCalls === 1
          ? err({ kind: "notification-failed", operation: "notify" })
          : ok(undefined);
      },
    };
    const hook = makeOnHumanReview({ decisions, notifier, runId: RUN, dagId: DAG, ownerTeam: OWNER_TEAM, ...gateDeps() });

    await expect(hook(req)).rejects.toThrow("review notification failed");
    expect(await hook(req)).toEqual({ kind: "pending" });
    expect(await hook(req)).toEqual({ kind: "pending" });
    expect(notifyCalls).toBe(2);
  });

  it("rejects a blank prompt before it can cross the notifier boundary", async () => {
    const notifier = notifierSpy();
    const hook = makeOnHumanReview({
      decisions: decisionStore(),
      notifier: notifier.port,
      runId: RUN,
      dagId: DAG,
      ownerTeam: OWNER_TEAM,
      ...gateDeps(),
    });

    await expect(hook({ ...req, prompt: "   " })).rejects.toThrow("blank review prompt");
    expect(notifier.sent).toHaveLength(0);
  });

  it("fails closed when preparePending errors — rejects and does not notify", async () => {
    const notifier = notifierSpy();
    const decisions = decisionStore({
      async preparePending() { return err({ kind: "redis-unavailable", operation: "SET NX pending" }); },
    });
    const hook = makeOnHumanReview({ decisions, notifier: notifier.port, runId: RUN, dagId: DAG, ownerTeam: OWNER_TEAM, ...gateDeps() });

    await expect(hook(req)).rejects.toThrow("preparePending failed");
    expect(notifier.sent).toHaveLength(0);
  });

  // pr-test-analyzer-2 — the `committed.ok && !committed.value` sub-branch. It is
  // a DIFFERENT condition from a store error: the notification was delivered,
  // but the pending marker changed underneath it (a concurrent resolution took
  // the gate). The hook must still fail closed and retry rather than park on a
  // marker it no longer owns.
  it("fails closed when the notification lands but a concurrent resolution moved the pending marker", async () => {
    const notifier = notifierSpy();
    const decisions = decisionStore({
      // ok, but `false`: the marker this hook prepared is no longer the live one.
      async markNotified() { return ok(false); },
    });
    const hook = makeOnHumanReview({ decisions, notifier: notifier.port, runId: RUN, dagId: DAG, ownerTeam: OWNER_TEAM, ...gateDeps() });

    await expect(hook(req)).rejects.toThrow("notification state commit failed");
    // The notification DID go out — this is not the delivery-failure branch.
    expect(notifier.sent).toHaveLength(1);
  });

  it("distinguishes a marker race from a store error in the thrown detail", async () => {
    const race = makeOnHumanReview({
      decisions: decisionStore({ async markNotified() { return ok(false); } }),
      notifier: notifierSpy().port,
      runId: RUN,
      dagId: DAG,
      ownerTeam: OWNER_TEAM,
      ...gateDeps(),
    });
    const storeError = makeOnHumanReview({
      decisions: decisionStore({
        async markNotified() { return err({ kind: "redis-unavailable", operation: "SET notified" }); },
      }),
      notifier: notifierSpy().port,
      runId: RUN,
      dagId: DAG,
      ownerTeam: OWNER_TEAM,
      ...gateDeps(),
    });

    // Same fail-closed outcome, DIFFERENT operator-facing cause.
    await expect(race(req)).rejects.toThrow("pending marker changed");
    await expect(storeError(req)).rejects.toThrow("redis-unavailable");
  });

  it("throwing diagnostics cannot bypass decision, marker, or notification outcomes", async () => {
    const logger = {
      info: () => {},
      warn: () => { throw new Error("warn transport failed"); },
      error: () => { throw new Error("error transport failed"); },
    };
    const lookupFailure = makeOnHumanReview({
      decisions: decisionStore({
        async getDecision() { return err({ kind: "redis-unavailable", operation: "GET" }); },
      }),
      notifier: notifierSpy().port,
      runId: RUN,
      dagId: DAG,
      ownerTeam: OWNER_TEAM,
      ...gateDeps(),
      logger,
    });
    const markerFailure = makeOnHumanReview({
      decisions: decisionStore({
        async preparePending() { return err({ kind: "redis-unavailable", operation: "SET NX" }); },
      }),
      notifier: notifierSpy().port,
      runId: RUN,
      dagId: DAG,
      ownerTeam: OWNER_TEAM,
      ...gateDeps(),
      logger,
    });
    const notificationFailure = makeOnHumanReview({
      decisions: decisionStore(),
      notifier: {
        async notify() { return err({ kind: "notification-failed", operation: "notify" }); },
      },
      runId: RUN,
      dagId: DAG,
      ownerTeam: OWNER_TEAM,
      ...gateDeps(),
      logger,
    });

    await expect(lookupFailure(req)).rejects.toThrow("decision lookup failed");
    await expect(markerFailure(req)).rejects.toThrow("preparePending failed");
    await expect(notificationFailure(req)).rejects.toThrow("review notification failed");
  });
});

describe("makeOnDecisionConsumed", () => {
  it("clears the decision (and marker) for the resolved gate", async () => {
    const cleared: [RunId, NodeId][] = [];
    const decisions = decisionStore({
      async clear(runId, nodeId) { cleared.push([runId, nodeId]); return ok(undefined); },
    });
    const consume = makeOnDecisionConsumed({ decisions, runId: RUN });

    await consume(NODE);

    expect(cleared).toEqual([[RUN, NODE]]);
  });

  it("fails closed when clearing the consumed decision fails", async () => {
    const decisions = decisionStore({
      async clear() { return err({ kind: "redis-unavailable", operation: "DEL" }); },
    });
    const consume = makeOnDecisionConsumed({ decisions, runId: RUN });

    await expect(consume(NODE)).rejects.toThrow("consumed decision cleanup failed");
  });

  it("a throwing clear-failure logger cannot hide the fail-closed outcome", async () => {
    const decisions = decisionStore({
      async clear() { return err({ kind: "redis-unavailable", operation: "DEL" }); },
    });
    const consume = makeOnDecisionConsumed({
      decisions,
      runId: RUN,
      logger: {
        info: () => {},
        warn: () => {},
        error: () => { throw new Error("logger failed"); },
      },
    });

    await expect(consume(NODE)).rejects.toThrow("consumed decision cleanup failed");
  });
});

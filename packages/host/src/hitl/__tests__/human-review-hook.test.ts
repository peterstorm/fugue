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
import { asReviewWindowMs, nonEmptyString, ok, err } from "@fuguejs/framework";
import { durationOfSeconds } from "../../domain/duration.js";
import type { DagId, HumanReviewOutcome, NodeId, RunId } from "@fuguejs/framework";
import type { DecidedGate, DecisionStorePort, HumanReviewNotifierPort } from "../ports.js";
import { markTeam } from "../../domain/auth.js";
import type { AgentClientId } from "../../domain/auth.js";
import { epochMsOf } from "../../domain/duration.js";
import { parseReviewOpening } from "../types.js";
import type { ActingPrincipal, HitlDecision, ReviewNotification } from "../types.js";
import { makeOnHumanReview, makeOnDecisionConsumed } from "../human-review-hook.js";
import type { RunStoreJob } from "../run-store-job.js";
import { unwrap } from "./fixtures/identity-generators.js";

const RUN = "run-1" as RunId;
const NODE = "review" as NodeId;
const DAG = "dag-1" as DagId;
const OWNER_TEAM = markTeam("test-team");
const req = { nodeId: NODE, output: { x: 1 }, prompt: nonEmptyString("ok?") };
const EXECUTES_AS: ActingPrincipal = { kind: "unbrokered" };

const DECIDED_AT = epochMsOf(1_700_000_000_000);
/** The one decision these tests resolve a gate with; decision-outcome.test.ts covers every approver and action. */
const DECISION: HitlDecision = { channel: "http", approver: { kind: "admin" }, action: { kind: "approve" }, decidedAtMs: DECIDED_AT };

const notifierSpy = () => {
  const sent: ReviewNotification[] = [];
  const port: HumanReviewNotifierPort = {
    async notify(n) {
      // The review hook sends review requests only; every notice is the service's.
      if (n.kind !== "review") throw new Error(`the review hook sent a ${n.kind} notice`);
      sent.push(n);
      return ok(undefined);
    },
  };
  return { port, sent };
};

/** A job that keeps each decision it takes delivery of and answers every one with `answer`. */
const takingDelivery = () => {
  const delivered: { readonly nodeId: NodeId; readonly decision: HitlDecision }[] = [];
  const answer: HumanReviewOutcome = { kind: "approve", actor: "the job's answer" };
  const job: Pick<RunStoreJob, "deliver"> = {
    deliver: (nodeId, decision) => {
      delivered.push({ nodeId, decision });
      return answer;
    },
  };
  return { job, delivered, answer };
};

const HOST_WINDOW = durationOfSeconds(3_600);
const OPENING = unwrap(parseReviewOpening("opening-1"));

/** A decision store whose operations are individually overridable for the branch under test. */
const decisionStore = (overrides: Partial<DecisionStorePort> = {}): DecisionStorePort => {
  let reviewText: { readonly opening: typeof OPENING; readonly text: string } | null = null;
  return {
    async preparePending() { return ok({ kind: "notification-required", opening: OPENING }); },
    async markNotified() { return ok(true); },
    async resolvePending() { return ok({ kind: "not-pending" }); },
    async getOpening() { return ok(OPENING); },
    async getReviewText(_runId, _nodeId, opening) {
      return ok(reviewText?.opening === opening ? reviewText.text : null);
    },
    async putReviewText(_runId, _nodeId, opening, text) {
      reviewText = { opening, text };
      return ok(undefined);
    },
    async getDecision() { return ok(null); },
    async clear() { return ok(undefined); },
    async close() { return ok("undecided"); },
    ...overrides,
  };
};

/**
 * The review hook of run RUN, each test stating only what it varies. By
 * default: a decision store with nothing decided, a notifier whose sends no
 * test reads, the unbrokered acting principal, and a job of its own, so no
 * test sees a decision another one delivered.
 */
const hookWith = (overrides: Partial<Parameters<typeof makeOnHumanReview>[0]> = {}) =>
  makeOnHumanReview({
    decisions: decisionStore(),
    notifier: notifierSpy().port,
    runId: RUN,
    dagId: DAG,
    ownerTeam: OWNER_TEAM,
    executesAs: EXECUTES_AS,
    hostWindow: HOST_WINDOW,
    job: takingDelivery().job,
    ...overrides,
  });

describe("makeOnHumanReview", () => {
  it("retries the hook and does NOT notify when the decision lookup errors", async () => {
    const notifier = notifierSpy();
    const decisions = decisionStore({ async getDecision() { return err({ kind: "redis-unavailable", operation: "GET decision" }); } });
    const hook = hookWith({ decisions, notifier: notifier.port });

    await expect(hook(req)).rejects.toThrow("decision lookup failed");

    // An errored lookup must never be fabricated into an approval or suspend a
    // run before its actionable pending marker exists.
    expect(notifier.sent).toHaveLength(0);
  });

  it("AS-043: a recorded decision resolves the gate with the job's own answer to its delivery, WITHOUT consuming it (read-only — clear is deferred)", async () => {
    let clearCalls = 0;
    const decisions = decisionStore({
      async getDecision() { return ok(DECISION); },
      async clear() { clearCalls += 1; return ok(undefined); },
    });
    const { job, delivered, answer } = takingDelivery();
    const hook = hookWith({ decisions, job });

    expect(await hook(req)).toBe(answer);
    expect(delivered).toEqual([{ nodeId: NODE, decision: DECISION }]);
    // The hook must NOT clear here — consumption is deferred to onDecisionConsumed
    // so a crash before the durable post-gate checkpoint re-reads the decision.
    expect(clearCalls).toBe(0);
  });

  it("AS-043: the review notification states the principal the gated step acts as, how long it stays open, and which opening of the gate it asks about", async () => {
    const notifier = notifierSpy();
    const executesAs: ActingPrincipal = { kind: "app", agent: "agent-mail" as AgentClientId, asAgent: ["mail.send"] };
    const hook = hookWith({ notifier: notifier.port, executesAs });

    await hook(req);

    expect(notifier.sent.map((n) => [n.executesAs, n.openFor, n.opening])).toEqual([[executesAs, HOST_WINDOW, OPENING]]);
  });

  it.each([
    ["shorter than the host's is what the reviewer is told", 60_000, 60_000, []],
    ["as long as the host's is no surprise", 3_600_000, 3_600_000, []],
    ["longer than the host's is cut to it, and logged", 3_600_001, 3_600_000, [
      ["hitl: a review closes before its DAG's deadline: HITL_RUN_TTL_SEC is shorter", { runId: RUN, dagId: DAG, nodeId: NODE, decideWithinMs: 3_600_001, hostWindowMs: 3_600_000 }],
    ]],
  ])("ADR-0144: a deadline %s", async (_label, asked, told, logged) => {
    const notifier = notifierSpy();
    const warned: unknown[] = [];
    const logger = { info: () => {}, warn: (...entry: readonly unknown[]) => { warned.push(entry); }, error: () => {} };
    await hookWith({ notifier: notifier.port, logger })({ ...req, decideWithinMs: asReviewWindowMs(asked)! });
    expect(notifier.sent.map(({ openFor }) => openFor as number)).toEqual([told]);
    expect(warned).toEqual(logged);
  });

  it("shows a recorded decision where its review was delivered, whichever channel decided it, and nothing while there is none", async () => {
    const shown: DecidedGate[] = [];
    const notifier = { ...notifierSpy().port, async showDecision(decided: DecidedGate) { shown.push(decided); } };
    await hookWith({ notifier })(req);
    expect(shown).toEqual([]);
    await hookWith({ notifier, decisions: decisionStore({ async getDecision() { return ok(DECISION); } }) })(req);
    expect(shown).toEqual([{ runId: RUN, nodeId: NODE, decision: DECISION }]);
  });

  it.each([
    ["never answers", (): Promise<void> => new Promise(() => {}), []],
    ["rejects", async (): Promise<void> => { throw new Error("teams is down"); }, ["teams is down"]],
    ["throws", (): Promise<void> => { throw new Error("teams is down"); }, ["teams is down"]],
  ])("a transport that %s when shown the decision neither delays nor changes the run", async (_label, showDecision, logged) => {
    const warned: unknown[] = [];
    const logger = { info: () => {}, warn: (_message: string, data?: Readonly<Record<string, unknown>>) => { warned.push(data?.error); }, error: () => {} };
    const { job, answer } = takingDelivery();
    const decisions = decisionStore({ async getDecision() { return ok(DECISION); } });
    expect(await hookWith({ notifier: { ...notifierSpy().port, showDecision }, decisions, job, logger })(req)).toBe(answer);
    await Bun.sleep(0);
    expect(warned).toEqual(logged);
  });

  it("delivers no decision when there is none to resolve the gate with", async () => {
    const { job, delivered } = takingDelivery();
    const hook = hookWith({ job });

    expect(await hook(req)).toEqual({ kind: "pending" });
    expect(delivered).toEqual([]);
  });

  it("parks and notifies on the FIRST park, then re-parks without re-notifying", async () => {
    const notifier = notifierSpy();
    let delivered = false;
    const decisions = decisionStore({
      async preparePending() {
        return ok(delivered
          ? { kind: "notified", opening: OPENING }
          : { kind: "notification-required", opening: OPENING });
      },
      async markNotified() { delivered = true; return ok(true); },
    });
    const hook = hookWith({ decisions, notifier: notifier.port });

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
          ? { kind: "notified", opening: OPENING }
          : { kind: "notification-required", opening: OPENING });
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
    const hook = hookWith({ decisions, notifier });

    await expect(hook(req)).rejects.toThrow("review notification failed");
    expect(await hook(req)).toEqual({ kind: "pending" });
    expect(await hook(req)).toEqual({ kind: "pending" });
    expect(notifyCalls).toBe(2);
  });

  it("ADR-0148: a show's text is made once at park, stored under the opening, and sent on the notification", async () => {
    const notifier = notifierSpy();
    let showCalls = 0;
    const show = (output: unknown): string => { showCalls += 1; return `Review: ${String((output as { x: number }).x)}`; };
    const decisions = decisionStore();
    const hook = hookWith({ decisions, notifier: notifier.port });

    expect(await hook({ ...req, show })).toEqual({ kind: "pending" });
    expect(notifier.sent[0]?.text).toBe("Review: 1");
    expect(showCalls).toBe(1);
    expect(await decisions.getReviewText?.(RUN, NODE, OPENING)).toEqual(ok("Review: 1"));
    expect(await hook({ ...req, show })).toEqual({ kind: "pending" });
    expect(showCalls).toBe(1);
  });

  it("ADR-0148: a retry after a failed notification reuses the stored text and does not run show again", async () => {
    let showCalls = 0;
    let notifyCalls = 0;
    const decisions = decisionStore();
    const notifier: HumanReviewNotifierPort = {
      async notify(n) {
        notifyCalls += 1;
        if (n.kind === "review") expect(n.text).toBe("Review: 1");
        return notifyCalls === 1 ? err({ kind: "notification-failed", operation: "notify" }) : ok(undefined);
      },
    };
    const hook = hookWith({ decisions, notifier });
    const show = (): string => { showCalls += 1; return "Review: 1"; };

    await expect(hook({ ...req, show })).rejects.toThrow("review notification failed");
    expect(await hook({ ...req, show })).toEqual({ kind: "pending" });
    expect(showCalls).toBe(1);
    expect(notifyCalls).toBe(2);
  });

  it("ADR-0148: a throwing or non-string show falls back to JSON and still parks without storing", async () => {
    for (const show of [() => { throw new Error("bad template"); }, () => 42 as never]) {
      let puts = 0;
      const notifier = notifierSpy();
      const decisions = decisionStore({ async putReviewText() { puts += 1; return ok(undefined); } });
      const hook = hookWith({ decisions, notifier: notifier.port });

      expect(await hook({ ...req, show })).toEqual({ kind: "pending" });
      expect(notifier.sent).toHaveLength(1);
      expect(notifier.sent[0]?.text).toBeUndefined();
      expect(notifier.sent[0]?.output).toEqual({ x: 1 });
      expect(puts).toBe(0);
    }
  });

  it("ADR-0148: a store failure on the review text retries the hook and sends no notification", async () => {
    for (const decisions of [
      decisionStore({ async getReviewText() { return err({ kind: "redis-unavailable", operation: "GET reviewtext" }); } }),
      decisionStore({ async putReviewText() { return err({ kind: "redis-unavailable", operation: "SET reviewtext" }); } }),
    ]) {
      const notifier = notifierSpy();
      const hook = hookWith({ decisions, notifier: notifier.port });
      await expect(hook({ ...req, show: () => "Review" })).rejects.toThrow(/review text (lookup|store) failed/);
      expect(notifier.sent).toHaveLength(0);
    }
  });

  it("ADR-0148: without show no review text is looked up, stored, or sent", async () => {
    let reads = 0;
    let writes = 0;
    const notifier = notifierSpy();
    const decisions = decisionStore({
      async getReviewText() { reads += 1; return ok(null); },
      async putReviewText() { writes += 1; return ok(undefined); },
    });
    await hookWith({ decisions, notifier: notifier.port })(req);
    expect([reads, writes]).toEqual([0, 0]);
    expect(notifier.sent[0]?.text).toBeUndefined();
  });

  it("rejects a blank prompt before it can cross the notifier boundary", async () => {
    const notifier = notifierSpy();
    const hook = hookWith({ notifier: notifier.port });

    await expect(hook({ ...req, prompt: "   " })).rejects.toThrow("blank review prompt");
    expect(notifier.sent).toHaveLength(0);
  });

  it("fails closed when preparePending errors — rejects and does not notify", async () => {
    const notifier = notifierSpy();
    const decisions = decisionStore({
      async preparePending() { return err({ kind: "redis-unavailable", operation: "SET NX pending" }); },
    });
    const hook = hookWith({ decisions, notifier: notifier.port });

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
    const hook = hookWith({ decisions, notifier: notifier.port });

    await expect(hook(req)).rejects.toThrow("notification state commit failed");
    // The notification DID go out — this is not the delivery-failure branch.
    expect(notifier.sent).toHaveLength(1);
  });

  it("distinguishes a marker race from a store error in the thrown detail", async () => {
    const race = hookWith({ decisions: decisionStore({ async markNotified() { return ok(false); } }) });
    const storeError = hookWith({
      decisions: decisionStore({
        async markNotified() { return err({ kind: "redis-unavailable", operation: "SET notified" }); },
      }),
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
    const lookupFailure = hookWith({
      decisions: decisionStore({
        async getDecision() { return err({ kind: "redis-unavailable", operation: "GET" }); },
      }),
      logger,
    });
    const markerFailure = hookWith({
      decisions: decisionStore({
        async preparePending() { return err({ kind: "redis-unavailable", operation: "SET NX" }); },
      }),
      logger,
    });
    const notificationFailure = hookWith({
      notifier: {
        async notify() { return err({ kind: "notification-failed", operation: "notify" }); },
      },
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

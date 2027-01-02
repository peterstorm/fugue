/** The HITL run service's cancellation attempt (#237), independent of the HTTP parser. */

import { describe, expect, it } from "bun:test";
import { ok } from "@fuguejs/framework";
import type { RunId } from "@fuguejs/framework";
import { markTeam } from "../../domain/auth.js";
import type { AuthIdentity } from "../../domain/auth.js";
import { approvalServiceOver, suspendedRecord } from "./fixtures/approval-service.js";
import { unwrap } from "./fixtures/identity-generators.js";
import { parseActedBy } from "../types.js";

const RUN = "run-1" as RunId;
const ADMIN: AuthIdentity = { kind: "admin" };
const OTHER_TEAM: AuthIdentity = { kind: "team", team: markTeam("other-team"), label: "Other" };
const ACTED_BY = unwrap(parseActedBy("Alice in the bridge"));

describe("HitlRunService.cancelRun (#237)", () => {
  it("authorizes against the run's owning team, cancels once, closes the suspended card and audits both attempts", async () => {
    const closed: unknown[] = [];
    const hitl = approvalServiceOver(suspendedRecord(), {
      notifier: {
        notify: async () => ok(undefined),
        showCancelled: async (gate) => { closed.push(gate); },
      },
    });

    const first = await hitl.cancelRun(RUN, ADMIN, ACTED_BY);
    const second = await hitl.cancelRun(RUN, ADMIN, ACTED_BY);

    expect(first.ok && first.value.outcome).toBe("accepted");
    expect(second.ok && second.value.outcome).toBe("duplicate");
    expect(closed).toEqual([{ runId: RUN, nodeId: "review" }]);
    expect<unknown>(hitl.cancelAudited).toEqual([
      { runId: RUN, atMs: 1, channel: "http", approver: { kind: "admin" }, actedBy: ACTED_BY, outcome: "accepted" },
      { runId: RUN, atMs: 1, channel: "http", approver: { kind: "admin" }, actedBy: ACTED_BY, outcome: "duplicate" },
    ]);
    const polled = await hitl.getRun(RUN);
    expect(polled.ok && polled.value?.record.status).toEqual({ kind: "cancelled" });
  });

  it("refuses another team before writing, audits unauthorized with the team approver and actedBy, and closes no card", async () => {
    const closed: unknown[] = [];
    const hitl = approvalServiceOver(suspendedRecord(), {
      notifier: {
        notify: async () => ok(undefined),
        showCancelled: async (gate) => { closed.push(gate); },
      },
    });

    const refused = await hitl.cancelRun(RUN, OTHER_TEAM, ACTED_BY);

    expect(refused.ok && refused.value.outcome).toBe("unauthorized");
    expect(closed).toEqual([]);
    expect<unknown>(hitl.cancelAudited).toEqual([{
      runId: RUN,
      atMs: 1,
      channel: "http",
      approver: { kind: "team", team: markTeam("other-team") },
      actedBy: ACTED_BY,
      outcome: "unauthorized",
    }]);
    const polled = await hitl.getRun(RUN);
    expect<unknown>(polled.ok && polled.value?.record.status).toEqual({ kind: "suspended", nodeId: "review", prompt: "ok?" });
  });

  it("answers already-ended for a completed run without rewriting it or closing a card", async () => {
    const closed: unknown[] = [];
    const hitl = approvalServiceOver(suspendedRecord({ status: { kind: "completed", output: 1 } }), {
      notifier: {
        notify: async () => ok(undefined),
        showCancelled: async (gate) => { closed.push(gate); },
      },
    });

    const answered = await hitl.cancelRun(RUN, ADMIN);

    expect(answered.ok && answered.value.outcome).toBe("already-ended");
    expect(closed).toEqual([]);
    expect<unknown>(hitl.cancelAudited).toEqual([{ runId: RUN, atMs: 1, channel: "http", approver: { kind: "admin" }, outcome: "already-ended" }]);
    const polled = await hitl.getRun(RUN);
    expect(polled.ok && polled.value?.record.status).toEqual({ kind: "completed", output: 1 });
  });

  it("answers run-unknown for an unknown run and audits the attempt", async () => {
    const hitl = approvalServiceOver(null);

    const answered = await hitl.cancelRun("ghost" as RunId, ADMIN);

    expect(answered.ok && answered.value.outcome).toBe("run-unknown");
    expect<unknown>(hitl.cancelAudited).toEqual([{ runId: "ghost", atMs: 1, channel: "http", approver: { kind: "admin" }, outcome: "run-unknown" }]);
  });

  it("a transport that throws while closing the card does not undo the cancellation", async () => {
    const hitl = approvalServiceOver(suspendedRecord(), {
      notifier: {
        notify: async () => ok(undefined),
        showCancelled: async () => { throw new Error("card transport failed"); },
      },
    });

    const answered = await hitl.cancelRun(RUN, ADMIN);

    expect(answered.ok && answered.value.outcome).toBe("accepted");
    const polled = await hitl.getRun(RUN);
    expect(polled.ok && polled.value?.record.status).toEqual({ kind: "cancelled" });
  });
});

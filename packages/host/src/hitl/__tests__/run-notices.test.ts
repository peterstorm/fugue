// run-notices.test.ts — which failed runs their owner team is told about
// (ADR-0131), decided from the settled record alone.

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { frameworkError, runId, toJson } from "@fuguejs/framework";
import type { DagId, DagPhase, FrameworkError, NodeId } from "@fuguejs/framework";
import { unbrokeredAccessOf } from "../../domain/run-access.js";
import { markTeam } from "../../domain/auth.js";
import { recordedAs } from "../../domain/__tests__/fixtures/admitted-run.js";
import { epochMsOf } from "../../domain/duration.js";
import { failedRunAnswerOf } from "../../domain/framework-error-http.js";
import { runFailedNoticeOf } from "../run-notices.js";
import { tryRunTimestampMs } from "../types.js";
import type { ApprovalRecord, RunRecord, RunRecordFields } from "../types.js";
import { checkpointAt, GATE, VALID_PHASES } from "./fixtures/checkpoints.js";
import { unwrap } from "./fixtures/identity-generators.js";

const AT = unwrap(tryRunTimestampMs(1));
const REJECTED: FrameworkError = { kind: "rejected", nodeId: GATE.nodeId, reason: "wrong customer" };

/** The phases that stand at a gate, said here independently of the code. */
const AT_A_GATE: readonly DagPhase["kind"][] = ["awaiting-human", "suspended", "retrying-hook"];

const recordOf = (fields: Pick<RunRecordFields, "status" | "checkpoint" | "approvals">): RunRecord =>
  recordedAs<RunRecordFields>({
    runId: runId("run-1"),
    dagId: "lead-desk" as DagId,
    ownerTeam: markTeam("sales"),
    input: {},
    authority: { kind: "unbrokered", principal: { kind: "agent" }, access: unbrokeredAccessOf([]) },
    createdAtMs: AT,
    updatedAtMs: AT,
    ...fields,
  });

const phase = fc.constantFrom(...(Object.keys(VALID_PHASES) as DagPhase["kind"][]));
const approvals: fc.Arbitrary<readonly ApprovalRecord[]> = fc.array(
  fc.constantFrom("approve", "approve-with-edit", "reroute").map((action): ApprovalRecord => ({
    channel: "http",
    approver: { kind: "admin" },
    nodeId: GATE.nodeId,
    action,
    decidedAtMs: epochMsOf(1),
  })),
  { maxLength: 3 },
);
const failure: fc.Arbitrary<FrameworkError> = fc.constantFrom<FrameworkError>(
  frameworkError.nodeCrash("save", "SECRET-CANARY-7f3a", { retriability: "non-retriable" }),
  frameworkError.requestRejected("save", "cvr", "CVR 12345678 was not found"),
  { kind: "infra-unreachable", operation: "downstream", hop: "db", message: "SECRET-CANARY-7f3a" },
);

describe("runFailedNoticeOf (ADR-0131)", () => {
  it("a failed run gives a notice exactly when a decision is recorded or it stands at a gate, saying what its status poll says", async () => {
    await fc.assert(fc.property(phase, approvals, failure, (kind, decided, error) => {
      const notice = runFailedNoticeOf(recordOf({ status: { kind: "failed", error }, checkpoint: toJson(checkpointAt(kind)), approvals: decided }));
      expect(notice !== undefined).toBe(decided.length > 0 || AT_A_GATE.includes(kind));
      if (notice === undefined) return;
      const { kind: errorKind, message } = failedRunAnswerOf(error);
      expect<unknown>(notice).toEqual({
        kind: "run-failed",
        runId: runId("run-1"),
        dagId: "lead-desk" as DagId,
        ownerTeam: markTeam("sales"),
        error: { kind: errorKind, message },
      });
      expect(JSON.stringify(notice)).not.toContain("SECRET-CANARY");
    }));
  });

  it("a rejected run gives none, and neither does one that has not failed", async () => {
    await fc.assert(fc.property(phase, approvals, (kind, decided) => {
      const settled = { checkpoint: toJson(checkpointAt(kind)), approvals: decided };
      expect(runFailedNoticeOf(recordOf({ status: { kind: "failed", error: REJECTED }, ...settled }))).toBeUndefined();
      expect(runFailedNoticeOf(recordOf({ status: { kind: "completed", output: null }, ...settled }))).toBeUndefined();
      expect(runFailedNoticeOf(recordOf({ status: { kind: "suspended", nodeId: "review" as NodeId, prompt: GATE.prompt }, ...settled }))).toBeUndefined();
    }));
  });

  it("an unreadable checkpoint counts as reviewed: it may have been approved", async () => {
    await fc.assert(fc.property(fc.constantFrom("", "{not json", "{}", "null"), failure, (checkpoint, error) => {
      expect(runFailedNoticeOf(recordOf({ status: { kind: "failed", error }, checkpoint, approvals: [] }))).toBeDefined();
    }));
  });
});

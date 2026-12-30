/**
 * The run notifications the HITL transport tests share (bot card, webhook
 * card, the shared notification content): one review of run-1 at its review
 * gate, one re-authorization notice of run-77 parked at read-sites, and one
 * failure notice of run-9. The
 * run, node, capability, header, endpoint and deadline are stated once here,
 * so the suites cannot disagree about the notification they assert on; each
 * varies only what its row is about (the review's output or acting principal,
 * the notice's audience).
 */

import { nonEmptyString } from "@fuguejs/framework";
import type { DagId, NodeId, RunId } from "@fuguejs/framework";
import { markTeam } from "../../../../domain/auth.js";
import type { AgentClientId } from "../../../../domain/auth.js";
import { durationOfSeconds, epochMsOf } from "../../../../domain/duration.js";
import { parseReviewOpening } from "../../../types.js";
import type { ReauthorizationNotice, ReviewNotification, RunFailedNotice } from "../../../types.js";
import { unwrap } from "../../../__tests__/fixtures/identity-generators.js";

/** A review of run-1 parked at its `review` gate, the agent-mail app acting with mail.send, but for what `overrides` varies. */
export const reviewNotificationOf = (overrides: Partial<Omit<ReviewNotification, "kind">> = {}): ReviewNotification => ({
  kind: "review",
  runId: "run-1" as RunId,
  dagId: "lead-desk" as DagId,
  ownerTeam: markTeam("sales"),
  nodeId: "review" as NodeId,
  opening: unwrap(parseReviewOpening("opening-1")),
  prompt: nonEmptyString("Approve the reply?"),
  output: { reply: "Hi" },
  executesAs: { kind: "app", agent: "agent-mail" as AgentClientId, asAgent: ["mail.send"] },
  openFor: durationOfSeconds(604_800),
  ...overrides,
});

/** The instant the notice's re-authorization window closes, in epoch milliseconds. */
export const REAUTHORIZATION_UNTIL = 1_950_003_600_000;

/** The re-authorization notice of run-77, parked at read-sites for msgraph:sites.read (custody expired), naming `audience`. */
export const reauthorizationNoticeOf = (
  audience: ReauthorizationNotice["view"]["audience"] = { kind: "delegation-unconfigured" },
): ReauthorizationNotice => ({
  kind: "reauthorization-required",
  runId: "run-77" as RunId,
  dagId: "lead-desk" as DagId,
  ownerTeam: markTeam("sales"),
  status: { kind: "awaiting-reauthorization", nodeId: "read-sites" as NodeId, capability: "msgraph:sites.read", reason: "custody-expired" },
  view: {
    until: epochMsOf(REAUTHORIZATION_UNTIL),
    window: "open",
    audience,
    header: "X-Fugue-Delegated-Authorization",
    endpoint: "/runs/run-77/delegation",
  },
});

/** The notice that run-9 failed after its review, with the generic message a crash is disclosed as. */
export const RUN_FAILED_NOTICE: RunFailedNotice = {
  kind: "run-failed",
  runId: "run-9" as RunId,
  dagId: "lead-desk" as DagId,
  ownerTeam: markTeam("sales"),
  error: { kind: "node-crash", message: "An unexpected error occurred" },
};

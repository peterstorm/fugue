/**
 * The run notifications the HITL transport tests share (bot card, webhook
 * card, the shared notification content): one review of run-1 at its review
 * gate, and one re-authorization notice of run-77 parked at read-sites. The
 * run, node, capability, header, endpoint and deadline are stated once here,
 * so the suites cannot disagree about the notification they assert on; each
 * varies only what its row is about (the review's output or acting principal,
 * the notice's audience).
 */

import { nonEmptyString } from "@fuguejs/framework";
import type { DagId, NodeId, RunId } from "@fuguejs/framework";
import { markTeam } from "../../../../domain/auth.js";
import type { AgentClientId } from "../../../../domain/auth.js";
import { epochMsOf } from "../../../../domain/duration.js";
import type { ReauthorizationNotice, ReviewNotification } from "../../../types.js";

/** A review of run-1 parked at its `review` gate, the agent-mail app acting with mail.send, but for what `overrides` varies. */
export const reviewNotificationOf = (overrides: Partial<Omit<ReviewNotification, "kind">> = {}): ReviewNotification => ({
  kind: "review",
  runId: "run-1" as RunId,
  dagId: "lead-desk" as DagId,
  ownerTeam: markTeam("sales"),
  nodeId: "review" as NodeId,
  prompt: nonEmptyString("Approve the reply?"),
  output: { reply: "Hi" },
  executesAs: { kind: "app", agent: "agent-mail" as AgentClientId, asAgent: ["mail.send"] },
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

/** What somebody who pressed a review's button is told when it did not decide. Pure, for every transport. */

import { match } from "ts-pattern";
import type { NodeId } from "@fuguejs/framework";
import type { RunView } from "../types.js";

/** The same for a person who approves for no such team and for an unknown run, so neither membership nor run existence leaks. */
export const NOT_AUTHORIZED = "You are not authorized to act on this review.";

/**
 * The pending marker, not the status, decided the press; the status only words
 * the reply. `queued`/`running` are transient: the notify fires from inside the
 * slice before its gate is folded back into the store, so the reviewer is asked
 * to retry.
 */
export const notPendingText = (nodeId: NodeId, { record }: RunView): string =>
  match(record.status)
    .with({ kind: "queued" }, { kind: "running" }, () => "This review is still being prepared; please try again in a moment.")
    // A run re-parked at a later gate makes this message stale. At the same gate either another decision won,
    // the host is closing the review undecided (ADR-0137), or the gate has opened again since: the reply is true of each.
    .with({ kind: "suspended" }, (status) =>
      status.nodeId === nodeId ? "This review is no longer open." : "This review has moved on to a later step; answer that one instead.")
    .with({ kind: "failed", error: { kind: "review-expired" } }, () => "Nobody decided this review in time, so the run has ended.")
    .with({ kind: "awaiting-reauthorization" }, { kind: "reauthorized" }, { kind: "completed" }, { kind: "failed" }, { kind: "cancelled" }, ({ kind }) => `This review is already ${kind}.`)
    .exhaustive();

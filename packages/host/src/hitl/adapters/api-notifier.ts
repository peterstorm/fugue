/**
 * The transport that sends nothing (ADR-0142): another app asks for the open
 * reviews at `GET /reviews` and shows them itself. What a team would otherwise
 * be told of its run goes to the log, and the run's status says it too.
 */

import { ok } from "@fuguejs/framework";
import { match } from "ts-pattern";
import { logWithoutThrowing } from "../../diagnostic-logging.js";
import type { LogPort } from "../../ports.js";
import type { HumanReviewNotifierPort } from "../ports.js";

export const createApiNotifier = (logger: LogPort): HumanReviewNotifierPort => ({
  notify: async (notification) => {
    const { runId, dagId, ownerTeam } = notification;
    match(notification)
      .with({ kind: "review" }, () => undefined)
      .with({ kind: "reauthorization-required" }, ({ status: { nodeId, reason } }) =>
        logWithoutThrowing(logger, "warn", "hitl: a run waits for its initiator to authorize it again", { runId, dagId, ownerTeam, nodeId, reason }))
      .with({ kind: "run-failed" }, ({ error: { kind } }) =>
        logWithoutThrowing(logger, "warn", "hitl: a run that had reached a review has failed", { runId, dagId, ownerTeam, error: kind }))
      .exhaustive();
    return ok(undefined);
  },
});

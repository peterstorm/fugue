/** The transport that sends nothing (ADR-0142). */

import { expect, it } from "bun:test";
import { ok } from "@fuguejs/framework";
import { collectLogs } from "../../../adapters/__tests__/fixtures/log-capture.js";
import { createApiNotifier } from "../api-notifier.js";
import { reauthorizationNoticeOf, reviewNotificationOf, RUN_FAILED_NOTICE } from "./fixtures/run-notifications.js";

it("takes a review as delivered, so its run parks, and logs nothing of it", async () => {
  const { logger, logs } = collectLogs();
  expect(await createApiNotifier(logger).notify(reviewNotificationOf())).toEqual(ok(undefined));
  expect(logs).toEqual([]);
});

it("says in the log what a team would have been told of its run", async () => {
  const { logger, logs } = collectLogs();
  const { notify } = createApiNotifier(logger);
  expect(await notify(reauthorizationNoticeOf())).toEqual(ok(undefined));
  expect(await notify(RUN_FAILED_NOTICE)).toEqual(ok(undefined));
  expect(logs).toMatchObject([
    { level: "warn", msg: "hitl: a run waits for its initiator to authorize it again", data: { runId: "run-77", ownerTeam: "sales", nodeId: "read-sites", reason: "custody-expired" } },
    { level: "warn", msg: "hitl: a run that had reached a review has failed", data: { runId: "run-9", error: RUN_FAILED_NOTICE.error.kind } },
  ]);
});

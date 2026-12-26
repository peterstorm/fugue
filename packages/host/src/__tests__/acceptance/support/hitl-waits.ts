/** Waiting on the queue worker, and the click a posted card's button makes. */

import { REVIEW_VERB } from "../../../hitl/adapters/bot/card.js";
import type { RecordingBotConnector, RecordingWebhookHttp } from "./notifier-fakes.js";
import { isRecord, parseOrFail } from "./parse.js";
import { runStatusSchema } from "./hitl-fixtures.js";

type RunReader = { readonly getRun: (runId: string) => Promise<{ readonly status: number; readonly json: unknown }> };

/** The run's status as GET /runs/:runId shows the initiator, or `http-<status>` when it is not shown. */
export const statusOf = async (world: RunReader, runId: string): Promise<string> => {
  const polled = await world.getRun(runId);
  return polled.status === 200 ? parseOrFail(runStatusSchema, polled.json, "the run status").data.status : `http-${polled.status}`;
};

export const mentionsRun = (value: unknown, runId: string): boolean => JSON.stringify(value).includes(runId);

export const awaitStatus = async (world: RunReader, runId: string, status: string, onEach?: () => Promise<unknown>): Promise<void> =>
  eventually(`run ${runId} is ${status}`, async () => (await statusOf(world, runId)) === status, onEach);

/** A world's review transports: an unbrokered one has no Teams channel. */
type ReviewReader = RunReader & {
  readonly bot?: RecordingBotConnector;
  readonly webhook: RecordingWebhookHttp;
};

/** Parked at its gate, with the review card delivered on every transport the world has. */
export const awaitReview = async (world: ReviewReader, runId: string): Promise<void> =>
  eventually(`run ${runId} is suspended and its review card is delivered on every transport`, async () =>
    (await statusOf(world, runId)) === "suspended" &&
    (world.bot === undefined || world.bot.sent.some((s) => mentionsRun(s.activity, runId))) &&
    world.webhook.posted.some((p) => mentionsRun(p.body, runId)),
  );

/** The `decision` action data on the review card the Bot Framework renderer delivered for `runId`, as Teams posts it back. */
export const actionOnCard = (
  world: { readonly bot: RecordingBotConnector },
  runId: string,
  decision: "approve" | "reject",
): Readonly<Record<string, unknown>> => {
  const delivered = world.bot.sent.find((s) => mentionsRun(s.activity, runId));
  if (delivered === undefined) throw new Error(`no review card was delivered for ${runId}`);
  const found: Readonly<Record<string, unknown>>[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (isRecord(node)) {
      if (node.verb === REVIEW_VERB && node.decision === decision && node.runId === runId) found.push(node);
      Object.values(node).forEach(walk);
    }
  };
  walk(delivered.activity);
  const action = found[0];
  if (action === undefined) throw new Error(`the delivered card for ${runId} carries no ${decision} action`);
  return action;
};

/** Polls `ready` until it holds; measured on the monotonic clock, so a frozen wall clock (setSystemTime) never stalls it. */
export const eventually = async (what: string, ready: () => Promise<boolean> | boolean, onEach?: () => Promise<unknown>, timeoutMs = 15_000): Promise<void> => {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (await ready()) return;
    if (performance.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    if (onEach !== undefined) await onEach();
    await Bun.sleep(10);
  }
};

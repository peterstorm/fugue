/**
 * One button press (ADR-0138): one approval attempt, keyed by Telegram's id for
 * the press, so a redelivery is the same attempt.
 *
 * Security: a press is authorized by the presser's own user id against the
 * run's owning team, by the same `canAccessDag` as every other channel. The chat
 * grants nothing, since in a group everybody can press. An unlisted presser is
 * refused and audited, and told no more than one who presses for an unknown run.
 */

import { z } from "zod";
import { match } from "ts-pattern";
import { safeErrorMessage } from "@fuguejs/framework";
import type { RunId } from "@fuguejs/framework";
import { formatHostError } from "../../../domain/host-error.js";
import type { HostError } from "../../../domain/host-error.js";
import { parseTelegramChatId, parseTelegramMessageId, parseTelegramUserId } from "../../../domain/telegram-id.js";
import type { TelegramUserId } from "../../../domain/telegram-id.js";
import type { TelegramApprovers } from "../../../domain/telegram-settings.js";
import { logWithoutThrowing } from "../../../diagnostic-logging.js";
import type { LogPort } from "../../../ports.js";
import { telegramPresserIn } from "../../identity.js";
import type { ApprovalAnswer } from "../../run-service-contract.js";
import type { HitlRunService } from "../../service.js";
import { parseTelegramPressId } from "../../types.js";
import type { TelegramPressId } from "../../types.js";
import { parsedBy } from "../persisted-approval.js";
import type { ReviewGate } from "../review-outcome.js";
import { NOT_AUTHORIZED, notPendingText } from "../review-replies.js";
import { describeTelegramFailure } from "./api.js";
import type { PostedReview, PressStorePort, TelegramApi, TelegramUpdate } from "./ports.js";
import { actionOf, parsePressData } from "./press.js";
import type { Press } from "./press.js";
import type { TelegramReviewMessages } from "./review-messages.js";

interface PressHandlerDeps {
  readonly api: Pick<TelegramApi, "answerPress">;
  readonly presses: Pick<PressStorePort, "reviewOf">;
  readonly messages: Pick<TelegramReviewMessages, "showDecision">;
  readonly hitl: Pick<HitlRunService, "recordApproval">;
  readonly approvers: TelegramApprovers;
  readonly logger?: LogPort | undefined;
}

/** `retry`: Redis could not be asked, so nothing was decided and Telegram must send the press again. */
export type PressResult = "handled" | "retry";

export type HandlePress = (update: TelegramUpdate) => Promise<PressResult>;

const CallbackQuerySchema = z.object({
  id: parsedBy(parseTelegramPressId, "callback query id"),
  from: z.object({
    id: parsedBy(parseTelegramUserId, "user id"),
    first_name: z.string(),
    last_name: z.string().optional(),
  }),
  data: z.string().optional(),
  message: z
    .object({
      message_id: parsedBy(parseTelegramMessageId, "message id"),
      chat: z.object({ id: parsedBy(parseTelegramChatId, "chat id") }),
    })
    .optional(),
});

type CallbackQuery = z.output<typeof CallbackQuerySchema>;

interface ReviewPress {
  readonly id: TelegramPressId;
  readonly userId: TelegramUserId;
  /** As the closed message names who decided. */
  readonly name: string;
  readonly press: Press;
  readonly posted: PostedReview | undefined;
}

const reviewPressOf = ({ id, from, message }: CallbackQuery, press: Press): ReviewPress => ({
  id,
  userId: from.id,
  name: [from.first_name, from.last_name].filter((part) => part !== undefined && part !== "").join(" ") || `telegram user ${from.id}`,
  press,
  posted: message === undefined ? undefined : { chat: message.chat.id, message: message.message_id },
});

const NOT_RECORDED = "The decision could not be recorded. Please press again in a moment.";
const NO_LONGER_OPEN = "This review is no longer open.";

/** Best effort: the decision stands, and an answer that comes late is refused. */
const answer = async ({ api, logger }: PressHandlerDeps, id: TelegramPressId, text: string, prominence: "passing" | "alert"): Promise<void> => {
  const answered = await api.answerPress(id, text, prominence);
  if (!answered.ok) logWithoutThrowing(logger, "warn", "hitl/telegram: a button press could not be answered", { error: describeTelegramFailure(answered.error) });
};

/** Only an outage is worth sending the press again for: any other fault would meet it again, and block every press behind it. */
const afterFailure = async (deps: PressHandlerDeps, { id }: ReviewPress, error: HostError, runId?: RunId): Promise<PressResult> => {
  const retried = error.kind === "redis-unavailable";
  logWithoutThrowing(deps.logger, "error", "hitl/telegram: a decision was not recorded", { ...(runId === undefined ? {} : { runId }), error: formatHostError(error), retried });
  if (retried) return "retry";
  await answer(deps, id, NOT_RECORDED, "alert");
  return "handled";
};

const replyTo = (recorded: ApprovalAnswer, { press }: ReviewPress, { nodeId }: ReviewGate): { readonly text: string; readonly decided: boolean } =>
  match(recorded)
    .with({ outcome: "accepted" }, { outcome: "duplicate" }, () => ({ text: press.decision === "approve" ? "Approved." : "Rejected.", decided: true }))
    .with({ outcome: "not-pending" }, ({ view }) => ({ text: notPendingText(nodeId, view), decided: false }))
    .with({ outcome: "unauthorized" }, { outcome: "run-unknown" }, () => ({ text: NOT_AUTHORIZED, decided: false }))
    .exhaustive();

/** The only place a refused presser and an unknown run are told apart. The user id is in the audit record, not here. */
const warnRefused = ({ logger, approvers }: PressHandlerDeps, { userId }: ReviewPress, { runId }: ReviewGate, { outcome }: ApprovalAnswer): void => {
  const warn = (cause: string): void => logWithoutThrowing(logger, "warn", "hitl/telegram: decision refused", { runId, cause });
  match(outcome)
    .with("run-unknown", warn)
    .with("unauthorized", () => warn(approvers.has(userId) ? "not-the-runs-team" : "user-unlisted"))
    .with("accepted", "duplicate", "not-pending", () => {})
    .exhaustive();
};

const decide = async (deps: PressHandlerDeps, pressed: ReviewPress): Promise<PressResult> => {
  const { press, id, userId, name, posted } = pressed;
  const found = await deps.presses.reviewOf(press.token);
  if (!found.ok) return afterFailure(deps, pressed, found.error);
  if (found.value === undefined) {
    await answer(deps, id, NO_LONGER_OPEN, "alert");
    return "handled";
  }
  const { opening, ...gate } = found.value;
  const action = actionOf(press.decision);
  const recorded = await deps.hitl.recordApproval(gate.runId, {
    channel: "telegram",
    presser: telegramPresserIn(deps.approvers, userId),
    telegramPressId: id,
    gate: { kind: "opening", nodeId: gate.nodeId, opening },
    action,
  });
  if (!recorded.ok) return afterFailure(deps, pressed, recorded.error, gate.runId);
  warnRefused(deps, pressed, gate, recorded.value);
  const { text, decided } = replyTo(recorded.value, pressed, gate);
  // Together: the resumed run would show the decision too, but knows only the presser's id.
  await Promise.all([
    answer(deps, id, text, decided ? "passing" : "alert"),
    ...(decided ? [deps.messages.showDecision({ ...gate, action, by: name }, posted)] : []),
  ]);
  return "handled";
};

/** Never rejects: a fault of one press must not end the polling that brings the next. */
export const createPressHandler = (deps: PressHandlerDeps): HandlePress => async ({ updateId, press: raw }) => {
  if (raw === undefined) return "handled";
  const query = CallbackQuerySchema.safeParse(raw);
  if (!query.success) { // unread-failure: its issues could echo what the presser sent
    logWithoutThrowing(deps.logger, "warn", "hitl/telegram: malformed button press ignored", { updateId });
    return "handled";
  }
  const { id, data } = query.data;
  const press = data === undefined ? undefined : parsePressData(data);
  try {
    if (press !== undefined) return await decide(deps, reviewPressOf(query.data, press));
    await answer(deps, id, "This button belongs to no review.", "alert");
  } catch (e) {
    logWithoutThrowing(deps.logger, "error", "hitl/telegram: a button press failed", { updateId, error: safeErrorMessage(e) });
    await answer(deps, id, NOT_RECORDED, "alert").catch(() => {}); // unread-failure: the fault that led here is logged above
  }
  return "handled";
};

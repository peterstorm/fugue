/**
 * Telegram review notifier (ADR-0138): posts a review with Approve and Reject
 * buttons, or a notice without any, into the owning team's chat.
 *
 * A team without a chat is `notification-failed`, never another team's chat.
 * The review hook retries; an undelivered review does not park (ADR-0060).
 *
 * A decision made in Telegram is shown by its press's own handler, which knows
 * the presser's name; this notifier shows the others, and finishes a press the
 * host stopped in the middle of.
 */

import { err, ok, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostError } from "../../../domain/host-error.js";
import type { TelegramChatId } from "../../../domain/telegram-id.js";
import type { TelegramChats } from "../../../domain/telegram-settings.js";
import { deciderDisplayOf } from "../../approval-display.js";
import type { HumanReviewNotifierPort } from "../../ports.js";
import type { ReviewNotification, RunNotification } from "../../types.js";
import type { ReviewPageLink } from "../notification-blocks.js";
import { notificationTextOf } from "./message.js";
import type { TelegramText } from "./message.js";
import type { PressStorePort, TelegramApi, TelegramButton } from "./ports.js";
import { pressDataOf } from "./press.js";
import type { PressToken } from "./press.js";
import { notificationFailed } from "./review-messages.js";
import type { TelegramReviewMessages } from "./review-messages.js";

interface TelegramNotifierDeps {
  readonly api: Pick<TelegramApi, "sendMessage">;
  readonly presses: Pick<PressStorePort, "issue">;
  readonly messages: TelegramReviewMessages;
  readonly chats: TelegramChats;
  readonly reviewPage?: ReviewPageLink | undefined;
}

const buttonsOf = (token: PressToken): readonly TelegramButton[] => [
  { text: "✅ Approve", data: pressDataOf({ decision: "approve", token }) },
  { text: "❌ Reject", data: pressDataOf({ decision: "reject", token }) },
];

/** Rendering is total, but any residual throw is a failed notification, not a raw rejection. */
const textOf = (n: RunNotification, page: ReviewPageLink | undefined): Result<TelegramText, HostError> => {
  try {
    return ok(notificationTextOf(n, page));
  } catch (e) {
    return err({ kind: "notification-failed", operation: `Telegram message build: ${safeErrorMessage(e)}` });
  }
};

const postReview = async (
  { api, presses, messages }: TelegramNotifierDeps,
  chat: TelegramChatId,
  text: TelegramText,
  { runId, nodeId, opening }: ReviewNotification,
): Promise<Result<void, HostError>> => {
  const token = await presses.issue({ runId, nodeId, opening });
  if (!token.ok) return token;
  const sent = await api.sendMessage(chat, text, buttonsOf(token.value));
  if (!sent.ok) return err(notificationFailed("Telegram send", sent.error));
  await messages.keep({ runId, nodeId }, sent.value === undefined ? undefined : { chat, message: sent.value });
  return ok(undefined);
};

export const createTelegramNotifier = (deps: TelegramNotifierDeps): HumanReviewNotifierPort => ({
  async notify(n) {
    const chat = deps.chats.get(n.ownerTeam);
    if (chat === undefined) {
      return err({ kind: "notification-failed", operation: `Telegram send: HITL_TELEGRAM_CHATS names no chat for owning team '${n.ownerTeam}'` });
    }
    const text = textOf(n, deps.reviewPage);
    if (!text.ok) return text;
    if (n.kind === "review") return postReview(deps, chat, text.value, n);
    const sent = await deps.api.sendMessage(chat, text.value, []);
    return sent.ok ? ok(undefined) : err(notificationFailed("Telegram send", sent.error));
  },
  async showDecision({ runId, nodeId, decision }) {
    const shown = { runId, nodeId, action: decision.action, by: deciderDisplayOf(decision) };
    await (decision.channel === "telegram" ? deps.messages.finishClick(shown) : deps.messages.showDecision(shown));
  },
  showExpired: (gate) => deps.messages.showExpired(gate),
  showCancelled: (gate) => deps.messages.showCancelled(gate),
});

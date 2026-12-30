/**
 * A run notification as a Telegram message. The text is plain and its styling
 * is given beside it as entities, by position, so nothing a run says can be
 * read as markup and nothing needs escaping. Pure.
 */

import { match } from "ts-pattern";
import type { RunNotification } from "../../types.js";
import { notificationBlocksOf, reviewPath } from "../notification-blocks.js";
import type { NotificationBlock, ReviewPageLink, Span } from "../notification-blocks.js";
import { closedReviewOf } from "../review-outcome.js";
import type { ReviewOutcome } from "../review-outcome.js";

/** Positions count UTF-16 units, as a JavaScript string's length does. */
export interface TelegramEntity {
  readonly type: "bold" | "code" | "pre";
  readonly offset: number;
  readonly length: number;
}

export interface TelegramText {
  readonly text: string;
  readonly entities: readonly TelegramEntity[];
}

/** Telegram's limit on one message. */
export const MESSAGE_CHARS = 4096;

/** The most one line of anything but the output takes; seven such lines still leave the output a third of the message. */
const PIECE_CHARS = 600;
/** The most a name (a run, node or DAG id) takes. */
const NAME_CHARS = 120;

type Piece = { readonly text: string; readonly type?: TelegramEntity["type"] };

/** The first `chars` units, never ending in half a surrogate pair. */
const headOf = (text: string, chars: number): string => {
  const head = text.slice(0, chars);
  return /[\uD800-\uDBFF]$/.test(head) ? head.slice(0, -1) : head;
};

const CUT = "… (cut)";
const clipped = (text: string, chars: number): string => (text.length <= chars ? text : `${headOf(text, chars - CUT.length)}${CUT}`);

const pieceOf = (span: Span): Piece =>
  typeof span === "string" ? { text: clipped(span, PIECE_CHARS) } : { text: clipped(span.code, NAME_CHARS), type: "code" };

const lengthOf = (pieces: readonly Piece[]): number => pieces.reduce((sum, { text }) => sum + text.length, 0);

/** Each paragraph on its own lines, with a blank one between, and every styled piece's position. */
const textOf = (paragraphs: readonly (readonly Piece[])[]): TelegramText => {
  const pieces = paragraphs.flatMap((paragraph, i) => (i === 0 ? paragraph : [{ text: "\n\n" }, ...paragraph]));
  const entities = pieces.flatMap(({ text, type }, i): readonly TelegramEntity[] =>
    type === undefined || text === "" ? [] : [{ type, offset: lengthOf(pieces.slice(0, i)), length: text.length }]);
  return { text: pieces.map(({ text }) => text).join(""), entities };
};

/** The output within `room`; when it is cut, how much is shown and where the rest is. */
const outputParagraphs = (
  { runId, whole }: Extract<NotificationBlock, { readonly kind: "output" }>,
  page: ReviewPageLink | undefined,
  room: number,
): readonly (readonly Piece[])[] => {
  const where = page === undefined ? `GET ${reviewPath(runId)}` : page(runId);
  if (whole.length + where.length + 20 <= room) return [[{ text: whole, type: "pre" }], ...(page === undefined ? [] : [[{ text: `Review page: ${where}` }]])];
  const noteFor = (shown: number): string => `Only the first ${shown} of ${whole.length} characters are shown. Read the rest before you decide: ${where}`;
  const shown = headOf(whole, Math.max(0, room - noteFor(whole.length).length - 4));
  return [[{ text: shown, type: "pre" }], [{ text: noteFor(shown.length), type: "bold" }]];
};

const paragraphsOf = (block: NotificationBlock, page: ReviewPageLink | undefined, room: number): readonly (readonly Piece[])[] =>
  match(block)
    .returnType<readonly (readonly Piece[])[]>()
    .with({ kind: "title" }, { kind: "label" }, ({ text }) => [[{ text, type: "bold" }]])
    .with({ kind: "line" }, ({ spans }) => [spans.map(pieceOf)])
    .with({ kind: "output" }, (output) => outputParagraphs(output, page, room))
    .exhaustive();

/** Everything a notification says; the output alone gives way to the limit. */
export const notificationTextOf = (n: RunNotification, page?: ReviewPageLink): TelegramText => {
  const blocks = notificationBlocksOf(n);
  const others = blocks.filter(({ kind }) => kind !== "output").flatMap((block) => paragraphsOf(block, page, 0));
  const room = MESSAGE_CHARS - textOf(others).text.length - 2;
  return textOf(blocks.flatMap((block) => paragraphsOf(block, page, room)));
};

/** What replaces a review message once its review is over. */
export const closedTextOf = (outcome: ReviewOutcome): TelegramText => {
  const { title, text, runId, nodeId } = closedReviewOf(outcome);
  return textOf([
    [{ text: title, type: "bold" }],
    [{ text: clipped(text, PIECE_CHARS) }],
    [{ text: "run " }, pieceOf({ code: runId }), { text: " · node " }, pieceOf({ code: nodeId })],
  ]);
};

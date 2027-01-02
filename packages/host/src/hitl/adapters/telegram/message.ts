/**
 * A run notification as a Telegram message. The text is plain and its styling
 * is given beside it as entities, by position, so nothing a run says can be
 * read as markup and nothing needs escaping. Pure.
 */

import { match } from "ts-pattern";
import type { RunId } from "@fuguejs/framework";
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

/** The most one plain span takes in a message that is too long; a review has two long ones, its prompt and whom it acts as. */
const SPAN_CHARS = 600;
/** The most a name (a run, node or DAG id) takes then. */
const NAME_CHARS = 120;

type Piece = { readonly text: string; readonly type?: TelegramEntity["type"] };

/** The first `chars` units, never ending in half a surrogate pair. */
const headOf = (text: string, chars: number): string => {
  const head = text.slice(0, chars);
  return /[\uD800-\uDBFF]$/.test(head) ? head.slice(0, -1) : head;
};

const CUT = "… (cut)";
const clipped = (text: string, chars: number): string => (text.length <= chars ? text : `${headOf(text, chars - CUT.length)}${CUT}`);

const pieceOf = (span: Span): Piece => (typeof span === "string" ? { text: span } : { text: span.code, type: "code" });
const shortened = ({ text, type }: Piece): Piece =>
  type === undefined ? { text: clipped(text, SPAN_CHARS) } : { text: clipped(text, NAME_CHARS), type };

const lengthOf = (pieces: readonly Piece[]): number => pieces.reduce((sum, { text }) => sum + text.length, 0);

/** Each paragraph on its own lines, with a blank one between, and every styled piece's position. */
const textOf = (paragraphs: readonly (readonly Piece[])[]): TelegramText => {
  const pieces = paragraphs.flatMap((paragraph, i) => (i === 0 ? paragraph : [{ text: "\n\n" }, ...paragraph]));
  const entities = pieces.flatMap(({ text, type }, i): readonly TelegramEntity[] =>
    type === undefined || text === "" ? [] : [{ type, offset: lengthOf(pieces.slice(0, i)), length: text.length }]);
  return { text: pieces.map(({ text }) => text).join(""), entities };
};

type OutputBlock = Extract<NotificationBlock, { readonly kind: "output" }>;
type Paragraph = readonly Piece[];

/** Every block but the output, as written. */
const paragraphOf = (block: Exclude<NotificationBlock, OutputBlock>): Paragraph =>
  match(block)
    .returnType<Paragraph>()
    .with({ kind: "title" }, { kind: "label" }, ({ text }) => [{ text, type: "bold" }])
    .with({ kind: "line" }, ({ spans }) => spans.map(pieceOf))
    .exhaustive();

const whereOf = (runId: RunId, page: ReviewPageLink | undefined): string =>
  page === undefined ? `GET ${reviewPath(runId)}` : page(runId);

const wholeOutput = ({ runId, whole, text }: OutputBlock, page: ReviewPageLink | undefined): readonly Paragraph[] => {
  const shown = text ?? whole;
  if (text === undefined) {
    return [
      [{ text: shown, type: "pre" }],
      ...(page === undefined ? [] : [[{ text: `Review page: ${whereOf(runId, page)}` }]]),
    ];
  }
  return [
    [{ text: shown, type: "pre" }],
    [{ text: `This is the review text the DAG chose. The whole output is at ${whereOf(runId, page)}.` }],
  ];
};

/** As much of the review text (or output) as `room` holds, and always that something is cut and where all of it is. */
const cutOutput = ({ runId, whole, text }: OutputBlock, page: ReviewPageLink | undefined, room: number): readonly Paragraph[] => {
  const where = whereOf(runId, page);
  const source = text ?? whole;
  const ofReviewText = text === undefined ? "" : " of the review text";
  const wholeOutput = text === undefined ? "" : " and the whole output";
  const noteFor = (shown: number): string => `${shown < source.length
    ? `Only the first ${shown} of ${source.length} characters${ofReviewText} are shown. Read the rest`
    : "Parts of this message are cut. Read all of it"}${wholeOutput} before you decide: ${where}`;
  const shown = headOf(source, Math.max(0, room - noteFor(0).length - String(source.length).length - 2));
  return [[{ text: shown, type: "pre" }], [{ text: noteFor(shown.length), type: "bold" }]];
};

/**
 * Everything a notification says. One that is too long has its long lines
 * shortened, then its output, and says where to read the whole.
 */
export const notificationTextOf = (n: RunNotification, page?: ReviewPageLink): TelegramText => {
  const blocks = notificationBlocksOf(n);
  const rendered = (line: (p: Paragraph) => Paragraph, output: (block: OutputBlock) => readonly Paragraph[]): TelegramText =>
    textOf(blocks.flatMap((block) => (block.kind === "output" ? output(block) : [line(paragraphOf(block))])));
  const whole = rendered((p) => p, (output) => wholeOutput(output, page));
  if (whole.text.length <= MESSAGE_CHARS) return whole;
  const shorten = (p: Paragraph): Paragraph => p.map(shortened);
  const others = blocks.flatMap((block) => (block.kind === "output" ? [] : [shorten(paragraphOf(block))]));
  const room = MESSAGE_CHARS - textOf(others).text.length - 2;
  return rendered(shorten, (output) => cutOutput(output, page, room));
};

/** What replaces a review message once its review is over. */
export const closedTextOf = (outcome: ReviewOutcome): TelegramText => {
  const { title, spans, runId, nodeId } = closedReviewOf(outcome);
  return textOf([
    [{ text: title, type: "bold" }],
    spans.map(pieceOf).map(shortened),
    ["run ", { code: runId }, " · node ", { code: nodeId }].map(pieceOf).map(shortened),
  ]);
};

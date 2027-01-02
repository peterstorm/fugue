/**
 * Shared strings (xl/sharedStrings.xml) and the rich-text reader shared with
 * inline strings (`<is>`), both following SheetJS 0.19.3 `parse_si`:
 *
 * - When the first child is `<t>`, the value is that element's text.
 * - Otherwise, when there are `<r>` runs, the value is every `<t>` text joined,
 *   excluding phonetic `<rPh>` runs.
 * - `_xHHHH_` escapes are decoded in the result, and a CRLF produced by
 *   decoding collapses to LF (SheetJS 0.19.3's xlsx string normalization).
 * - Anything else is `null` (SheetJS yields `undefined` there), except empty
 *   content, which is `""`.
 *
 * Parsing runs once per workbook load; the table is the reader's only
 * workbook-sized allocation.
 */

import type { Result } from "@fuguejs/framework";
import { ok } from "@fuguejs/framework";
import { decodeXmlEscapes } from "./cell-value.js";
import { createXmlFeed, type XmlAttrs, type XmlHandler } from "./xml.js";

/** A decoded rich-text value; `null` where SheetJS has no text. */
export type SharedString = string | null;
export type SharedStrings = readonly SharedString[];

/**
 * How empty content is judged: the shared-string table trims each item before
 * reading it, inline strings do not (so `<is> </is>` has no text, but
 * `<si> </si>` is `""`).
 */
export type RichTextMode = "shared" | "inline";

/**
 * Receives the events INSIDE one `<si>` / `<is>` element and yields its value;
 * `reset` readies it for the next element, so one reader serves a whole table.
 */
export interface RichTextReader extends XmlHandler {
  readonly result: () => SharedString;
  readonly reset: () => void;
}

const isWhitespace = (s: string): boolean => /^\s*$/.test(s);

/** Where a rich-text reader stands inside one element. */
interface RichTextState {
  depth: number;
  firstChild: "none" | "t" | "other";
  leadingText: "none" | "whitespace" | "text";
  firstText: string;
  inFirstT: boolean;
  hasRun: boolean;
  phoneticDepth: number;
  runTDepth: number;
  runText: string;
}

/** The state before an element's first event; `reset` returns to exactly this. */
const freshRichText = (): RichTextState => ({
  depth: 0,
  firstChild: "none",
  leadingText: "none",
  firstText: "",
  inFirstT: false,
  hasRun: false,
  phoneticDepth: 0,
  runTDepth: 0,
  runText: "",
});

/**
 * A SAX-event accumulator for one rich-text element. It mutates its state as
 * events arrive (it is a parser, and allocating per event would cost the hot
 * path); the state never escapes and `result` is a pure read of it.
 */
export const createRichTextReader = (mode: RichTextMode): RichTextReader => {
  let s = freshRichText();

  return {
    reset: () => {
      s = freshRichText();
    },
    open: (name: string, attrs: XmlAttrs, selfClosing: boolean) => {
      if (s.depth === 0 && s.firstChild === "none") {
        s.firstChild = name === "t" ? "t" : "other";
        s.inFirstT = s.firstChild === "t" && !selfClosing;
      }
      if (name === "r" && !selfClosing && Object.keys(attrs).length === 0) s.hasRun = true;
      if (name === "rPh") s.phoneticDepth++;
      if (name === "t" && s.phoneticDepth === 0) s.runTDepth++;
      s.depth++;
    },
    close: (name: string) => {
      s.depth--;
      if (name === "t" && s.phoneticDepth === 0 && s.runTDepth > 0) s.runTDepth--;
      if (name === "rPh" && s.phoneticDepth > 0) s.phoneticDepth--;
      if (s.depth === 0 && s.inFirstT) s.inFirstT = false;
    },
    text: (text: string) => {
      if (s.depth === 0 && s.firstChild === "none" && text.length > 0) {
        s.leadingText = s.leadingText === "text" || !isWhitespace(text) ? "text" : "whitespace";
      }
      if (s.inFirstT) s.firstText += text;
      if (s.runTDepth > 0 && s.phoneticDepth === 0) s.runText += text;
    },
    result: () => {
      if (s.firstChild === "t" && s.leadingText !== "text") return decodeXmlEscapes(s.firstText, true);
      if (s.hasRun) return decodeXmlEscapes(s.runText, true);
      const empty = s.firstChild === "none" && (mode === "shared" ? s.leadingText !== "text" : s.leadingText === "none");
      return empty ? "" : null;
    },
  };
};

/** An incremental shared-strings parser: feed XML text chunks, then close for the table. */
export interface SharedStringsFeed {
  readonly write: (chunk: string) => Result<void, string>;
  readonly close: () => Result<SharedStrings, string>;
}

/**
 * Build a streaming reader for xl/sharedStrings.xml. The table is the only
 * workbook-sized allocation: the raw XML never has to be held in memory whole.
 *
 * Like SheetJS (which splits the table on `</si>`), the table carries one extra
 * trailing entry for whatever follows the last `<si>`: `""` when that is empty,
 * `null` otherwise. A document whose root is not `<sst>` yields an empty table.
 */
export const createSharedStringsFeed = (): SharedStringsFeed => {
  const table: SharedString[] = [];
  let depth = 0;
  let isSst = false;
  const reader = createRichTextReader("shared");
  let inItem = false;
  // Asserted (not annotated) so control-flow analysis does not pin it to "none":
  // it is only ever reassigned inside the handler callbacks.
  let trailingContent = "none" as "none" | "whitespace" | "content";

  const handler: XmlHandler = {
    open: (name, attrs, selfClosing) => {
      if (inItem) reader.open(name, attrs, selfClosing);
      else if (depth === 0) isSst = name === "sst" && !selfClosing;
      else if (depth === 1 && isSst && name === "si" && !selfClosing) {
        reader.reset();
        inItem = true;
      } else if (isSst) trailingContent = "content";
      depth++;
    },
    close: (name) => {
      depth--;
      if (!inItem) return;
      if (depth === 1 && name === "si") {
        table.push(reader.result());
        inItem = false;
        trailingContent = "none";
      } else reader.close(name);
    },
    text: (text) => {
      if (inItem) reader.text(text);
      else if (depth >= 1 && isSst && trailingContent !== "content") {
        trailingContent = isWhitespace(text) ? "whitespace" : "content";
      }
    },
  };
  const feed = createXmlFeed(handler);
  return {
    write: feed.write,
    close: () => {
      const closed = feed.close();
      if (!closed.ok) return closed;
      if (!isSst) return ok(Object.freeze([]));
      table.push(trailingContent === "content" ? null : "");
      return ok(Object.freeze(table));
    },
  };
};

/** Parse a complete sharedStrings.xml document (small parts and tests). */
export const parseSharedStrings = (xml: string): Result<SharedStrings, string> => {
  const feed = createSharedStringsFeed();
  const written = feed.write(xml);
  return written.ok ? feed.close() : written;
};

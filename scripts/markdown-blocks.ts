// Markdown read the way GitHub renders it (GFM), as far as a doc lint needs:
// blocks, tables and sections. Pure; no file access.
//
// Blocks: a paragraph, list item or block quote joins its hard-wrapped lines
// into one block, so a statement split across source lines is one string. A
// heading, a code line, a table line and a loose pipe row stand alone. Each
// block carries the line it starts on.
//
// Tables: a table is what GFM renders as one, a header row, then a delimiter
// row with as many cells (each one or more hyphens, with optional alignment
// colons), then every following line, piped or not, up to a blank line, a
// change of block quote, a code fence, or a line that starts another block.
// Outer pipes are optional. A line that starts with a pipe but opens no table is a loose pipe
// row: GFM renders it as a paragraph, but it is still read cell by cell.
//
// Sections: the blocks under a heading, up to the next heading of its level or
// above.
//
// Indentation is trimmed from every line, so a line indented four spaces or
// more is read as the paragraph, list item or table it looks like, where GFM
// would render an indented code block. That is a deliberate over-approximation:
// it errs toward checking more text, never less, and a list item's
// continuation lines are indented too, so modelling indented code would need
// list nesting to tell the two apart.
//
// Exports: parseMarkdown reads a doc once into its blocks, its tables and the
// tables of a section, and the identity lint hands that one value to every
// rule. Beside it, the Block, Row and Table types it yields, and two helpers
// the lint reads through and the conformance tests pin: blankCodeSpans (prose
// with its code spans blanked) and segmentsOf (a block's statements: one per
// table cell, else the whole block). A line's cells are seen only through
// those two values, a parsed table's header and rows or a block's segments.

import { match } from "ts-pattern";

type LineBlock<K extends string> = Readonly<{ kind: K; line: number; text: string }>;

type ProseBlock = LineBlock<"prose">;

/**
 * One rendered block. `text` is the block's content without block-quote
 * markers. A table's delimiter and body rows follow its header, so each
 * belongs to the latest table header before it.
 */
export type Block =
  | LineBlock<"heading">
  | LineBlock<"code">
  | LineBlock<"pipe-row">
  | LineBlock<"table-header">
  | LineBlock<"table-delimiter">
  | LineBlock<"table-row">
  | ProseBlock;

/** A table body row: its line and its cells. */
export type Row = Readonly<{ line: number; cells: readonly string[] }>;

/** A table: the line its header row is on, the header's cells as written, and its body rows. */
export type Table = Readonly<{ line: number; header: readonly string[]; rows: readonly Row[] }>;

type Scan = Readonly<{
  inFence: boolean;
  blocks: readonly Block[];
  /** The prose block still taking lines, and whether it sits in a block quote. */
  open: Readonly<{ block: ProseBlock; quoted: boolean }> | undefined;
  /** The table the previous line belonged to: its header's line, and whether it sits in a block quote. */
  table: Readonly<{ header: number; quoted: boolean }> | undefined;
}>;

const FENCE = /^\s*(?:```|~~~)/;
const QUOTE_MARKERS = /^\s*(?:>\s?)+/;
const LIST_ITEM = /^(?:[-*+]|\d+[.)])\s/;
const HEADING = /^(#{1,6})\s/;
const THEMATIC_BREAK = /^(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const UNESCAPED_PIPE = /(?<!\\)\|/;
const DELIMITER_CELL = /^:?-+:?$/;

/** A table line's cells, trimmed; outer pipes are optional and an escaped pipe does not split. */
const cellsOf = (row: string): readonly string[] =>
  row
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "")
    .split(UNESCAPED_PIPE)
    .map((cell) => cell.trim());

// A GFM inline code span: a run of backticks, then anything, then the next run
// of exactly as many backticks. An unmatched run is plain text.
const CODE_SPAN = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g;

/** `text` with every inline code span blanked to spaces, so each index still points where it did. */
export const blankCodeSpans = (text: string): string => text.replace(CODE_SPAN, (span) => " ".repeat(span.length));

/** The statements a block holds: each cell of a table line or loose pipe row, else its whole text. */
export const segmentsOf = (block: Block): readonly string[] =>
  match(block.kind)
    .with("table-header", "table-row", "pipe-row", () => cellsOf(block.text))
    .otherwise(() => [block.text]);

/** A line's content without its block-quote markers and indentation, and whether it was quoted. */
const contentOf = (raw: string): Readonly<{ quoted: boolean; content: string }> => ({
  quoted: QUOTE_MARKERS.test(raw),
  content: raw.replace(QUOTE_MARKERS, "").trim(),
});

/** A line that starts a block of its own, so it ends a table rather than adding a row to it. */
const startsBlock = (content: string): boolean =>
  HEADING.test(content) || LIST_ITEM.test(content) || THEMATIC_BREAK.test(content);

/**
 * `content` is a table's header row when the next line, in the same block
 * quote, is a delimiter row: it has a pipe, does not open a list item, and
 * holds, cell for cell against the header, one delimiter cell per header cell.
 */
const opensTable = (content: string, quoted: boolean, next: string | undefined): boolean => {
  if (next === undefined) return false;
  const delimiter = contentOf(next);
  if (delimiter.quoted !== quoted || !UNESCAPED_PIPE.test(delimiter.content) || LIST_ITEM.test(delimiter.content)) return false;
  const delimiterCells = cellsOf(delimiter.content);
  return delimiterCells.length === cellsOf(content).length && delimiterCells.every((cell) => DELIMITER_CELL.test(cell));
};

const withBlock = (scan: Scan, block: Block): Scan => ({ ...scan, blocks: [...scan.blocks, block] });

const closeOpen = (scan: Scan): Scan =>
  scan.open === undefined ? scan : { ...scan, blocks: [...scan.blocks, scan.open.block], open: undefined };

/** `block` as a block of its own: the open prose block, if any, closes before it. */
const standalone = (scan: Scan, block: Block): Scan => withBlock(closeOpen(scan), block);

/** A non-blank line outside any table: a heading, a table's header row, a loose pipe row, or prose. */
const scanOutsideTable = (scan: Scan, line: number, quoted: boolean, content: string, next: string | undefined): Scan => {
  if (HEADING.test(content)) return standalone(scan, { kind: "heading", line, text: content });
  if (opensTable(content, quoted, next)) {
    return { ...standalone(scan, { kind: "table-header", line, text: content }), table: { header: line, quoted } };
  }
  if (content.startsWith("|")) return standalone(scan, { kind: "pipe-row", line, text: content });
  const { open } = scan;
  if (open === undefined || LIST_ITEM.test(content) || quoted !== open.quoted) {
    return { ...closeOpen(scan), open: { block: { kind: "prose", line, text: content }, quoted } };
  }
  return { ...scan, open: { ...open, block: { ...open.block, text: `${open.block.text} ${content}` } } };
};

const scanLine = (scan: Scan, raw: string, index: number, lines: readonly string[]): Scan => {
  const line = index + 1;
  if (FENCE.test(raw)) {
    return { ...standalone(scan, { kind: "code", line, text: raw }), inFence: !scan.inFence, table: undefined };
  }
  if (scan.inFence) return withBlock(scan, { kind: "code", line, text: raw });

  const { quoted, content } = contentOf(raw);
  if (content === "") return { ...closeOpen(scan), table: undefined };
  const { table } = scan;
  if (table !== undefined && table.quoted === quoted && !startsBlock(content)) {
    const kind = line === table.header + 1 ? "table-delimiter" : "table-row";
    return withBlock(scan, { kind, line, text: content });
  }
  return scanOutsideTable({ ...scan, table: undefined }, line, quoted, content, lines[index + 1]);
};

/** The blocks of `text`, in source order. */
const blocksOf = (text: string): readonly Block[] =>
  closeOpen(text.split(/\r?\n/).reduce(scanLine, { inFence: false, blocks: [], open: undefined, table: undefined })).blocks;

/** A table with one more body row. */
const withRow = (table: Table, row: Block): Table => ({ ...table, rows: [...table.rows, { line: row.line, cells: cellsOf(row.text) }] });

/** The tables among `blocks`: each header row starts one, and each body row joins the latest. */
const tablesOf = (blocks: readonly Block[]): readonly Table[] =>
  blocks.reduce<readonly Table[]>(
    (tables, block) =>
      match(block)
        .with({ kind: "table-header" }, (header): readonly Table[] => [
          ...tables,
          { line: header.line, header: cellsOf(header.text), rows: [] },
        ])
        .with({ kind: "table-row" }, (row): readonly Table[] => {
          const latest = tables.at(-1);
          return latest === undefined ? tables : [...tables.slice(0, -1), withRow(latest, row)];
        })
        .otherwise(() => tables),
    [],
  );

const levelOf = (heading: string): number => HEADING.exec(heading)?.[1]?.length ?? 0;

/** The lines strictly between which a section's blocks sit: its heading's, and the next heading's of its level or above. */
type SectionSpan = Readonly<{ after: number; before: number }>;

/** The span of the section under the first heading `heading` matches; undefined when no heading matches. */
const sectionSpan = (blocks: readonly Block[], heading: RegExp): SectionSpan | undefined => {
  const opening = blocks.find((block) => block.kind === "heading" && heading.test(block.text));
  if (opening === undefined) return undefined;
  const closing = blocks.find(
    (block) => block.line > opening.line && block.kind === "heading" && levelOf(block.text) <= levelOf(opening.text),
  );
  return { after: opening.line, before: closing?.line ?? Number.POSITIVE_INFINITY };
};

/** A doc read once: its blocks in source order, its tables, and the tables of a section. */
export type ParsedMarkdown = Readonly<{
  blocks: readonly Block[];
  tables: readonly Table[];
  /**
   * The tables under the first heading `heading` matches, through deeper
   * headings, up to the next heading of its level or above; none when no
   * heading matches. Read off `tables`, so no table is grouped twice.
   */
  sectionTables: (heading: RegExp) => readonly Table[];
}>;

/** Pure: `text` read once, the way GitHub renders it. */
export const parseMarkdown = (text: string): ParsedMarkdown => {
  const blocks = blocksOf(text);
  const tables = tablesOf(blocks);
  return {
    blocks,
    tables,
    sectionTables: (heading) => {
      const span = sectionSpan(blocks, heading);
      return span === undefined ? [] : tables.filter(({ line }) => line > span.after && line < span.before);
    },
  };
};

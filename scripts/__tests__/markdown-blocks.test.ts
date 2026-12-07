// Conformance tests for the markdown scanner the identity doc lint reads
// through: which lines GitHub (GFM) renders as one block, which as a table,
// and where a table or section ends. The lint's rules are tested in
// check-identity-docs.test.ts.

import { describe, expect, it } from "bun:test";
import { blankCodeSpans, parseMarkdown, segmentsOf, type Table } from "../markdown-blocks.ts";

const blocksOf = (text: string) => parseMarkdown(text).blocks;

/** Each block as `kind@line`, in order. */
const blockKinds = (text: string): readonly string[] => blocksOf(text).map((block) => `${block.kind}@${block.line}`);

/** Each table as its header line, header cells and body row lines. */
const shapesOf = (tables: readonly Table[]) => tables.map(({ line, header, rows }) => ({ line, header, rows: rows.map((row) => row.line) }));

const tableShapes = (text: string) => shapesOf(parseMarkdown(text).tables);

const HEADER = "| Leg | Status |";
const ROW = "| Agent | No |";

describe("blocks: markdown as it renders", () => {
  it("joins a hard-wrapped paragraph into one block at the line it starts on", () => {
    expect(blocksOf("First line\nsecond line.\n\nNext.")).toEqual([
      { kind: "prose", line: 1, text: "First line second line." },
      { kind: "prose", line: 4, text: "Next." },
    ]);
  });

  it("starts a new block at each list item, and joins a list item's continuation lines", () => {
    expect(blocksOf("- one\n  more\n- two")).toEqual([
      { kind: "prose", line: 1, text: "- one more" },
      { kind: "prose", line: 3, text: "- two" },
    ]);
  });

  it("joins a block quote's lines without their markers, and ends it where the quoting changes", () => {
    expect(blocksOf("> Banner\n> continues.\nAfter.")).toEqual([
      { kind: "prose", line: 1, text: "Banner continues." },
      { kind: "prose", line: 3, text: "After." },
    ]);
  });

  it("keeps a heading on its own and reads every fenced line as code, tables included", () => {
    expect(blockKinds(["# Title", "```md", HEADER, "|---|---|", "```", "Text."].join("\n"))).toEqual([
      "heading@1",
      "code@2",
      "code@3",
      "code@4",
      "code@5",
      "prose@6",
    ]);
  });

  it("reads a table fenced with tildes as code lines only", () => {
    const text = ["~~~md", HEADER, "|---|---|", ROW, "~~~"].join("\n");
    expect(blockKinds(text)).toEqual(["code@1", "code@2", "code@3", "code@4", "code@5"]);
    expect(tableShapes(text)).toEqual([]);
  });

  // A deliberate over-approximation (see the module header): GFM renders a
  // line indented four spaces as indented code, but the scanner trims the
  // indentation and reads the table or sentence it looks like, so the lint
  // checks more text, never less.
  it("reads a four-space-indented table and sentence as if unindented", () => {
    const indented = ["    Indented sentence.", "", `    ${HEADER}`, "    |---|---|", `    ${ROW}`].join("\n");
    expect(blocksOf(indented)).toEqual([
      { kind: "prose", line: 1, text: "Indented sentence." },
      { kind: "table-header", line: 3, text: HEADER },
      { kind: "table-delimiter", line: 4, text: "|---|---|" },
      { kind: "table-row", line: 5, text: ROW },
    ]);
    expect(tableShapes(indented)).toEqual([{ line: 3, header: ["Leg", "Status"], rows: [5] }]);
  });

  it("reads CRLF line endings as LF ones", () => {
    const lines = ["Intro.", "", HEADER, "|---|---|", ROW];
    expect(blocksOf(lines.join("\r\n"))).toEqual(blocksOf(lines.join("\n")));
    expect(tableShapes(lines.join("\r\n"))).toEqual([{ line: 3, header: ["Leg", "Status"], rows: [5] }]);
  });
});

describe("tables: what GFM renders as one", () => {
  for (const delimiter of ["|---|---|", "|-|-|", "|:-|-:|", "| :-: | - |", "-|-", ":--|--:", "--- | ---"]) {
    it(`opens a table at a header over the delimiter row ${delimiter}`, () => {
      expect(tableShapes([HEADER, delimiter, ROW].join("\n"))).toEqual([{ line: 1, header: ["Leg", "Status"], rows: [3] }]);
    });
  }

  it("reads a table written without outer pipes", () => {
    expect(tableShapes(["Leg | Status", "--- | ---", "Agent | No"].join("\n"))).toEqual([
      { line: 1, header: ["Leg", "Status"], rows: [3] },
    ]);
  });

  it("reads a body row without outer pipes under a piped header", () => {
    expect(tableShapes([HEADER, "|---|---|", ROW, "Agent B | Done"].join("\n"))).toEqual([
      { line: 1, header: ["Leg", "Status"], rows: [3, 4] },
    ]);
  });

  it("reads any non-blank line straight after the delimiter row as a body row, as GFM does", () => {
    expect(tableShapes([HEADER, "|---|---|", "Agent: No."].join("\n"))).toEqual([{ line: 1, header: ["Leg", "Status"], rows: [3] }]);
  });

  it("keeps a header-only table: a header and delimiter with no body", () => {
    expect(tableShapes([HEADER, "|---|---|"].join("\n"))).toEqual([{ line: 1, header: ["Leg", "Status"], rows: [] }]);
  });

  it("tags the delimiter row as such, never as a body row", () => {
    expect(blockKinds([HEADER, "|---|---|", ROW].join("\n"))).toEqual(["table-header@1", "table-delimiter@2", "table-row@3"]);
  });

  it("does not open a table where the header and delimiter rows have different cell counts", () => {
    const text = [HEADER, "|---|---|---|", ROW].join("\n");
    expect(tableShapes(text)).toEqual([]);
    expect(blockKinds(text)).toEqual(["pipe-row@1", "pipe-row@2", "pipe-row@3"]);
  });

  it("does not read a delimiter that opens a list item as a delimiter", () => {
    expect(tableShapes(["Leg | Status", "- | -"].join("\n"))).toEqual([]);
  });

  it("does not open a table at pipe rows with no delimiter row: each is a loose pipe row", () => {
    expect(blockKinds([HEADER, ROW].join("\n"))).toEqual(["pipe-row@1", "pipe-row@2"]);
    expect(tableShapes([HEADER, ROW].join("\n"))).toEqual([]);
  });

  it("opens a table at a header straight under a prose line, which stays a paragraph of its own", () => {
    const text = ["Intro.", HEADER, "|---|---|", ROW].join("\n");
    expect(blockKinds(text)).toEqual(["prose@1", "table-header@2", "table-delimiter@3", "table-row@4"]);
    expect(tableShapes(text)).toEqual([{ line: 2, header: ["Leg", "Status"], rows: [4] }]);
  });

  it("opens a table at a header straight under a loose pipe line, which stays a row of its own", () => {
    const text = ["| Note: see below |", HEADER, "|---|---|", ROW].join("\n");
    expect(blockKinds(text)).toEqual(["pipe-row@1", "table-header@2", "table-delimiter@3", "table-row@4"]);
    expect(tableShapes(text)).toEqual([{ line: 2, header: ["Leg", "Status"], rows: [4] }]);
  });

  it("reads a table inside a block quote", () => {
    const text = [HEADER, "|---|---|", ROW].map((line) => `> ${line}`).join("\n");
    expect(tableShapes(text)).toEqual([{ line: 1, header: ["Leg", "Status"], rows: [3] }]);
  });

  it("does not open a table whose delimiter row is quoted differently from its header", () => {
    expect(tableShapes([HEADER, "> |---|---|"].join("\n"))).toEqual([]);
  });

  for (const [name, after] of [
    ["a blank line", "\nAgent B | Done"],
    ["a block quote", "> Agent B | Done"],
    ["a list item", "- Agent B | Done"],
    ["a heading", "## Agent B | Done"],
    ["a thematic break", "***"],
    ["a code fence", "```\nAgent B | Done\n```"],
  ] as const) {
    it(`ends a table at ${name}`, () => {
      expect(tableShapes([HEADER, "|---|---|", ROW, after].join("\n"))).toEqual([{ line: 1, header: ["Leg", "Status"], rows: [3] }]);
    });
  }

  it("ends a quoted table where the quoting ends", () => {
    const text = ["> | Leg | Status |", "> |---|---|", "> | Agent | No |", "| Agent B | Done |"].join("\n");
    expect(tableShapes(text)).toEqual([{ line: 1, header: ["Leg", "Status"], rows: [3] }]);
  });

  it("reads two tables apart, each with its own rows", () => {
    const text = [HEADER, "|---|---|", ROW, "", "| A | B |", "|-|-|", "| 1 | 2 |", "| 3 | 4 |"].join("\n");
    expect(tableShapes(text)).toEqual([
      { line: 1, header: ["Leg", "Status"], rows: [3] },
      { line: 5, header: ["A", "B"], rows: [7, 8] },
    ]);
  });
});

// A line's cells are seen only where the lint sees them: a parsed table's
// header and rows, and a loose pipe row's segments.
const headerCells = (header: string, delimiter: string) => parseMarkdown(`${header}\n${delimiter}`).tables[0]?.header;
const rowCells = (row: string) => parseMarkdown(`${HEADER}\n|---|---|\n${row}`).tables[0]?.rows[0]?.cells;
const looseSegments = (row: string) => {
  const [block] = parseMarkdown(row).blocks;
  return block === undefined ? [] : segmentsOf(block);
};

describe("cells and segments", () => {
  it("splits a row on unescaped pipes, trimmed, with optional outer pipes", () => {
    expect(headerCells("| a | b \\| c |  d  |", "|-|-|-|")).toEqual(["a", "b \\| c", "d"]);
    expect(headerCells("a | b", "-|-")).toEqual(["a", "b"]);
    expect(rowCells("| a | b \\| c |  d  |")).toEqual(["a", "b \\| c", "d"]);
    expect(looseSegments("| a | b \\| c |  d  |")).toEqual(["a", "b \\| c", "d"]);
  });

  // GFM: an escaped pipe is cell text wherever it sits, the end of the row
  // included; outer pipes around nothing leave one empty cell.
  for (const [row, cells] of [
    ["| a | b \\|", ["a", "b \\|"]],
    ["||", [""]],
    ["| |", [""]],
    ["a pipe-less row", ["a pipe-less row"]],
    ["\\|", ["\\|"]],
    ["| a |", ["a"]],
  ] as const) {
    it(`reads the body row ${JSON.stringify(row)} as the cells ${JSON.stringify(cells)}`, () => {
      expect(rowCells(row)).toEqual(cells);
    });
  }

  it("keeps a trailing escaped pipe inside the last cell of a header and of a loose pipe row", () => {
    expect(headerCells("| a | b \\|", "|-|-|")).toEqual(["a", "b \\|"]);
    expect(looseSegments("| a | b \\|")).toEqual(["a", "b \\|"]);
  });

  it("reads a table line or a loose pipe row cell by cell, and any other block whole", () => {
    const [header, delimiter, row, loose, prose] = blocksOf([HEADER, "|---|---|", ROW, "", "| x | y |", "", "Text | here."].join("\n"));
    expect([header, row, loose].map((block) => (block === undefined ? [] : segmentsOf(block)))).toEqual([
      ["Leg", "Status"],
      ["Agent", "No"],
      ["x", "y"],
    ]);
    expect(delimiter?.kind).toBe("table-delimiter");
    expect(prose === undefined ? [] : segmentsOf(prose)).toEqual(["Text | here."]);
  });
});

describe("code spans", () => {
  it("blanks every inline code span to spaces, keeping every index", () => {
    const text = "Call `exchangeV2` or `x`.";
    const blanked = blankCodeSpans(text);
    expect(blanked).toBe(`Call ${" ".repeat("`exchangeV2`".length)} or ${" ".repeat("`x`".length)}.`);
    expect(blanked.length).toBe(text.length);
  });

  it("leaves text with no code span unchanged", () => {
    expect(blankCodeSpans("No code here.")).toBe("No code here.");
  });

  // GFM: a span opens at a run of backticks and closes at the next run of the
  // same length, so a double-backtick span may hold a single backtick.
  it("blanks a double-backtick span whole, a single backtick inside it included", () => {
    const span = "``b ` unwired``";
    expect(blankCodeSpans(`a ${span} d`)).toBe(`a ${" ".repeat(span.length)} d`);
    expect(blankCodeSpans("``unwired``")).toBe(" ".repeat("``unwired``".length));
  });

  it("leaves an unmatched backtick run as text, keeping every index", () => {
    for (const text of ["a ` b", "a `` b ` c", "`x`` y", "tick at the end `"]) {
      expect(() => blankCodeSpans(text)).not.toThrow();
      expect(blankCodeSpans(text).length).toBe(text.length);
    }
    expect(blankCodeSpans("a ` b")).toBe("a ` b");
    expect(blankCodeSpans("`x`` y")).toBe("`x`` y");
  });

  it("closes a span only at a run of its own length", () => {
    expect(blankCodeSpans("`a``b` c")).toBe(`${" ".repeat("`a``b`".length)} c`);
  });
});

describe("sections", () => {
  // Tables at lines 4, 9, 13 and 17: before the section, in it, under a deeper heading in it, and after it.
  const doc = [
    "# Doc",
    "Intro.",
    "",
    "| Before | X |",
    "|-|-|",
    "## Agent chain",
    "Chain intro.",
    "",
    "| Hop | X |",
    "|-|-|",
    "| A1 | x |",
    "### Detail",
    "| Deeper | X |",
    "|-|-|",
    "## Next",
    "",
    "| Other | X |",
    "|-|-|",
  ].join("\n");
  const sectionTableLines = (heading: RegExp): readonly number[] => parseMarkdown(doc).sectionTables(heading).map(({ line }) => line);

  it("holds the tables under a heading, through deeper headings, up to the next heading of its level", () => {
    expect(sectionTableLines(/^## Agent chain/)).toEqual([9, 13]);
  });

  it("runs to the end of the doc when no heading of its level follows", () => {
    expect(sectionTableLines(/^## Next/)).toEqual([17]);
  });

  it("holds every table of the doc under its top heading", () => {
    expect(sectionTableLines(/^# Doc/)).toEqual([4, 9, 13, 17]);
  });

  it("is empty when no heading matches", () => {
    expect(sectionTableLines(/^## Missing/)).toEqual([]);
  });

  it("reads a section's tables off the doc's tables, the same values", () => {
    const parsed = parseMarkdown(doc);
    expect(parsed.sectionTables(/^## Agent chain/).every((table) => parsed.tables.includes(table))).toBe(true);
  });

  it("does not open a section at a heading inside a code fence", () => {
    expect(parseMarkdown(["```md", "## Agent chain", "```", "| Hop | X |", "|-|-|"].join("\n")).sectionTables(/^## Agent chain/)).toEqual([]);
  });
});

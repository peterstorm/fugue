// AS-029: an ADR that a later ADR replaces or amends says so in its own Status,
// with a link to the successor, and the successor links back. The earlier
// ADR's decision text stays as written; only its Status carries the pointer.
// The parsing below is pure over the markdown text; the only I/O is reading
// the ADR files from docs/adr/.

import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const ADR_DIR = resolve(import.meta.dir, "../../docs/adr");

/** A later ADR's relation to an earlier one, as each one's Status words it (case-sensitive). */
type Succession = Readonly<{
  predecessor: string;
  successor: string;
  /** The words directly before the predecessor's link to the successor. */
  says: "Superseded by" | "partially superseded by" | "Amended by";
  /** The words the successor's Status uses for the predecessor. */
  saysBack: "Supersedes" | "Partially supersedes" | "Amends";
}>;

const SUCCESSIONS: readonly Succession[] = [
  { predecessor: "0055", successor: "0093", says: "Superseded by", saysBack: "Supersedes" },
  { predecessor: "0056", successor: "0094", says: "partially superseded by", saysBack: "Partially supersedes" },
  { predecessor: "0058", successor: "0094", says: "partially superseded by", saysBack: "Partially supersedes" },
  { predecessor: "0059", successor: "0101", says: "Amended by", saysBack: "Amends" },
];

type MarkdownLink = Readonly<{ text: string; target: string; preceding: string }>;

/** The body of the `## Status` section: from its heading to the next `## ` heading, or "" with none. */
const statusSectionOf = (markdown: string): string => {
  const heading = /^## Status[ \t]*$/m.exec(markdown);
  if (heading === null) return "";
  const body = markdown.slice(heading.index + heading[0].length);
  const end = body.search(/^## /m);
  return end < 0 ? body : body.slice(0, end);
};

/** The inline links that point at another ADR file in docs/adr/, each with the text before it on its line. */
const adrLinksOf = (markdown: string): readonly MarkdownLink[] =>
  [...markdown.matchAll(/\[([^\]]*)\]\((\d{4}-[^/)\s]+\.md)\)/g)].map((m) => ({
    text: m[1]!,
    target: m[2]!,
    preceding: markdown.slice(markdown.lastIndexOf("\n", m.index) + 1, m.index),
  }));

/** The one file in docs/adr/ whose name starts with the ADR number. */
const adrFileOf = (adr: string): string => {
  const files = readdirSync(ADR_DIR).filter((name) => name.startsWith(`${adr}-`) && name.endsWith(".md"));
  if (files.length !== 1) throw new Error(`expected exactly one docs/adr/${adr}-*.md, found ${files.length}`);
  return files[0]!;
};

const statusOf = (adr: string): string => statusSectionOf(readFileSync(resolve(ADR_DIR, adrFileOf(adr)), "utf8"));

describe("ADR supersession pointers (AS-029)", () => {
  for (const { predecessor, successor, says } of SUCCESSIONS) {
    it(`AS-029: ADR ${predecessor}'s Status says "${says}" ADR ${successor}, linked`, () => {
      const pointer = adrLinksOf(statusOf(predecessor)).find(
        ({ target, preceding }) => target === adrFileOf(successor) && preceding.endsWith(`${says} `),
      );
      expect(pointer, `docs/adr/${adrFileOf(predecessor)} Status has no "${says} [..](${adrFileOf(successor)})"`).toBeDefined();
      expect(pointer?.text).toContain(successor);
    });
  }

  it("AS-029: ADR 0055 is superseded outright, not partially", () => {
    expect(statusOf("0055")).not.toMatch(/partially superseded/i);
  });

  for (const { predecessor, successor, saysBack } of SUCCESSIONS) {
    // statusOf reads the successor through adrFileOf, which throws unless
    // exactly one docs/adr/<successor>-*.md exists: that is the existence check.
    it(`AS-029: successor ADR ${successor} exists and its Status says "${saysBack}" ADR ${predecessor}, linked`, () => {
      const status = statusOf(successor);
      expect(status).toContain(saysBack);
      expect(adrLinksOf(status).map(({ target }) => target)).toContain(adrFileOf(predecessor));
    });
  }

  it("AS-029: every ADR linked from a predecessor's Status is a file that exists", () => {
    const predecessors = [...new Set(SUCCESSIONS.map(({ predecessor }) => predecessor))];
    const dangling = predecessors.flatMap((adr) =>
      adrLinksOf(statusOf(adr))
        .filter(({ target }) => !existsSync(resolve(ADR_DIR, target)))
        .map(({ target }) => `${adr} -> ${target}`),
    );
    expect(dangling).toEqual([]);
  });

  it("AS-029: the Status reader sees only the Status section", () => {
    const doc = "# ADR\n\n## Status\nSuperseded by [ADR 0002](0002-x.md).\n\n## Context\nSee [ADR 0003](0003-y.md).\n";
    expect(adrLinksOf(statusSectionOf(doc))).toEqual([{ text: "ADR 0002", target: "0002-x.md", preceding: "Superseded by " }]);
    expect(statusSectionOf("# ADR\n\nno status here\n")).toBe("");
  });
});

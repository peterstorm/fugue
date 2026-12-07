#!/usr/bin/env bun
// Identity doc-lint (plan AD-10, FR-042, SC-009): doc truth is checked, not
// promised. Each doc in IDENTITY_DOCS has a class (DocClass), and RULES_OWED
// names the rule set each class owes: a claims doc, which describes identity
// in passing, owes rules 2 and 3 (the claim rules); a status doc, the issue
// #42 list, owes rules 1 to 4; the sequence doc owes all five. The rules a doc
// can owe (each class owes the subset RULES_OWED names):
//
//   1. carry a status matrix that keeps Implemented, Configured, Deployed and
//      Live-verified apart, give every such matrix at least one data row (a
//      header alone evidences nothing), and write each Deployed or
//      Live-verified cell as either "No" (detail may follow) or "Yes" with a
//      link to its evidence record, a filled copy of the template named with
//      a real calendar date (the bare template evidences nothing): any other
//      wording ("Done", a checkmark) is refused;
//   2. write PENDING-LIVE-VERIFICATION only beside a link to the runbook
//      evidence template;
//   3. avoid every claim in BANNED (an `app` run acting "as the user", the
//      deleted RFC 8693 user exchange and the realm-side token exchange it
//      ran, a deleted module's file name, a password reset revoking the
//      delegated credential, a rotated refresh credential in custody, a wired
//      path called unwired), unless the sentence that makes the claim carries
//      the entry's exemption;
//   4. state, where it describes the `app` or `delegated` path, whose
//      identity reaches the resource (AS-031);
//   5. and, for the sequence doc, give every hop of the agent, `app` and
//      `delegated` chains a token row naming issuer, subject, authorized
//      party, audience, holder and verifier, and give every hop table at
//      least one hop row (a header alone documents no hop) (AS-032).
//
// The lint reads markdown the way it renders: a hard-wrapped paragraph or list
// item is one block, so a claim split across source lines is still found. A
// block is reported at the line it starts on.
//
// BANNED names the RFC 8693 strings as plain literals so a reader sees what is
// banned; the INV-1 lint rule excludes this file by exact path for that reason.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { match } from "ts-pattern";

/**
 * A doc's class: which rules it owes (RULES_OWED).
 *
 * - `status-doc`: an issue #42 doc that readers rely on for security review.
 *   It owes the claim rules, a status matrix with evidenced statuses, and the
 *   AS-031 path statements.
 * - `sequence-doc`: the identity-chain sequence doc, a status doc that also
 *   owes the AS-032 per-hop token tables. Exactly one doc has this class.
 * - `claims-doc`: a doc that describes identity in passing (a README, the
 *   deployment guide, CONTEXT.md, a superseded spike). It carries no status,
 *   so it owes the claim rules only: no banned claim, and no
 *   PENDING-LIVE-VERIFICATION without the evidence template beside it.
 */
export type DocClass = "status-doc" | "sequence-doc" | "claims-doc";

/**
 * The rule sets a class can owe, each a closed whole: `claims` is rules 2 and
 * 3, `status` adds rules 1 and 4, and `status-and-hops` adds rule 5. Hop
 * tables without a status matrix is not a rule set, so no class can owe it.
 */
export type RuleSet = "claims" | "status" | "status-and-hops";

/** The one statement of which rules each class owes; a class without a row does not compile. */
export const RULES_OWED: Readonly<Record<DocClass, RuleSet>> = {
  "status-doc": "status",
  "sequence-doc": "status-and-hops",
  "claims-doc": "claims",
};

/** Whether a rule set includes the status rules (1 and 4). */
const owesStatusMatrix = (rules: RuleSet): boolean =>
  match(rules)
    .with("claims", () => false)
    .with("status", "status-and-hops", () => true)
    .exhaustive();

/** The one sequence doc. No other path can carry the `sequence-doc` class. */
export const SEQUENCE_DOC = "packages/host/docs/identity-chain-sequence.md";

/** Every class but the sequence doc's, which belongs to SEQUENCE_DOC alone. */
export type ListedClass = Exclude<DocClass, "sequence-doc">;

declare const minted: unique symbol;

/**
 * A doc the lint reads: its repository-relative path and its class.
 *
 * What is guaranteed, and where:
 * - Only this module mints an IdentityDoc (the brand), through
 *   `SEQUENCE_IDENTITY_DOC` and `identityDocSet`. A hand-built object literal
 *   does not compile, so `lintIdentityDoc` never receives one.
 * - Only SEQUENCE_DOC carries the `sequence-doc` class (this type).
 * - `identityDocSet` refuses, at compile time, a repeated path and a literal
 *   SEQUENCE_DOC key among the listed docs. A key widened to `string` still
 *   compiles, so `lintIdentityDoc` refuses a listed doc at SEQUENCE_DOC with
 *   `sequence-doc-misclassed`: the sequence doc is never linted without its
 *   hop tables.
 */
export type IdentityDoc = (
  | Readonly<{ kind: ListedClass; path: string }>
  | Readonly<{ kind: "sequence-doc"; path: typeof SEQUENCE_DOC }>
) &
  Readonly<{ [minted]: true }>;

/** The sequence doc, the one doc of its class. */
export const SEQUENCE_IDENTITY_DOC = { kind: "sequence-doc", path: SEQUENCE_DOC } as IdentityDoc;

/**
 * The doc set: the sequence doc, then every listed doc. The listed docs are a
 * record keyed by path, so a path is listed once (a repeated key does not
 * compile), and a literal SEQUENCE_DOC key cannot be among them.
 */
export const identityDocSet = <const Listed extends Readonly<Record<string, ListedClass>>>(
  listed: Listed & Readonly<{ [SEQUENCE_DOC]?: never }>,
): readonly IdentityDoc[] => [
  SEQUENCE_IDENTITY_DOC,
  ...Object.entries<ListedClass>(listed).map(([path, kind]) => ({ kind, path }) as IdentityDoc),
];

export const IDENTITY_DOCS: readonly IdentityDoc[] = identityDocSet({
  // The rest of the issue #42 list (its sequence doc is SEQUENCE_DOC).
  "packages/host/docs/auth.md": "status-doc",
  "packages/host/docs/data-handling.md": "status-doc",
  "docs/team-security-and-capabilities.md": "status-doc",
  "docs/runbooks/entra-fugue-agents-provisioning.md": "status-doc",
  "docs/spikes/2026-06-10-spike-4-identity-chaining-e2e.md": "status-doc",
  // Docs that describe identity in passing, where the #42 review found drift
  // the status docs' lint could not see.
  "README.md": "claims-doc",
  "packages/host/README.md": "claims-doc",
  "packages/host/docs/deployment.md": "claims-doc",
  "CONTEXT.md": "claims-doc",
  "docs/spikes/2026-06-10-spike-1-fic-signin-attribution.md": "claims-doc",
  "docs/spikes/2026-06-10-spike-2-subclaim-fic-matching.md": "claims-doc",
  "docs/spikes/2026-06-10-spike-3-resource-scoping-coverage.md": "claims-doc",
});

/** The docs that owe a status matrix (rules 1 and 4), as RULES_OWED says. */
export const STATUS_DOCS: readonly IdentityDoc[] = IDENTITY_DOCS.filter(({ kind }) => owesStatusMatrix(RULES_OWED[kind]));

/**
 * A pattern that matches a word only as prose: never inside an identifier or
 * a file name (not after a word character or hyphen, not before one, and not
 * before a file extension). Minted only by `proseBan`, so a prose entry cannot
 * be written without the guard.
 */
type ProsePattern = RegExp & { readonly __brand: "ProsePattern" };

/**
 * A claim no identity doc may make. `reads` says what the pattern searches:
 * `all-text` reads the block as written, inline code spans included (a deleted
 * module or the RFC 8693 parameter is the same claim in a code span); `prose`
 * first blanks every inline code span and matches only through a ProsePattern,
 * so a true code reference (`createUnwiredMintPath`, `unwired-mint-path.ts`) is
 * never the claim.
 *
 * `unlessSentenceMatches` exempts a claim: it is tested against the sentence
 * that holds the claim, never against the rest of its paragraph or table row.
 * The sentence is cut from the rendered block (a hard-wrapped paragraph, list
 * item or block quote joined into one string), so it may span source lines. It
 * ends at a `.`, `!` or `?` followed by whitespace or the end of the block, or
 * at a table cell divider. Both patterns are stateless (no g or y flag), so a
 * pattern answers the same however often it is asked.
 */
type BannedPhrase =
  | Readonly<{ reads: "all-text"; pattern: RegExp; unlessSentenceMatches?: RegExp; reason: string }>
  | Readonly<{ reads: "prose"; word: string; pattern: ProsePattern; unlessSentenceMatches?: RegExp; reason: string }>;

const REGEX_SPECIALS = /[.*+?^${}()|[\]\\]/g;

/** A ban that reads the whole text, inline code spans included. */
const allTextBan = (ban: Readonly<{ pattern: RegExp; unlessSentenceMatches?: RegExp; reason: string }>): BannedPhrase => ({
  reads: "all-text",
  ...ban,
});

/** A prose-only ban on one word, its identifier guard built in. */
const proseBan = (word: string, reason: string): BannedPhrase => ({
  reads: "prose",
  word,
  pattern: new RegExp(`(?<![\\w-])${word.replace(REGEX_SPECIALS, "\\$&")}(?![\\w-]|\\.\\w)`, "i") as ProsePattern,
  reason,
});

const D3_REASON =
  "D3: a password change or reset does not revoke the delegated refresh credential; only disabling the user, revoking sign-in sessions, Conditional Access, or ending the run cuts it off";

export const BANNED: readonly BannedPhrase[] = [
  allTextBan({
    pattern: /\bas the (?:user|human|initiator)\b/i,
    unlessSentenceMatches: /\bdelegated\b|\bon-behalf-of\b/i,
    reason:
      "an `app` run acts as the agent identity and records the human for attribution only; only a `delegated` path reaches a resource for the user (AS-031)",
  }),
  allTextBan({
    pattern: /\bexchangeV2\b/,
    reason: "exchangeV2, the RFC 8693 user token exchange, was deleted end to end (ADR 0094, INV-1)",
  }),
  allTextBan({
    pattern: /\bsubject_token(?:_type)?\b/,
    reason: "no hop presents a subject_token: the RFC 8693 user token exchange was deleted (ADR 0094, INV-1)",
  }),
  allTextBan({
    pattern: /urn:ietf:params:oauth:grant-type:token-exchange/,
    reason: "the system performs no RFC 8693 token exchange (ADR 0094, INV-1)",
  }),
  allTextBan({
    pattern: /\b(?:Keycloak|realm|standard) token exchange\b/i,
    unlessSentenceMatches: /\b(?:no|never|deleted|removed|history|historical|replaced|superseded)\b/i,
    reason:
      "the realm-side token exchange of the user's token was deleted (ADR 0094): every realm assertion is the agent's own, so name the exchange only in a sentence that says it is gone or history",
  }),
  allTextBan({
    pattern: /(?<![\w-])(?:keycloak-broker|entra-wif|subject-token-registry|keycloak-token-endpoint-http)\.ts\b/,
    reason:
      "this module was deleted with the user token exchange and the shared-app broker (ADR 0094); name the module that replaced it, or tell the history without the file name",
  }),
  allTextBan({
    pattern:
      /\bpassword[ -](?:change|reset)(?: or (?:a )?(?:change|reset))? (?:revokes|invalidates|cuts off|ends|kills|stops|is a cut-?off)\b/i,
    reason: D3_REASON,
  }),
  allTextBan({
    pattern: /\b(?:changing|resetting) (?:the |a |their )?(?:user's )?password (?:revokes|invalidates|cuts off|ends|kills|stops)\b/i,
    reason: D3_REASON,
  }),
  allTextBan({
    pattern: /\b(?:revoked|invalidated|cut off|ended) (?:by|on|after) (?:a |the |any |every )?(?:user's )?password[ -](?:change|reset)\b/i,
    reason: D3_REASON,
  }),
  allTextBan({
    pattern: /\brefresh (?:credential|token)s?\b[^.]*?\brotat\w*|\brotat\w*[^.]*?\brefresh (?:credential|token)s?\b/i,
    unlessSentenceMatches: /\b(?:never|not|no)\b[^.]*\brotat/i,
    reason:
      "custody holds the refresh credential written once at establishment; a redeem never writes it back and nothing rotates it (ADR 0095)",
  }),
  proseBan(
    "unwired",
    "SC-009: a path that is live on configuration is wired; say what configures it (a status doc says so in its matrix's Configured column), and write a code name such as `createUnwiredMintPath` in a code span",
  ),
];

type StatusColumn = "Deployed" | "Live-verified";
type AuthorityPath = "app" | "delegated";
type Chain = "agent" | "app" | "delegated";
type TokenField = "Issuer" | "Subject" | "Authorized party" | "Audience" | "Holder" | "Verifier";

export type Problem =
  | Readonly<{ kind: "banned-phrase"; path: string; line: number; phrase: string; reason: string }>
  | Readonly<{ kind: "missing-status-matrix"; path: string }>
  | Readonly<{ kind: "empty-status-matrix"; path: string; line: number }>
  | Readonly<{ kind: "pending-without-evidence"; path: string; line: number }>
  | Readonly<{ kind: "status-claim-without-evidence"; path: string; line: number; column: StatusColumn }>
  | Readonly<{ kind: "invalid-status-cell"; path: string; line: number; column: StatusColumn; text: string }>
  | Readonly<{ kind: "missing-path-statement"; path: string; authorityPath: AuthorityPath }>
  | Readonly<{ kind: "missing-hop-token-table"; path: string; chain: Chain }>
  | Readonly<{ kind: "empty-hop-token-table"; path: string; line: number; chain: Chain }>
  | Readonly<{ kind: "hop-missing-field"; path: string; line: number; field: TokenField }>
  | Readonly<{ kind: "missing-doc"; path: string }>
  | Readonly<{ kind: "sequence-doc-misclassed"; path: string; listedAs: ListedClass }>;

const STATUS_AXES = ["Implemented", "Configured", "Deployed", "Live-verified"] as const;
const EVIDENCED_COLUMNS: readonly StatusColumn[] = ["Deployed", "Live-verified"];
const TOKEN_FIELDS: readonly TokenField[] = ["Issuer", "Subject", "Authorized party", "Audience", "Holder", "Verifier"];

const PENDING = "PENDING-LIVE-VERIFICATION";
// A markdown link to the evidence template itself, optionally with an anchor.
const EVIDENCE_TEMPLATE_LINK = /\]\((?:[^)\s]*\/)?identity-live-verification-evidence\.md(?:#[^)\s]*)?\)/;
// A link to an evidence record: a filled copy of the template, which the
// template names identity-live-verification-evidence-<deployment>-<YYYY-MM-DD>.md
// (the deployment part may be left out). The bare template is the blank form
// and evidences nothing. Group 1 is the record's date.
const EVIDENCE_RECORD_LINK =
  /\]\((?:[^)\s]*\/)?identity-live-verification-evidence-(?:[^)\s/#]+-)?(\d{4}-\d{2}-\d{2})\.md(?:#[^)\s]*)?\)/;
const FILLED_RECORD_HINT =
  "a filled copy of the evidence template named identity-live-verification-evidence-<deployment>-<YYYY-MM-DD>.md; the bare template evidences nothing";
const SAYS_NO = /^not?\b/i;
const SAYS_YES = /^yes\b/i;

const CHAIN_HEADINGS: readonly Readonly<{ chain: Chain; heading: RegExp }>[] = [
  { chain: "agent", heading: /^##\s+Agent chain\b/i },
  { chain: "app", heading: /^##\s+`app` user-origin chain\b/ },
  { chain: "delegated", heading: /^##\s+`delegated` user-origin chain\b/ },
];
const SECTION_END = /^#{1,2}\s/;

// AS-031: a doc that describes a path must state, in one block, whose identity
// reaches the resource on it.
const PATH_STATEMENTS: readonly Readonly<{ authorityPath: AuthorityPath; describedBy: RegExp; statedBy: readonly RegExp[] }>[] = [
  {
    authorityPath: "app",
    describedBy: /`app`/,
    statedBy: [
      /\b(?:downstream principal is|downstream resource authori[sz]es) the agent identity\b/i,
      /\bhuman (?:is )?recorded for attribution only\b/i,
    ],
  },
  {
    authorityPath: "delegated",
    describedBy: /`delegated`/,
    statedBy: [/\bEntra authori[sz]es? the (?:user|initiator|human) through the agent identity\b/i],
  },
];

// ---------------------------------------------------------------------------
// Blocks: markdown as it renders. A paragraph, list item or block quote joins
// its hard-wrapped lines; a heading, table row or code line stands alone.
//
// A table is what GFM renders as one: a header row, then a delimiter row with
// as many cells (each one or more hyphens, with optional alignment colons),
// then every following line, piped or not, up to a blank line, a change of
// block quote, or a line that starts another block. Outer pipes are optional.

/**
 * A `table-row` is one line of a table (its header, delimiter or a body row),
 * tagged with the line its table's header is on. A `pipe-row` starts with a
 * pipe but belongs to no table; it is still read cell by cell.
 */
type Block =
  | Readonly<{ kind: "heading" | "pipe-row" | "code" | "prose"; line: number; text: string }>
  | Readonly<{ kind: "table-row"; line: number; text: string; table: number }>;

type TableLine = Extract<Block, { kind: "table-row" }>;

type Scan = Readonly<{
  inFence: boolean;
  blocks: readonly Block[];
  open: Block | undefined;
  openQuoted: boolean;
  /** The table the previous line belonged to: its header's line, and whether it sits in a block quote. */
  table: Readonly<{ header: number; quoted: boolean }> | undefined;
}>;

const FENCE = /^\s*(?:```|~~~)/;
const QUOTE_MARKERS = /^\s*(?:>\s?)+/;
const LIST_ITEM = /^(?:[-*+]|\d+[.)])\s/;
const HEADING = /^#{1,6}\s/;
const THEMATIC_BREAK = /^(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const UNESCAPED_PIPE = /(?<!\\)\|/;
const DELIMITER_CELL = /^:?-+:?$/;

const cellsOf = (row: string): readonly string[] =>
  row
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "")
    .split(UNESCAPED_PIPE)
    .map((cell) => cell.trim());

/** A line's content without its block-quote markers and indentation, and whether it was quoted. */
const contentOf = (raw: string): Readonly<{ quoted: boolean; content: string }> => ({
  quoted: QUOTE_MARKERS.test(raw),
  content: raw.replace(QUOTE_MARKERS, "").trim(),
});

/** A line that starts a block of its own, so it ends a table rather than adding a row to it. */
const startsBlock = (content: string): boolean =>
  HEADING.test(content) || LIST_ITEM.test(content) || THEMATIC_BREAK.test(content);

/** A GFM delimiter row: a pipe, and every cell a delimiter cell. A line that opens a list item is the list item. */
const isDelimiterRow = (content: string): boolean =>
  UNESCAPED_PIPE.test(content) && !LIST_ITEM.test(content) && cellsOf(content).every((cell) => DELIMITER_CELL.test(cell));

/** `content` is a table's header row when the next line, in the same block quote, is a delimiter row with as many cells. */
const opensTable = (content: string, quoted: boolean, next: string | undefined): boolean => {
  if (next === undefined) return false;
  const delimiter = contentOf(next);
  return (
    delimiter.quoted === quoted &&
    isDelimiterRow(delimiter.content) &&
    cellsOf(delimiter.content).length === cellsOf(content).length
  );
};

const withBlock = (scan: Scan, block: Block): Scan => ({ ...scan, blocks: [...scan.blocks, block] });

const closeOpen = (scan: Scan): Scan =>
  scan.open === undefined ? scan : { ...scan, blocks: [...scan.blocks, scan.open], open: undefined };

/** A non-blank line outside any table: a heading, a table's header row, a loose pipe row, or prose. */
const scanOutsideTable = (scan: Scan, line: number, quoted: boolean, content: string, next: string | undefined): Scan => {
  if (HEADING.test(content)) return withBlock(closeOpen(scan), { kind: "heading", line, text: content });
  if (opensTable(content, quoted, next)) {
    return { ...withBlock(closeOpen(scan), { kind: "table-row", line, text: content, table: line }), table: { header: line, quoted } };
  }
  if (content.startsWith("|")) return withBlock(closeOpen(scan), { kind: "pipe-row", line, text: content });
  if (scan.open === undefined || LIST_ITEM.test(content) || quoted !== scan.openQuoted) {
    return { ...closeOpen(scan), open: { kind: "prose", line, text: content }, openQuoted: quoted };
  }
  return { ...scan, open: { ...scan.open, text: `${scan.open.text} ${content}` } };
};

const scanLine = (scan: Scan, raw: string, index: number, lines: readonly string[]): Scan => {
  const line = index + 1;
  if (FENCE.test(raw)) {
    return { ...withBlock(closeOpen(scan), { kind: "code", line, text: raw }), inFence: !scan.inFence, table: undefined };
  }
  if (scan.inFence) return withBlock(scan, { kind: "code", line, text: raw });

  const { quoted, content } = contentOf(raw);
  if (content === "") return { ...closeOpen(scan), table: undefined };
  if (scan.table !== undefined && scan.table.quoted === quoted && !startsBlock(content)) {
    return withBlock(scan, { kind: "table-row", line, text: content, table: scan.table.header });
  }
  return scanOutsideTable({ ...scan, table: undefined }, line, quoted, content, lines[index + 1]);
};

const blocksOf = (text: string): readonly Block[] =>
  closeOpen(
    text.split(/\r?\n/).reduce(scanLine, { inFence: false, blocks: [], open: undefined, openQuoted: false, table: undefined }),
  ).blocks;

/** Emphasis markers do not change what a sentence claims. */
const plain = (text: string): string => text.replace(/\*\*/g, "");

/** `text` with every inline code span blanked to spaces, so each index still points where it did. */
const blankCodeSpans = (text: string): string => text.replace(/`[^`]*`/g, (span) => " ".repeat(span.length));

/** Every match of a stateless `pattern` in `text`, left to right. */
const matchesOf = (pattern: RegExp, text: string): readonly RegExpExecArray[] => [
  ...text.matchAll(new RegExp(pattern.source, `${pattern.flags}g`)),
];

// A sentence ends at `.`, `!` or `?` followed by whitespace or the end of the
// block, or at an unescaped table cell divider.
const SENTENCE_END = /[.!?](?=\s|$)|(?<!\\)\|/;
const THROUGH_LAST_SENTENCE_END = /^[\s\S]*(?:[.!?](?=\s)|(?<!\\)\|)/;

/** The sentence of `text` that holds `found`. */
const sentenceHolding = (text: string, found: RegExpExecArray): string => {
  const claimEnd = found.index + found[0].length;
  const start = THROUGH_LAST_SENTENCE_END.exec(text.slice(0, found.index))?.[0].length ?? 0;
  const end = SENTENCE_END.exec(text.slice(claimEnd));
  return text.slice(start, end === null ? text.length : claimEnd + end.index + 1);
};

// ---------------------------------------------------------------------------
// Tables

type Row = Readonly<{ line: number; cells: readonly string[] }>;
/** `line` is where the header row starts. */
type Table = Readonly<{ line: number; header: readonly string[]; rows: readonly Row[] }>;

const headerName = (cell: string): string => plain(cell).replace(/`/g, "").trim().toLowerCase();

/** The tables the block scan found: each table's lines, grouped by its header, then read past the delimiter row. */
const tablesOf = (blocks: readonly Block[]): readonly Table[] =>
  blocks
    .flatMap((block): readonly TableLine[] => (block.kind === "table-row" ? [block] : []))
    .reduce<readonly (readonly TableLine[])[]>((tables, row) => {
      const table = tables.at(-1);
      return table?.[0]?.table === row.table ? [...tables.slice(0, -1), [...table, row]] : [...tables, [row]];
    }, [])
    .flatMap(([head, _delimiter, ...rows]): readonly Table[] =>
      head === undefined
        ? []
        : [
            {
              line: head.line,
              header: cellsOf(head.text).map(headerName),
              rows: rows.map((r) => ({ line: r.line, cells: cellsOf(r.text) })),
            },
          ],
    );

const columnOf = (table: Table, name: string): number => table.header.indexOf(name.toLowerCase());

const hasColumns = (table: Table, names: readonly string[]): boolean =>
  names.every((name) => columnOf(table, name) >= 0);

// ---------------------------------------------------------------------------
// Status cells: a Deployed or Live-verified cell parses into exactly one of
// four readings. "No" may carry detail ("No: PENDING-…", "Not provisioned",
// "No evidence recorded"); "Yes" is valid only with the link to its evidence
// record, a filled copy of the template dated with a real calendar day.

/**
 * What a status cell says. Two readings are valid statuses ("no", and
 * "evidenced-yes", minted only for a cell that links a dated evidence record;
 * no rule reads the link itself); two are the problems a rule reports.
 */
type StatusCell = "no" | "evidenced-yes" | "yes-without-evidence" | "neither-yes-nor-no";

/** A YYYY-MM-DD string that names a real calendar day (no 2026-02-30). */
const isCalendarDay = (date: string): boolean => {
  const day = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(date);
};

const parseStatusCell = (cell: string): StatusCell => {
  const text = plain(cell);
  if (SAYS_NO.test(text)) return "no";
  if (!SAYS_YES.test(text)) return "neither-yes-nor-no";
  const evidenced = matchesOf(EVIDENCE_RECORD_LINK, cell).some(([, date]) => isCalendarDay(date ?? ""));
  return evidenced ? "evidenced-yes" : "yes-without-evidence";
};

// ---------------------------------------------------------------------------
// Rules

/** What a banned pattern searches in `text`, which keeps every index of `text`. */
const readBy = (reads: BannedPhrase["reads"], text: string): string =>
  match(reads)
    .with("all-text", () => text)
    .with("prose", () => blankCodeSpans(text))
    .exhaustive();

/** One problem per banned entry per block: its first claim whose sentence the entry does not exempt. */
const bannedPhrases = (path: string, blocks: readonly Block[]): readonly Problem[] =>
  blocks.flatMap((block) => {
    const text = plain(block.text);
    return BANNED.flatMap(({ pattern, reads, unlessSentenceMatches, reason }): readonly Problem[] => {
      const claim = matchesOf(pattern, readBy(reads, text)).find(
        (found) => unlessSentenceMatches?.test(sentenceHolding(text, found)) !== true,
      );
      return claim === undefined ? [] : [{ kind: "banned-phrase", path, line: block.line, phrase: claim[0], reason }];
    });
  });

const pendingWithoutEvidence = (path: string, blocks: readonly Block[]): readonly Problem[] =>
  blocks
    .filter((block) =>
      (block.kind === "table-row" || block.kind === "pipe-row" ? cellsOf(block.text) : [block.text]).some(
        (segment) => segment.includes(PENDING) && !EVIDENCE_TEMPLATE_LINK.test(segment),
      ),
    )
    .map((block) => ({ kind: "pending-without-evidence", path, line: block.line }));

/** The Deployed and Live-verified cells of one matrix row that are neither No nor an evidenced Yes. */
const statusRowProblems = (path: string, matrix: Table, row: Row): readonly Problem[] =>
  EVIDENCED_COLUMNS.flatMap((column): readonly Problem[] => {
    const cell = row.cells[columnOf(matrix, column)] ?? "";
    return match(parseStatusCell(cell))
      .with("no", "evidenced-yes", (): readonly Problem[] => [])
      .with("yes-without-evidence", (): readonly Problem[] => [{ kind: "status-claim-without-evidence", path, line: row.line, column }])
      .with("neither-yes-nor-no", (): readonly Problem[] => [{ kind: "invalid-status-cell", path, line: row.line, column, text: cell }])
      .exhaustive();
  });

/** A doc needs a status matrix; a matrix needs a data row, since a header alone evidences nothing. */
const statusMatrixProblems = (path: string, tables: readonly Table[]): readonly Problem[] => {
  const matrices = tables.filter((table) => hasColumns(table, STATUS_AXES));
  if (matrices.length === 0) return [{ kind: "missing-status-matrix", path }];
  return matrices.flatMap((matrix): readonly Problem[] =>
    matrix.rows.length === 0
      ? [{ kind: "empty-status-matrix", path, line: matrix.line }]
      : matrix.rows.flatMap((row) => statusRowProblems(path, matrix, row)),
  );
};

const missingPathStatements = (path: string, blocks: readonly Block[]): readonly Problem[] => {
  const prose = blocks.filter((block) => block.kind !== "code").map((block) => plain(block.text));
  return PATH_STATEMENTS.filter(
    ({ describedBy, statedBy }) =>
      prose.some((text) => describedBy.test(text)) &&
      !prose.some((text) => statedBy.every((statement) => statement.test(text))),
  ).map(({ authorityPath }) => ({ kind: "missing-path-statement", path, authorityPath }));
};

/** The blocks under a level-2 heading, up to the next heading of level 1 or 2; none when the heading is absent. */
const sectionUnder = (blocks: readonly Block[], heading: RegExp): readonly Block[] => {
  const start = blocks.findIndex((block) => block.kind === "heading" && heading.test(block.text));
  if (start < 0) return [];
  const body = blocks.slice(start + 1);
  const end = body.findIndex((block) => block.kind === "heading" && SECTION_END.test(block.text));
  return end < 0 ? body : body.slice(0, end);
};

/** Each chain needs a hop table; a hop table needs a hop row, since a header alone documents no hop. */
const hopTableProblems = (path: string, blocks: readonly Block[]): readonly Problem[] =>
  CHAIN_HEADINGS.flatMap(({ chain, heading }): readonly Problem[] => {
    const hopTables = tablesOf(sectionUnder(blocks, heading)).filter((table) => hasColumns(table, TOKEN_FIELDS));
    if (hopTables.length === 0) return [{ kind: "missing-hop-token-table", path, chain }];
    return hopTables.flatMap((table): readonly Problem[] =>
      table.rows.length === 0
        ? [{ kind: "empty-hop-token-table", path, line: table.line, chain }]
        : table.rows.flatMap((row) =>
            TOKEN_FIELDS.filter((field) => (row.cells[columnOf(table, field)] ?? "") === "").map(
              (field): Problem => ({ kind: "hop-missing-field", path, line: row.line, field }),
            ),
          ),
    );
  });

/** The claim rules, which every doc owes whatever its class. */
const claimProblems = (path: string, blocks: readonly Block[]): readonly Problem[] => [
  ...bannedPhrases(path, blocks),
  ...pendingWithoutEvidence(path, blocks),
];

/** What a status doc owes beyond the claim rules. */
const statusProblems = (path: string, blocks: readonly Block[]): readonly Problem[] => [
  ...statusMatrixProblems(path, tablesOf(blocks)),
  ...missingPathStatements(path, blocks),
];

/**
 * Pure: every way one identity doc breaks the rules its class owes
 * (RULES_OWED). A listed doc at SEQUENCE_DOC is refused instead: linted under
 * its listed class it would escape the hop tables (see IdentityDoc).
 */
export const lintIdentityDoc = (doc: IdentityDoc, text: string): readonly Problem[] => {
  if (doc.kind !== "sequence-doc" && doc.path === SEQUENCE_DOC) {
    return [{ kind: "sequence-doc-misclassed", path: doc.path, listedAs: doc.kind }];
  }
  const { kind, path } = doc;
  const blocks = blocksOf(text);
  return match(RULES_OWED[kind])
    .returnType<readonly Problem[]>()
    .with("claims", () => claimProblems(path, blocks))
    .with("status", () => [...claimProblems(path, blocks), ...statusProblems(path, blocks)])
    .with("status-and-hops", () => [
      ...claimProblems(path, blocks),
      ...statusProblems(path, blocks),
      ...hopTableProblems(path, blocks),
    ])
    .exhaustive();
};

/** Lints the whole doc set; `readDoc` answers undefined for a doc that does not exist. */
export const lintIdentityDocSet = (readDoc: (path: string) => string | undefined): readonly Problem[] =>
  IDENTITY_DOCS.flatMap((doc): readonly Problem[] => {
    const text = readDoc(doc.path);
    return text === undefined ? [{ kind: "missing-doc", path: doc.path }] : lintIdentityDoc(doc, text);
  });

export const describeProblem = (problem: Problem): string =>
  match(problem)
    .with({ kind: "banned-phrase" }, (p) => `${p.path}:${p.line}: banned phrase "${p.phrase}": ${p.reason}`)
    .with(
      { kind: "missing-status-matrix" },
      (p) => `${p.path}: no status matrix. Add a table with the columns ${STATUS_AXES.join(", ")} (FR-042)`,
    )
    .with(
      { kind: "empty-status-matrix" },
      (p) =>
        `${p.path}:${p.line}: this status matrix has no data row, so it evidences nothing. Add a row per capability with its ${STATUS_AXES.join(", ")} status (FR-042)`,
    )
    .with(
      { kind: "pending-without-evidence" },
      (p) =>
        `${p.path}:${p.line}: ${PENDING} without a link to the evidence template (identity-live-verification-evidence.md) beside it (SC-009)`,
    )
    .with(
      { kind: "status-claim-without-evidence" },
      (p) =>
        `${p.path}:${p.line}: the ${p.column} column claims "Yes" without linking its evidence record, ${FILLED_RECORD_HINT} (FR-042)`,
    )
    .with(
      { kind: "invalid-status-cell" },
      (p) =>
        `${p.path}:${p.line}: the ${p.column} column says "${p.text}". Write "No" (detail may follow) or "Yes" with a link to its evidence record, ${FILLED_RECORD_HINT} (FR-042)`,
    )
    .with(
      { kind: "missing-path-statement", authorityPath: "app" },
      (p) =>
        `${p.path}: describes the \`app\` path but never states that the downstream principal is the agent identity and the human is recorded for attribution only (AS-031)`,
    )
    .with(
      { kind: "missing-path-statement", authorityPath: "delegated" },
      (p) =>
        `${p.path}: describes the \`delegated\` path but never states that Entra authorizes the user through the agent identity (AS-031)`,
    )
    .with(
      { kind: "missing-hop-token-table" },
      (p) => `${p.path}: the ${p.chain} chain has no per-hop token table with the columns ${TOKEN_FIELDS.join(", ")} (AS-032)`,
    )
    .with(
      { kind: "empty-hop-token-table" },
      (p) =>
        `${p.path}:${p.line}: this hop token table of the ${p.chain} chain has no hop row, so it documents no hop. Add a row per hop with its ${TOKEN_FIELDS.join(", ")} (AS-032)`,
    )
    .with({ kind: "hop-missing-field" }, (p) => `${p.path}:${p.line}: this hop leaves ${p.field} empty (AS-032)`)
    .with({ kind: "missing-doc" }, (p) => `${p.path}: identity doc is missing`)
    .with(
      { kind: "sequence-doc-misclassed" },
      (p) =>
        `${p.path}: is the sequence doc but is listed as a ${p.listedAs}; it is linted only as SEQUENCE_DOC, with its hop tables (AS-032)`,
    )
    .exhaustive();

/**
 * What the CLI prints and how it exits. A clean doc set exits 0 with one line
 * on stdout; a doc set with problems exits 1 with its report on stderr, a
 * count line then one line per problem. Neither prints on the other stream.
 */
export type CliOutcome =
  | Readonly<{ exitCode: 0; stdout: string }>
  | Readonly<{ exitCode: 1; stderr: readonly [string, ...string[]] }>;

/** Pure: lints the doc set `readDoc` serves and decides the CLI's output and exit code. */
export const runCli = (readDoc: (path: string) => string | undefined): CliOutcome => {
  const problems = lintIdentityDocSet(readDoc);
  return problems.length === 0
    ? {
        exitCode: 0,
        stdout:
          `✓ checked ${IDENTITY_DOCS.length} identity doc(s): no banned claims, no ${PENDING} without evidence; ` +
          `status matrices present and statuses evidenced in the ${STATUS_DOCS.length} status doc(s).`,
      }
    : {
        exitCode: 1,
        stderr: [`✗ ${problems.length} identity doc problem(s):`, ...problems.map((problem) => `  ${describeProblem(problem)}`)],
      };
};

// ---------------------------------------------------------------------------
// Shell: read the real doc set, print the outcome, exit with its code.

const repoRoot = resolve(import.meta.dir, "..");

export const readRepoDoc = (path: string): string | undefined => {
  const absolute = resolve(repoRoot, path);
  return existsSync(absolute) ? readFileSync(absolute, "utf8") : undefined;
};

// `import.meta.main` is false when a test imports this module.
if (import.meta.main) {
  const outcome = runCli(readRepoDoc);
  match(outcome)
    .with({ exitCode: 0 }, ({ stdout }) => process.stdout.write(`${stdout}\n`))
    .with({ exitCode: 1 }, ({ stderr }) => process.stderr.write(`${stderr.join("\n")}\n`))
    .exhaustive();
  process.exit(outcome.exitCode);
}

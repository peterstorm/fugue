#!/usr/bin/env bun
// Identity doc-lint (plan AD-10, FR-042, SC-009): doc truth is checked, not
// promised. Each identity doc has a class (DocClass), derived from its path by
// docClassOf, and rulesOwedBy names the rules each class owes. The rules:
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
//      path called unwired), unless one of the entry's exempt words bears on
//      the claim: it sits within a few words of the claim, in the claim's
//      sentence, on the side the entry names;
//   4. state, where it describes the `app` or `delegated` path, whose
//      identity reaches the resource (AS-031);
//   5. give every hop of the agent, `app` and `delegated` chains a token row
//      naming issuer, subject, authorized
//      party, audience, holder and verifier, and give every hop table at
//      least one hop row (a header alone documents no hop) (AS-032).
//
// The lint reads markdown the way GitHub renders it (scripts/markdown-blocks.ts),
// parsing each doc once and handing that one parse to every rule: a
// hard-wrapped paragraph or list item is one block, so a claim split across
// source lines is still found. A block is reported at the line it starts on.
//
// BANNED names the RFC 8693 strings as plain literals so a reader sees what is
// banned; the INV-1 lint rule excludes this file by exact path for that reason.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { match } from "ts-pattern";
import { blankCodeSpans, parseMarkdown, segmentsOf, type ParsedMarkdown, type Row, type Table } from "./markdown-blocks.ts";

/**
 * A doc's class:
 *
 * - `claims-doc`: a doc that describes identity in passing (a README, the
 *   deployment guide, CONTEXT.md, a superseded spike);
 * - `status-doc`: an issue #42 doc that readers rely on for security review;
 * - `sequence-doc`: the identity-chain sequence doc, SEQUENCE_DOC.
 *
 * What each class owes is rulesOwedBy's to say. A class is never stored beside
 * a path: docClassOf derives it.
 */
export type DocClass = "claims-doc" | "status-doc" | "sequence-doc";

/** The class a listed doc can have; the sequence class belongs to SEQUENCE_DOC alone. */
type ListedClass = Exclude<DocClass, "sequence-doc">;

/** The one sequence doc. */
export const SEQUENCE_DOC = "packages/host/docs/identity-chain-sequence.md";

/**
 * A listing of the docs beside SEQUENCE_DOC: each path once (a repeated key
 * does not compile), each with a class other than the sequence class, and
 * never SEQUENCE_DOC itself (listing it does not compile).
 */
export type Listing = Readonly<Record<string, ListedClass>> & Readonly<Partial<Record<typeof SEQUENCE_DOC, never>>>;

const LISTED_DOCS = {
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
} as const satisfies Listing;

type ListedPath = keyof typeof LISTED_DOCS;

/** A path the lint knows: SEQUENCE_DOC or a listed doc. */
export type IdentityPath = typeof SEQUENCE_DOC | ListedPath;

const isListedPath = (path: string): path is ListedPath => Object.hasOwn(LISTED_DOCS, path);

/** Pure: a doc's class, derived from its path alone. */
export const docClassOf = (path: IdentityPath): DocClass => (path === SEQUENCE_DOC ? "sequence-doc" : LISTED_DOCS[path]);

/** The identity doc set, in lint order: the sequence doc, then the listed docs. */
export const IDENTITY_DOCS: readonly IdentityPath[] = [SEQUENCE_DOC, ...Object.keys(LISTED_DOCS).filter(isListedPath)];

/** How many words from a claim an exempt word may sit: a small window, never the whole sentence. */
type Window = 1 | 2 | 3 | 4;

/**
 * What exempts a claim: an exempt word that bears on the claim itself. `before`
 * is tested against the `within` words that precede the claim in its sentence,
 * `after` against the `within` words that follow it, each window's words
 * joined by single spaces; an entry names one side or both. A word is a run of
 * word characters and hyphens (`on-behalf-of` is one word, a code span's
 * backticks are not read), and a link's target is not read, only its text.
 *
 * The sentence bounds both windows, so a neighbouring sentence never exempts a
 * claim. It is cut from one statement as the scanner gives it (segmentsOf: a
 * table cell, or a whole hard-wrapped paragraph, list item or block quote
 * joined into one string), so it may span source lines, and a pipe in prose is
 * text. It ends at a `.`, `!` or `?` followed by whitespace or the end of the
 * statement.
 */
type Exemption = Readonly<{ within: Window } & ({ before: RegExp; after?: RegExp } | { before?: RegExp; after: RegExp })>;

/**
 * A claim no identity doc may make. `reads` says what is searched: `all-text`
 * reads the block as written, inline code spans included (a deleted module or
 * the RFC 8693 parameter is the same claim in a code span), with the entry's
 * own pattern; `prose` blanks every inline code span first and searches for
 * one `word` as prose only (prosePattern), so a true code reference
 * (`createUnwiredMintPath`, `unwired-mint-path.ts`) is never the claim. A prose
 * entry stores only its word: the guarded pattern is built from it where it is
 * read, so the two cannot diverge.
 *
 * `unlessNear` exempts a claim (Exemption). Every pattern is stateless (no g or
 * y flag), so a pattern answers the same however often it is asked.
 */
type BannedPhrase =
  | Readonly<{ reads: "all-text"; pattern: RegExp; unlessNear?: Exemption; reason: string }>
  | Readonly<{ reads: "prose"; word: string; unlessNear?: Exemption; reason: string }>;

const REGEX_SPECIALS = /[.*+?^${}()|[\]\\]/g;

/** A ban that reads the whole text, inline code spans included. */
const allTextBan = (ban: Readonly<{ pattern: RegExp; unlessNear?: Exemption; reason: string }>): BannedPhrase => ({
  reads: "all-text",
  ...ban,
});

/** A prose-only ban on one word. */
const proseBan = (word: string, reason: string): BannedPhrase => ({ reads: "prose", word, reason });

/**
 * `word` matched only as prose: never inside an identifier or a file name (not
 * after a word character or hyphen, not before one, and not before a file
 * extension).
 */
const prosePattern = (word: string): RegExp =>
  new RegExp(`(?<![\\w-])${word.replace(REGEX_SPECIALS, "\\$&")}(?![\\w-]|\\.\\w)`, "i");

/** Every match of a stateless `pattern` in `text`, left to right. */
const matchesOf = (pattern: RegExp, text: string): readonly RegExpExecArray[] => [
  ...text.matchAll(new RegExp(pattern.source, `${pattern.flags}g`)),
];

/**
 * Every claim `ban` finds in `text`, each at its index in `text`: an all-text
 * ban searches `text` as written with its own pattern; a prose ban searches
 * `text` with its code spans blanked (every index kept) for its word as prose.
 */
export const claimsIn = (ban: BannedPhrase, text: string): readonly RegExpExecArray[] =>
  match(ban)
    .with({ reads: "all-text" }, ({ pattern }) => matchesOf(pattern, text))
    .with({ reads: "prose" }, ({ word }) => matchesOf(prosePattern(word), blankCodeSpans(text)))
    .exhaustive();

/** Words that say the deleted exchange is gone or history. */
const GONE = /\b(?:no|never|deleted|removed|replaced|superseded|history|historical)\b/i;
/**
 * The same, read after the exchange: a bare "replaced" there makes the
 * exchange the thing that replaced something, so a participle counts only
 * passive ("was deleted", "since deleted", "is now superseded").
 */
const GONE_AFTER =
  /\b(?:no|never|history|historical)\b|\b(?:is|was|were|been|since) (?:[\w-]+ )?(?:deleted|removed|replaced|superseded)\b/i;
const ON_THE_DELEGATED_PATH = /\b(?:delegated|on-behalf-of)\b/i;

const D3_REASON =
  "D3: a password change or reset does not revoke the delegated refresh credential; only disabling the user, revoking sign-in sessions, Conditional Access, or ending the run cuts it off";

export const BANNED: readonly BannedPhrase[] = [
  allTextBan({
    pattern: /\bas the (?:user|human|initiator)\b/i,
    unlessNear: { within: 4, before: ON_THE_DELEGATED_PATH, after: ON_THE_DELEGATED_PATH },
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
    // Four words: the real docs' farthest exempt word is the third after the
    // exchange ("Standard Token Exchange V2 (since deleted"), the nearest before it adjacent.
    unlessNear: { within: 4, before: GONE, after: GONE_AFTER },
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
    // The claim is the rotation word itself, in a sentence that names the
    // refresh credential, so the negation that exempts it sits right before it.
    pattern:
      /(?<=\brefresh (?:credential|token)s?\b[^.]*?)\brotat\w*|\brotat\w*(?=[^.]*?\brefresh (?:credential|token)s?\b)/i,
    unlessNear: { within: 2, before: /\b(?:never|not|no)\b/i },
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

/** A way a doc of the set breaks a rule. Every problem names a doc of the set, a missing one included. */
export type Problem =
  | Readonly<{ kind: "banned-phrase"; path: IdentityPath; line: number; phrase: string; reason: string }>
  | Readonly<{ kind: "missing-status-matrix"; path: IdentityPath }>
  | Readonly<{ kind: "empty-status-matrix"; path: IdentityPath; line: number }>
  | Readonly<{ kind: "pending-without-evidence"; path: IdentityPath; line: number }>
  | Readonly<{ kind: "status-claim-without-evidence"; path: IdentityPath; line: number; column: StatusColumn }>
  | Readonly<{ kind: "invalid-status-cell"; path: IdentityPath; line: number; column: StatusColumn; text: string }>
  | Readonly<{ kind: "missing-path-statement"; path: IdentityPath; authorityPath: AuthorityPath }>
  | Readonly<{ kind: "missing-hop-token-table"; path: IdentityPath; chain: Chain }>
  | Readonly<{ kind: "empty-hop-token-table"; path: IdentityPath; line: number; chain: Chain }>
  | Readonly<{ kind: "hop-missing-field"; path: IdentityPath; line: number; field: TokenField }>
  | Readonly<{ kind: "missing-doc"; path: IdentityPath }>;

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

/** Emphasis markers do not change what a sentence claims. */
const plain = (text: string): string => text.replace(/\*\*/g, "");

// A sentence ends at `.`, `!` or `?` followed by whitespace or the end of its
// statement (a table cell is a statement of its own; segmentsOf cuts it).
const SENTENCE_END = /[.!?](?=\s|$)/;
const THROUGH_LAST_SENTENCE_END = /^[\s\S]*[.!?](?=\s)/;

/** The span of `text` that the sentence holding `found` covers, its terminator left out. */
const sentenceAround = (text: string, found: RegExpExecArray): Readonly<{ start: number; end: number }> => {
  const claimEnd = found.index + found[0].length;
  const start = THROUGH_LAST_SENTENCE_END.exec(text.slice(0, found.index))?.[0].length ?? 0;
  const end = SENTENCE_END.exec(text.slice(claimEnd));
  return { start, end: end === null ? text.length : claimEnd + end.index };
};

// A word, as an exemption window counts words; a link's target is not read.
const WORD = /\w[\w-]*/g;
const LINK_TARGET = /\]\([^)\s]*\)/g;

const wordsOf = (text: string): readonly string[] => text.replace(LINK_TARGET, "]").match(WORD) ?? [];

/** Whether an exempt word bears on the claim `found`: within its window, before or after the claim, in the claim's sentence. */
const isExempt = (exemption: Exemption | undefined, text: string, found: RegExpExecArray): boolean => {
  if (exemption === undefined) return false;
  const { start, end } = sentenceAround(text, found);
  const before = wordsOf(text.slice(start, found.index)).slice(-exemption.within).join(" ");
  const after = wordsOf(text.slice(found.index + found[0].length, end)).slice(0, exemption.within).join(" ");
  return exemption.before?.test(before) === true || exemption.after?.test(after) === true;
};

// ---------------------------------------------------------------------------
// Tables

/** A header cell as a column name: emphasis and code markers do not change it, nor does case. */
const headerName = (cell: string): string => plain(cell).replace(/`/g, "").trim().toLowerCase();

const columnOf = (table: Table, name: string): number => table.header.map(headerName).indexOf(name.toLowerCase());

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

/** The first claim of `ban` in any of `statements` that no exempt word bears on. */
const firstUnexemptClaim = (ban: BannedPhrase, statements: readonly string[]): RegExpExecArray | undefined =>
  statements
    .flatMap((statement) => claimsIn(ban, statement).filter((found) => !isExempt(ban.unlessNear, statement, found)))
    .at(0);

/** One problem per banned entry per block: its first claim, in any of the block's statements, that no exempt word bears on. */
const bannedPhrases = (path: IdentityPath, { blocks }: ParsedMarkdown): readonly Problem[] =>
  blocks.flatMap((block) => {
    const statements = segmentsOf(block).map(plain);
    return BANNED.flatMap((ban): readonly Problem[] => {
      const claim = firstUnexemptClaim(ban, statements);
      return claim === undefined ? [] : [{ kind: "banned-phrase", path, line: block.line, phrase: claim[0], reason: ban.reason }];
    });
  });

const pendingWithoutEvidence = (path: IdentityPath, { blocks }: ParsedMarkdown): readonly Problem[] =>
  blocks
    .filter((block) =>
      segmentsOf(block).some((segment) => segment.includes(PENDING) && !EVIDENCE_TEMPLATE_LINK.test(segment)),
    )
    .map((block) => ({ kind: "pending-without-evidence", path, line: block.line }));

/** The Deployed and Live-verified cells of one matrix row that are neither No nor an evidenced Yes. */
const statusRowProblems = (path: IdentityPath, matrix: Table, row: Row): readonly Problem[] =>
  EVIDENCED_COLUMNS.flatMap((column): readonly Problem[] => {
    const cell = row.cells[columnOf(matrix, column)] ?? "";
    return match(parseStatusCell(cell))
      .with("no", "evidenced-yes", (): readonly Problem[] => [])
      .with("yes-without-evidence", (): readonly Problem[] => [{ kind: "status-claim-without-evidence", path, line: row.line, column }])
      .with("neither-yes-nor-no", (): readonly Problem[] => [{ kind: "invalid-status-cell", path, line: row.line, column, text: cell }])
      .exhaustive();
  });

/** A doc needs a status matrix; a matrix needs a data row, since a header alone evidences nothing. */
const statusMatrixProblems = (path: IdentityPath, { tables }: ParsedMarkdown): readonly Problem[] => {
  const matrices = tables.filter((table) => hasColumns(table, STATUS_AXES));
  if (matrices.length === 0) return [{ kind: "missing-status-matrix", path }];
  return matrices.flatMap((matrix): readonly Problem[] =>
    matrix.rows.length === 0
      ? [{ kind: "empty-status-matrix", path, line: matrix.line }]
      : matrix.rows.flatMap((row) => statusRowProblems(path, matrix, row)),
  );
};

const missingPathStatements = (path: IdentityPath, { blocks }: ParsedMarkdown): readonly Problem[] => {
  const prose = blocks.filter((block) => block.kind !== "code").map((block) => plain(block.text));
  return PATH_STATEMENTS.filter(
    ({ describedBy, statedBy }) =>
      prose.some((text) => describedBy.test(text)) &&
      !prose.some((text) => statedBy.every((statement) => statement.test(text))),
  ).map(({ authorityPath }) => ({ kind: "missing-path-statement", path, authorityPath }));
};

/** Each chain needs a hop table; a hop table needs a hop row, since a header alone documents no hop. */
const hopTableProblems = (path: IdentityPath, { sectionTables }: ParsedMarkdown): readonly Problem[] =>
  CHAIN_HEADINGS.flatMap(({ chain, heading }): readonly Problem[] => {
    const hopTables = sectionTables(heading).filter((table) => hasColumns(table, TOKEN_FIELDS));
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

// ---------------------------------------------------------------------------
// What each class owes

/** The rules a doc can owe, by name: the obligations a class owes are these names. */
type RuleName = "banned-claims" | "pending-evidence" | "status-matrix" | "path-statements" | "hop-tables";

/** A rule: every way one parsed doc breaks it. */
type Rule = (path: IdentityPath, doc: ParsedMarkdown) => readonly Problem[];

/** Each named rule's check, one per name (a name without a check does not compile). */
const RULES: Readonly<Record<RuleName, Rule>> = {
  "banned-claims": bannedPhrases,
  "pending-evidence": pendingWithoutEvidence,
  "status-matrix": statusMatrixProblems,
  "path-statements": missingPathStatements,
  "hop-tables": hopTableProblems,
};

/** The claim rules (2 and 3), which every doc owes whatever its class. */
const CLAIM_RULES: readonly RuleName[] = ["banned-claims", "pending-evidence"];

/**
 * The one statement of what each class owes, in lint order: a claims doc owes
 * the claim rules; a status doc, its status matrix (1) and path statements (4)
 * as well; the sequence doc, what a status doc owes and its hop tables (5).
 */
const rulesOwedBy = (docClass: DocClass): readonly RuleName[] =>
  match(docClass)
    .returnType<readonly RuleName[]>()
    .with("claims-doc", () => CLAIM_RULES)
    .with("status-doc", () => [...CLAIM_RULES, "status-matrix", "path-statements"])
    .with("sequence-doc", () => [...rulesOwedBy("status-doc"), "hop-tables"])
    .exhaustive();

/** The docs whose class owes a status matrix (the status docs and the sequence doc), read off rulesOwedBy. */
export const STATUS_MATRIX_DOCS: readonly IdentityPath[] = IDENTITY_DOCS.filter((path) =>
  rulesOwedBy(docClassOf(path)).includes("status-matrix"),
);

/** Pure: every way one identity doc breaks the rules its class, derived from its path, owes. The doc is parsed once. */
export const lintIdentityDoc = (path: IdentityPath, text: string): readonly Problem[] => {
  const doc = parseMarkdown(text);
  return rulesOwedBy(docClassOf(path)).flatMap((name) => RULES[name](path, doc));
};

/** Lints the whole doc set; `readDoc` answers undefined for a doc that does not exist. */
export const lintIdentityDocSet = (readDoc: (path: IdentityPath) => string | undefined): readonly Problem[] =>
  IDENTITY_DOCS.flatMap((path): readonly Problem[] => {
    const text = readDoc(path);
    return text === undefined ? [{ kind: "missing-doc", path }] : lintIdentityDoc(path, text);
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
export const runCli = (readDoc: (path: IdentityPath) => string | undefined): CliOutcome => {
  const problems = lintIdentityDocSet(readDoc);
  return problems.length === 0
    ? {
        exitCode: 0,
        stdout:
          `✓ checked ${IDENTITY_DOCS.length} identity doc(s): no banned claims, no ${PENDING} without evidence; ` +
          `status matrices present and statuses evidenced in the ${STATUS_MATRIX_DOCS.length} status doc(s).`,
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

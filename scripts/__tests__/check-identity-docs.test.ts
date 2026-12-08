// Tests for the identity doc-lint (plan AD-10, FR-042, SC-009). The lint is a
// pure function of (path, text), the doc's class derived from its path, so
// every rule is driven here with plain markdown strings. How markdown is read
// into blocks and tables is markdown-blocks.test.ts's; this file tests the
// rules. The real doc set is linted by its one gate,
// `bun run check:identity-docs`; the last block checks only what that gate
// does not.

import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import {
  BANNED,
  IDENTITY_DOCS,
  SEQUENCE_DOC,
  STATUS_MATRIX_DOCS,
  claimsIn,
  describeProblem,
  docClassOf,
  lintIdentityDoc,
  lintIdentityDocSet,
  readRepoDoc,
  runCli,
  type IdentityPath,
  type Listing,
  type Problem,
} from "../check-identity-docs.ts";

// Listed docs of each class: the lint derives the class from the path.
const AUTH_DOC = "packages/host/docs/auth.md";
const README_DOC = "README.md";
const EVIDENCE_LINK = "[evidence template](../runbooks/identity-live-verification-evidence.md)";

const MATRIX = [
  "| Capability | Implemented | Configured | Deployed | Live-verified |",
  "|---|---|---|---|---|",
  `| Agent chain | Yes, with tests | No | No | No: PENDING-LIVE-VERIFICATION, see ${EVIDENCE_LINK} |`,
].join("\n");

const APP_STATEMENT =
  "For `app` capabilities the downstream principal is the agent identity, and the human is recorded for attribution only.";
const DELEGATED_STATEMENT =
  "For `delegated` capabilities Entra authorizes the user through the agent identity.";

// A doc that passes every generic rule. Each extra block becomes its own paragraph.
const compliantDoc = (...extra: readonly string[]): string =>
  ["# Identity", APP_STATEMENT, DELEGATED_STATEMENT, MATRIX, ...extra].join("\n\n");

// A status matrix with the four axes and the given data rows.
const statusMatrix = (...rows: readonly string[]): string =>
  ["| Leg | Implemented | Configured | Deployed | Live-verified |", "|---|---|---|---|---|", ...rows].join("\n");

// A doc whose only status matrix holds `rows`, beside both path statements.
const statusDoc = (...rows: readonly string[]): string =>
  [APP_STATEMENT, DELEGATED_STATEMENT, statusMatrix(...rows)].join("\n\n");

// The Agent row: Implemented and Configured Yes, then the two gated cells.
const statusRow = (deployed: string, liveVerified: string): string =>
  `| Agent | Yes | Yes | ${deployed} | ${liveVerified} |`;

type GatedColumn = "Deployed" | "Live-verified";

// The Agent row with `cell` in `column` and "No" in the other gated column.
const rowClaiming = (column: GatedColumn, cell: string): string =>
  column === "Deployed" ? statusRow(cell, "No") : statusRow("No", cell);

const lineOf = (text: string, needle: string): number => {
  const at = text.indexOf(needle);
  if (at < 0) throw new Error(`fixture does not contain ${needle}`);
  return text.slice(0, at).split("\n").length;
};

const kinds = (problems: readonly Problem[]): readonly string[] => problems.map((p) => p.kind);

describe("lintIdentityDoc — a compliant doc", () => {
  it("reports nothing for a doc with a status matrix, evidenced statuses and both path statements", () => {
    expect(lintIdentityDoc(AUTH_DOC, compliantDoc())).toEqual([]);
  });

  it("is a pure function of its input: the same doc lints the same twice", () => {
    const doc = compliantDoc("A password reset revokes the delegated credential.");
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual(lintIdentityDoc(AUTH_DOC, doc));
  });
});

describe("FR-042: status matrix", () => {
  it("requires a table with Implemented, Configured, Deployed and Live-verified columns", () => {
    const doc = [APP_STATEMENT, DELEGATED_STATEMENT].join("\n\n");
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([{ kind: "missing-status-matrix", path: AUTH_DOC }]);
  });

  for (const dropped of ["Implemented", "Configured", "Deployed", "Live-verified"] as const) {
    it(`does not accept a table without the ${dropped} column as a status matrix`, () => {
      const header = ["Capability", "Implemented", "Configured", "Deployed", "Live-verified"].filter(
        (c) => c !== dropped,
      );
      const table = [
        `| ${header.join(" | ")} |`,
        `|${header.map(() => "---").join("|")}|`,
        `| Agent | ${header.slice(1).map(() => "No").join(" | ")} |`,
      ].join("\n");
      const doc = [APP_STATEMENT, DELEGATED_STATEMENT, table].join("\n\n");
      expect(kinds(lintIdentityDoc(AUTH_DOC, doc))).toEqual(["missing-status-matrix"]);
    });
  }

  it("accepts header cells in bold, in any column order, with extra columns", () => {
    const table = [
      "| **Live-verified** | Leg | **Deployed** | Configured | Notes | Implemented |",
      "|---|---|---|---|---|---|",
      "| No evidence recorded | Agent | No evidence recorded | No | - | Yes |",
    ].join("\n");
    expect(lintIdentityDoc(AUTH_DOC, [APP_STATEMENT, DELEGATED_STATEMENT, table].join("\n\n"))).toEqual([]);
  });

  it("does not accept matrix-shaped pipe rows without a separator row as a table", () => {
    const header = "| Capability | Implemented | Configured | Deployed | Live-verified |";
    for (const rows of [[header], [header, "| Agent | Yes | No | No | No |"]]) {
      const doc = [APP_STATEMENT, DELEGATED_STATEMENT, rows.join("\n")].join("\n\n");
      expect(kinds(lintIdentityDoc(AUTH_DOC, doc))).toEqual(["missing-status-matrix"]);
    }
  });

  // A matrix with the four headers but no data row satisfies the shape and
  // evidences nothing, so it is refused at the line its header starts on.
  it("refuses a status matrix with the four headers but no data row", () => {
    const header = "| Capability | Implemented | Configured | Deployed | Live-verified |";
    const doc = [APP_STATEMENT, DELEGATED_STATEMENT, `${header}\n|---|---|---|---|---|`].join("\n\n");
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([
      { kind: "empty-status-matrix", path: AUTH_DOC, line: lineOf(doc, header) },
    ]);
  });

  it("refuses each header-only status matrix even beside a matrix that has rows", () => {
    const header = "| Leg | **Live-verified** | Deployed | Configured | Implemented |";
    const doc = compliantDoc("Prose between the tables.", `${header}\n|---|---|---|---|---|`);
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([
      { kind: "empty-status-matrix", path: AUTH_DOC, line: lineOf(doc, header) },
    ]);
  });

  it("does not count a paragraph after a header-only matrix as its data row", () => {
    const header = "| Capability | Implemented | Configured | Deployed | Live-verified |";
    const doc = [APP_STATEMENT, DELEGATED_STATEMENT, `${header}\n|---|---|---|---|---|`, "Agent: Yes, No, No, No."].join("\n\n");
    expect(kinds(lintIdentityDoc(AUTH_DOC, doc))).toEqual(["empty-status-matrix"]);
  });

  // GFM reads a non-blank line straight after a table as one more row, its
  // missing cells empty: the line is no evidence, so its empty cells are refused.
  it("reads a line straight after a matrix's delimiter row as a row, as GFM renders it, and refuses its empty cells", () => {
    const header = "| Capability | Implemented | Configured | Deployed | Live-verified |";
    const doc = [APP_STATEMENT, DELEGATED_STATEMENT, `${header}\n|---|---|---|---|---|\nAgent: Yes, No, No, No.`].join("\n\n");
    const line = lineOf(doc, "Agent: Yes");
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([
      { kind: "invalid-status-cell", path: AUTH_DOC, line, column: "Deployed", text: "" },
      { kind: "invalid-status-cell", path: AUTH_DOC, line, column: "Live-verified", text: "" },
    ]);
  });

  it("ignores a status-matrix-shaped table inside a fenced code block", () => {
    const fenced = ["```markdown", MATRIX.replace(/PENDING-LIVE-VERIFICATION, see .*\|$/, "No |"), "```"].join("\n");
    const doc = [APP_STATEMENT, DELEGATED_STATEMENT, fenced].join("\n\n");
    expect(kinds(lintIdentityDoc(AUTH_DOC, doc))).toEqual(["missing-status-matrix"]);
  });
});

describe("FR-042: evidence gating", () => {
  it("refuses PENDING-LIVE-VERIFICATION without a link to the evidence template", () => {
    const doc = compliantDoc("Status: PENDING-LIVE-VERIFICATION until the operator runs the spike.");
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([
      { kind: "pending-without-evidence", path: AUTH_DOC, line: lineOf(doc, "Status: PENDING") },
    ]);
  });

  it("accepts PENDING-LIVE-VERIFICATION next to a link to the evidence template, with an anchor", () => {
    const doc = compliantDoc(
      "Status: PENDING-LIVE-VERIFICATION, see [§4](../runbooks/identity-live-verification-evidence.md#4-delegated).",
    );
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([]);
  });

  it("does not accept a link to some other doc as evidence", () => {
    const doc = compliantDoc("Status: PENDING-LIVE-VERIFICATION, see [the runbook](../runbooks/entra-fugue-agents-provisioning.md).");
    expect(kinds(lintIdentityDoc(AUTH_DOC, doc))).toEqual(["pending-without-evidence"]);
  });

  it("does not accept a bare (unlinked) mention of the evidence template file", () => {
    const doc = compliantDoc("Status: PENDING-LIVE-VERIFICATION, see identity-live-verification-evidence.md.");
    expect(kinds(lintIdentityDoc(AUTH_DOC, doc))).toEqual(["pending-without-evidence"]);
  });

  it("gates each table cell on its own: the link must sit in the cell that is pending", () => {
    const doc = statusDoc(`| Agent | Yes ${EVIDENCE_LINK} | No | No | No: PENDING-LIVE-VERIFICATION |`);
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([
      { kind: "pending-without-evidence", path: AUTH_DOC, line: lineOf(doc, "| Agent |") },
    ]);
  });

  it("gates PENDING-LIVE-VERIFICATION wrapped onto a later line of the same paragraph", () => {
    const doc = compliantDoc("The delegated path stays\nPENDING-LIVE-VERIFICATION until the spike runs.");
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([
      { kind: "pending-without-evidence", path: AUTH_DOC, line: lineOf(doc, "The delegated path stays") },
    ]);
  });

  for (const column of ["Deployed", "Live-verified"] as const) {
    it(`refuses a "Yes" in the ${column} column without an evidence link`, () => {
      const doc = statusDoc(rowClaiming(column, column === "Deployed" ? "**Yes**" : "Yes, 2026-11-30"));
      expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([
        { kind: "status-claim-without-evidence", path: AUTH_DOC, line: lineOf(doc, "| Agent |"), column },
      ]);
    });
  }

  it("accepts a Deployed or Live-verified Yes that links its evidence record", () => {
    const evidence = "[evidence](../runbooks/identity-live-verification-evidence-2026-11-30.md)";
    expect(lintIdentityDoc(AUTH_DOC, statusDoc(statusRow(`Yes, ${evidence}`, `Yes, ${evidence}`)))).toEqual([]);
  });

  // A Deployed or Live-verified cell parses into No or Yes(evidence link); any
  // other wording would slip a claim past the gate, so it is reported.
  for (const column of ["Deployed", "Live-verified"] as const) {
    for (const cell of ["Done", "✓", "✅", "Live", "Verified 2026-11-30", "Partially", "N/A", "Nope", "**Done**", ""]) {
      it(`refuses the ${column} cell "${cell}", which is neither No nor Yes`, () => {
        const doc = statusDoc(rowClaiming(column, cell));
        expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([
          { kind: "invalid-status-cell", path: AUTH_DOC, line: lineOf(doc, "| Agent |"), column, text: cell },
        ]);
      });
    }
  }

  // The template is the blank form: a Yes must cite a filled copy, which the
  // template names identity-live-verification-evidence-<deployment>-<YYYY-MM-DD>.md.
  for (const target of [
    "../runbooks/identity-live-verification-evidence.md",
    "identity-live-verification-evidence.md#9-app-user-origin",
    "../runbooks/identity-live-verification-evidence-prod.md",
    "../runbooks/identity-live-verification-evidence-2026-11-30-draft.md",
    "../runbooks/identity-live-verification-evidence-prod-2026-13-01.md",
    "../runbooks/identity-live-verification-evidence-prod-2026-11-32.md",
    "../runbooks/identity-live-verification-evidence-prod-2026-02-30.md",
    "../runbooks/identity-live-verification-evidence-prod-2026-11-30.md.bak",
    "../runbooks/identity-live-verification-evidence-prod-26-11-30.md",
  ]) {
    for (const column of ["Deployed", "Live-verified"] as const) {
      it(`refuses a ${column} "Yes" whose only link is not a filled, dated evidence record: ${target}`, () => {
        const doc = statusDoc(rowClaiming(column, `Yes, see [evidence](${target})`));
        expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([
          { kind: "status-claim-without-evidence", path: AUTH_DOC, line: lineOf(doc, "| Agent |"), column },
        ]);
      });
    }
  }

  for (const target of [
    "../runbooks/identity-live-verification-evidence-prod-2026-11-30.md",
    "identity-live-verification-evidence-eu-west-prod-2026-02-28.md#13-sign-off",
    "identity-live-verification-evidence-2026-12-31.md",
  ]) {
    it(`accepts a Yes that links the filled, dated evidence record ${target}`, () => {
      const record = `Yes, [record](${target})`;
      expect(lintIdentityDoc(AUTH_DOC, statusDoc(statusRow(record, record)))).toEqual([]);
    });
  }

  it("refuses a status row too short to have a Live-verified cell", () => {
    const doc = statusDoc("| Agent | Yes | Yes | No |");
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([
      { kind: "invalid-status-cell", path: AUTH_DOC, line: lineOf(doc, "| Agent |"), column: "Live-verified", text: "" },
    ]);
  });

  it("refuses a Done cell even when it links an evidence record: only Yes claims a status", () => {
    const evidence = "[evidence](../runbooks/identity-live-verification-evidence-2026-11-30.md)";
    const doc = statusDoc(statusRow("No", `Done, ${evidence}`));
    expect(kinds(lintIdentityDoc(AUTH_DOC, doc))).toEqual(["invalid-status-cell"]);
  });

  // The wordings the real doc set uses for "not deployed / not verified".
  for (const cell of [
    "No",
    "no",
    `No: PENDING-LIVE-VERIFICATION, see ${EVIDENCE_LINK}`,
    `No. PENDING-LIVE-VERIFICATION, recorded in the ${EVIDENCE_LINK}`,
    "Not provisioned",
    "Not evidenced",
    "No evidence recorded",
    "**No**",
  ]) {
    it(`accepts the No cell "${cell}" in both gated columns`, () => {
      expect(lintIdentityDoc(AUTH_DOC, statusDoc(statusRow(cell, cell)))).toEqual([]);
    });
  }

  it("does not gate Implemented or Configured, which this repository can show without live evidence", () => {
    expect(lintIdentityDoc(AUTH_DOC, statusDoc(statusRow("No", "No evidence recorded")))).toEqual([]);
  });
});

// Which lines GFM renders as a table is markdown-blocks.test.ts's to pin; here,
// the rule reads every status matrix the scanner finds, wherever it sits.
const MATRIX_HEADER = "| Leg | Implemented | Configured | Deployed | Live-verified |";

describe("FR-042: every status matrix GFM renders is checked", () => {
  it("gates a second status matrix, not only the first", () => {
    const doc = compliantDoc([MATRIX_HEADER, ":-|-|-|-|-:", statusRow("Done", "✅")].join("\n"));
    const line = lineOf(doc, "| Agent |");
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([
      { kind: "invalid-status-cell", path: AUTH_DOC, line, column: "Deployed", text: "Done" },
      { kind: "invalid-status-cell", path: AUTH_DOC, line, column: "Live-verified", text: "✅" },
    ]);
  });

  it("gates a row written without outer pipes under a piped matrix", () => {
    const row = "Agent B | Yes | Yes | Done | No";
    const doc = statusDoc(statusRow("No", "No"), row);
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([
      { kind: "invalid-status-cell", path: AUTH_DOC, line: lineOf(doc, row), column: "Deployed", text: "Done" },
    ]);
  });

  it("gates a status matrix written inside a block quote", () => {
    const quoted = [MATRIX_HEADER, "|---|---|---|---|---|", statusRow("Done", "No")].map((line) => `> ${line}`).join("\n");
    const doc = [APP_STATEMENT, DELEGATED_STATEMENT, quoted].join("\n\n");
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([
      { kind: "invalid-status-cell", path: AUTH_DOC, line: lineOf(doc, "> | Agent |"), column: "Deployed", text: "Done" },
    ]);
  });

  it("does not read a quoted line straight after an unquoted matrix as one of its rows", () => {
    const doc = `${statusDoc(statusRow("No", "No"))}\n> | Agent B | Yes | Yes | Done | Done |`;
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([]);
  });

  it("does not read a table GFM would not render, so a doc whose only matrix is malformed has none", () => {
    const table = [MATRIX_HEADER, "|---|---|---|---|", statusRow("No", "No")].join("\n");
    expect(kinds(lintIdentityDoc(AUTH_DOC, [APP_STATEMENT, DELEGATED_STATEMENT, table].join("\n\n")))).toEqual([
      "missing-status-matrix",
    ]);
  });
});

describe("FR-042: a loose pipe row is read cell by cell", () => {
  // A line that starts with a pipe but opens no table renders as a paragraph;
  // each of its cells is still its own statement.
  it("refuses PENDING-LIVE-VERIFICATION in a loose pipe row's cell, though a sibling cell links the evidence template", () => {
    const row = `| Delegated leg | PENDING-LIVE-VERIFICATION | see ${EVIDENCE_LINK} |`;
    const doc = compliantDoc(row);
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([{ kind: "pending-without-evidence", path: AUTH_DOC, line: lineOf(doc, row) }]);
  });

  it("accepts PENDING-LIVE-VERIFICATION in a loose pipe row's cell that links the evidence template itself", () => {
    expect(lintIdentityDoc(AUTH_DOC, compliantDoc(`| Delegated leg | PENDING-LIVE-VERIFICATION, see ${EVIDENCE_LINK} |`))).toEqual([]);
  });
});

// One example per banned claim. Every BANNED entry must be caught by at least
// one of these, so a new entry without a test fails the coverage test below.
const BANNED_EXAMPLES: readonly { readonly text: string; readonly phrase: string }[] = [
  { text: "A user-origin `app` run acts as the user downstream.", phrase: "as the user" },
  { text: "The broker calls exchangeV2 for the user's token.", phrase: "exchangeV2" },
  { text: "The realm receives the user's JWT as subject_token.", phrase: "subject_token" },
  { text: "The form sets subject_token_type to an access token.", phrase: "subject_token_type" },
  {
    text: "The grant is urn:ietf:params:oauth:grant-type:token-exchange at the realm.",
    phrase: "urn:ietf:params:oauth:grant-type:token-exchange",
  },
  { text: "A password reset revokes the delegated credential.", phrase: "password reset revokes" },
  { text: "A password change or reset invalidates custody.", phrase: "password change or reset invalidates" },
  { text: "Resetting the user's password revokes the run's authority.", phrase: "Resetting the user's password revokes" },
  { text: "A password change is a cut-off for delegated runs.", phrase: "password change is a cut-off" },
  { text: "The credential is revoked by a password reset.", phrase: "revoked by a password reset" },
  // The rotation claim is the rotation word, in a sentence that names the refresh credential.
  { text: "Custody stores the rotated refresh credential after each redeem.", phrase: "rotated" },
  { text: "The refresh credential is rotated on every redeem.", phrase: "rotated" },
  { text: "The `app` path is unwired until a later release.", phrase: "unwired" },
  { text: "User runs go through a Keycloak token exchange at the realm.", phrase: "Keycloak token exchange" },
  { text: "The broker performs a realm token exchange for each run.", phrase: "realm token exchange" },
  { text: "It uses Standard Token Exchange V2 for user tokens.", phrase: "Standard Token Exchange" },
  { text: "The broker lives in `packages/host/src/adapters/keycloak-broker.ts`.", phrase: "keycloak-broker.ts" },
  { text: "See entra-wif.ts for the Entra hop.", phrase: "entra-wif.ts" },
  { text: "The registry is `subject-token-registry.ts`.", phrase: "subject-token-registry.ts" },
  { text: "The HTTP adapter is keycloak-token-endpoint-http.ts.", phrase: "keycloak-token-endpoint-http.ts" },
];

describe("SC-009: banned phrases", () => {
  for (const { text, phrase } of BANNED_EXAMPLES) {
    it(`flags "${phrase}"`, () => {
      const doc = compliantDoc(text);
      const problems = lintIdentityDoc(AUTH_DOC, doc);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatchObject({ kind: "banned-phrase", path: AUTH_DOC, line: lineOf(doc, text), phrase });
    });
  }

  it("covers every entry of the BANNED table with an example, and every entry carries a reason", () => {
    for (const entry of BANNED) {
      expect(entry.reason.trim().length).toBeGreaterThan(0);
      expect(BANNED_EXAMPLES.some(({ text }) => claimsIn(entry, text).length > 0)).toBe(true);
    }
  });

  // A prose entry's pattern is built afresh where it is read, so only the
  // stored patterns can carry a flag.
  it("uses stateless patterns: no BANNED pattern or exemption carries the g or y flag", () => {
    const exemptions = BANNED.flatMap(({ unlessNear }) =>
      [unlessNear?.before, unlessNear?.after].flatMap((regex) => (regex === undefined ? [] : [regex])),
    );
    const patterns = BANNED.flatMap((entry) => (entry.reads === "all-text" ? [entry.pattern] : []));
    // The guard is not vacuous: some entries do carry an exemption.
    expect(exemptions.length).toBeGreaterThan(0);
    for (const regex of [...patterns, ...exemptions]) {
      expect(regex.flags).not.toMatch(/[gy]/);
    }
  });

  it("reads an exemption's window across a hard wrap: the claim's sentence may span source lines", () => {
    const doc = compliantDoc("Graph sees the\n`delegated` call as the user.");
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([]);
  });

  // The window is counted in words, up to the entry's limit, on the side it names.
  for (const { text, exempt } of [
    { text: "Graph sees a `delegated` call as the user.", exempt: true },
    { text: "Delegated, Graph sees the call as the user.", exempt: false },
    { text: "Graph sees the call as the user on the delegated path.", exempt: true },
    { text: "Graph sees the call as the user and then, later, on the delegated path.", exempt: false },
    { text: "The refresh credential is never rotated.", exempt: true },
    { text: "The refresh credential is never once rotated.", exempt: true },
    { text: "The refresh credential is never written back or rotated.", exempt: false },
  ]) {
    it(`${exempt ? "exempts" : "does not exempt"} a claim whose exempt word sits ${exempt ? "within" : "beyond"} its window: "${text}"`, () => {
      expect(kinds(lintIdentityDoc(AUTH_DOC, compliantDoc(text)))).toEqual(exempt ? [] : ["banned-phrase"]);
    });
  }

  // An exemption in a neighbouring sentence of the same paragraph says nothing
  // about the sentence that makes the claim.
  for (const { paragraph, phrase } of [
    { paragraph: "Run acts as the user. On the delegated path it is fine.", phrase: "as the user" },
    { paragraph: "On the delegated path it is fine. Run acts as the user.", phrase: "as the user" },
    { paragraph: "On-behalf-of is used elsewhere! The `app` run acts as the human?", phrase: "as the human" },
    {
      paragraph: "The refresh credential is rotated on every redeem. Keycloak secrets are never rotated.",
      phrase: "rotated",
    },
  ]) {
    it(`does not let another sentence of the paragraph exempt "${phrase}": "${paragraph}"`, () => {
      const doc = compliantDoc(paragraph);
      const problems = lintIdentityDoc(AUTH_DOC, doc);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatchObject({ kind: "banned-phrase", line: lineOf(doc, paragraph), phrase });
    });
  }

  it("judges every claim of a paragraph in its own sentence: an exempt first claim does not hide a later one", () => {
    const paragraph = "Graph sees the delegated call as the user. The `app` run also acts as the user.";
    const doc = compliantDoc(paragraph);
    expect(lintIdentityDoc(AUTH_DOC, doc)).toMatchObject([
      { kind: "banned-phrase", line: lineOf(doc, paragraph), phrase: "as the user" },
    ]);
  });

  it("reports a paragraph once per banned entry, however many of its sentences repeat the claim", () => {
    const doc = compliantDoc("The `app` run acts as the user. It acts as the user again.");
    expect(kinds(lintIdentityDoc(AUTH_DOC, doc))).toEqual(["banned-phrase"]);
  });

  it("does not let another cell of a table row exempt a claim: each cell is its own statement", () => {
    const doc = compliantDoc("| Path | Note |\n|---|---|\n| `delegated` | Graph sees the call as the user |");
    expect(lintIdentityDoc(AUTH_DOC, doc)).toMatchObject([{ kind: "banned-phrase", phrase: "as the user" }]);
  });

  // What a statement is belongs to the scanner: a table cell, or a whole
  // prose block. A pipe in prose is text, so it cuts no sentence short.
  it("does not let a pipe in prose shorten an exemption's window", () => {
    const prose = "Graph sees a `delegated` | call as the user.";
    expect(lintIdentityDoc(AUTH_DOC, compliantDoc(prose))).toEqual([]);
  });

  it("keeps a sentence whole across an abbreviation-free mid-sentence period such as a file name", () => {
    // Were "auth." a sentence end, "delegated" would sit in the next sentence.
    const doc = compliantDoc("Graph sees the call as the user (auth.md: delegated).");
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([]);
  });

  // Placement invariance: a banned claim is found wherever it sits in the doc,
  // reported at the line its paragraph, list item or table row starts on.
  // Break the claim at its first space inside the banned phrase (or its first
  // space, for a one-word phrase), as a hard-wrapped markdown source would.
  const breakInside = (claim: string, phrase: string, separator: string): string =>
    phrase.includes(" ") ? claim.replace(phrase, phrase.replace(" ", separator)) : claim.replace(" ", separator);

  type Placement = Readonly<{ name: string; wrap: (claim: string, phrase: string) => string; anchor?: string }>;
  const placements: readonly Placement[] = [
    { name: "its own paragraph", wrap: (c) => c },
    { name: "a paragraph wrapped mid-phrase", wrap: (c, p) => `Context line.\n${breakInside(c, p, "\n")}`, anchor: "Context line." },
    { name: "a list item with a continuation line", wrap: (c, p) => `- Item.\n  ${breakInside(c, p, "\n  ")}`, anchor: "- Item." },
    { name: "a block quote wrapped mid-phrase", wrap: (c, p) => `> Banner.\n> ${breakInside(c, p, "\n> ")}`, anchor: "> Banner." },
    { name: "a table cell", wrap: (c) => `| Leg | Note |\n|---|---|\n| Agent | ${c} |`, anchor: "| Agent |" },
    { name: "a fenced code block", wrap: (c) => `\`\`\`text\n${c}\n\`\`\`` },
  ];

  for (const { text, phrase } of BANNED_EXAMPLES) {
    for (const { name, wrap, anchor } of placements) {
      it(`finds "${phrase}" in ${name}`, () => {
        const block = wrap(text, phrase);
        const doc = compliantDoc(block);
        const problems = lintIdentityDoc(AUTH_DOC, doc);
        expect(kinds(problems)).toEqual(["banned-phrase"]);
        expect(problems[0]).toMatchObject({ line: lineOf(doc, anchor ?? text) });
      });
    }
  }

  it("allows 'as the user' where a delegated mention bears on it", () => {
    const doc = compliantDoc("The resource sees a `delegated` call as the user, through the agent identity.");
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([]);
  });

  it("allows 'as the user' where an on-behalf-of mention bears on it", () => {
    const doc = compliantDoc("Graph evaluates the on-behalf-of call as the user.");
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([]);
  });

  it("does not let a delegated mention in another paragraph excuse an `app` 'as the user' claim", () => {
    const doc = compliantDoc("The `app` path runs as the user.");
    expect(kinds(lintIdentityDoc(AUTH_DOC, doc))).toEqual(["banned-phrase"]);
  });

  for (const negated of [
    "A password change or reset does NOT revoke the delegated refresh credential, so it is not a cut-off.",
    "A password reset is not a cut-off (see data-handling).",
    "A password change or reset makes Entra refuse nothing.",
    "Custody is revoked by Entra at refresh and not by a password reset.",
  ]) {
    it(`accepts the correct D3 statement: "${negated}"`, () => {
      expect(lintIdentityDoc(AUTH_DOC, compliantDoc(negated))).toEqual([]);
    });
  }

  for (const allowed of [
    "The refresh credential is written once and never rotated.",
    "16.5 Custody keyring: rotate DELEGATED_CUSTODY_KEYS by adding a kid. It seals each run's refresh credential.",
    "Rotate the Keycloak agent client secrets in the realm.",
  ]) {
    it(`accepts a statement that rotates no refresh credential: "${allowed}"`, () => {
      expect(lintIdentityDoc(AUTH_DOC, compliantDoc(allowed))).toEqual([]);
    });
  }

  // An exemption bears on its claim only from close by: a negation far from the
  // rotation, or a delegated mention in another clause, exempts nothing.
  for (const far of [
    "The refresh credential is not stored in plain text and is rotated on every redeem.",
    "No operator action is needed: custody rotates the refresh credential on each redeem.",
    "The delegated path is configured separately: the `app` run acts as the user.",
    "On-behalf-of is not used here, so the `app` run acts as the human.",
  ]) {
    it(`does not let an exempt word far from the claim exempt it: "${far}"`, () => {
      const doc = compliantDoc(far);
      expect(lintIdentityDoc(AUTH_DOC, doc)).toMatchObject([{ kind: "banned-phrase", line: lineOf(doc, far) }]);
    });
  }

  it("reports each banned claim in a doc, in line order", () => {
    const doc = compliantDoc("It calls exchangeV2.", "Then a password reset revokes it.");
    expect(lintIdentityDoc(AUTH_DOC, doc).map((p) => (p.kind === "banned-phrase" ? p.line : -1))).toEqual([
      lineOf(doc, "It calls exchangeV2."),
      lineOf(doc, "Then a password reset"),
    ]);
  });
});

describe("SC-009: the deleted Keycloak token exchange", () => {
  // The redesign deleted the realm-side user exchange (ADR 0094). A doc may
  // still name it, but only where a word beside it says it is gone or is
  // history. The last three are the real docs' shapes.
  for (const exempt of [
    "The host performs no Keycloak token exchange.",
    "A realm token exchange is never performed.",
    "The Keycloak token exchange was deleted by ADR 0094.",
    "The standard token exchange was removed from the host.",
    "The historical design ran a realm token exchange.",
    "Per-agent identities replaced the Keycloak token exchange.",
    "The Standard Token Exchange V2 path is superseded.",
    "User runs went through a Keycloak token exchange (history only).",
    "User-origin runs used a Keycloak standard token exchange (since deleted) of the user's realm JWT.",
    "See the [Keycloak token exchange](https://www.keycloak.org/securing-apps/token-exchange) (history only: the current design makes no token exchange).",
    "| H1 | Standard Token Exchange V2 (since deleted, ADR 0094) of the user's realm access token |",
  ]) {
    it(`allows the exchange in a negative or historical sentence: "${exempt}"`, () => {
      expect(lintIdentityDoc(AUTH_DOC, compliantDoc(exempt))).toEqual([]);
    });
  }

  // The exempt word must bear on the exchange itself, not sit elsewhere in its
  // sentence: a far-off "no", "deleted" or "History:" label, or an active
  // "replaced" that makes the exchange the thing that replaced something,
  // says nothing about it. A link's target is not read as words beside it.
  for (const current of [
    "There is no extra setup: user runs go through a Keycloak token exchange.",
    "The realm token exchange replaced the old flow.",
    "Since the legacy broker was deleted, user runs go through a Keycloak token exchange.",
    "The standard token exchange superseded the shared-app broker.",
    "History: user runs went through a Keycloak token exchange.",
    "User runs go through a [Keycloak token exchange](https://example.com/no/never/deleted/history).",
  ]) {
    it(`flags the exchange where no exempt word bears on it: "${current}"`, () => {
      const doc = compliantDoc(current);
      expect(lintIdentityDoc(AUTH_DOC, doc)).toMatchObject([{ kind: "banned-phrase", line: lineOf(doc, current) }]);
    });
  }

  it("does not let a negative neighbouring sentence exempt the exchange", () => {
    const paragraph = "The legacy broker was deleted. User runs go through a Keycloak token exchange.";
    const doc = compliantDoc(paragraph);
    expect(lintIdentityDoc(AUTH_DOC, doc)).toMatchObject([
      { kind: "banned-phrase", line: lineOf(doc, paragraph), phrase: "Keycloak token exchange" },
    ]);
  });

  it("bans only the realm-side exchange: an Entra on-behalf-of exchange is not this claim", () => {
    expect(lintIdentityDoc(AUTH_DOC, compliantDoc("The `delegated` path performs an on-behalf-of exchange at Entra."))).toEqual([]);
  });
});

describe("SC-009: deleted module names", () => {
  // A doc that names a deleted file points its reader at code that is gone,
  // and the doc-link check never sees a path written in a code span.
  for (const module of ["keycloak-broker.ts", "entra-wif.ts", "subject-token-registry.ts", "keycloak-token-endpoint-http.ts"]) {
    it(`flags ${module} as a path in a code span`, () => {
      const doc = compliantDoc(`The adapter is \`packages/host/src/adapters/${module}\`.`);
      expect(lintIdentityDoc(AUTH_DOC, doc)).toMatchObject([{ kind: "banned-phrase", phrase: module }]);
    });
  }

  it("flags a deleted module name even in a sentence that says it was deleted: name what replaced it", () => {
    expect(kinds(lintIdentityDoc(AUTH_DOC, compliantDoc("`keycloak-broker.ts` was deleted.")))).toEqual(["banned-phrase"]);
  });

  it("does not flag a live module whose name only starts like a deleted one", () => {
    expect(lintIdentityDoc(AUTH_DOC, compliantDoc("See `keycloak-broker.test.ts` and `entra-wif-config.ts`."))).toEqual([]);
  });
});

describe("SC-009: 'unwired' is prose, never code", () => {
  // The fail-closed dark path is named createUnwiredMintPath, in
  // unwired-mint-path.ts: a true code reference is not the claim that a
  // live-on-config path is unwired.
  for (const code of [
    "The dark mint path is `createUnwiredMintPath`.",
    "It lives in `packages/host/src/adapters/unwired-mint-path.ts`.",
    "The `unwired` adapter answers unconfigured.",
    "The dark mint path is createUnwiredMintPath, in unwired-mint-path.ts.",
    "See adapters/unwired.ts for the stub.",
  ]) {
    it(`does not flag a code span or identifier: "${code}"`, () => {
      expect(lintIdentityDoc(AUTH_DOC, compliantDoc(code))).toEqual([]);
    });
  }

  for (const prose of ["`createUnwiredMintPath` keeps the leg unwired.", "The leg stays unwired.", "Unwired, until configured."]) {
    it(`still flags 'unwired' prose beside or without code: "${prose}"`, () => {
      expect(kinds(lintIdentityDoc(AUTH_DOC, compliantDoc(prose)))).toEqual(["banned-phrase"]);
    });
  }

  it("still reads code spans for every other entry: `exchangeV2` in a code span is a claim", () => {
    expect(lintIdentityDoc(AUTH_DOC, compliantDoc("The broker calls `exchangeV2`."))).toMatchObject([
      { kind: "banned-phrase", phrase: "exchangeV2" },
    ]);
  });
});

describe("SC-009: every prose-only ban skips code and identifiers", () => {
  // Each prose entry is built by proseBan, which carries the identifier guard.
  // This corpus holds every prose entry to it: the word inside a code span, an
  // identifier or a file name is never the claim; the word as prose is.
  const PROSE_BANS = BANNED.flatMap((entry) => (entry.reads === "prose" ? [entry] : []));
  const capitalized = (word: string): string => `${word.charAt(0).toUpperCase()}${word.slice(1)}`;
  const codeCorpus = (word: string): readonly string[] => [
    `\`${word}\``,
    `\`the ${word} path\``,
    `create${capitalized(word)}MintPath`,
    `${word}Path`,
    `pre${word}`,
    `${word}_flag`,
    `non-${word}`,
    `${word}-mint-path.ts`,
    `adapters/${word}.ts`,
    `${word}.json`,
  ];

  it("has a prose entry to hold to it", () => {
    expect(PROSE_BANS.length).toBeGreaterThan(0);
  });

  for (const { word, reason } of PROSE_BANS) {
    for (const code of codeCorpus(word)) {
      it(`does not let "${word}" match inside ${code}`, () => {
        const problems = lintIdentityDoc(AUTH_DOC, compliantDoc(`The adapter is ${code} here.`));
        expect(problems.filter((p) => p.kind === "banned-phrase" && p.reason === reason)).toEqual([]);
      });
    }

    for (const prose of [`The leg is ${word}.`, `${capitalized(word)}, until configured.`, `It stays ${word}: see the matrix.`]) {
      it(`flags "${word}" as prose: "${prose}"`, () => {
        expect(lintIdentityDoc(AUTH_DOC, compliantDoc(prose))).toMatchObject([{ kind: "banned-phrase", reason }]);
      });
    }
  }
});

describe("the claims-doc class: banned claims and the PENDING rule only", () => {
  // A doc that describes identity in passing (a README, the deployment guide,
  // CONTEXT.md, a superseded spike) owes no status matrix and no AS-031 path
  // statements, but must not make a banned claim or an unevidenced PENDING.
  const prose = "# Fugue\n\nThe `app` and `delegated` paths are described in the auth guide.";

  it("owes no status matrix and no path statements", () => {
    expect(lintIdentityDoc(README_DOC, prose)).toEqual([]);
  });

  it("is held to less than a status doc: the same text owes a status doc its matrix and path statements", () => {
    expect(kinds(lintIdentityDoc(AUTH_DOC, prose))).toEqual(["missing-status-matrix", "missing-path-statement", "missing-path-statement"]);
  });

  it("owes no hop tables", () => {
    expect(lintIdentityDoc(README_DOC, "## Agent chain\n\nProse only.")).toEqual([]);
  });

  it("does not read a double-backtick code span as an 'unwired' claim", () => {
    expect(lintIdentityDoc(README_DOC, `${prose}\n\nThe dark path is \`\`createUnwiredMintPath\`\`, and its flag is \`\`unwired\`\`.`)).toEqual([]);
  });

  it("refuses PENDING-LIVE-VERIFICATION without a link to the evidence template", () => {
    const doc = `${prose}\n\nSpike status: PENDING-LIVE-VERIFICATION.`;
    expect(lintIdentityDoc(README_DOC, doc)).toEqual([
      { kind: "pending-without-evidence", path: README_DOC, line: lineOf(doc, "Spike status:") },
    ]);
  });

  it("accepts PENDING-LIVE-VERIFICATION beside a link to the evidence template", () => {
    expect(lintIdentityDoc(README_DOC, `${prose}\n\nSpike status: PENDING-LIVE-VERIFICATION, see ${EVIDENCE_LINK}.`)).toEqual([]);
  });

  for (const { text, phrase } of BANNED_EXAMPLES) {
    it(`applies the "${phrase}" ban`, () => {
      const doc = `${prose}\n\n${text}`;
      expect(lintIdentityDoc(README_DOC, doc)).toEqual([
        expect.objectContaining({ kind: "banned-phrase", path: README_DOC, line: lineOf(doc, text), phrase }),
      ]);
    });
  }
});

describe("AS-031: authority-path statements", () => {
  it("AS-031: a doc describing the `app` path must say the agent identity is downstream and the human is attribution only", () => {
    const doc = ["# Identity", DELEGATED_STATEMENT, "The `app` path mints as the agent identity.", MATRIX].join("\n\n");
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([
      { kind: "missing-path-statement", path: AUTH_DOC, authorityPath: "app" },
    ]);
  });

  it("AS-031: the agent-identity and attribution-only statements must be made together, not scattered", () => {
    const doc = [
      "# Identity",
      DELEGATED_STATEMENT,
      "For `app` capabilities the downstream principal is the agent identity.",
      "Elsewhere: the human is recorded for attribution only.",
      MATRIX,
    ].join("\n\n");
    expect(kinds(lintIdentityDoc(AUTH_DOC, doc))).toEqual(["missing-path-statement"]);
  });

  it("AS-031: accepts the `app` statement wrapped, emphasised, or as 'the downstream resource authorizes the agent identity'", () => {
    const wrapped =
      "- **`app`**: the downstream resource authorizes **the agent identity**. On a\n  user-origin run, **the human is recorded for attribution only.**";
    const doc = ["# Identity", DELEGATED_STATEMENT, wrapped, MATRIX].join("\n\n");
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([]);
  });

  it("AS-031: a doc describing the `delegated` path must say Entra authorizes the user through the agent identity", () => {
    const doc = ["# Identity", APP_STATEMENT, "A `delegated` capability uses on-behalf-of.", MATRIX].join("\n\n");
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([
      { kind: "missing-path-statement", path: AUTH_DOC, authorityPath: "delegated" },
    ]);
  });

  it("AS-031: accepts the delegated statement for the initiator, wrapped across lines", () => {
    const wrapped = "A `delegated` run: Entra authorizes the initiator through\nthe agent identity.";
    expect(lintIdentityDoc(AUTH_DOC, ["# Identity", APP_STATEMENT, wrapped, MATRIX].join("\n\n"))).toEqual([]);
  });

  it("AS-031: a doc that never describes a path owes no statement for it", () => {
    expect(lintIdentityDoc(AUTH_DOC, ["# Identity", "Only agent-origin runs here.", MATRIX].join("\n\n"))).toEqual([]);
  });

  it("AS-031: a statement inside a code block does not count", () => {
    const doc = ["# Identity", DELEGATED_STATEMENT, "The `app` path.", "```text", APP_STATEMENT, "```", MATRIX].join("\n\n");
    expect(kinds(lintIdentityDoc(AUTH_DOC, doc))).toEqual(["missing-path-statement"]);
  });
});

const HOP_HEADER = "| Hop | Boundary | Token | Issuer | Subject | Authorized party | Audience | Holder | Verifier |";
const HOP_SEPARATOR = "|---|---|---|---|---|---|---|---|---|";
const hopTable = (hop: string): string =>
  [HOP_HEADER, HOP_SEPARATOR, `| ${hop} | TB-3 | TK-4 | Entra | Agent identity | Agent app | Resource | Host cell | Graph |`].join("\n");

const CHAIN_SECTIONS = {
  agent: ["## Agent chain", "Agent-origin runs.", hopTable("A1")].join("\n\n"),
  app: ["## `app` user-origin chain", "User-origin runs.", hopTable("B1")].join("\n\n"),
  delegated: ["## `delegated` user-origin chain", "### Re-authorization", hopTable("C1")].join("\n\n"),
} as const;

const sequenceDoc = (sections: Readonly<Record<keyof typeof CHAIN_SECTIONS, string>>): string =>
  compliantDoc(sections.agent, sections.app, sections.delegated, "## Status");

describe("AS-032: per-hop token table", () => {
  it("AS-032: accepts a sequence doc whose agent, `app` and `delegated` chains each carry a hop table", () => {
    expect(lintIdentityDoc(SEQUENCE_DOC, sequenceDoc(CHAIN_SECTIONS))).toEqual([]);
  });

  for (const chain of ["agent", "app", "delegated"] as const) {
    const heading = CHAIN_SECTIONS[chain].split("\n")[0]!;

    it(`AS-032: refuses a sequence doc whose ${chain} chain has no hop table`, () => {
      const doc = sequenceDoc({ ...CHAIN_SECTIONS, [chain]: `${heading}\n\nProse only.` });
      expect(lintIdentityDoc(SEQUENCE_DOC, doc)).toEqual([{ kind: "missing-hop-token-table", path: SEQUENCE_DOC, chain }]);
    });

    it(`AS-032: refuses a sequence doc with no ${chain} chain section`, () => {
      const doc = sequenceDoc({ ...CHAIN_SECTIONS, [chain]: "## Something else" });
      expect(lintIdentityDoc(SEQUENCE_DOC, doc)).toEqual([{ kind: "missing-hop-token-table", path: SEQUENCE_DOC, chain }]);
    });

    // A hop table with the six token columns and no hop row documents no hop:
    // it is refused at the line its header starts on, like an empty status matrix.
    it(`AS-032: refuses a header-only hop table in the ${chain} chain`, () => {
      const doc = sequenceDoc({ ...CHAIN_SECTIONS, [chain]: `${heading}\n\n${HOP_HEADER}\n${HOP_SEPARATOR}` });
      expect(lintIdentityDoc(SEQUENCE_DOC, doc)).toEqual([
        { kind: "empty-hop-token-table", path: SEQUENCE_DOC, line: lineOf(doc, heading) + 2, chain },
      ]);
    });

    it(`AS-032: refuses a header-only hop table in the ${chain} chain even beside a hop table that has rows`, () => {
      const doc = sequenceDoc({ ...CHAIN_SECTIONS, [chain]: `${CHAIN_SECTIONS[chain]}\n\nMore hops.\n\n${HOP_HEADER}\n${HOP_SEPARATOR}` });
      const headerOnly = lineOf(doc, `More hops.\n\n${HOP_HEADER}`) + 2;
      expect(lintIdentityDoc(SEQUENCE_DOC, doc)).toEqual([
        { kind: "empty-hop-token-table", path: SEQUENCE_DOC, line: headerOnly, chain },
      ]);
    });
  }

  for (const field of ["Issuer", "Subject", "Authorized party", "Audience", "Holder", "Verifier"] as const) {
    it(`AS-032: does not accept a hop table without the ${field} column`, () => {
      const header = HOP_HEADER.replace(` ${field} |`, "");
      const table = [header, "|---|---|---|---|---|---|---|---|", "| A1 | TB-1 | x | x | x | x | x | x |"].join("\n");
      const doc = sequenceDoc({ ...CHAIN_SECTIONS, agent: `## Agent chain\n\n${table}` });
      expect(lintIdentityDoc(SEQUENCE_DOC, doc)).toEqual([
        { kind: "missing-hop-token-table", path: SEQUENCE_DOC, chain: "agent" },
      ]);
    });

    it(`AS-032: refuses a hop whose ${field} cell is empty`, () => {
      const cells = ["A1", "TB-3", "TK-4", "Entra", "Agent identity", "Agent app", "Resource", "Host cell", "Graph"];
      const index = HOP_HEADER.split("|").map((c) => c.trim()).filter((c) => c !== "").indexOf(field);
      const row = `| ${cells.map((c, i) => (i === index ? " " : c)).join(" | ")} |`;
      const table = [HOP_HEADER, HOP_SEPARATOR, row].join("\n");
      const doc = sequenceDoc({ ...CHAIN_SECTIONS, app: `## \`app\` user-origin chain\n\n${table}` });
      expect(lintIdentityDoc(SEQUENCE_DOC, doc)).toEqual([
        { kind: "hop-missing-field", path: SEQUENCE_DOC, line: lineOf(doc, row), field },
      ]);
    });
  }

  it("AS-032: checks a chain's second hop table, not only its first", () => {
    const row = "| A2 | TB-3 | TK-4 | Entra | Agent identity | | Resource | Host cell | Graph |";
    const doc = sequenceDoc({ ...CHAIN_SECTIONS, agent: `${CHAIN_SECTIONS.agent}\n\n${[HOP_HEADER, "-|-|-|-|-|-|-|-|-", row].join("\n")}` });
    expect(lintIdentityDoc(SEQUENCE_DOC, doc)).toEqual([
      { kind: "hop-missing-field", path: SEQUENCE_DOC, line: lineOf(doc, row), field: "Authorized party" },
    ]);
  });

  it("AS-032: checks a hop row written without outer pipes under a piped hop table", () => {
    const row = "A2 | TB-3 | TK-4 | Entra | Agent identity | Agent app | Resource | | Graph";
    const doc = sequenceDoc({ ...CHAIN_SECTIONS, agent: `${CHAIN_SECTIONS.agent}\n${row}` });
    expect(lintIdentityDoc(SEQUENCE_DOC, doc)).toEqual([
      { kind: "hop-missing-field", path: SEQUENCE_DOC, line: lineOf(doc, row), field: "Holder" },
    ]);
  });

  it("AS-032: owes no hop tables for a doc other than the sequence doc", () => {
    expect(lintIdentityDoc(AUTH_DOC, compliantDoc())).toEqual([]);
  });

  it("AS-032: a hop table in a later section does not stand in for a chain that has none", () => {
    const doc = sequenceDoc({ ...CHAIN_SECTIONS, agent: "## Agent chain\n\nProse only.\n\n## Appendix\n\n" + hopTable("A1") });
    expect(lintIdentityDoc(SEQUENCE_DOC, doc)).toEqual([{ kind: "missing-hop-token-table", path: SEQUENCE_DOC, chain: "agent" }]);
  });
});

// A clean doc set: every listed doc passes every rule.
const cleanDocSet = (path: string): string => (path === SEQUENCE_DOC ? sequenceDoc(CHAIN_SECTIONS) : compliantDoc());

describe("lintIdentityDocSet", () => {
  it("lints exactly the identity doc set, each doc in its class, in this order", () => {
    expect(IDENTITY_DOCS.map((path) => `${docClassOf(path)} ${path}`)).toEqual([
      // The one sequence doc, then the rest of the issue #42 list: status
      // docs, held to all of FR-042.
      "sequence-doc packages/host/docs/identity-chain-sequence.md",
      "status-doc packages/host/docs/auth.md",
      "status-doc packages/host/docs/data-handling.md",
      "status-doc docs/team-security-and-capabilities.md",
      "status-doc docs/runbooks/entra-fugue-agents-provisioning.md",
      "status-doc docs/spikes/2026-06-10-spike-4-identity-chaining-e2e.md",
      // The wider set: docs that describe identity in passing.
      "claims-doc README.md",
      "claims-doc packages/host/README.md",
      "claims-doc packages/host/docs/deployment.md",
      "claims-doc CONTEXT.md",
      "claims-doc docs/spikes/2026-06-10-spike-1-fic-signin-attribution.md",
      "claims-doc docs/spikes/2026-06-10-spike-2-subclaim-fic-matching.md",
      "claims-doc docs/spikes/2026-06-10-spike-3-resource-scoping-coverage.md",
    ]);
  });

  // Compile-time pins: the typecheck of this file is the assertion. The
  // sequence doc's class comes from its path alone, so no listing may name it,
  // under any class, and no listed doc may take the sequence class.
  it("refuses a listing that names the sequence doc or gives another doc the sequence class", () => {
    // @ts-expect-error the sequence doc is never listed as a status doc
    const asStatusDoc: Listing = { [SEQUENCE_DOC]: "status-doc" };
    // @ts-expect-error nor as a claims doc
    const asClaimsDoc: Listing = { [SEQUENCE_DOC]: "claims-doc" };
    // @ts-expect-error no listed doc takes the sequence class
    const otherAsSequence: Listing = { "a.md": "sequence-doc" };
    const valid: Listing = { "a.md": "status-doc", "b.md": "claims-doc" };
    expect([asStatusDoc, asClaimsDoc, otherAsSequence, valid]).toHaveLength(4);
  });

  it("names each doc once", () => {
    expect(new Set(IDENTITY_DOCS).size).toBe(IDENTITY_DOCS.length);
  });

  it("holds the sequence doc to its hop tables: its class comes from its path", () => {
    expect(docClassOf(SEQUENCE_DOC)).toBe("sequence-doc");
    expect(kinds(lintIdentityDoc(SEQUENCE_DOC, compliantDoc()))).toEqual([
      "missing-hop-token-table",
      "missing-hop-token-table",
      "missing-hop-token-table",
    ]);
  });

  it("holds exactly one doc to the hop tables: the sequence doc", () => {
    expect(IDENTITY_DOCS.filter((path) => docClassOf(path) === "sequence-doc")).toEqual([SEQUENCE_DOC]);
  });

  // A compile-time pin: the typecheck of this file is the assertion.
  it("lints only a doc of the set: a path the set does not name is not an IdentityPath", () => {
    // @ts-expect-error an unlisted path has no class
    const unlisted: IdentityPath = "docs/unlisted.md";
    expect(IDENTITY_DOCS).not.toContain(unlisted);
  });

  it("reports a listed doc that cannot be read, and lints the rest", () => {
    const docs = new Map<string, string>(IDENTITY_DOCS.filter((path) => path !== AUTH_DOC).map((path) => [path, cleanDocSet(path)]));
    expect(lintIdentityDocSet((path) => docs.get(path))).toEqual([{ kind: "missing-doc", path: AUTH_DOC }]);
  });

  it("counts exactly the sequence doc and the status docs as owing a status matrix, in lint order", () => {
    expect(STATUS_MATRIX_DOCS).toEqual([
      "packages/host/docs/identity-chain-sequence.md",
      "packages/host/docs/auth.md",
      "packages/host/docs/data-handling.md",
      "docs/team-security-and-capabilities.md",
      "docs/runbooks/entra-fugue-agents-provisioning.md",
      "docs/spikes/2026-06-10-spike-4-identity-chaining-e2e.md",
    ]);
  });

  it("asks a status matrix of exactly the docs STATUS_MATRIX_DOCS counts", () => {
    const problems = lintIdentityDocSet(() => "no matrix here");
    expect(problems.filter((p) => p.kind === "missing-status-matrix").map((p) => p.path)).toEqual([...STATUS_MATRIX_DOCS]);
  });

  it("holds every doc, whatever its class, to the banned claims", () => {
    const problems = lintIdentityDocSet(() => compliantDoc("It calls exchangeV2."));
    expect(problems.filter((p) => p.kind === "banned-phrase").map((p) => p.path)).toEqual([...IDENTITY_DOCS]);
  });
});

describe("runCli", () => {
  it("exits 0 for a clean doc set with both counts as its one stdout line", () => {
    expect(runCli(cleanDocSet)).toEqual({
      exitCode: 0,
      stdout:
        `✓ checked ${IDENTITY_DOCS.length} identity doc(s): no banned claims, no PENDING-LIVE-VERIFICATION without evidence; ` +
        `status matrices present and statuses evidenced in the ${STATUS_MATRIX_DOCS.length} status doc(s).`,
    });
  });

  it("exits 1 for a broken doc set and describes every problem on stderr, one line each", () => {
    const broken = (path: string): string | undefined =>
      path === AUTH_DOC ? undefined : path === SEQUENCE_DOC ? cleanDocSet(path) : compliantDoc("It calls exchangeV2.");
    const expected = lintIdentityDocSet(broken);
    expect(expected.length).toBe(IDENTITY_DOCS.length - 1);

    const outcome = runCli(broken);
    expect(outcome).toEqual({
      exitCode: 1,
      stderr: [`✗ ${expected.length} identity doc problem(s):`, ...expected.map((problem) => `  ${describeProblem(problem)}`)],
    });
    expect(outcome.exitCode === 1 ? outcome.stderr.join("\n") : "").toContain(`${AUTH_DOC}: identity doc is missing`);
  });

  it("exits 1 on a single problem: a Done cell in one doc", () => {
    const authDoc = compliantDoc(statusMatrix(statusRow("Done", "No")));
    const outcome = runCli((path) => (path === AUTH_DOC ? authDoc : cleanDocSet(path)));
    const problem: Problem = {
      kind: "invalid-status-cell",
      path: AUTH_DOC,
      line: lineOf(authDoc, "| Agent | Yes | Yes | Done"),
      column: "Deployed",
      text: "Done",
    };
    expect(outcome).toEqual({
      exitCode: 1,
      stderr: ["✗ 1 identity doc problem(s):", `  ${describeProblem(problem)}`],
    });
  });

  // The shell's contract, not the doc gate: whatever the real doc set's
  // outcome is, the script prints exactly what runCli decided, on the stream
  // it names, and exits with its code. Whether the real docs are clean is
  // `bun run check:identity-docs`'s job alone (scripts/verify.sh).
  it("the import.meta.main shell prints the outcome runCli decides for the real doc set and exits with its code", () => {
    const child = Bun.spawnSync(["bun", resolve(import.meta.dir, "../check-identity-docs.ts")], { stdout: "pipe", stderr: "pipe" });
    const outcome = runCli(readRepoDoc);
    expect({ exitCode: child.exitCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() }).toEqual(
      outcome.exitCode === 0
        ? { exitCode: 0, stdout: `${outcome.stdout}\n`, stderr: "" }
        : { exitCode: 1, stdout: "", stderr: `${outcome.stderr.join("\n")}\n` },
    );
  });
});

describe("describeProblem", () => {
  const cases: readonly { readonly problem: Problem; readonly mentions: readonly string[] }[] = [
    {
      problem: { kind: "banned-phrase", path: AUTH_DOC, line: 7, phrase: "exchangeV2", reason: "deleted port" },
      mentions: [`${AUTH_DOC}:7`, "exchangeV2", "deleted port"],
    },
    { problem: { kind: "missing-status-matrix", path: AUTH_DOC }, mentions: [AUTH_DOC, "Implemented", "Live-verified"] },
    {
      problem: { kind: "empty-status-matrix", path: AUTH_DOC, line: 5 },
      mentions: [`${AUTH_DOC}:5`, "no data row", "evidences nothing", "FR-042"],
    },
    { problem: { kind: "pending-without-evidence", path: AUTH_DOC, line: 3 }, mentions: [`${AUTH_DOC}:3`, "PENDING-LIVE-VERIFICATION", "identity-live-verification-evidence.md"] },
    {
      problem: { kind: "status-claim-without-evidence", path: AUTH_DOC, line: 9, column: "Live-verified" },
      mentions: [
        `${AUTH_DOC}:9`,
        "Live-verified",
        "identity-live-verification-evidence-<deployment>-<YYYY-MM-DD>.md",
        "the bare template evidences nothing",
      ],
    },
    {
      problem: { kind: "invalid-status-cell", path: AUTH_DOC, line: 11, column: "Deployed", text: "Done" },
      mentions: [
        `${AUTH_DOC}:11`,
        "Deployed",
        '"Done"',
        '"No"',
        '"Yes"',
        "identity-live-verification-evidence-<deployment>-<YYYY-MM-DD>.md",
        "FR-042",
      ],
    },
    { problem: { kind: "missing-path-statement", path: AUTH_DOC, authorityPath: "app" }, mentions: [AUTH_DOC, "AS-031", "`app`", "attribution only"] },
    {
      problem: { kind: "missing-path-statement", path: AUTH_DOC, authorityPath: "delegated" },
      mentions: [AUTH_DOC, "AS-031", "`delegated`", "through the agent identity"],
    },
    { problem: { kind: "missing-hop-token-table", path: SEQUENCE_DOC, chain: "delegated" }, mentions: [SEQUENCE_DOC, "AS-032", "delegated", "Verifier"] },
    {
      problem: { kind: "empty-hop-token-table", path: SEQUENCE_DOC, line: 20, chain: "app" },
      mentions: [`${SEQUENCE_DOC}:20`, "AS-032", "app", "no hop row", "documents no hop"],
    },
    { problem: { kind: "hop-missing-field", path: SEQUENCE_DOC, line: 12, field: "Holder" }, mentions: [`${SEQUENCE_DOC}:12`, "AS-032", "Holder"] },
    { problem: { kind: "missing-doc", path: AUTH_DOC }, mentions: [AUTH_DOC, "missing"] },
  ];

  for (const { problem, mentions } of cases) {
    it(`names the location and the fix for ${problem.kind}${"authorityPath" in problem ? ` (${problem.authorityPath})` : ""}`, () => {
      const text = describeProblem(problem);
      for (const mention of mentions) expect(text).toContain(mention);
    });
  }
});

// The lint's rules are run over the real doc set once, by
// `bun run check:identity-docs` in scripts/verify.sh; a failure there is a doc
// that does not meet FR-042, to be fixed in the doc, never by weakening a rule.
// What stays here are facts about the real docs that no lint rule checks.
describe("the real identity doc set: what the lint does not check", () => {
  it("AS-031: every status doc describes the `app` and `delegated` paths, so the path-statement rule binds each of them", () => {
    for (const path of STATUS_MATRIX_DOCS) {
      const text = readRepoDoc(path) ?? "";
      expect(text, `${path} never describes the \`app\` path`).toContain("`app`");
      expect(text, `${path} never describes the \`delegated\` path`).toContain("`delegated`");
    }
  });

  it("AS-032: the real sequence doc's hop tables carry the Hop, Boundary and Token columns beside the six token fields", () => {
    expect(readRepoDoc(SEQUENCE_DOC) ?? "").toContain(HOP_HEADER);
  });
});

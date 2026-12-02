// Tests for the identity doc-lint (plan AD-10, FR-042, SC-009). The lint is a
// pure function of (path, text), so every rule is driven here with plain
// markdown strings; the last block runs it over the real issue #42 doc set.

import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import {
  BANNED,
  IDENTITY_DOCS,
  describeProblem,
  lintIdentityDoc,
  lintIdentityDocSet,
  readRepoDoc,
  runCli,
  type Problem,
} from "../check-identity-docs.ts";

const AUTH_DOC = "packages/host/docs/auth.md";
const SEQUENCE_DOC = "packages/host/docs/identity-chain-sequence.md";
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
    const doc = [APP_STATEMENT, DELEGATED_STATEMENT, `${header}\n|---|---|---|---|---|\nAgent: Yes, No, No, No.`].join("\n\n");
    expect(kinds(lintIdentityDoc(AUTH_DOC, doc))).toEqual(["empty-status-matrix"]);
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
    const table = [
      "| Leg | Implemented | Configured | Deployed | Live-verified |",
      "|---|---|---|---|---|",
      `| Agent | Yes ${EVIDENCE_LINK} | No | No | No: PENDING-LIVE-VERIFICATION |`,
    ].join("\n");
    const doc = [APP_STATEMENT, DELEGATED_STATEMENT, table].join("\n\n");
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
      const row = column === "Deployed" ? "| Agent | Yes | Yes | **Yes** | No |" : "| Agent | Yes | Yes | No | Yes, 2026-11-30 |";
      const table = ["| Leg | Implemented | Configured | Deployed | Live-verified |", "|---|---|---|---|---|", row].join("\n");
      const doc = [APP_STATEMENT, DELEGATED_STATEMENT, table].join("\n\n");
      expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([
        { kind: "status-claim-without-evidence", path: AUTH_DOC, line: lineOf(doc, "| Agent |"), column },
      ]);
    });
  }

  it("accepts a Deployed or Live-verified Yes that links its evidence record", () => {
    const evidence = "[evidence](../runbooks/identity-live-verification-evidence-2026-11-30.md)";
    const table = [
      "| Leg | Implemented | Configured | Deployed | Live-verified |",
      "|---|---|---|---|---|",
      `| Agent | Yes | Yes | Yes, ${evidence} | Yes, ${evidence} |`,
    ].join("\n");
    expect(lintIdentityDoc(AUTH_DOC, [APP_STATEMENT, DELEGATED_STATEMENT, table].join("\n\n"))).toEqual([]);
  });

  // A Deployed or Live-verified cell parses into No or Yes(evidence link); any
  // other wording would slip a claim past the gate, so it is reported.
  for (const column of ["Deployed", "Live-verified"] as const) {
    for (const cell of ["Done", "✓", "✅", "Live", "Verified 2026-11-30", "Partially", "N/A", "Nope", "**Done**", ""]) {
      it(`refuses the ${column} cell "${cell}", which is neither No nor Yes`, () => {
        const cells = { Deployed: "No", "Live-verified": "No", [column]: cell };
        const row = `| Agent | Yes | Yes | ${cells.Deployed} | ${cells["Live-verified"]} |`;
        const table = ["| Leg | Implemented | Configured | Deployed | Live-verified |", "|---|---|---|---|---|", row].join("\n");
        const doc = [APP_STATEMENT, DELEGATED_STATEMENT, table].join("\n\n");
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
        const cells = { Deployed: "No", "Live-verified": "No", [column]: `Yes, see [evidence](${target})` };
        const row = `| Agent | Yes | Yes | ${cells.Deployed} | ${cells["Live-verified"]} |`;
        const table = ["| Leg | Implemented | Configured | Deployed | Live-verified |", "|---|---|---|---|---|", row].join("\n");
        const doc = [APP_STATEMENT, DELEGATED_STATEMENT, table].join("\n\n");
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
      const table = [
        "| Leg | Implemented | Configured | Deployed | Live-verified |",
        "|---|---|---|---|---|",
        `| Agent | Yes | Yes | Yes, [record](${target}) | Yes, [record](${target}) |`,
      ].join("\n");
      expect(lintIdentityDoc(AUTH_DOC, [APP_STATEMENT, DELEGATED_STATEMENT, table].join("\n\n"))).toEqual([]);
    });
  }

  it("refuses a status row too short to have a Live-verified cell", () => {
    const table = ["| Leg | Implemented | Configured | Deployed | Live-verified |", "|---|---|---|---|---|", "| Agent | Yes | Yes | No |"].join(
      "\n",
    );
    const doc = [APP_STATEMENT, DELEGATED_STATEMENT, table].join("\n\n");
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([
      { kind: "invalid-status-cell", path: AUTH_DOC, line: lineOf(doc, "| Agent |"), column: "Live-verified", text: "" },
    ]);
  });

  it("refuses a Done cell even when it links an evidence record: only Yes claims a status", () => {
    const evidence = "[evidence](../runbooks/identity-live-verification-evidence-2026-11-30.md)";
    const table = [
      "| Leg | Implemented | Configured | Deployed | Live-verified |",
      "|---|---|---|---|---|",
      `| Agent | Yes | Yes | No | Done, ${evidence} |`,
    ].join("\n");
    const doc = [APP_STATEMENT, DELEGATED_STATEMENT, table].join("\n\n");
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
      const table = [
        "| Leg | Implemented | Configured | Deployed | Live-verified |",
        "|---|---|---|---|---|",
        `| Agent | Yes | Yes | ${cell} | ${cell} |`,
      ].join("\n");
      expect(lintIdentityDoc(AUTH_DOC, [APP_STATEMENT, DELEGATED_STATEMENT, table].join("\n\n"))).toEqual([]);
    });
  }

  it("does not gate Implemented or Configured, which this repository can show without live evidence", () => {
    const table = [
      "| Leg | Implemented | Configured | Deployed | Live-verified |",
      "|---|---|---|---|---|",
      "| Agent | Yes | Yes | No | No evidence recorded |",
    ].join("\n");
    expect(lintIdentityDoc(AUTH_DOC, [APP_STATEMENT, DELEGATED_STATEMENT, table].join("\n\n"))).toEqual([]);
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
  { text: "Custody stores the rotated refresh credential after each redeem.", phrase: "rotated refresh credential" },
  { text: "The refresh credential is rotated on every redeem.", phrase: "refresh credential is rotated" },
  { text: "The `app` path is unwired until a later release.", phrase: "unwired" },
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
      expect(BANNED_EXAMPLES.some(({ text }) => entry.pattern.test(text))).toBe(true);
    }
  });

  it("uses stateless patterns: no BANNED pattern or exemption carries the g or y flag", () => {
    const exemptions = BANNED.flatMap((entry) => (entry.unlessSentenceMatches === undefined ? [] : [entry.unlessSentenceMatches]));
    // The guard is not vacuous: some entries do carry an exemption.
    expect(exemptions.length).toBeGreaterThan(0);
    for (const regex of [...BANNED.map((entry) => entry.pattern), ...exemptions]) {
      expect(regex.flags).not.toMatch(/[gy]/);
    }
  });

  it("tests an exemption against the sentence that holds the claim, which may be hard-wrapped across source lines", () => {
    const doc = compliantDoc("On the `delegated` path\nGraph sees the call as the user.");
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([]);
  });

  // An exemption in a neighbouring sentence of the same paragraph says nothing
  // about the sentence that makes the claim.
  for (const { paragraph, phrase } of [
    { paragraph: "Run acts as the user. On the delegated path it is fine.", phrase: "as the user" },
    { paragraph: "On the delegated path it is fine. Run acts as the user.", phrase: "as the user" },
    { paragraph: "On-behalf-of is used elsewhere! The `app` run acts as the human?", phrase: "as the human" },
    {
      paragraph: "The refresh credential is rotated on every redeem. Keycloak secrets are never rotated.",
      phrase: "refresh credential is rotated",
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
    const paragraph = "On the delegated path Graph sees the call as the user. The `app` run also acts as the user.";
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

  it("keeps a sentence whole across an abbreviation-free mid-sentence period such as a file name", () => {
    const doc = compliantDoc("Per auth.md the delegated call reaches Graph as the user.");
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

  it("allows 'as the user' on a line that describes the delegated path", () => {
    const doc = compliantDoc("On a `delegated` capability the resource sees the call as the user, through the agent identity.");
    expect(lintIdentityDoc(AUTH_DOC, doc)).toEqual([]);
  });

  it("allows 'as the user' on an on-behalf-of line", () => {
    const doc = compliantDoc("After on-behalf-of, Graph evaluates the call as the user.");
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

  it("reports each banned claim in a doc, in line order", () => {
    const doc = compliantDoc("It calls exchangeV2.", "Then a password reset revokes it.");
    expect(lintIdentityDoc(AUTH_DOC, doc).map((p) => (p.kind === "banned-phrase" ? p.line : -1))).toEqual([
      lineOf(doc, "It calls exchangeV2."),
      lineOf(doc, "Then a password reset"),
    ]);
  });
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
    it(`AS-032: refuses a sequence doc whose ${chain} chain has no hop table`, () => {
      const heading = CHAIN_SECTIONS[chain].split("\n")[0]!;
      const doc = sequenceDoc({ ...CHAIN_SECTIONS, [chain]: `${heading}\n\nProse only.` });
      expect(lintIdentityDoc(SEQUENCE_DOC, doc)).toEqual([{ kind: "missing-hop-token-table", path: SEQUENCE_DOC, chain }]);
    });

    it(`AS-032: refuses a sequence doc with no ${chain} chain section`, () => {
      const doc = sequenceDoc({ ...CHAIN_SECTIONS, [chain]: "## Something else" });
      expect(lintIdentityDoc(SEQUENCE_DOC, doc)).toEqual([{ kind: "missing-hop-token-table", path: SEQUENCE_DOC, chain }]);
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

  it("AS-032: owes no hop tables for a doc other than the sequence doc", () => {
    expect(lintIdentityDoc(AUTH_DOC, compliantDoc())).toEqual([]);
  });

  it("AS-032: a hop table in a later section does not stand in for a chain that has none", () => {
    const doc = sequenceDoc({ ...CHAIN_SECTIONS, agent: "## Agent chain\n\nProse only.\n\n## Appendix\n\n" + hopTable("A1") });
    expect(lintIdentityDoc(SEQUENCE_DOC, doc)).toEqual([{ kind: "missing-hop-token-table", path: SEQUENCE_DOC, chain: "agent" }]);
  });
});

describe("lintIdentityDocSet", () => {
  it("lints exactly the issue #42 doc set", () => {
    expect(IDENTITY_DOCS).toEqual([
      "packages/host/docs/auth.md",
      "packages/host/docs/data-handling.md",
      "packages/host/docs/identity-chain-sequence.md",
      "docs/team-security-and-capabilities.md",
      "docs/runbooks/entra-fugue-agents-provisioning.md",
      "docs/spikes/2026-06-10-spike-4-identity-chaining-e2e.md",
    ]);
  });

  it("reports a listed doc that cannot be read, and lints the rest", () => {
    const docs = new Map<string, string>(
      IDENTITY_DOCS.filter((p) => p !== AUTH_DOC).map((p) => [p, p === SEQUENCE_DOC ? sequenceDoc(CHAIN_SECTIONS) : compliantDoc()]),
    );
    expect(lintIdentityDocSet((path) => docs.get(path))).toEqual([{ kind: "missing-doc", path: AUTH_DOC }]);
  });

  it("collects the problems of every doc", () => {
    const problems = lintIdentityDocSet(() => "no matrix here");
    expect(problems.filter((p) => p.kind === "missing-status-matrix").map((p) => p.path)).toEqual([...IDENTITY_DOCS]);
  });
});

// A clean doc set: every listed doc passes every rule.
const cleanDocSet = (path: string): string => (path === SEQUENCE_DOC ? sequenceDoc(CHAIN_SECTIONS) : compliantDoc());

describe("runCli", () => {
  it("exits 0 for a clean doc set, reports the count on stdout and writes nothing to stderr", () => {
    expect(runCli(cleanDocSet)).toEqual({
      exitCode: 0,
      stdout: [`✓ checked ${IDENTITY_DOCS.length} identity doc(s): status matrices present, statuses evidenced, no banned claims.`],
      stderr: [],
    });
  });

  it("exits 1 for a broken doc set and describes every problem on stderr, one line each, nothing on stdout", () => {
    const broken = (path: string): string | undefined =>
      path === AUTH_DOC ? undefined : path === SEQUENCE_DOC ? cleanDocSet(path) : compliantDoc("It calls exchangeV2.");
    const expected = lintIdentityDocSet(broken);
    expect(expected.length).toBe(IDENTITY_DOCS.length - 1);

    const outcome = runCli(broken);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.stdout).toEqual([]);
    expect(outcome.stderr).toEqual([
      `✗ ${expected.length} identity doc problem(s):`,
      ...expected.map((problem) => `  ${describeProblem(problem)}`),
    ]);
    expect(outcome.stderr.join("\n")).toContain(`${AUTH_DOC}: identity doc is missing`);
  });

  it("exits 1 on a single problem: a Done cell in one doc", () => {
    const doneMatrix = [
      "| Leg | Implemented | Configured | Deployed | Live-verified |",
      "|---|---|---|---|---|",
      "| Agent | Yes | Yes | Done | No |",
    ].join("\n");
    const authDoc = compliantDoc(doneMatrix);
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
      stdout: [],
      stderr: ["✗ 1 identity doc problem(s):", `  ${describeProblem(problem)}`],
    });
  });

  it("the script itself exits 0 over the real doc set, through its import.meta.main shell", () => {
    const child = Bun.spawnSync(["bun", resolve(import.meta.dir, "../check-identity-docs.ts")], { stdout: "pipe", stderr: "pipe" });
    expect(child.stderr.toString()).toBe("");
    expect(child.exitCode).toBe(0);
    expect(child.stdout.toString()).toContain(`checked ${IDENTITY_DOCS.length} identity doc(s)`);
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

// The real issue #42 doc set. A failure here is a doc that does not
// meet FR-042: report it against the doc, never weaken a rule to pass.
describe("the real issue #42 doc set", () => {
  it("FR-042: every identity doc exists, carries a status matrix and evidences every status it claims", () => {
    expect(lintIdentityDocSet(readRepoDoc).map(describeProblem)).toEqual([]);
  });

  it("AS-031: every identity doc states the `app` downstream principal and attribution, and the delegated authorization through the agent identity", () => {
    for (const path of IDENTITY_DOCS) {
      const text = readRepoDoc(path) ?? "";
      expect(text).toContain("`app`");
      expect(text).toContain("`delegated`");
      expect(lintIdentityDoc(path, text).filter((p) => p.kind === "missing-path-statement")).toEqual([]);
    }
  });

  it("AS-032: the real sequence doc gives every hop of the agent, `app` and `delegated` chains its issuer, subject, authorized party, audience, holder and verifier", () => {
    const text = readRepoDoc(SEQUENCE_DOC) ?? "";
    expect(text).toContain(HOP_HEADER);
    expect(
      lintIdentityDoc(SEQUENCE_DOC, text).filter((p) => p.kind === "missing-hop-token-table" || p.kind === "hop-missing-field"),
    ).toEqual([]);
  });
});

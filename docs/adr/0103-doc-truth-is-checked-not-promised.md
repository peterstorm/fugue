# ADR-0103: Doc truth is checked, not promised

## Status
Accepted (2026-12-02). Amended 2026-12-07: a wider doc class, checked for
claims only (the Amendment at the end).

## Context

The identity docs drifted from the code more than once. The 2026-06 design
docs described an RFC 8693 user exchange (`exchangeV2`, `subject_token`) and
said a run acted "as the user" on paths where the downstream principal was in
fact the agent. They marked legs `PENDING-LIVE-VERIFICATION` with nothing an
operator could fill in, and called paths "unwired" that a configuration key
switched on. Issue #42 lists the docs that readers rely on for security
review: the host auth doc, the data-handling notes, the identity-chain
sequence doc, the team security doc, the Entra provisioning runbook and the
superseded spike-4 doc.

The redesign ([ADR-0093](0093-per-agent-entra-identity.md) to
[ADR-0105](0105-a-resume-slice-fails-closed-when-the-admitted-authority-drifted-from-the-boot-catalog.md))
changes what those docs must say: no user
token exchange, per-capability `app` or `delegated` authority, custody that
holds the delegated refresh credential without rotating it, and a password
reset that does not revoke that credential (decision D3). FR-042 requires the
docs to agree with the code and to keep four status axes apart:
Implemented, Configured, Deployed and Live-verified. They must never claim
live status without evidence. SC-009 sets the bar at zero docs that say an
`app` path acts "as the user", call a live-on-config path unwired, or carry
`PENDING-LIVE-VERIFICATION` without an evidence template.

A reviewer reading a diff misses a reintroduced phrase easily, and the
repository cannot observe deployment or live verification. Deployed and
Live-verified status therefore has to be tied to an artifact an operator
produces, not to the author's say-so.

## Options Considered

1. **Executable doc-lint run by `scripts/verify.sh`**
   - Pros: every verify run checks the claims, and a reintroduced claim fails
     the build with the reason attached. The banned-claim table and the
     evidence rule sit in one reviewed file. A pure core is easy to test with
     fixtures.
   - Cons: pattern matching over prose has false positives and negatives, and
     each entry needs an exemption or careful wording. The banned literals
     (`subject_token`, the token-exchange grant URN) must appear in the script,
     which collides with the INV-1 lint rule.

2. **A review checklist for identity docs**
   - Pros: costs nothing to adopt and catches meaning the patterns cannot.
   - Cons: it drifts. Checklists depend on a reviewer remembering them, and
     the history behind FR-042 is exactly that kind of drift. It cannot stop a
     "Yes" in a Live-verified column. Rejected.

3. **Generate the status sections from code metadata**
   - Pros: Implemented and Configured could never disagree with the code.
   - Cons: Deployed and Live-verified are facts about an environment, so
     nothing in the code can produce them. The generator would be a second
     source of truth for prose, out of proportion to the problem. Not pursued.

## Decision

**A pure doc-lint, `scripts/check-identity-docs.ts`, checks every issue #42
doc on each `scripts/verify.sh` run, next to the doc-link check.**

- **Shape.** The functional core is pure:
  `lintIdentityDoc(path, text): readonly Problem[]`, plus
  `lintIdentityDocSet(readDoc)` over the fixed list `IDENTITY_DOCS` and
  `runCli(readDoc)`, which returns either exit 0 with one stdout line or
  exit 1 with the problem report for stderr. `Problem`
  is a closed union, rendered by an exhaustive `describeProblem`. Only the
  `import.meta.main` shell reads files and exits. Tests live in
  `scripts/__tests__/check-identity-docs.test.ts`.
- **Wiring.** `bun run check:identity-docs` is the one gate over the real
  doc set. `scripts/verify.sh` runs it right after `bun run check:docs`
  (`scripts/check-doc-links.ts`), and so does the static-checks job of
  `.github/workflows/verify.yml`. `scripts/__tests__/verify-shell.test.ts`
  and `scripts/__tests__/verification-workflows.test.ts` pin both steps. The
  test suite drives the rules with fixture markdown and does not re-lint the
  real docs.
- **Status matrix.** Each doc must contain a table with the columns
  Implemented, Configured, Deployed and Live-verified, and the table needs at
  least one data row. A Deployed or Live-verified cell is either "No" (detail
  may follow) or "Yes" with a link to an evidence record. An evidence record
  is a filled copy of `docs/runbooks/identity-live-verification-evidence.md`,
  named `identity-live-verification-evidence-[<deployment>-]<YYYY-MM-DD>.md`
  with a real calendar date. The bare template is not evidence, and any other
  wording is refused.
- **Pending marker.** `PENDING-LIVE-VERIFICATION` is allowed only in the same
  block or table cell as a link to the evidence template.
- **Banned claims.** `BANNED` is a declared table of patterns, each with its
  reason and an optional exemption tested against the claim's own sentence.
  It covers "as the user/human/initiator" outside a `delegated` or
  on-behalf-of sentence, `exchangeV2`, `subject_token`, the RFC 8693 grant
  URN, a password change or reset that revokes the delegated credential (D3),
  a refresh credential that rotates unless the sentence negates it, and
  "unwired".
- **Path statements (AS-031).** A doc that describes the `app` path must
  state that the downstream principal is the agent identity and that the human
  is recorded for attribution only. A doc that describes the `delegated` path
  must state that Entra authorizes the user through the agent identity.
- **Hop tables (AS-032).** In `packages/host/docs/identity-chain-sequence.md`,
  each chain section (agent, `app`, `delegated`) needs a per-hop token table
  with no empty Issuer, Subject, Authorized party, Audience, Holder or
  Verifier cell. Each such table needs at least one hop row: a header alone
  documents no hop.
- **Prose model.** The lint reads markdown the way it renders. A hard-wrapped
  paragraph, list item or block quote is one block, so a claim split across
  lines is still found. Fenced code is skipped by the prose rules.
- **INV-1 exemption.** The banned strings stay plain literals so a reader can
  see what is banned. `.claude/linter/rules/inv-1-no-rfc8693-token-exchange.json`
  excludes this one script by exact path. Assembling the patterns from
  fragments was rejected because it hides the intent.

## Consequences

**Positive:**
- A doc cannot claim Deployed or Live-verified without linking a dated
  evidence record. The repository says "No evidence recorded" until an
  operator fills the template (FR-041, FR-042).
- The deleted user exchange, the "as the user" framing of `app` runs, the D3
  misconception and refresh-credential rotation fail verify if they return.
  The failure message gives the reason and the decision or requirement
  behind it: an ADR, D3, AS-031 or SC-009.
- A new banned claim is one table entry with a reason. A new identity doc is
  one entry in `IDENTITY_DOCS`, and a missing doc is itself a problem.

**Negative:**
- The lint checks the docs' shape and wording. It does not read the code, so
  a doc can still cite a wrong file path or test name in an Implemented cell.
  The doc-link check and review cover that, not this script.
- Pattern matching is approximate. Authors sometimes have to rephrase correct
  prose or rely on a sentence-scoped exemption, and a determined paraphrase
  can still slip through.
- The INV-1 rule carries a path exemption that must move if the script
  moves.
- Only the listed docs are checked. A new identity doc outside
  `IDENTITY_DOCS` is unchecked until someone adds it.

## Amendment — a wider doc class, checked for claims only (2026-12-07)

**Status:** Accepted. Widens the doc set and the banned-claim table above; the
rules for the issue #42 docs are unchanged.

The issue #42 review found drift in docs the lint did not read: the root
`README.md`, `packages/host/README.md` and `packages/host/docs/deployment.md`
still described the deleted Keycloak token exchange, and spikes 1 to 3 carried a
bare `PENDING-LIVE-VERIFICATION`. Those docs describe identity in passing and
carry no status, so a status matrix would be ceremony.

- **Doc classes.** Each doc has a class (`DocClass`), and the class is the
  one statement of the rules the doc owes: `claims-doc` (banned claims and
  the pending marker only), `status-doc` (the issue #42 list; every rule
  above but the hop tables) and `sequence-doc` (what a status doc owes, plus
  the hop tables). `lintIdentityDoc` and the status-matrix test behind
  `STATUS_DOCS` (the CLI summary's count) both match on `DocClass`
  exhaustively, so a new class is a compile error until both say what it
  owes.
- **The class is derived from the path.** A class is never stored beside a
  path. `docClassOf(path)` derives it: `SEQUENCE_DOC` is the sequence doc
  before anything else is read, and every other doc takes its class from
  `LISTED_DOCS`, a record keyed by path, so a path is listed once (a
  repeated key does not compile). Listing the sequence doc under another
  class therefore changes nothing: it keeps its hop tables, and the doc set
  (`IDENTITY_DOCS`, derived from the sequence doc and the record) names it
  once. `lintIdentityDoc(path, text)` takes an `IdentityPath`, the sequence
  doc or a listed path, so a path outside the set does not compile. It is
  still pure.
- **The markdown scanner is its own module.** How markdown renders (blocks,
  GFM tables, sections and code spans) is `scripts/markdown-blocks.ts`, with
  conformance tests of its own in `scripts/__tests__/markdown-blocks.test.ts`.
  The lint reads every doc through it and holds only the rules.
- **Claims docs.** They are `README.md`, `packages/host/README.md`,
  `packages/host/docs/deployment.md`, `CONTEXT.md` and spikes 1 to 3. Spike 4
  stays a status doc, which owes the claim rules too.
- **New banned claims.** "Keycloak/realm/standard token exchange", unless its
  sentence is negative or historical (no, never, deleted, removed, history,
  historical, replaced, superseded); and the file names of the deleted
  modules (the Keycloak broker, the Entra WIF hop, the subject-token registry
  and the Keycloak token endpoint's HTTP adapter), with no exemption: a doc
  names what replaced them.
- **Code is not a claim.** Each banned entry declares what it reads: the whole
  text, or prose only. "unwired" reads prose only: inline code spans are
  blanked first, and the pattern does not match inside an identifier or file
  name, so `createUnwiredMintPath` and `unwired-mint-path.ts` are true code
  references, not the claim. A prose entry is built only by `proseBan`, which
  writes that identifier guard into the pattern, and the tests hold every
  prose entry to one corpus of code spans, identifiers and file names. Every
  other entry is built by `allTextBan` and still reads code spans, so no
  entry spells what it reads by hand.

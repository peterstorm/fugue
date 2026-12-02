# Retro: agent identity redesign (whole run, Waves 1–18)

Spec `.claude/specs/2026-11-24-agent-identity-redesign/spec.md`; plan `.claude/plans/2026-11-24-agent-identity-redesign.md`; tracking issue peterstorm/fugue#71 (redesign #42). Run 2026-11-24 → 2026-12-02.

## Facts

From `helper retro-facts` and `helper orchestration status`:

- 18 Waves completed. 18 Wave Gate runs completed and 40 abandoned for fixes. 58 Task reopenings, 6 tests-only.
- 21 retries and 0 escalations. 17 infrastructure blocks: 9 in W1, 2 in W2, 4 in W4, 2 in W14.
- About 25 plan edits, plus 1 spec-trace amendment (W13).
- Advisories: 144 fixed, 76 deferred, 18 dismissed. 0 surviving criticals at any completed gate.
- The engine revision moved 11 times under the run.
- Every Wave crossed a retro threshold (repeated gate runs, reopenings or plan change). No per-Wave retros were run, so this whole-run retro covers them.

Attempt failure kinds:

| Failure kind | Count | Tasks |
|---|---|---|
| `reservation-reclaimed` | 11 | T1–T3, T4, T6, T12, T22, T29, T76, T37, T86 |
| `proof:red-then-green-unproven:red-missing` | 8 | T10, T12, T17, T21, T24, T25, T37, T38 |
| `proof:red-then-green-unproven:implementation-write-missing` | 3 | T5, T35, T37 |
| `proof:declared-artifact-not-changed` | 3 | T33, T35, T43 |
| `implementation-observation-unavailable` and `task-byte-scope-unavailable` | 3 each | T1–T3 (W1) |
| `proof:new-tests-not-observed` | 2 | T4, T7 |
| `proof:declared-artifact-contract-violated` | 1 | T86: `ManifestAuthority` re-listed variants of the frozen unions `BrokeringNow` and `RunAuthorityRefusal` |
| `proof:untrusted-regression-tests-failed` | 1 | T88 |

## Findings

### HIGH: docs and ADRs state code facts and cross-references that nothing checks
- **Evidence:**
  - W16: T40 claimed that no Task assigned ADRs 0097–0105, which was false.
  - W18 gate `wave18-20261202a`: 8 of 13 ADR Tasks reopened. They had internal contradictions (T44 INV-6, T56 "one place only") and code mismatches (T51 429 row, T49 custody-unopenable, T52 audit failure path). Siblings were cited by number with no link, because the ADRs were written in parallel.
  - The ADR writers found six sealed-doc lines in `auth.md` and `team-security-and-capabilities.md` that contradict the code, plus a missing "Amended by" pointer on ADR 0059. This needed the user-approved T89.
  - 21 bare `ADR NNNN` references are still unlinked in 0093–0105.
  - `scripts/check-doc-links.ts` checks only the shipped package docs (21 files), not `docs/adr/`.
- **Class:** Prose that asserts a code fact (an order, a mapping, a failure path) or a cross-reference is checked only by an LLM reviewer. Each miss costs a full gate cycle. The same class appeared in W15–W17 doc Tasks.
- **Prevention test:** a lint over `docs/adr/` for unlinked ADR references, and for broken successor and Status pointers, would have caught the sibling-link and pointer half. Code-fact drift needs the claims pinned by tests, as AS-029 now pins supersession. This is a **patch** for the fact half; the root fix is to generate or test-pin enumerations such as precedence orders and classifier tables.
- **Fix tier:** 2 (deterministic check).
- **Destination:** project change, proposed below and not yet applied:
  1. extend `check-doc-links` (or `check-identity-docs`) to `docs/adr/`, flagging a bare `ADR NNNN` with no link;
  2. add a property or snapshot test asserting that the pass-1 precedence and the token-endpoint classifier rows quoted in `auth.md` and ADRs 0099 and 0101 match `run-authority.ts` and `token-endpoint-error.ts`.

### HIGH: the red-then-green order is judged only at stop
- **Evidence:** 11 attempts failed on `red-missing` or `implementation-write-missing` (table above). T37 lost both of its attempts to this class.
- **Class:** The TDD-order proof gives feedback only after all the work is done, so one skipped red run costs a whole attempt.
- **Prevention test:** a hook on the first implementation write of an attempt with no trusted red run would have flagged all 11 at the moment of the mistake.
- **Fix tier:** 1/2 (engine hook).
- **Destination:** Loom issue peterstorm/loom#298.

### MEDIUM: implementation reservations reclaimed under live agents
- **Evidence:** 11 `reservation-reclaimed`. W1 also had observation and byte-scope unavailable on T1–T3, for 9 infrastructure blocks.
- **Class:** Reservation liveness is a TTL, not the agent's liveness. Long opus attempts outlive it.
- **Prevention test:** a heartbeat or roster-based liveness check would have prevented all 11, assuming they were TTL reclaims. The kind does not record the cause, which is itself a missing-information finding.
- **Fix tier:** 1.
- **Destination:** Loom issue peterstorm/loom#301 (related: #248, #226).

### MEDIUM: a declared file's pinning test was missing from the Task's file list
- **Evidence:** T33, T35 (W13) and T43 (W17) failed with `proof:declared-artifact-not-changed`. `scripts/verify.sh` is pinned by `scripts/__tests__/verify-shell.test.ts`, which was not in T43's list. The fix needed `rescope-task` and a retry.
- **Class:** Decompose omits the test that pins a declared artifact.
- **Prevention test:** a population-time path-reference scan would have caught T43. Whether it would have caught T33 and T35 is unverified.
- **Fix tier:** 2 (population-time validation).
- **Destination:** Loom issue peterstorm/loom#300.

### MEDIUM: a reviewer payload omitting its own prior Finding is accepted
- **Evidence:** In `wave18-20261202b`, the T49 silent-failure-hunter returned an empty `prior_findings`. It was accepted, with only `wave-review-prior-not-assessed` on stderr, and the fixed Finding came back as an advisory. I verified it by hand (ADR 0095 lines 120 and 165; `run-custody-cell.ts:74`) before approving.
- **Class:** An incomplete reviewer payload is treated as complete.
- **Prevention test:** refusing and retrying the slot would have caught it.
- **Fix tier:** 1.
- **Destination:** Loom issue peterstorm/loom#299.

### MEDIUM: Wave Gate start and resume block the orchestrator
- **Evidence:** Every gate start needed `setsid nohup … &` plus `pgrep` polling to stay under the 10-minute tool timeout. The Bash guard refused mixed state-read and `sleep` chains, and once refused `resume` called through a shell-variable CLI path.
- **Class:** Tool economy: blocking engine calls under a harness timeout.
- **Fix tier:** 1.
- **Destination:** extended peterstorm/loom#257.

### HIGH: the Wave Gates' completion suite never ran the Redis-gated tests
- **Evidence:** After the run, `scripts/verify.sh` against a real Redis failed 6 host tests that every Wave Gate had passed:
  - `pr53-repair-regression.test.ts` booted the host with a hand-written `HostConfig` literal that lacked the identity fields, so `planKeycloakLeg` read an undefined `KEYCLOAK_AGENT_CLIENT_CREDENTIALS`.
  - `integration/mapped-process-resume.test.ts` (5 tests) parsed the checkpoint key as the bare framework checkpoint, not the CT-5 `{checkpoint, approvals}` envelope.

  Both are `describe.skipIf(!REDIS_URL)`. The gates ran without `REDIS_URL`, so they skipped silently in all 18 Waves. CI provides Redis and would have failed on the PR.
- **Class:** The gate's verification is weaker than CI's when a test category depends on infrastructure the gate does not provision. A skip counts as a pass.
- **Prevention test:** a completion suite that runs `bun run check:verification-prerequisites` first, which refuses an empty `REDIS_URL` (as `verify.sh` does), or that starts a disposable Redis as `verify.yml` does, would have caught both in the Waves that broke them (W5 config contract, W14 CT-5 envelope).
- **Fix tier:** 2.
- **Destination:**
  - project change, applied: both tests fixed, the config now built through `parseHostConfig` and the checkpoint read through the envelope;
  - the Verification Manifest should include the prerequisite check, or provision Redis, before the next orchestration.

### LOW: the project-wide lint baseline has drifted, so `scripts/verify.sh` fails as a whole
- **Evidence:** `bun run lint` reports 35 violations and 30 stale baseline entries.
  - The violations are in ADRs 0053–0060, 0073 and 0074, `azure-bot-hitl-provisioning.md`, `lossless-json.ts` and `delegated-continuation.acceptance.test.ts`.
  - The stale entries include `docReferences.externalNames` PENDING-LIVE-VERIFICATION and the `service-account-fugue-agent-*` names.
  - Each Wave Gate's scoped lint passed.
- **Class:** Gate lint is scoped to the Wave's files. Whole-project drift, including deletions that make baseline entries stale, is never gated.
- **Fix tier:** 2. Either the completion suite runs the whole-project lint, or a final-Wave gate step does.
- **Destination:** project change (refresh the baseline and fix the 35). Deferred to after orchestration, because the orchestrator cannot edit while the graph is live.

### LOW: contract revisions left stale skeleton markers, and CT-3 lacks an arm
- **Evidence:** Status lists `delegation-establishment.ts`, `run-authority-lifecycle.ts`, `custody-release.ts` and `delegated-custody.ts` as stale against CT-3 revision 1, and `acquisition-fault.ts`, `federated-assertion.ts` and `token-endpoint-error.ts` as stale against CT-2 revision 1. CT-3 still has no failed-before-decision arm.
- **Destination:** deferred. A contract revision is the user's call.

## Applied

- Opened Loom issues #298 (red-then-green feedback), #299 (prior-Finding omission), #300 (pinning test missing from file list) and #301 (reservation liveness).
- Extended #257 (blocking start and resume).
- Project changes (ADR link lint, doc-fact pinning tests, lint baseline refresh) are proposed, not applied. They wait for the user's approval.

## Post-run follow-up (2026-12-02)

- The lint findings are fixed. The 17 violations were dangling references to deleted or renamed code:
  - historical ADRs 0053, 0054, 0057, 0060, 0073 and 0074 now mention them as prose;
  - the HITL runbook now names `recordApproval` and the current section anchors;
  - comments in `lossless-json.ts` and the CT-3 acceptance test were corrected.
- 15 stale duplicate-block baseline entries and 15 stale `docReferences.externalNames` were pruned.
- `bun run lint` is clean.
- The two Redis-gated test files are fixed (HIGH finding above).
- `scripts/verify.sh` passes in full against a disposable Redis.

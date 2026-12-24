# PR #144 remediation

- Branch: `fix/ioredis-5.11-types`. Scope: every file changed against `origin/main` at the reviewed commit.
- Review run: `.claude/reviews/review-and-fix-runs/ioredis-r1` (no criticals, none refuted)
- Policy run: `ioredis-p1`, digest ``

## The fix

Most findings had one cause: the password warning kept its own copy of ioredis's URL rules, which had drifted from the driver. The host now reads the options of a lazy ioredis client, which opens no connection, and a pure rule decides over the parsed target. CI also checks the framework on the oldest supported ioredis.

## Advisories

| Finding | Decision | Reason |
|---|---|---|
| code-reviewer-1 | accepted | The host now asks the installed driver what it will dial, so the copied URL rules, and this difference, are gone. |
| code-reviewer-2 | accepted | The changelog names the spellings ioredis 5.11 accepts and says what happens to others. |
| code-reviewer-3 | accepted | The changelog names the spellings ioredis 5.11 accepts and says what happens to others. |
| code-reviewer-4 | accepted | The host now asks the installed driver what it will dial, so the copied URL rules, and this difference, are gone. |
| silent-failure-hunter-1 | accepted | The host now asks the installed driver what it will dial, so the copied URL rules, and this difference, are gone. |
| silent-failure-hunter-2 | accepted | The reading follows whichever ioredis is installed, so the supported range can stay. |
| pr-test-analyzer-1 | accepted | A fixed test reads the scheme-less IPv6 form through the real driver. |
| pr-test-analyzer-2 | accepted | A fixed test covers the form, and the driver's own reading is used. |
| pr-test-analyzer-3 | accepted | Both orders are tested through the real driver. |
| pr-test-analyzer-4 | accepted | CI's oldest-version step now also installs ioredis 5.10.1, type-checks the framework and runs the queue tests on it. |
| type-design-analyzer-1 | accepted | Host and port are now required in the parsed connection. |
| type-design-analyzer-2 | accepted | The host now asks the installed driver what it will dial, so the copied URL rules, and this difference, are gone. |
| comment-analyzer-1 | accepted | The host now asks the installed driver what it will dial, so the copied URL rules, and this difference, are gone. |
| comment-analyzer-2 | accepted | The host now asks the installed driver what it will dial, so the copied URL rules, and this difference, are gone. |
| comment-analyzer-3 | accepted | The sentence is gone from the changelog. |
| comment-analyzer-4 | accepted | The generator and its comment are gone; a fixed test covers credentials without a scheme. |
| architecture-tech-lead-1 | accepted | The host now asks the installed driver what it will dial, so the copied URL rules, and this difference, are gone. |
| architecture-tech-lead-2 | accepted | The host now asks the installed driver what it will dial, so the copied URL rules, and this difference, are gone. |
| architecture-tech-lead-3 | accepted | The reading follows whichever ioredis is installed, so the supported range can stay. |
| architecture-tech-lead-4 | accepted | Done as proposed: the shell reads the driver's options, and the domain rule decides over a small parsed target without the password. |
| code-simplifier-1 | accepted | The function is deleted. |
| code-simplifier-2 | accepted | The host now asks the installed driver what it will dial, so the copied URL rules, and this difference, are gone. |

## Change Gate

Expected exception: `typecheck` is undecided for test files under `packages/host/src/__tests__`, which have no tsconfig of their own; `typecheck:scripts` compiles them.

## Validation

Type check, lint, docs check, all framework and host suites, suites against real Redis, the queue tests on BullMQ 5.76.6 with ioredis 5.10.1, `fugue-dags` type-checked with the fix, the approval flow, and Loom's Change Gate.

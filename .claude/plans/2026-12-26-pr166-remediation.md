# PR #166 remediation

- Branch: `feat/bot-certificate-81`. Scope: every file changed against `origin/main` at `4c6b6cb6`.
- Review run: `pr166-r1` under `.claude/reviews/review-and-fix-runs`, seven reviewers. No criticals.
- Policy publication: `{"locator":"/home/peterstorm/dev/agentic/fugue-bot-cert-81/.claude/reviews/review-and-fix-runs/pr166-p1","runId":"pr166-p1","dispositionDigest":"756e49573a5d792b5b0947847ab8264afc9192672478ccd2d70a06cffa270196"}`

## The fix

- One domain function decides which credential the bot has, for the config check and the transport selection.
- One pure function finds the certificate that is valid now: the start of validity counts, a renewal beside an old one works, and a damaged certificate is named as such.
- A sign-in that Entra refuses names its error codes. The parser is the one the Entra token endpoint used, moved to the domain.
- A test keeps one bot running over a replaced certificate.
- The ADR and the runbook say when a replaced or broken file is noticed, and that Entra's acceptance shows at the first sign-in only.

## Advisories

| code-reviewer-1 | accepted | The runbook's table says exactly one of certificate and password. |
| silent-failure-hunter-1 | accepted | The failure names the OAuth code and Entra's numeric codes, never the text. |
| silent-failure-hunter-2 | accepted | A certificate block that cannot be read has its own fault. |
| pr-test-analyzer-1 | accepted | A connector test asserts the expiry warning on a sign-in. |
| pr-test-analyzer-2 | accepted | The same test keeps one connector over a replaced file and compares the thumbprints. |
| pr-test-analyzer-3 | accepted | The traditional RSA key block is an accepted case. |
| type-design-analyzer-1 | accepted | One domain function reads the credential; the config check and the selection both use it. |
| type-design-analyzer-2 | accepted | The certificate type is branded and has one maker. |
| type-design-analyzer-3 | accepted | A certificate without finite dates is unreadable. |
| type-design-analyzer-4 | accepted | A certificate that is not valid yet is refused, with five minutes for clock skew. |
| type-design-analyzer-5 | accepted | The valid certificate that lasts longest is chosen. |
| type-design-analyzer-6 | accepted | Content, file and signing faults are separate unions. |
| type-design-analyzer-7 | accepted | The proof returns the typed fault with its path. |
| comment-analyzer-1 | accepted | Same defect as code-reviewer-1. |
| comment-analyzer-2 | accepted | Both rows name the credential, not the password. |
| comment-analyzer-3 | accepted | The step says to restart or wait first, then check the card. |
| comment-analyzer-4 | accepted | The ADR says what createHost does before the refusal. |
| comment-analyzer-5 | accepted | The boot-order comment and the test header say the same. |
| comment-analyzer-6 | accepted | The comment is about the file; acceptance by Entra shows at the first sign-in. |
| comment-analyzer-7 | accepted | The ADR says cards fail from the next sign-in. |
| comment-analyzer-8 | accepted | Fixed by the brand. |
| architecture-tech-lead-1 | accepted | Same defect as type-design-analyzer-1. |
| architecture-tech-lead-2 | accepted | The module offers a check and a proof over the credential, both with the typed fault. |
| code-simplifier-1 | accepted | tryCatch replaces the local helper. |
| code-simplifier-2 | dismissed | createHost is at the project's 50-line limit, so the check cannot stand inline there. |
| code-simplifier-3 | accepted | The test uses the fixture's replace. |

## Validation

Host tests in three shards, script tests, both type checks, lint, doc links, Loom's Change Gate, and a live sign-in on the trial tenant.

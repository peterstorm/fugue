# PR #165 remediation

- Branch: `fix/audit-cross-spawn`. Scope: every file changed against `origin/main` at `58c04c08`.
- Review run: `pr165-r1` under `.claude/reviews/review-and-fix-runs`, three reviewers. No criticals.
- Policy publication: `{"locator":"/home/peterstorm/dev/agentic/fugue-audit-1226/.claude/reviews/review-and-fix-runs/pr165-p1","runId":"pr165-p1","dispositionDigest":"373902eb0d65a6a25e44c5aa714843882ba257a347163f271f9cc0d6f9cd40b9"}`

## The fix

- The audit notes say where each vulnerable version comes from and when its override can go.
- The zod range test covers the override.

## Advisories

| code-reviewer-1 | accepted | The comment names each override's source and its own drop condition. |
| architecture-tech-lead-1 | accepted | Same defect as code-reviewer-1. |
| architecture-tech-lead-2 | accepted | The zod range test now reads the root's override and holds it to the packages' range. |

## Validation

Script tests, their type check, lint, doc links and Loom's Change Gate.

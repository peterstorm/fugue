# PR #167 remediation

- Branch: `feat/approver-groups-81`. Scope: every file changed against `origin/main` at `c1803e87`.
- Review run: `pr167-r1` under `.claude/reviews/review-and-fix-runs`, seven reviewers. No criticals.
- Policy publication: `{"locator":"/home/peterstorm/dev/agentic/fugue-approver-groups-81/.claude/reviews/review-and-fix-runs/pr167-p1","runId":"pr167-p1","dispositionDigest":"2d45f286c7d3583273474b76e142d0587e80ad7d5f8b95d57667f25b80f6e9f0"}`

## The fix

- The two approver settings are parsed into one source: groups with the tenant endpoint they are read through, or the list. Both at once cannot be written after the parse.
- A tenant's token endpoint has its own parser. It accepts a tenant id or a domain name, refuses every shared sign-in in any spelling, and never throws.
- The group map is branded with non-empty team lists, and a person with no team is no approver in either adapter.
- A token Graph refuses is dropped. A failed connection is logged with its code, and the clicker is told whom to turn to.
- Found beside it: the review page's address check threw on a malformed URL in the same way. It is a config refusal now.

## Advisories

| code-reviewer-1 | accepted | The token endpoint is parsed by a total function, so a malformed one is a config issue and never a throw. |
| code-reviewer-2 | accepted | The same parser accepts only a GUID or a domain name as the tenant, so every shared authority is refused in any spelling. |
| silent-failure-hunter-1 | accepted | The failure names the error's code beside its name, never its message. |
| silent-failure-hunter-2 | accepted | The reply says whom to tell when it keeps happening. |
| pr-test-analyzer-1 | accepted | Tests use a fetch that settles only when its signal aborts, for the sign-in and for Graph. |
| pr-test-analyzer-2 | accepted | A test asserts the boot warning for a rejected list key. |
| pr-test-analyzer-3 | accepted | The parser's test names every shared authority. |
| type-design-analyzer-1 | accepted | The map is branded, its team lists are non-empty tuples, and the parser is its only maker. |
| type-design-analyzer-2 | accepted | The two settings are parsed into one union, which the host config carries as it carries the observability plan. |
| type-design-analyzer-3 | accepted | The group lookup takes a parsed tenant endpoint. |
| type-design-analyzer-4 | accepted | Same defect as code-reviewer-2. |
| type-design-analyzer-5 | accepted | An approver has at least one team; both adapters answer undefined for none. |
| comment-analyzer-1 | accepted | The reason names the thrown error, not its message, so the comment holds. |
| comment-analyzer-2 | accepted | The comment names both settings. |
| comment-analyzer-3 | accepted | Fixed by the brand. |
| comment-analyzer-4 | accepted | The runbook points to the group lookup too. |
| comment-analyzer-5 | accepted | The script's header names both settings. |
| comment-analyzer-6 | accepted | The ADR says that only an unusable key was a warning. |
| architecture-tech-lead-1 | accepted | Same defect as type-design-analyzer-2. |
| architecture-tech-lead-2 | accepted | Same defect as type-design-analyzer-3. |
| architecture-tech-lead-3 | accepted | Same defect as type-design-analyzer-1. |
| architecture-tech-lead-4 | accepted | A token that Graph refuses with 401 or 403 is dropped, so the next click signs in again. |
| code-simplifier-1 | accepted | One shared helper reads a body as JSON for both Graph callers. |
| code-simplifier-2 | accepted | The variant is declared once, beside the port. |
| code-simplifier-3 | accepted | Same defect as code-reviewer-2. |

## Validation

Host tests in three shards, script tests, both type checks, lint, doc links, Loom's Change Gate, and a lookup of a member and an outsider in the trial tenant.

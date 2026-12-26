# PR #163 remediation

- Branch: `feat/card-updates-158`. Scope: every file changed against `origin/main` at `a00d4331`.
- Review run: `pr163-r1` under `.claude/reviews/review-and-fix-runs`, seven reviewers. No criticals.
- Policy publication: `{"locator":"/home/peterstorm/dev/agentic/fugue-card-updates-158/.claude/reviews/review-and-fix-runs/pr163-p1","runId":"pr163-p1","dispositionDigest":"3ce936f527dfe85e9bf67293c9999c021343f304f2e611218e2e2218f46eda57"}`

## The fix

- The review card store writes only over what it read, and starts over when that changed. A taken message is never stored again.
- A resumed slice shows a Teams decision on the cards its click left, which happens when the host stopped in between.
- An unreadable answer to a send, and a click whose card update throws, are logged with their cause.
- The docs say what a webhook card does.

## Advisories

| code-reviewer-1 | accepted | Every store write is a compare-and-set that starts over, so taken messages are never stored again. |
| silent-failure-hunter-1 | accepted | The resumed slice now shows a Teams decision on whatever cards its click left. |
| silent-failure-hunter-2 | accepted | An unreadable answer is logged with its cause and conversation. |
| silent-failure-hunter-3 | accepted | The click's card update catches and logs with the run and node, and the cards log through logWithoutThrowing. |
| pr-test-analyzer-1 | accepted | The wiring test now shows a decision through both the notifier and the inbound handler's cards. |
| type-design-analyzer-1 | dismissed | With atomic takes a card stays kept only when Redis fails the take, which is logged. A click before the card is kept is answered not-pending, and a duplicate exists only while the same decision is stored. A passage id would guard no other case. |
| type-design-analyzer-2 | accepted | Same defect as code-reviewer-1. |
| type-design-analyzer-3 | accepted | Same defect as silent-failure-hunter-1: what is still kept now decides it. |
| comment-analyzer-1 | accepted | The row says a webhook card, or one that could not be edited, keeps the acting principal. |
| comment-analyzer-2 | accepted | The sentence is limited to the bot transport and names the webhook. |
| comment-analyzer-3 | accepted | The contract now holds: each message goes to one taker. |
| comment-analyzer-4 | accepted | The write is atomic and the comment is gone. |
| architecture-tech-lead-1 | accepted | Same defect as silent-failure-hunter-1; the rule sits in the review cards module as finishClick. |
| architecture-tech-lead-2 | accepted | Same defect as code-reviewer-1. |
| code-simplifier-1 | accepted | ShownDecision is declared once, in card.ts. |
| code-simplifier-2 | dismissed | That helper lives under src/__tests__, which the TypeScript project holding these tests excludes, so importing it does not compile. The fixture is one line over the production parser. |
| code-simplifier-3 | accepted | One warningLogger in the shared fixtures. |

## Validation

Type checks (host with tests), lint, doc links, the full host suite and Loom's Change Gate. The framework is untouched but for its changelog.

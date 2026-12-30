# PR #206 remediation

Branch `feat/telegram-review`. Source reviews: `run.pr206-r1-1` and `run.pr206-r1-2`, all seven reviewers, the branch in two parts because of its size. Policy runs `run.pr206-p1` and `run.pr206-p2`. Nothing was refuted.

## Critical

`comment-analyzer-1` (part 1), upheld by three of three verifiers: repaired, group `group.one-opening`, check `project:host-test`.

- Root cause: a press token named a run and a node, not the opening of the gate it was made for, and was taken away only through a kept message.
- Invariant: a button decides only the opening it was sent for. The decision is written while the pending marker holds that opening's id, in one transaction.
- Historical RED: with the opening dropped from the write, the four tests of a gate opened again in `review-flow.test.ts` and the opening test in `redis-stores.test.ts` fail.
- Sibling, not repaired: a Teams bot card names run and node only, as before this branch. Reported to the owner as a follow-up.

## Advisories

All 54 are accepted.

| Part | Finding | What was done |
|---|---|---|
| 1 | code-reviewer-1 | Same cause as the critical: a button now decides one opening of its gate, so tokens need no revoking. ADR, comments and data-handling follow. |
| 1 | silent-failure-hunter-1 | The tests assert each log line and its cause. |
| 1 | pr-test-analyzer-1 | Added: failure, success, failure waits one second each time. |
| 1 | pr-test-analyzer-2 | Added: the real wait ends when the host stops. |
| 1 | pr-test-analyzer-3 | Added. |
| 1 | pr-test-analyzer-4 | The standby host now handles a press that was held. |
| 1 | type-design-analyzer-1 | The settings are parsed once onto HostConfig, and one module, hitl/notifier-transport.ts, chooses the transport for the host and the queue. |
| 1 | comment-analyzer-2 | It now says handled. |
| 1 | comment-analyzer-3 | The row names the two transports that close messages. |
| 1 | comment-analyzer-4 | Titles say press id. |
| 1 | architecture-tech-lead-1 | The settings are parsed once onto HostConfig, and one module, hitl/notifier-transport.ts, chooses the transport for the host and the queue. |
| 1 | code-simplifier-1 | Titles say press id. |
| 2 | code-reviewer-1 | Same cause as the critical: a button now decides one opening of its gate, so tokens need no revoking. ADR, comments and data-handling follow. |
| 2 | code-reviewer-2 | A message that fits is whole. In a longer one long lines are shortened, then the output, and it says where to read all of it. The fit check measures the text itself, and the guide and comments say this. |
| 2 | code-reviewer-3 | The guide says which presses are audited; a press on a closed review now is one of them. |
| 2 | code-reviewer-4 | The process is killed when the host does not come up. |
| 2 | silent-failure-hunter-1 | Same cause as the critical: a button now decides one opening of its gate, so tokens need no revoking. ADR, comments and data-handling follow. |
| 2 | silent-failure-hunter-2 | Same cause as the critical: a button now decides one opening of its gate, so tokens need no revoking. ADR, comments and data-handling follow. |
| 2 | silent-failure-hunter-3 | There is no revocation left to fail. |
| 2 | silent-failure-hunter-4 | The presser is told, and a throw from that is contained. |
| 2 | silent-failure-hunter-5 | The log holds the formatted error and the run. |
| 2 | silent-failure-hunter-6 | Any end but completed or rejected fails the check. |
| 2 | pr-test-analyzer-1 | Tested: the failed edit is logged and the button decides nothing later. |
| 2 | pr-test-analyzer-2 | Added. |
| 2 | pr-test-analyzer-3 | Added. |
| 2 | pr-test-analyzer-4 | Added. |
| 2 | pr-test-analyzer-5 | Added. |
| 2 | pr-test-analyzer-6 | Added: 300 lengths past the limit, with and without a review page. |
| 2 | type-design-analyzer-1 | Same cause as the critical: a button now decides one opening of its gate, so tokens need no revoking. ADR, comments and data-handling follow. |
| 2 | type-design-analyzer-2 | The settings are parsed once onto HostConfig, and one module, hitl/notifier-transport.ts, chooses the transport for the host and the queue. |
| 2 | type-design-analyzer-3 | The wiring is a union: disabled, or a notifier with its one inbound transport, which one function starts. |
| 2 | type-design-analyzer-4 | A compile-time check covers it. |
| 2 | comment-analyzer-1 | A message that fits is whole. In a longer one long lines are shortened, then the output, and it says where to read all of it. The fit check measures the text itself, and the guide and comments say this. |
| 2 | comment-analyzer-2 | A message that fits is whole. In a longer one long lines are shortened, then the output, and it says where to read all of it. The fit check measures the text itself, and the guide and comments say this. |
| 2 | comment-analyzer-3 | A message that fits is whole. In a longer one long lines are shortened, then the output, and it says where to read all of it. The fit check measures the text itself, and the guide and comments say this. |
| 2 | comment-analyzer-4 | Same cause as the critical: a button now decides one opening of its gate, so tokens need no revoking. ADR, comments and data-handling follow. |
| 2 | comment-analyzer-5 | The guide says which presses are audited; a press on a closed review now is one of them. |
| 2 | comment-analyzer-6 | The row covers HTTP approvers and messages the host could not change. |
| 2 | comment-analyzer-7 | Same cause as the critical: a button now decides one opening of its gate, so tokens need no revoking. ADR, comments and data-handling follow. |
| 2 | comment-analyzer-8 | It says about 95. |
| 2 | architecture-tech-lead-1 | Same cause as the critical: a button now decides one opening of its gate, so tokens need no revoking. ADR, comments and data-handling follow. |
| 2 | architecture-tech-lead-2 | Narrowed, not removed: the press handler takes and edits the message at once instead of after its answer. If the resumed run is still faster, the message may name the user id instead of the name; the decision and audit are unaffected. |
| 2 | architecture-tech-lead-3 | The shared text is spans; each transport renders the code span. |
| 2 | architecture-tech-lead-4 | The reply names no card. |
| 2 | architecture-tech-lead-5 | A message that fits is whole. In a longer one long lines are shortened, then the output, and it says where to read all of it. The fit check measures the text itself, and the guide and comments say this. |
| 2 | architecture-tech-lead-6 | The settings are parsed once onto HostConfig, and one module, hitl/notifier-transport.ts, chooses the transport for the host and the queue. |
| 2 | architecture-tech-lead-7 | The wiring is a union: disabled, or a notifier with its one inbound transport, which one function starts. |
| 2 | architecture-tech-lead-8 | fetch is injected in the client and its tests. The smoke check still redirects the global one, since it runs the real host. |
| 2 | code-simplifier-1 | One match. |
| 2 | code-simplifier-2 | Built with telegramPresserIn and the parsers. |
| 2 | code-simplifier-3 | The settings are parsed once onto HostConfig, and one module, hitl/notifier-transport.ts, chooses the transport for the host and the queue. |
| 2 | code-simplifier-4 | The wiring is a union: disabled, or a notifier with its one inbound transport, which one function starts. |
| 2 | code-simplifier-5 | A message that fits is whole. In a longer one long lines are shortened, then the output, and it says where to read all of it. The fit check measures the text itself, and the guide and comments say this. |
| 2 | code-simplifier-6 | There is no revocation left to fail. |

## Validation

Host tests in three shards, lint, typecheck, both host test projects, doc links, identity docs, script tests, hitl-smoke tests, and `verify-telegram.ts` over two real hosts.

Change Gate exception: `mutation`. What survives is in test fixtures (`memory-redis.ts`, `approval-service.ts`) and in the live check `verify-telegram.ts`, whose effect only its own run over real hosts shows. Nothing survives in shipped code.

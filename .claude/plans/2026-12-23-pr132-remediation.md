# PR #132 remediation: OpenTelemetry 0.221

- Branch `fix/otel-advisories`, scope: the PR as reviewed.
- Review run: `.claude/reviews/review-and-fix-runs/ot-r1`. 0 criticals, 3 advisories, none refuted.
- Policy publication: run `ot-p1`, digest `b0ba1ca707bf6ee4429d481433c92a0aa9ae9684b25224d41680418883b2c3c6`.

## Advisories (all accepted, one cause)

- `code-reviewer-1`: the changelog claimed one set of versions, but the 2.x packages had two.
- `comment-analyzer-1`: the changelog claimed one set of versions, but the 2.x packages had two.
- `architecture-tech-lead-1`: the changelog claimed one set of versions, but the 2.x packages had two.

The fix is in the ranges, not only in the text: `core`, `resources`, `sdk-trace-base` and `context-async-hooks` are `~2.10.0`, the version `sdk-node` 0.221 pins. The framework and the SDK then load one copy. A second copy, 2.12.2, stays under `sdk-trace-web`, which Microsoft's packages bring in.

Also fixed: the changelog named the protobuf.js package in backticks, which the doc-reference lint rule refuses. CI lint failed on the reviewed head for that reason.

## Validation

All package and script tests, type check, lint, doc checks, the trace check against local HTTPS stand-ins, and the Change Gate.

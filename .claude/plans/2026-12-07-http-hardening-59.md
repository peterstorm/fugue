# HTTP hardening batch (issue #59)

Branch `fix/http-hardening-59`, worktree `~/dev/agentic/fugue-http-hardening`.

## Decisions

- **2b, caller-fault validation (user decision, 2026-12-07):** a new framework kind
  `request-rejected {nodeId, field, message}`, built by
  `frameworkError.requestRejected`. The host answers it 422 and does not count
  it as a circuit failure. `validation` stays 500: the framework uses it for
  server faults too, so `path` cannot mean "the caller is wrong".
- **2a, 5xx disclosure:** a framework error that classifies as 5xx answers a
  generic message (kind and runId kept for correlation). The detail goes to the
  operator log. This is the rule `discloseHostError` already applies to host
  errors, now applied by one pure function to both client surfaces: the sync
  run response and the failed view of GET /runs/:id.
- **7, downstream text:** `downstream-denied.reason` carries the status and the
  upstream `error.code` (bounded token), never `error.message`. The Graph
  transport logs the upstream body's code and message on an operator line.
- **1, caching:** `Cache-Control: no-store` on every response, host and supervisor.
- **3, 4, 5, 6 and the token-store note:** documented (deployment.md, auth.md,
  ADR).

## Work

1. Framework `request-rejected` (types, persisted schema, factories, format,
   retriability, CHANGELOG, authoring docs).
2. Host classifier (422, breaker-sparing) and one disclosure function for both
   surfaces; failed durable runs logged on settle.
3. Cache-Control middleware.
4. Graph reason + transport operator log.
5. Docs + ADR.
6. Review rounds, distill, PR, #59 comment.

## Review round 1 (run r59-round1: 6 reviewers, 0 critical, 9 advisory)

Fixed:
- type-design: `FrameworkErrorClass` allowed a redacted 4xx. Now a union: a
  caller status (401/403/409/422/429) is always `curated`.
- type-design + architecture: `request-rejected.field` is `NonEmptyString`
  (factory and persisted schema refuse blank).
- simplifier: server-fault carries `details?: undefined`, so both surfaces read
  `disclosure.details` without narrowing.
- type-design: GET /runs failed view typed (`FailedRunError`).
- simplifier: `AUTHORITY_UNAVAILABLE_STATUS` renamed `_CLASS` (ADR-0101 updated).
- simplifier: unused `GraphErrorCode` brand dropped.
- pr-test: retry-exhausted rooted in request-rejected pinned at 422 (mutant killed).
- architecture: `downstream-denied.reason` documented as caller-facing on the type;
  `readGraphError` is its only producer.

Dismissed:
- simplifier + architecture: classify-then-disclose and the two server-fault log
  sites. Both are pure reads of one table, their agreement is a property test,
  and the two shells log different ids and messages.

## Review round 2 (run r59-round2: 6 reviewers, 0 critical, 8 advisory)

Fixed:
- type-design: a `server-fault` disclosure's status is `ServerStatus`, and a
  client-safe one's is `CallerStatus | ServerStatus`.
- type-design: `FrameworkErrorDetails.field` keeps its `NonEmptyString` brand.
- architecture: `curatedAnswerOf` is `.exhaustive()`, with an explicit arm per
  curated kind; the redacted kinds' arm answers the generic line. The budget
  429 line is pinned by a test (ADR-0112).
- simplifier + architecture (raised in both rounds): the redact-and-log
  pairing is `discloseAndLogFrameworkError` in `hitl/diagnostic-logging.ts`,
  and both surfaces call it.
- pr-test: `withNoStore` is pinned on a response whose headers refuse `set`
  (mutant killed), and its comment is corrected: Bun does not enforce the
  Fetch guard, undici does.
- pr-test: `fetchIdentityTransports(logger).graph` is pinned to log through
  the given logger (mutant killed).

Dismissed:
- type-design: a discriminant on `FrameworkErrorDetails`. It is the public
  wire shape, and `error` (the kind) already discriminates the body.
- simplifier: the blank-field example rows beside their property. They stay
  as named documentation of the contract; no coverage is weakened.
- simplifier: a shared canary fixture. Each of the four files uses it twice,
  so one module would add an import and save nothing.

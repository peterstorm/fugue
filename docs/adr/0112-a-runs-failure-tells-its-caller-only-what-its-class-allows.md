# ADR-0112: A run's failure tells its caller only what its class allows; a DAG rejects a request with `request-rejected`

## Status
Accepted (2026-12-07). Closes issue #59 items 1 and 2, and records items 3 and 4 and the issue's dev-posture notes as operator documentation. Amends [ADR-0059](0059-capability-failure-taxonomy.md) (a Graph refusal's `reason`, recorded in its 2026-12-07 amendment) and refines the framework-error HTTP mapping of the host (the second layer of [ADR-0036](0036-layered-error-handling.md)'s layered error handling, `packages/host/src/domain/framework-error-http.ts`). Its token-store paragraph is superseded by [ADR-0113](0113-the-team-token-store-keys-its-digests-under-a-host-keyring.md). Leaves the HTTP mapping of [ADR-0101](0101-extend-the-capability-failure-taxonomy-with-authority-unavailable.md)'s `authority-unavailable` causes unchanged. Amended 2027-01-02 (#236): the admin-tenants and manifest handlers and the Graph transport's operator log now obey the same disclosure and redaction rules. Amended 2027-01-02 (#237): `GET /runs/:runId` adds `rejectionReason` and `endedAtMs` as structured fields beside the disclosed error.

## Context

A live HTTP census of a dev host (issue #59) found four things.

1. **No response carried `Cache-Control`.** `GET /dags`, `GET /runs/:runId`, the 202s with fresh run ids and every error body could be kept by a non-compliant shared cache, a proxy or a browser's history.
2. **A run's failure told the caller too much, and the wrong status.** The host answered a framework error with `formatFrameworkError(error)` as its message, at every status. That line names internal nodes (`… (node 'read-request')`), and at 500 and 503 it splices internal and downstream state: a crash's message, a retry's `lastError`, a provider's transport error. A DAG that refused the caller's request (a CVR that does not exist) could only say so with `validation`, which the host answers 500 and counts against the circuit breaker. The issue asked for a 4xx for that case.
3. **`/readiness` is unauthenticated** and returns the deployed DAG count.
4. **The invalid-bearer path is a timing and Redis-health signal.** Any bearer the admin and JWT paths do not take is hashed and resolved against the Redis token store before the 401, and a Redis outage answers 503.

A related leak sat in the capability layer: a Graph or Dataverse refusal's `downstream-denied.reason`, which the caller reads at 403, was the upstream's `error.message`, which can name a tenant, a mailbox, a resource or a policy.

The supervisor of the multi-tenant topology rendered its own `HostError` bodies with `formatHostError`, at every status, outside the `discloseHostError` authority the worker's handlers already read.

## Options Considered

**How a DAG says the caller is wrong:**
1. **Answer every `validation` 422.** One mapping change, no new kind. But the framework raises `validation` for its own faults: a fan child's output the child schema rejects, an unreadable checkpoint replay, a capability broker that returned a reserved key, a nested mapped execution, a generated body that was never implemented. Each would read as the caller's fault, and none would count against the breaker, so a broken DAG could fail every call and never open it.
2. **Keep 500 and leave the question to #74.** No change to the taxonomy. Callers keep getting 500 for their own bad requests, alert on them and retry them.
3. **Read `validation.path` as the signal.** A `validation` with a `path` would be the caller's fault. But the framework sets `path` on its own faults too: a fan's scheduling rejection carries the field it rejects (`estimator` and others, `packages/framework/src/types/fan-scheduling.ts`), and a generated unimplemented body carries `"body"` (`packages/framework/src/cli/authored-codegen.ts`). The signal would be wrong in exactly the cases it must be right.
4. **A new kind the author returns on purpose, `request-rejected`.** The author names the field at fault and writes a message for the caller. Nothing in the framework raises it.

**What a failed run tells its caller:**
1. **Keep the formatted line at every status.** Node names and internal state keep reaching the caller.
2. **Strip node names from the line.** The line's other parts (a crash's message, a retry's `lastError`) are still internal, and every new kind would need its own stripping.
3. **Decide per class.** A class the caller can act on keeps a line written for the caller. A host or DAG fault answers a generic message, and its detail goes to the operator log under the run id the body names.

## Decision

Option 4 for the kind, option 3 for disclosure, and one authority for every surface.

**`request-rejected`.** `frameworkError.requestRejected(nodeId, field, message)` (`packages/framework/src/types/error-factories.ts`) builds `{kind: "request-rejected", nodeId, field, message}`. `field` must be non-empty; the factory throws otherwise, and the persisted schema refuses an empty one. `message` is written by the DAG author for the caller. The kind is non-retriable (the same request gets the same answer) and persists and recovers like every other kind. `validation` stays a fault in the DAG's own data flow and stays 500. The kind's documentation is in `packages/framework/docs/llm-dag-authoring.md`.

**Every class declares its disclosure.** `classifyFrameworkError` (`packages/host/src/domain/framework-error-http.ts`) maps each kind to a class with a status, a breaker decision, an optional Retry-After and a disclosure, `redacted` or `curated`. The class constants are written with their disclosure, and both matches are `.exhaustive()`, so a new kind or class cannot ship without choosing one. The class type ties the two together: a caller status (401, 403, 409, 422, 429) is always `curated`, so a redacted 4xx cannot be written, and only a server status (500, 502, 503) can be redacted.

| Class | Kinds | Status | Counts against the breaker | Retry-After | The caller reads |
|---|---|---|---|---|---|
| Settled denial | `policy-refusal`, `downstream-denied`; since [ADR-0131](0131-the-owner-team-hears-of-a-run-that-failed-after-review.md) also `rejected` | 403 | No | — | The formatted line; for `rejected`, the reviewer's reason |
| Rejected request | `request-rejected` | 422 | No | — | The author's `message` alone, no node name; `details: {field}` |
| Identity cause | `authority-unavailable`, by cause: `federation-grant-missing` and `capability-not-admitted` 403, `reauthorization-required` 401, `authority-changed` 409, `federation-rejected` 502, `authority-unconfigured` 503 | As listed | No | — | The formatted line; `details: {scope, agentClientId, cause}` |
| Budget limit | `llm-budget-exceeded`, `fan-budget-refused` | 429 | No | 60 | The formatted line, which names the node |
| Infra outage | `infra-unreachable` | 503 | Yes | 5 | `An unexpected error occurred` |
| Execution failure | Every other kind, `validation` included | 500 | Yes | — | `An unexpected error occurred` |

The first four classes are `curated`, the last two `redacted`. Two kinds are wrappers and answer through what decided them:

- **`fan-child-failed`** answers exactly as its primary (lowest-index) child would: status, message and details. Its secondaries and any attached refusal are operator context; one may be a redacted fault.
- **`retry-exhausted`** takes the class of its `rootErrorKind` (a wrapped `authority-unavailable` reads its cause back from `lastError`; a wrapped `fan-child-failed` is an execution failure, since only the kind survives the wrapper). A curated retry answers `the run gave up after N attempts (<rootKind>)`, never its node or `lastError`.

`discloseFrameworkError` is the one decision. It returns `client-safe` (status, caller-facing message, optional details) for a curated class, or `server-fault` (a server status, `GENERIC_SERVER_FAULT_MESSAGE`, and the formatted line as `detail`) for a redacted one. A `server-fault` has no place for details, by type. What each curated kind says is its own `.exhaustive()` arm, so a kind cannot become curated and inherit a line nobody chose; the redacted kinds' arm answers the generic message. `discloseAndLogFrameworkError` (`packages/host/src/diagnostic-logging.ts`) pairs the decision with its operator line, so both surfaces that answer a failed run redact and log alike. The body keeps its shape: `{ok: false, error: <kind>, message, details?, dagId, runId}`, so the kind stays readable at every status.

**Where the detail goes, with which ids.**

| Surface | Body | Log line (level `error`) | Fields |
|---|---|---|---|
| Sync run, `POST /dags/:id/run` (`packages/host/src/http/handlers/run-dag.ts`) | The disclosure, with `dagId` and `runId` | `host: DAG run failed` | `dagId`, `runId`, `kind`, `detail` |
| Durable (HITL) run, settled failed by its slice (`packages/host/src/hitl/process-run.ts`) | — | `hitl: run failed`, once, when the slice settles failed | `runId`, `dagId`, `kind`, `detail` |
| `GET /runs/:runId`, a failed run (`packages/host/src/http/handlers/runs.ts`) | `error: {kind, message, details?}` from the same disclosure | None; the detail was logged when the run settled | — |
| Supervisor (`packages/host/src/supervisor/supervisor.ts`) | `{error: <message>}` from `discloseHostError` | `[supervisor] request refused with a server fault` | `kind`, `detail` |

A curated answer is not logged by these lines: the caller already holds it. The sync body's `runId` is the correlation id for its log line; a sync run is never stored, so that id cannot be polled. Only a durable run's id (from its 202) can be polled at `GET /runs/:runId`. The supervisor's line carries no run id: the supervisor refuses before a worker, and so before any run, exists.

**The supervisor reads the same authority.** Its `errorToResponse` renders every `HostError` through `discloseHostError`, as the worker's handlers already did: a 5xx answers the generic message, and a refusal keeps its curated line (`tenant-unknown` names no tenant; `tenant-over-quota` names only the caller's own). A throw while answering a request is logged (`[supervisor] unhandled error answering a request`) and answered as a generic 500.

**A Graph refusal names a status and a code.** `denialReason` (`packages/host/src/adapters/graph-capability.ts`) builds `downstream-denied.reason` as `Graph denied (HTTP <status>, <code>)`, with the upstream code only when it is a bounded token (`^[A-Za-z0-9_.-]{1,64}$`), else `Graph denied (HTTP <status>)`. Since 0.25.0 a refusal by Dataverse starts with `Dataverse` instead. The Graph transport logs every non-2xx answer at `warn` with the method, the URL path, the status, and the upstream code and message, each cut to 500 characters. The details are in ADR-0059's amendment.

**No response is cacheable.** Every answer of the Hono app (the single-tenant host and each multi-tenant worker) carries `Cache-Control: no-store`, the error handler's answer and the 404 included (`packages/host/src/http/middleware/no-store.ts`, registered first). The supervisor marks every answer, proxied worker responses included, with `withNoStore`.

**Items 3 and 4 are documented, not changed.** The `/readiness` inventory signal is by design for the Kubernetes probe. The invalid-bearer timing and the 503-versus-401 split follow from failing closed on the token store. Both, with what an operator can do about them, are in `packages/host/docs/deployment.md` ("HTTP Response Hardening") and `packages/host/docs/auth.md`.

> **Superseded by [ADR-0113](0113-the-team-token-store-keys-its-digests-under-a-host-keyring.md) (2026-12-07, issue #92).** The store now keys its digests under a host keyring, per tenant, and migrates SHA-256 records on use. The paragraph below records the decision as it stood.

**The token store stays plain SHA-256; an HMAC is a considered follow-up.** The host's token hash (then in `packages/host/src/domain/auth.ts`) stored the unsalted SHA-256 hex digest of each team token, under `fugue:<tenant>:tokens:<hash>` beside its grant (team, label, creation time). A team token carries 32 bytes (256 bits) of randomness, so a digest read from Redis cannot be reversed by an offline search, and a salt adds nothing against that. Anyone who can read Redis can still read the hashes and the grant metadata, and can match a token they already hold against the store. An HMAC keyed by host configuration would bind the store's readability to that key: a Redis reader without the key could not tell which hash belongs to which token. This is recorded for a multi-tenant production deployment where Redis readability is a real threat. It is not implemented: it needs a new secret, a migration of every stored hash, and a rotation story for the key. Until then, Redis must require authentication and stay inside the cluster (the deployment guide's Security Checklist).

## Consequences

**Positive:**
- A caller can tell its own fault (422, with the field) from the host's (500), and a DAG's rejections never open the breaker.
- No caller-facing body at 500 or 503 carries a node name, a crash message, a retry's `lastError` or a provider's text. A property test holds this under any stack of fan and retry wrappers.
- The sync answer, the failed-run poll and the supervisor read one disclosure authority each (`discloseFrameworkError`, `discloseHostError`), so the surfaces cannot drift.
- An operator finds every redacted detail by the run id the caller quotes.

**Negative:**
- Callers lose the 5xx detail. To report a 500 or 503, a caller quotes the `runId` from the body, and an operator reads the log line. A client that parsed the old 500 message breaks.
- The budget 429 lines still name the node (`llm budget exceeded for run '<runId>' (node '<nodeId>'): …`, `map node '<nodeId>' …`). This is kept on purpose: the caller must raise the ceiling of that node's run or fan, and needs to know which one.
- A DAG author must choose between `request-rejected` and `validation`. A DAG that still returns `validation` for a caller fault keeps answering 500 and feeding the breaker.
- A `request-rejected` message is shown to the caller verbatim. The host cannot check it for internal state; the author is responsible for it.
- The supervisor's server-fault log line has no run id to correlate with, only the kind and detail.

## Verification

- **The kind.** `packages/framework/src/__tests__/request-rejected-error.test.ts`: the factory brands the node and refuses an empty field; the persisted schema round-trips any rejection and refuses a malformed one; the kind is non-retriable, even with a node retry limit, and `runDag` ends with exactly the node's rejection.
- **The disclosure.** `packages/host/src/__tests__/domain/framework-error-disclosure.property.test.ts`: no caller-facing answer carries a node id or internal text under any stack of fan and retry wrappers; a server fault answers the generic message with no details at a 5xx and its `detail` keeps what it hid; every answer below 500 is client-safe; a fan answers exactly as its primary child; a rejected request answers 422 with the author's message alone and the field; a curated retry names its attempts and root kind only; a usage limit keeps its line, which names the node. `packages/host/src/__tests__/domain/framework-error-http.test.ts` pins a retry-wrapped rejection at 422.
- **The host path.** `packages/host/src/__tests__/acceptance/run-failure-disclosure.acceptance.test.ts` drives the real host: a sync rejection answers 422 and logs no failure; a sync crash answers 500 with the generic message and logs `host: DAG run failed` with the body's `runId`; a durable run's rejection and crash poll the same answers, and the crash is logged once as `hitl: run failed`.
- **The supervisor, no-store and the Graph reason** are covered in `supervisor.test.ts`, `router.test.ts`, `fetch-graph-http.test.ts` and `graph-capability.test.ts`.

## Amendment — the remaining 5xx surfaces and log fields (2027-01-02, #236)

**Status:** Accepted. Supersedes the Graph transport's "upstream code and
message" log fields described above.

- **The admin tenant API and manifest handler read the disclosure authority.**
  `errorResp` in `packages/host/src/http/handlers/admin/tenants.ts` and the build-failure path in
  `packages/host/src/http/handlers/manifest.ts` now call `discloseHostError` /
  `discloseFrameworkError`. A server fault answers the disclosed status and
  generic message; the formatted detail is logged through `logWithoutThrowing`
  with the operation context and never returned.
- **Upstream body text never reaches the operator log.** The Graph transport
  logs the method, path, status and bounded upstream `code` only; the upstream
  `message` and response body are dropped. Adapter errors never embed SQL text
  (`mapPgError` / `mapOracleError`), so literals or credentials cannot leak
  through an error message. Git URLs are stripped of userinfo in error objects,
  operations and stderr (`sanitizeGitUrl` / `sanitizeGitText`), and a corrupted
  cache entry logs its `rawLength` plus `parseError: "invalid JSON"`, never a
  raw preview or parser message that could echo the payload.

Verified by `packages/host/src/adapters/__tests__/fetch-graph-http.test.ts`,
`packages/host/src/__tests__/security-adapters-236.test.ts`,
`packages/adapter-pg/src/__tests__/security-236.test.ts`, and
`packages/adapter-oracle/src/__tests__/oracle-adapter.test.ts`.

## Amendment — Structured rejection reason and endedAtMs (2027-01-02, #237)

`GET /runs/:runId` now carries `rejectionReason` for a run failed with `rejected`: the reviewer's raw reason, or `null` when the reject carried none; the field is absent for every other status. It also carries `endedAtMs` (the record's `updatedAtMs`) for `completed`, `failed` and `cancelled` runs and for no moving run. The prose `error.message` of a rejected run is unchanged, and a reject with no reason (or a null reason) is accepted and records `reason: ""`. Both additions disclose only data the run's owning team could already read; the error redaction table is otherwise unchanged. See [ADR 0147](0147-a-run-can-be-withdrawn-and-a-decision-says-who-acted.md).

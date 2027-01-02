# ADR 0150: Runtime parity — HITL admission, pg transactions, read-only edits, standalone adapters, and multi-tenant users

## Status
Accepted (2027-01-02, issue #239). Amends [0124](0124-a-reviewer-signs-in-on-a-page-the-host-serves.md).

## Context

Three consumer DAGs (call-list, customer-summary, lead-scoring) and
reclaw-enterprise exposed gaps between the synchronous and durable HITL
routes and between the host and its adapter packages:

- Durable HITL slices bypassed the global and per-DAG concurrency limits and the
  circuit breaker that synchronous runs consult, so a DAG declaring
  `maxConcurrent: 1` could run several slices at once under
  `HITL_WORKER_CONCURRENCY`.
- `@fuguejs/pg` had no transaction seam, pushing call-list into one jsonb
  row, and an unreachable `POSTGRES_URL` refused host boot, taking down DAGs
  that never used the database.
- `approve-with-edit` let a reviewer change any field of a reviewed output, so
  call-list wired upstream nodes past the gate to protect immutable fields.
- `@fuguejs/oracle` pulled the whole framework runtime and lacked session audit
  metadata, read-only transactions and a row cap; `@fuguejs/teams-bot` did not
  exist as a package; adapters had no type-only contract entrypoints.
- A multi-tenant supervisor refused `REVIEW_PAGE_CLIENT_ID` and resolved every
  OIDC user to `tenant-unknown`, blocking the review page and all user JWTs.

## Decision

1. **HITL admission has the sync route's gates.** A durable slice acquires the
   same global and per-DAG concurrency token and circuit-breaker permit as a
   synchronous run, using the DAG's circuit override through
   `effectiveCircuitConfig`. An unavailable slot or an open breaker defers the
   run with a delayed re-enqueue rather than failing it. A settled failure
   counts toward the breaker only when `classifyFrameworkError` says it counts;
   a settled refusal does not. `packages/host/src/hitl/process-run.ts` owns the
   slice admission; `packages/host/src/adapters/run-composition.ts` resolves the
   per-DAG breaker settings from the registry.

2. **`@fuguejs/pg` has a transaction port and a lazy boot.** `PgCapability`
   exposes `transaction(work)`, which runs `BEGIN`, the work on one pooled
   connection, `COMMIT` on success and `ROLLBACK` on a failure or throw; a
   connection whose commit failed is released as broken. `PgPool` requires
   `connect()`, and a pool without it fails closed as a `pgCrash`.
   `PgAdapterConfig.lazy` (alias for `connectOnBoot: false`) omits the boot
   probe. The host's Postgres capability is always built lazy, so an unreachable
   database never refuses host boot. See `packages/adapter-pg/src/index.ts`.

3. **A human-review gate can declare `readOnlyFields`.** `withHumanReview`
   accepts `readOnlyFields`, validated at DAG construction (a string array of
   non-blank field names, trimmed and deduplicated). `approve-with-edit`
   compares the edited output with the original structurally, independently of
   object key order, and refuses a changed read-only field as a `validation`
   error naming the field and node. The reroute path applies the same check.
   The field is edit policy only and is recorded as excluded from the behaviour
   manifest. See `packages/framework/src/dag-runtime/human-edit.ts`.

4. **The adapters stand alone.**
   - `@fuguejs/oracle` has no runtime dependency on `@fuguejs/framework`; the
     framework is an optional peer for type augmentations only. Users can set
     per-call and adapter defaults for a read-only transaction
     (`SET TRANSACTION READ ONLY`), session audit metadata (Oracle
     `DBMS_SESSION.SET_IDENTIFIER`, module and action), a row cap (default 1000,
     `<= 0` removes it) and a timeout. `@fuguejs/oracle/contract` exports the
     capability types without the runtime adapter.
   - `@fuguejs/teams-bot` is extracted from the host and owns Bot Framework
     token verification, bot certification and sign-in, trusted service-URL
     checks, proactive connector sends and message edits. Its `jose` peer is
     optional and dynamically imported on first verification. The host's
     modules re-export the package; the host binds a verified bot's app id to
     its `EntraClientId` locally. `@fuguejs/teams-bot/contract` exports the
     type-only contract.
   - `@fuguejs/http-auth/contract` exports `AuthedHttpCapability` and its option
     types without the runtime adapter. Both adapter packages set
     `sideEffects: false`.

5. **Multi-tenant users resolve to a tenant by target, then client, then team.**
   A signed-in user's tenant is:
   1. for a `/runs/:runId…` request, the active tenant whose run record holds
      that run id, when the user's `teams` claim admits its team;
   2. otherwise the active tenant whose `keycloakClientMapping.clientId` uniquely
      equals the token's `azp` and whose team the user admits;
   3. otherwise the one active tenant whose team the user admits.

   Several matching tenants, no match, an unowned run id, or a shared client id
   all fail closed as the same non-leaking `tenant-unknown` (404). The
   supervisor's run-owner lookup is a narrow port
   (`packages/host/src/adapters/tenant-run-work.ts`); `resolveTenant` stays pure
   over the registry view. The review page is the same static document for every
   tenant and is served by the supervisor before authentication; its sign-in and
   API calls then route by the run target. The multi-tenant supervisor no longer
   refuses `REVIEW_PAGE_CLIENT_ID`. This amends ADR-0124, which left routing
   signed-in users on a multi-tenant host as a deferred decision.

## Consequences

- A DAG with `maxConcurrent: 1` now really runs one durable slice at a time; a
  capacity or breaker deferral is revisited after the default one second (or
  the breaker's cooldown), not dropped.
- Transactions compose with the adapter's Result errors; a commit failure
  releases its connection instead of returning it to the pool.
- Reviewers cannot tamper with declared accounting or display fields, and a DAG
  no longer needs pass-through nodes for that.
- External consumers can depend on `@fuguejs/oracle`, `@fuguejs/teams-bot` or
  `@fuguejs/http-auth` without pulling the framework runtime or the host.
- A multi-team reviewer can use the review page and `/runs/:runId` APIs on a
  multi-tenant host; non-run routes (`/dags`, `/reviews`) still require one
  unambiguous tenant, by unique frontend client id or one matching team. A
  shared review-page client id therefore does not by itself resolve those
  routes.
- The supervisor reads each active tenant's run record key for a user's
  `/runs/:runId` request; a Redis outage fails that lookup closed.

## Related

[ADR-0051](0051-extensible-capability-registry.md), [ADR-0060](0060-hitl-suspend-resume-primitive.md),
[ADR-0064](0064-supervisor-process-per-tenant-http-over-uds.md),
[ADR-0067](0067-per-tenant-redis-acl-isolation.md),
[ADR-0112](0112-a-runs-failure-tells-its-caller-only-what-its-class-allows.md),
[ADR-0124](0124-a-reviewer-signs-in-on-a-page-the-host-serves.md),
[ADR-0146](0146-adapters-fail-closed-at-their-io-edges.md),
[ADR-0149](0149-host-dx-wire-contract-ceremony-free-boot-and-widened-enums.md).

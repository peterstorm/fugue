# ADR 0145: A tenant worker keeps its queue and keys in its own keyspace

## Status
Accepted (2027-01-01). Amends [0067](0067-per-tenant-redis-acl-isolation.md) and [0134](0134-a-stopping-host-hands-its-running-runs-over.md).

## Context

The multi-tenant supervisor gives each tenant worker a Redis ACL credential scoped to `~fugue:<tenant>:*` (ADR-0067). Two things still crossed that boundary (#229).

BullMQ, which the HITL run queue used as its wakeup trigger, writes `bull:fugue-<tenant>-hitl-runs:*` keys and runs Lua scripts. Neither is allowed by the tenant ACL, so a worker with the ACL credential could not use it, and `worker-main.ts` instead constructed BullMQ with the supervisor's unscoped `REDIS_URL`. Deregistration purged only `fugue:<tenant>:*`, leaving the `bull:*` keys behind.

The supervisor also passed its whole environment to every worker. That included `ADMIN_TOKEN`, the unscoped Redis URL, the master `FUGUE_SUPERVISOR_HMAC_KEY` and the master `FUGUE_TOKEN_STORE_KEYS`. The worker runs tenant DAG modules in-process, so tenant code could read them.

## Decision

- **A worker's HITL queue is a wakeup queue in its own keyspace.** The HITL run queue uses its backend only as a wakeup trigger: the run store owns the run, a Redis lease keeps one slice per run, and reconciliation wakes every unfinished run again. A worker's backend is therefore a ready list and a delayed sorted set under `fugue:<tenant>:hitl:wakeup:<queue>:ready|delayed`, driven with list, sorted-set and `WATCH`/`MULTI`/`EXEC` commands the ACL already allows. It uses the worker's ACL-bound connection, keeps no job hash, checkpoint or event log (their writes refuse), and does not deduplicate by job id or take priorities. The single-tenant host keeps BullMQ.
- **A lost wakeup is reconciled, not lost.** A wakeup taken by a worker that then dies is gone; reconciliation wakes its run again. Retry backoff doubles from 500 ms to 15 s, and a wakeup taken while the worker is stopping goes back to the head of the ready list.
- **Deregistration purges both keyspaces.** `purgeTenantKeyspace` scans `fugue:<tenant>:*` and the BullMQ queue `bull:<queue>:*` a worker used before this change, so keys a tenant left under the old backend are reclaimed too.
- **The supervisor gives a worker only what it needs.** Spawn env drops `ADMIN_TOKEN`, the bootstrap rosters and team tokens, and the supervisor's tuning. It strips the credential from `REDIS_URL` when a scoped ACL credential is injected (and drops a URL it cannot read), derives `FUGUE_SUPERVISOR_HMAC_KEY` per tenant for the signed tenant header, and derives `FUGUE_TOKEN_STORE_KEYS` per tenant as a keyring marked `scope: "tenant"`. A tenant's secrets file cannot override any of those, nor `REDIS_URL` while the ACL credential is injected.
- **A worker is never an admin endpoint.** `ADMIN_TOKEN` is required on the single-tenant host and the supervisor, optional in worker mode; the auth middleware grants admin to no bearer when it is unset. A tenant-scoped keyring is refused outside worker mode and digests under its keys as they are, producing the same digest the supervisor computes from the master keys.
- **The ACL commands and the wakeup's owner do not change.** `buildAclSpec` stays as ADR-0067 wrote it; the wakeup stays in the worker that runs the slice.

## Consequences

- A worker with or without an ACL credential no longer opens BullMQ or uses the supervisor's Redis user for its queue. With the ACL on, every Redis connection it opens authenticates as its tenant's scoped user.
- A wakeup is at-most-once delivery; the run store and its reconciliation make that sufficient. There is no job-id deduplication, priority, stalled-job watchdog or BullMQ board view for a worker's queue.
- **Supervisor and workers are upgraded together.** An older worker refuses a config without `ADMIN_TOKEN`, does not know a keyring's `scope`, and verifies the tenant header with the master key; a new supervisor gives it none of those. Rolling back either side alone leaves workers unable to authenticate or boot.
- A tenant's legacy `bull:*` keys are removed on its next deregistration, not at startup.
- `FUGUE_TOKEN_STORE_KEYS` now accepts `"scope": "tenant"` in a worker's config; a host outside worker mode refuses it.

## Verified by

- `packages/host/src/hitl/adapters/__tests__/redis-wakeup-queue.test.ts`: the wakeup queue's ready/delayed/retry/close behavior over a fake Redis driver, and that it uses only commands the ACL allows.
- `packages/host/src/__tests__/integration/wakeup-queue-redis-acl.test.ts`: a real Redis ACL user enqueues, wakes, runs and completes HITL work, and `purgeTenantKeyspace` reclaims its keys.
- `packages/host/src/__tests__/supervisor/lifecycle/bun-spawn-adapter.test.ts`: a worker's env carries no supervisor secret and only its tenant's derived keys and credential-stripped Redis URL.
- `packages/host/src/__tests__/worker-bootstrap.test.ts` and `packages/host/src/__tests__/domain/config.test.ts`: a worker boots without `ADMIN_TOKEN`, a secrets file cannot inject supervisor settings, and a tenant-scoped keyring is worker-only.
- `packages/host/src/__tests__/integration/isolation-redis-acl-real-server.test.ts`: the production ACL user still allows every command the wakeup queue uses.
- `packages/host/src/hitl/__tests__/queue-backend.test.ts`: a worker's queue is constructed with its ACL credential and the wakeup backend, not BullMQ.

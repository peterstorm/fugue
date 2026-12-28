# ADR 0132: A Teams click finds its tenant by the bot it is for

## Status
Accepted (2026-12-28). Amends [0060](0060-hitl-suspend-resume-primitive.md) and [0068](0068-tenant-registry-redis-pubsub-fail-closed.md).

## Context

A multi-tenant host posted review cards in Teams, and answered every press of Approve or Reject with 401. The supervisor finds a request's tenant by its team token, and Teams sends none: it sends a Bot Framework JWT. The worker behind it has the route and the check, but the click never got there. The reviewer saw "Unable to reach app. Please try again.", and the run waited until someone approved it over HTTP. A run with genuine clicks from a Microsoft 365 tenant on 2026-12-28 showed it.

The JWT names one thing that can tell tenants apart: its audience, the application id of the bot that the message is for.

## Decision

- **A tenant is registered with the application id of its own bot**, `teamsBotAppId`. It is optional and not a secret. Records written before the field existed load without it.
- **A bot belongs to at most one active tenant**, by the same rule as a team, on registration, on reconfiguration and when the registry is read back. Tenants that share a bot are not supported: nothing in the token could tell them apart, and choosing by the message's body would trust text that a channel's members can influence.
- **The supervisor verifies before it routes.** For `POST /teams/messages` it checks Microsoft's signature, the issuer, the expiry and that the audience is a bot, and only then looks up the tenant that registered that bot. From there the request takes the path of every other one: admission, the registry's state, the tenant's worker. An unknown bot and a bad token get the same 401. While Microsoft's keys cannot be read every bot gets the same 503. So the answer never tells a stranger which bots are registered.
- **The worker verifies again, and alone decides who may approve.** The supervisor passes the message on unchanged. It learns no tenant's bot credential, so the rule that secrets are read only in the worker stands.
- **A worker says so at startup when its buttons cannot work**, because its `BOT_APP_ID` is not the registered one. It gets the registered id as `FUGUE_TEAMS_BOT_APP_ID`. It logs an error and starts: a run can still be decided over HTTP, and a DAG without a review has nothing to do with it.

Rejected: a route per tenant, such as `/teams/<tenant>/messages`. It would work, but it puts tenant ids in public addresses, still needs the bot id to verify the token before a worker is started, and makes the endpoint differ between the two kinds of host.

## Consequences

- Each tenant that reviews in Teams needs its own Azure Bot and its own Teams app.
- The bot's id is written in two places, the registration and the tenant's secrets file.
- A click starts the worker if it was stopped for being idle, which is the normal case for a review that waited.
- The supervisor needs to reach `login.botframework.com` for the signing keys, on the first message with a bearer token and when the keys rotate. Until now it called out only for the realm's keys, when `REALM_JWT_ISSUER` is set.
- `BOT_APP_ID` must be an application id (a GUID), on both kinds of host; anything else is refused at startup. It may be written in capitals.
- A click takes an admission slot like any request, so a tenant at its limit can answer one with 429.

## Verified by

- `packages/host/src/__tests__/supervisor/teams-tenant.test.ts`: signed tokens through the real verifier, registry and supervisor. Two bots reach their own workers. Ten bad tokens and a missing one get one and the same answer and start no worker, and unreadable keys give one answer for a registered and an unregistered bot.
- `packages/host/src/__tests__/supervisor/registry/tenant-registry.test.ts`: over any order of registrations and removals, no two active tenants share a team or a bot.
- `packages/host/src/__tests__/supervisor/registry/redis-registry-adapter.test.ts` and `packages/host/src/__tests__/supervisor/registry/parse-tenant-config.test.ts`: the field survives a restart, and a bad one is refused.
- `packages/host/src/__tests__/worker-bootstrap.test.ts`: when a worker reports that its buttons cannot work.
- Genuine clicks from Teams, in `examples/live-e2e/README.md`.

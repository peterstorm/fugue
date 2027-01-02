# ADR 0142: Another app can show the reviews

## Status
Accepted (2026-12-30). Amends [0060](0060-hitl-suspend-resume-primitive.md) and [0138](0138-reviews-in-telegram-by-long-polling.md). Amended 2027-01-02 (#237): the list pipelines its reads per stage, and a withdrawn run leaves it.

## Context

Somebody who already has a chat bot or a dashboard wants their reviews there. With Telegram it is not only a wish: one bot's updates go to one program, so a host cannot use a bot that another program reads.

The host has the calls to read one review and to decide it. Two things were missing. An app could not learn that a review was waiting, unless it had started the run itself. And a host refuses DAGs with a `humanReview` gate until Teams or Telegram is set up.

## Decision

- **`GET /reviews` answers the open reviews the caller may decide**: the run, the DAG, the gate, its opening, the prompt, and until when it can be decided. A team's token sees that team's runs, the admin all. It works with every transport.
- **The output is not in the list.** `GET /runs/:runId/review` answers it and audits who read it, as before. The list is not audited: it carries no output. Beyond the prompt, which the run's status has too, it tells only which runs wait, their openings and when they close.
- **`HITL_REVIEWS_VIA_API=true` is a transport that sends nothing.** A run parks, and the app finds its review in the list. The host refuses to start when Teams or Telegram is set up as well, so nobody waits for a message in the wrong place.
- **The app asks; the host does not call it.** A webhook to the app would need an address the host can reach, a shared secret, retries, and a second way to learn what was missed. Asking again answers all of that, and an app that was down catches up by itself.
- **What a team is otherwise told goes to the log**: that a run which had reached a review has failed, or that it waits for its initiator to authorize it again. The app reads the same from the run's status.

## Consequences

- A review shows up as late as the app asks. A few seconds is enough. Each request costs two small reads for every unfinished run of the host, and three more for one that waits for the caller, so it suits a host with up to some hundreds of them.
- A decision is recorded with the token's team, not with the person who pressed. The app has to check who that is. An app for several people should send each one's own realm token.
- A review that leaves the list was decided, has expired, or its run was sent back. The app asks for the run's status to know which.
- A record that cannot be read is left out of the list and logged. One damaged run does not hide the others. The app sees that the run's status cannot be read either.
- The host does not notice when no app asks. The reviews then wait until they expire.

## Verified by

- `packages/host/src/hitl/__tests__/open-reviews.test.ts`: which reviews are listed, over the real decision store, and that one is listed exactly until it expires.
- `packages/host/src/__tests__/handlers/router-delegation-route.test.ts` and `packages/host/src/__tests__/handlers/hitl-http.test.ts`: the route, its authentication and its failures.
- `packages/host/src/__tests__/telegram-boot.test.ts`: a host that starts with the setting.
- `examples/hitl-smoke/verify-own-app.ts`: a small app over a real host and Redis that finds a review, reads it, decides it, and learns how it ended.

## Amendment — Pipelined reads and withdrawn reviews (2027-01-02, #237)

`GET /reviews` and `reconcileActiveRuns` issue each stage's per-run reads concurrently (`Promise.all` over active ids, records, decisions, openings, and the final record re-read), so a Redis client pipelines them and the request costs one round trip per stage rather than one per run. A damage-logged record still leaves the list without failing it; other failures still fail the request. `POST /runs/:runId/cancel` withdraws a run as `cancelled`, removes it from the list, and closes its posted card with `ReviewOutcome` `cancelled`. SSE and long-poll were evaluated and not added: a poll is now a handful of batched round trips, while an event stream would need a review-arrival bus and long-held connections through the supervisor/UDS boundary. The decision is recorded in [ADR 0147](0147-a-run-can-be-withdrawn-and-a-decision-says-who-acted.md).

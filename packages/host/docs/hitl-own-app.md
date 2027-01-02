# Human review in your own app

An app of yours, such as a chat bot or a dashboard, can show the reviews of a host and send back
the decisions. The app asks the host; the host never calls the app, so it needs no address for it.
The design is in ADR-0142. What happens to a run before and after its review is the same as in
Teams: see [run lifecycle](./hitl-teams.md#run-lifecycle).

## Set it up

1. Start the host with `HITL_REVIEWS_VIA_API=true`. It then sends no reviews itself, and refuses to
   start when a Teams or Telegram transport is set up too.
2. Give the app a [team token](./auth.md). It sees and decides that team's runs, and no others. Do
   not give it the admin token.

The log then says `HITL durable run engine enabled (no transport: …)`.

## What the app does

1. **Ask what is open**, every few seconds:

   ```jsonc
   // GET /reviews
   { "ok": true, "data": { "reviews": [
     { "runId": "…", "dagId": "…", "nodeId": "review", "opening": "…", "prompt": "…", "openUntil": 1798700000000 }
   ] } }
   ```

   The one that closes first comes first. `openUntil` is in milliseconds since 1970, and some gates
   close much sooner than others. A review is new
   when its `opening` is: a run that was sent back has another one at the same gate. Each stage of
   the listing reads all its runs at once, so the host pipelines the Redis reads behind one request;
   the reviews are still a plain poll, with no long-poll or event stream.
2. **Read it** at `GET /runs/:runId/review`, which answers the whole output, the review text the DAG
   chose when its gate declares `show` (`text`, made once at park and stored with the opening), and
   what the next step acts as, and is audited. Show `text` when present and keep `output` reachable;
   a gate without `show` (or whose `show` failed) omits `text`, and its JSON output is the review.
   Use the `opening` of this answer from here on.
3. **Send the decision** to `POST /runs/:runId/approve` with the `nodeId` and the `opening`:

   ```jsonc
   { "decision": "approve", "nodeId": "review", "opening": "…" }
   ```

   A run takes one decision for each opening, so sending the same one again is safe. A 409 means that
   this review is over and that *this request* decided nothing. An earlier attempt of yours, whose
   answer was lost, or somebody else may have decided it: ask `GET /runs/:runId` before you tell
   anyone how it went. An HTTP decision may also carry an optional `actedBy` string of at most 256
   printable characters: it names the person inside a bridge app that sends one team token for
   several people. It is trimmed, stored and audited beside the authenticated approver, and shown as
   the person who acted; it never replaces the token's team for authorization or duplicate checks.
   A `reject` does not need a `reason`: a missing or null one is recorded as `""`.
4. **When a review leaves the list**, ask `GET /runs/:runId`. It was decided somewhere else, it
   expired, its run was cancelled, or its run was sent back. `GET /runs/:runId` carries `endedAtMs`
   when the status is `completed`, `failed` or `cancelled`, and a failed run rejected by a reviewer
   also carries `rejectionReason` (the reviewer's reason, or `null` when none was given). To withdraw
   a suspended run yourself, send an empty body or `{ "actedBy": "…" }` to
   `POST /runs/:runId/cancel`: 200 answers `{ runId, status: "cancelled", outcome, endedAtMs }` with
   `outcome` `accepted` or `duplicate`, and closes the review card; a run that already `completed`
   or `failed` answers 409 `run-already-ended`, and a run of another team 403 `forbidden`. A review
   that leaves the list because its run was withdrawn has no decision: do not tell anyone that a
   reviewer rejected it. Ask until the run has ended if you want to tell somebody that
   it failed after the approval: the host only logs that. It also only logs that a run waits for its
   initiator to authorize it again. The status is then `awaiting-reauthorization`, and names
   [what to send](./auth.md#re-authorization-hitl-runs) and until when.

A failed request says nothing about the reviews. Keep what you show and ask again. The same goes for
a run whose status cannot be read: when what is stored of it is damaged, its review leaves the list
too, and the host logs an error.

## Who decided

The host records the token's team as the approver. It does not know who pressed the button, so the
app has to check that it is somebody who may. An app for several people should send each person's
own realm token: then the record names them. A bridge that cannot do that may send `actedBy` with an
approval or a cancellation; the host shows it as the framework actor and audits it beside the team,
but the team remains the authority and the duplicate check. Keep `actedBy` free of secrets: it is
readable wherever the run's audit or card is.

Keep the token away from everything that could approve its own work, such as an agent that the app
runs.

## Try it

```bash
REDIS_URL=redis://127.0.0.1:6379/15 bun examples/hitl-smoke/verify-own-app.ts
```

This starts a host with a demo DAG and does the four steps above. The database must be empty.

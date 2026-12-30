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

   The one that closes first comes first. `openUntil` is in milliseconds since 1970. A review is new
   when its `opening` is: a run that was sent back has another one at the same gate.
2. **Read it** at `GET /runs/:runId/review`, which answers the whole output and what the next step
   acts as, and is audited. Use the `opening` of this answer from here on.
3. **Send the decision** to `POST /runs/:runId/approve` with the `nodeId` and the `opening`:

   ```jsonc
   { "decision": "approve", "nodeId": "review", "opening": "…" }
   ```

   A 409 means that this review is over, and nothing was decided. Sending the same decision again is
   safe: a run takes one decision for each opening.
4. **When a review leaves the list**, ask `GET /runs/:runId`. It was decided somewhere else, it
   expired, or its run was sent back. Ask until the run has ended if you want to tell somebody that
   it failed after the approval: the host only logs that.

A failed request says nothing about the reviews. Keep what you show and ask again.

## Who decided

The host records the token's team as the approver. It does not know who pressed the button, so the
app has to check that it is somebody who may. An app for several people should send each person's
own realm token: then the record names them.

Keep the token away from everything that could approve its own work, such as an agent that the app
runs.

## Try it

```bash
REDIS_URL=redis://127.0.0.1:6379/15 bun examples/hitl-smoke/verify-own-app.ts
```

This starts a host with a demo DAG and does the four steps above. The database must be empty.

# HITL smoke test (ADR-0060)

Proves the durable **suspend → human decision → resume** loop end-to-end with
**zero Azure / Teams / bot credentials**. The Bot Framework (in-Teams buttons) is
just one notifier transport; this uses the low-ceremony **webhook** transport to
*enable* HITL and delivers the decision over the authenticated **HTTP API**.

## Run it

```bash
bun run hitl:smoke
# or:
bash examples/hitl-smoke/run.sh
```

`run.sh` starts (or reuses) Redis, starts a local review-card receiver, boots the host
with this directory as the local DAG repo + HITL enabled, then drives the loop and
tears everything down. It needs `openssl` (in the nix dev shell) to mint the
receiver's throwaway certificate. Expected tail:

```
▶ POST /dags/approval-demo/run → 202   { "runId": "…" }
▶ Run SUSPENDED (awaiting human review)   { "review": { "prompt": "Approve this refund? …" } }
▶ Review card DELIVERED to the receiver (cards: 1)
▶ POST /runs/…/approve (approve) → 200
▶ Run TERMINAL   { "status": "completed", "output": { "status": "refund-executed", … } }
✅ HITL loop OK
```

## What it exercises

| Step | Mechanism |
|------|-----------|
| Trigger | `POST /dags/approval-demo/run` — the DAG declares a `humanReview` gate, so the run **forks to the durable engine** and returns `202 { runId }` |
| Notify | the webhook notifier POSTs an Adaptive Card to `webhook-receiver.ts` (https on localhost, a throwaway self-signed certificate the host trusts through `NODE_EXTRA_CA_CERTS`); the receiver accepts only an Adaptive Card message |
| Park | the run suspends after the `review` node once the card is delivered; checkpoint + status persist in Redis. An undelivered card is not a park: the hook retries, and the run fails when the node's retries run out (ADR-0060, durable-delivery amendment) |
| Check | the driver asks the receiver how many cards arrived and fails a park that notified no one |
| Decide | `POST /runs/:runId/approve` — authenticated, team-authorized (admin sees all) |
| Resume | the BullMQ worker re-enqueues and runs `finalize`, reaching `completed` |

## Variations

```bash
SMOKE_DECISION=reject bun run hitl:smoke                     # run ends 'failed' instead
TEAMS_WEBHOOK_URL=https://webhook.site/<your-id> bun run hitl:smoke   # SEE the card land (no local receiver; delivery not checked)
```

## The review page

```bash
bash examples/hitl-smoke/run-review-page.sh
```

Checks the page where a reviewer signs in, reads and decides (ADR-0124). It starts a
throwaway Keycloak in docker or podman and runs the same host and card receiver as
above. Then it drives Chrome: sign in, read an output longer than a card, approve
after the token was renewed, reject, be refused as an outsider, switch account, and press
Approve on a review whose run was sent back meanwhile (ADR-0139). Set
`CHROME` to the browser's path if `google-chrome-stable` is not on yours, and
`SCREENSHOTS` to a directory to keep a picture of each screen. It takes about half a
minute once the Keycloak image is downloaded.

## Files

```
dags/demo/approval/dag.ts     draft → review[humanReview gate] → finalize   (transform-only, no LLM)
dags/demo/approval/fugue.yaml team: demo
smoke.ts                      the loop driver (trigger → poll → approve → poll); I/O only
smoke-logic.ts                pure decision logic (parseDecision, expectedTerminal, decisionBody, isPollDone,
                              isAdaptiveCardMessage, cardDelivery)
smoke-logic.test.ts           unit tests for the decision logic — no host (pins the reject → failed path)
webhook-receiver.ts           the local https review-card receiver run.sh starts
smoke-dag.test.ts             lints the approval DAG via the CLI's runLint — catches wiring typos at build time
run-review-page.sh            the review page's live check: Keycloak + run.sh + Chrome
review-page-realm.ts          prints that Keycloak's realm: the page's client and two users
verify-review-page.ts         the browser driver
run.sh                        turnkey orchestrator (Redis + receiver + host + smoke + teardown)
```

## Without the host (even cheaper)

The suspend/resume/decision state machine is already covered by the test suite:

```bash
bun run test:redis        # Redis-backed HITL stores + engine
# or: bun test packages/host   (in-memory fakes, no Redis)
```

## Going to real Teams (later)

Set `BOT_APP_ID` with `BOT_APP_CERTIFICATE_PATH` or `BOT_APP_PASSWORD`, point the bot's messaging endpoint at
`https://<host>/teams/messages`, and install it in a channel. Same engine — only
the transport changes. That step needs an Azure Bot registration (company tenant).

## Reviews in your own app

```bash
REDIS_URL=redis://127.0.0.1:6379/15 bun examples/hitl-smoke/verify-own-app.ts
```

Checks a host whose reviews another app shows (ADR-0142): the app asks for the open reviews with
its team's token, reads one, approves it and learns how the run ended. A second review has a deadline
of three seconds and ends its run (ADR-0144). The database must be empty. It takes about ten seconds.

## Reviews in Telegram

```bash
REDIS_URL=redis://127.0.0.1:6379/15 bun examples/hitl-smoke/verify-telegram.ts
```

Checks reviews in a Telegram chat (ADR-0138) with two host processes on one Redis database,
which must be empty, and a Telegram of its own on localhost. It takes about ten seconds.
`STOP_SIGNAL=SIGKILL` kills the first host instead of stopping it, and takes 90 seconds longer.
With a real bot's settings exported it asks for one review in the real Telegram and waits for
you to press: see [`hitl-telegram.md`](../../packages/host/docs/hitl-telegram.md).

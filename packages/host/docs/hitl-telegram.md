# Human review in Telegram

A DAG that stops at a `humanReview` gate can ask for the decision in a Telegram chat, with
Approve and Reject buttons. The host fetches the button presses itself, so it needs no public
address: a host on a laptop or behind a NAT works. The design is in
ADR-0138. What happens to a run
before and after its review is the same as in Teams: see [run lifecycle](./hitl-teams.md#run-lifecycle).

A Telegram bot's messages are stored on Telegram's servers and are not end-to-end encrypted.
The output under review is in them. Do not use this for data that may not go there.

## Set it up

1. **Make the bot.** Send `/newbot` to [@BotFather](https://t.me/BotFather) and keep the token it
   gives you. Use a bot that nothing else reads: Telegram delivers each press once, to one program.
   If you want the reviews in a bot that another program of yours reads, let that program show them:
   see [`hitl-own-app.md`](./hitl-own-app.md).
2. **Say hello.** Send your bot `/start`, or add it to a group and send `/start` there. A bot
   cannot write to somebody who never wrote to it.
3. **Find the ids.** Before the host runs with this bot:

   ```bash
   read -rs TOKEN   # paste the token; it stays out of your shell history
   curl -s "https://api.telegram.org/bot$TOKEN/getUpdates?allowed_updates=%5B%22message%22%5D"
   ```

   `message.from.id` is your user id and `message.chat.id` is the chat's. In a private chat they
   are the same number; a group's is negative. If the list is empty, send `/start` again and repeat.
4. **Configure the host** and restart it:

   ```bash
   HITL_TELEGRAM_BOT_TOKEN=123456789:AA…
   HITL_TELEGRAM_CHATS='{"sales": 123456789}'
   HITL_TELEGRAM_APPROVERS='{"123456789": ["sales"]}'
   ```

The log then says `HITL durable run engine enabled (Telegram transport, long polling)`.

To try the bot without a DAG of your own, with those three settings exported for the team
`demo` and a Redis database that is empty:

```bash
REDIS_URL=redis://127.0.0.1:6379/15 bun examples/hitl-smoke/verify-telegram.ts
```

It starts a host with a demo DAG, asks for one review in your chat and waits for you to press.
Without the settings it runs the same against a Telegram of its own.

## Settings

All three are needed. A host with only some of them does not start.

| Env var | Purpose |
|---|---|
| `HITL_TELEGRAM_BOT_TOKEN` | The bot's token. Sensitive: whoever has it can read the presses and write as the bot. Never logged |
| `HITL_TELEGRAM_CHATS` | JSON map from team id to chat id: where each team's reviews and notices go. A team without a chat gets none, and its review fails like any undelivered one |
| `HITL_TELEGRAM_APPROVERS` | JSON map from a Telegram user id to the team ids it may approve for |

`HITL_RUN_TTL_SEC` and the other `HITL_*` tuning settings apply as they do for Teams, and so does
`REVIEW_PAGE_CLIENT_ID`: the message then links to the [review page](./hitl-teams.md#the-review-page).

The host refuses to start with these settings when:

- `BOT_APP_ID` or `TEAMS_WEBHOOK_URL` is set too. A host asks for its reviews in one place.
- it is a multi-tenant host. Its supervisor would need every tenant's own bot.

## Who may approve

A press counts when the user who pressed is listed in `HITL_TELEGRAM_APPROVERS` for the team that
owns the run. Being in the chat is not enough: in a group everybody can press, and somebody
unlisted is told that they are not authorized while the review stays open. Every press on a review
whose run is still kept is in the audit log as `hitl-decision`, with `channel: "telegram"` and the
user's id. So the id of somebody to add can also be read there after they have pressed once.

The list is kept by hand. Remove somebody who leaves, and restart the host.

## What the message says

The prompt, what the reviewer reads, whom the next step acts as and how long the review is open. A
DAG can declare a pure `show` from its output to that review text (ADR-0148); without one, the
output's indented JSON is shown. The text is made once when the gate parks and stored with the
review's opening, so it is the same here, on a Teams card, on the review page and at
`GET /runs/:runId/review`. When the DAG's text is shown, the message also says where the whole output
is. Telegram limits a message to 4,096 characters. In a longer one, a prompt or a list of
permissions over 600 characters is shortened first, then the review text (or output) is cut. The
message says how much of it is shown and where to read the rest and the whole output.

The buttons are approve and reject. A rejection carries no reason. To give one, to approve an
edited output or to send the run back to another node, use `POST /runs/:runId/approve`.

Once the review is decided, here or over HTTP or on the review page, or closes undecided, the
message says how it ended and by whom, and its buttons are gone. A button that is left all the same, because Telegram could not
be reached, decides nothing: not that review, nor a later one at the same node.

## More than one host, restarts and outages

- Hosts that share a Redis share the bot. One receives the presses. When it stops, another takes
  over within five seconds, or within about 95 if it was killed.
- Hosts with **different** Redis servers must not share a bot. They would take each other's
  presses, and log `HTTP 409, Conflict`.
- A press made while no host runs, or while Redis is away, waits at Telegram for up to 24 hours
  and is handled when the host is back.
- A press that is delivered twice decides once.

## When something is wrong

| What you see | Why |
|---|---|
| The run fails with `notification-failed`, `HTTP 400, … chat not found` | The chat id is wrong, or nobody has written to the bot there yet |
| `HTTP 400, … upgraded to a supergroup chat` | Telegram gave the group a new id. Look it up again and change `HITL_TELEGRAM_CHATS` |
| `HITL_TELEGRAM_CHATS names no chat for owning team …` | Add the team. The team is the first folder in the DAG's path |
| `presses are not being received`, `HTTP 401` | The token is wrong or was revoked |
| `presses are not being received`, `HTTP 409` | Another program reads this bot's updates, or a webhook is set on it. Remove a webhook with the Bot API method deleteWebhook |
| "You are not authorized to act on this review." | The user is not listed for the run's team. The log line `hitl/telegram: decision refused` gives the cause |
| "This review is no longer open." | It was decided or it closed, or the run has moved on |

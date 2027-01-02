# Human-in-the-loop approvals in Microsoft Teams

Fugue can pause a DAG at a `humanReview` gate and resume it on a human decision
delivered through Microsoft Teams. The mechanism is durable: a paused run holds
no HTTP connection and survives host restarts (ADR-0060). For reviews in Telegram, see
[`hitl-telegram.md`](./hitl-telegram.md); in an app of your own, [`hitl-own-app.md`](./hitl-own-app.md).

There are **two transports**. Both use the same durable engine; they differ only
in how the review is delivered and how the decision comes back.

| Transport | Delivery | Decision | Setup |
|---|---|---|---|
| **Webhook** (smoke-test) | Incoming Webhook posts an Adaptive Card | Card **deep-links out** to the run's review endpoint; approval is `POST /runs/<id>/approve` | A webhook URL and its owning team |
| **Bot Framework** (in-Teams) | Bot posts a card proactively | **Approve/Reject buttons inside Teams** | Azure Bot + app manifest |

The Bot Framework transport is selected when `BOT_APP_ID` and its credential
(`BOT_APP_CERTIFICATE_PATH` or `BOT_APP_PASSWORD`) are set; it takes precedence over `TEAMS_WEBHOOK_URL`.
A webhook channel belongs to one team: `TEAMS_WEBHOOK_TEAM` is required with
`TEAMS_WEBHOOK_URL`, and a card for any other team is refused rather than posted
to the same channel (#232).

## Run lifecycle

```
POST /dags/<id>/run            (HITL DAG)
  → 202 { runId, status: "queued" }            # non-HITL DAGs still return 200
  → worker executes until the humanReview gate
  → run PARKS (suspended), a Teams review card is posted
... (hours/days; nothing held) ...
  reviewer acts in Teams (button)  OR  POST /runs/<runId>/approve
  → decision recorded, run re-enqueued
  → worker resumes from the durable checkpoint → completes

GET  /reviews                  # every review that waits for a decision you may make
GET  /runs/<runId>             # poll status: queued|running|suspended|completed|failed|cancelled
GET  /runs/<runId>/review      # the review text and whole output, while suspended
POST /runs/<runId>/approve     # webhook/manual path; body { decision, ... }
POST /runs/<runId>/cancel      # withdraw a run; empty body or { actedBy }; 200 or 409
POST /teams/messages           # Bot Framework inbound (button clicks); BF-JWT auth
```

The list and the reconciliation sweep pipeline their per-run reads: each stage issues all its
Redis reads before awaiting the answers.

Four ways a reviewed run can end without completing:

- **It fails** once it has reached a review, approved or not. The team's review channel gets a
  message saying so, with the error the status poll shows (ADR-0131). Some steps may already
  have taken effect, so check before you start it again. The message is sent once. If it cannot
  be delivered, the host logs `hitl: failed-run notice delivery failed`; if the run cannot be
  read for it, `hitl: ended run could not be read — its owner team is not told if it failed`.
  A host that stops, or loses Redis, just as the run settles sends no message and logs nothing
  about it. The status poll always tells.
- **It is rejected.** The status is `failed` with kind `rejected` and the reviewer's reason in
  `message`, which anyone who may poll the run can read. `GET /runs/<runId>` also carries the raw
  reason as `rejectionReason` (`null` when the reviewer gave none) and `endedAtMs`. A reject without
  a reason is accepted and records `reason: ""`. No message is sent.
- **It is withdrawn.** Anyone who may decide the run may send `POST /runs/<runId>/cancel` with an
  empty body or optional `{"actedBy": "…"}`. The status becomes `cancelled`, `endedAtMs` says
  when, and a posted card is closed with "Review withdrawn" where the transport can edit it (the
  webhook cannot). Repeating the call answers `outcome: "duplicate"`; a run already `completed` or
  `failed` answers 409 `run-already-ended`. The attempt is audited as `hitl-cancel`.
- **Nobody decides.** A review is open for `HITL_RUN_TTL_SEC`, seven days by default, or for the
  shorter time its gate asks for (`decideWithinMs`, ADR-0144). Its card says how long. Then the run ends: the status is `failed` with kind `review-expired`, the team's review
  channel gets a message, and a bot's card loses its buttons (ADR-0137). Nothing after the review
  has run. Start the run again if it is still wanted. The host ends it at its next sweep, so up to
  `HITL_RECONCILE_INTERVAL_MS` late; a decision made before `openUntil` still counts however late
  the sweep, and one made at or after it is refused as not pending (#232).

An approval can come days after the output was made. If a later step acts on something that may have
changed since, let that step check it.

A card shows the first 4,000 characters of what the reviewer reads. A DAG can declare a
pure `show` from its output to that review text (`withHumanReview(node, { prompt, show })`, ADR-0148);
without one, the output's indented JSON is shown. The text is made once when the gate parks and
stored with the review's opening, so every card, the webhook, Telegram, the page and the API show
the same words even after a deploy changes `show`. When a card shows the DAG's text it says so and
tells the reviewer where the whole output is. When it cuts the rest, it says so and tells the
reviewer where to read the rest: on the [review page](#the-review-page) when the host has one,
else at `GET /runs/:runId/review`. That route answers the stored text (when the DAG gave one) and
the whole output to anyone who may decide the gate (ADR-0123, ADR-0148):

```jsonc
{ "ok": true, "runId": "…", "data": { "runId": "…", "dagId": "…", "nodeId": "review",
  "opening": "…", "prompt": "…", "openUntil": 1798700000000, "executesAs": { /* … */ },
  "text": "the DAG's review text", "output": { /* whole */ } } }
```

`text` is omitted when the gate has no `show` or its `show` failed; `output` is always the whole
value from the checkpoint. `openUntil` is when the review closes undecided, in milliseconds since
1970. `GET /runs/:runId` has it too, in `review`. `data` also has `actsAs`, the acting principal in
words. The route needs the same bearer credential as the other `/runs` routes, so a browser that
follows the card's link without one gets 401. Reviewers who only use Teams need the
[review page](#the-review-page). Without it, keep what the card shows within 4,000 characters: the
DAG's text when it declares `show`, else the output's indented JSON.

`POST /runs/:runId/approve` body:

```jsonc
{ "decision": "approve" }
{ "decision": "reject", "reason": "..." }
{ "decision": "reject" }                     // reason becomes "" and rejectionReason null
{ "decision": "approve-with-edit", "newOutput": { /* ... */ } }
{ "decision": "reroute", "targetNodeId": "draft", "reason": "..." }
```

An HTTP approval or cancellation may include optional `actedBy` (at most 256 printable characters,
trimmed). It sits beside the authenticated approver in the decision or audit, and the card shows it
as the person who acted; authorization and duplicate checks still use the token's team or user.

The Teams card and the review page offer approve and reject only. To approve an edited
output or to send the run back to another node, use this endpoint: both need more than a
button can carry, and an edited output is checked against the node's schema. A gate that
declares `readOnlyFields` refuses any edit that changes one of them, naming the field and node.

Add the `nodeId` and `opening` that `GET /runs/:runId/review` answered, to say which review
the decision was made on:

```jsonc
{ "decision": "approve", "nodeId": "review", "opening": "…" }
```

If that review is over, the answer is 409 and nothing is decided. This matters after a
reroute: the run can come back to the same gate with a new output, and a decision made on the
old one must not count for it. The Teams card and the review page always say which review they
show (ADR-0139). With `nodeId` alone the decision goes to whichever review is open at that
gate, and with neither to the current gate.

## Configuration

| Env var | Required | Purpose |
|---|---|---|
| `TEAMS_WEBHOOK_URL` | webhook transport | Incoming Webhook (Workflows) URL |
| `TEAMS_WEBHOOK_TEAM` | webhook transport | The one owning team this channel posts for; another team's cards are refused. Required with `TEAMS_WEBHOOK_URL` |
| `HITL_APPROVAL_BASE_URL` | webhook transport | Public host URL for the card's deep-link to the run's review endpoint (`<base>/runs/<id>/review`; a re-authorization or failure notice links to `<base>/runs/<id>`); approval is `POST <base>/runs/<id>/approve` |
| `REVIEW_PAGE_CLIENT_ID` | optional | The realm client of the [review page](#the-review-page). Requires `REALM_JWT_ISSUER` and `HITL_APPROVAL_BASE_URL`, both https (http only on localhost). On a multi-tenant host the supervisor serves it before authentication |
| `BOT_APP_ID` | bot transport | Azure Bot / Entra app (client) id |
| `BOT_APP_CERTIFICATE_PATH` | bot transport, or the password | PEM file with the bot's certificate and its private key (ADR-0127). Read at every sign-in |
| `BOT_APP_PASSWORD` | bot transport, or the certificate | Bot app client secret |
| `BOT_TOKEN_URL` | optional | Override the BF token endpoint (single-tenant bots) |
| `HITL_APPROVER_GROUPS` | bot transport, or the list | Entra group → team ids: a group's members approve for those teams ([who may approve](#who-may-approve), ADR-0128) |
| `HITL_APPROVER_TEAMS` | bot transport, or the groups | User object id → team ids, kept by hand |
| `HITL_TEAM_CHANNELS` | optional | Teams team id → team, for each team's own review channel |
| `HITL_RUN_TTL_SEC` | optional | How long a review can be decided (default 7 days); a gate can ask for less. The run and its decision are kept for this long plus one day, whatever the gate asks |
| `HITL_LOCK_TTL_SEC` | optional | Single-flight lock TTL per execution slice, renewed while it runs (default 300s). How long a run stands still after its host was killed |
| `HITL_WORKER_CONCURRENCY` | optional | Concurrent run slices (default 4) |

Setting any HITL transport also requires Redis (already a host dependency) and
constructs the tenant's wakeup queue over Redis. Each durable execution slice is admitted
through the same global and per-DAG concurrency limit and circuit breaker as a synchronous
run; when a limit is full or the breaker is open, the run is deferred and re-enqueued with a
delay instead of failing.

## The review page

With `REVIEW_PAGE_CLIENT_ID` set, the host serves a page at
`<HITL_APPROVAL_BASE_URL>/review?run=<id>`. The reviewer signs in at the realm, reads the review
text (or the output when the DAG has no `show`), can open the whole output below it, and approves
or rejects it (ADR-0124, ADR-0148). Both transports then link to it: the webhook card's Review link,
and a Review button on the bot's card.

The page calls the `/runs` routes with the reviewer's own token, so the same checks
and audit records apply. It keeps the token in memory only.

**It works on a multi-tenant host too.** The supervisor serves the same static page before
authentication. The page's `/runs/:runId` reads and decisions carry the reviewer's token;
the supervisor finds the run's owning tenant by its run record, and only when the token's
`teams` claim admits that tenant's team. Non-run routes such as `/dags` and `/reviews` need
a unique tenant frontend client id (`keycloakClientMapping.clientId` equal to `azp`) or one
matching team; an ambiguous user gets the non-leaking 404. See
[multi-tenant deployment](./multi-tenant-deployment.md#signed-in-users-and-the-review-page) and
[`auth.md`](./auth.md#multi-tenant-signed-in-users).

**Who may review here is decided by the token's `teams` claim**, not by
`HITL_APPROVER_GROUPS` or `HITL_APPROVER_TEAMS`, which only cover the buttons in Teams.
Keep the two in step, for example by filling the claim from the same Entra groups.

Create a client for it in the realm (Keycloak):

| Setting | Value |
|---|---|
| Client authentication | Off (a public client) |
| Flows | Standard flow only |
| PKCE method | `S256` |
| Valid redirect URIs | `<HITL_APPROVAL_BASE_URL>/review`, exactly |
| Web origins | The origin of `HITL_APPROVAL_BASE_URL` |
| Audience mapper | Adds `REALM_JWT_AUDIENCE` (default `fugue-host`) to the access token |
| Attribute mappers | `entra_oid` and `entra_tid` as strings, `teams` as a multi-valued string, in the access token ([`auth.md`](./auth.md)) |

If a proxy sits in front of the host, let `/review` through as it is, and do not
replace its `Content-Security-Policy`.

To try all of it against a throwaway Keycloak and a real browser, run
`examples/hitl-smoke/run-review-page.sh` in the monorepo.

| What the reviewer sees | Why |
|---|---|
| "Your account is not in the team that owns this run" | The `teams` claim does not hold the run's team. "Use another account" returns to the realm; Keycloak first suggests the same account, and its restart button lets you type another |
| "The host did not accept your sign-in" | The token lacks the audience or an Entra claim (the host's log says which), or the sign-in has ended at the realm (the host logs nothing; signing in again is enough) |
| "The sign-in could not be completed" | The text after it says why: `invalid_grant` and the like come from the realm; "does not allow this page" usually means that the client's web origins do not list the host |
| "nothing waiting for review now" | The run was decided, or has moved on |
| "This review is no longer open" | Somebody decided it, or the run was sent back while the page was open. Read it again: a new review may be waiting |

## Provisioning the Bot Framework transport (in-Teams buttons)

> Nothing below is needed for the webhook smoke-test transport.

1. **Create an Azure Bot resource** (Azure Portal → *Azure Bot*). Choose a
   *Multi-tenant* (or single-tenant) Microsoft App. Note the **App ID**.
2. **Give the app a certificate** and set `BOT_APP_CERTIFICATE_PATH` to its PEM
   file; the App ID is `BOT_APP_ID`. The
   commands are in the repository's `docs/runbooks/azure-bot-hitl-provisioning.md`, §2. A client secret (Entra → App registrations → your app →
   Certificates & secrets) works too, as `BOT_APP_PASSWORD`. For single-tenant, set `BOT_TOKEN_URL` to
   `https://login.microsoftonline.com/<tenant>/oauth2/v2.0/token`.
3. **Set the messaging endpoint** on the Azure Bot to
   `https://<your-host>/teams/messages`. The host verifies the inbound Bot
   Framework JWT (issuer `https://api.botframework.com`, audience = `BOT_APP_ID`)
   against the BF JWKS — there is no shared secret on the inbound path. On a multi-tenant
   host, also register the tenant with this App ID as `teamsBotAppId`, and give each tenant
   its own bot: [Reviews in Teams](./multi-tenant-deployment.md#reviews-in-teams).
4. **Enable the Microsoft Teams channel** on the Azure Bot.
5. **Package the Teams app**: zip `manifest.json` (in `packages/host/teams/`; manifest
   v1.25 with `supportsChannelFeatures: "tier1"`, which Teams requires of a channel
   app) with a
   `color.png` (192×192) and `outline.png` (32×32) icon. `${{BOT_APP_ID}}` is
   substituted with your App ID (the Teams Developer Portal / Toolkit does this,
   or replace by hand).
6. **Upload / sideload** the app to your team (Teams → Apps → Manage your apps →
   Upload a custom app) and **add it to the channel** that should receive
   reviews. Adding the bot fires a `conversationUpdate`, and the host stores that
   channel as the review channel of the team `HITL_TEAM_CHANNELS` maps it to.

### Who may approve

Use Entra groups where you can: a person taken out of the group can no longer approve,
without a change to the host. Entra needs some seconds to spread the change (six in our test). Every Teams team is itself such a group.

1. Give the bot's app the application permissions `GroupMember.Read.All` and
   `User.ReadBasic.All` on Microsoft Graph, with an administrator's consent. Entra can take
   an hour before its tokens carry them.
2. Set `BOT_TOKEN_URL` to the tenant's own endpoint. The host refuses to start without it.
3. Set `HITL_APPROVER_GROUPS` to a JSON map from the group's object id to team ids, such as
   `{"<group-id>":["business-sales"]}`. Members of nested groups count too.

Every click asks Microsoft Graph. When it does not answer, nothing is recorded, the clicker
is asked to try again, and the host logs why. A group with hidden membership does not work.

Without groups, list each approver in `HITL_APPROVER_TEAMS` (`{"<user-object-id>":["business-sales"]}`)
and restart the host for every change. The host refuses to start with both.

### Which channel gets the reviews

A team has one review channel: the first one the bot is added to.

- **Adding the bot to another channel** changes nothing. The host logs a warning.
- **To move the reviews**, remove the bot from the review channel, then add it to the new
  one. A run that needs a review in between fails, because its card has nowhere to go.
- **A private or a shared channel** needs the app added to it: *Manage channel → Apps*. Installing
  the app in the team does not cover it, and posting to a private one is refused with a 403.
- **If the review channel is deleted**, remove the app from the team and add it again.
  The host does not act on a deleted channel, and Teams sends nothing for a private one.

### Verify

- Run a `humanReview` DAG → a card with **Approve**/**Reject** appears in the
  channel.
- Click a button → the card refreshes ("Approved by …") and `GET /runs/<id>`
  shows `completed`/`failed`.
- No card? Confirm the bot was added to the channel (the host log shows
  "captured per-team conversation reference") and the messaging endpoint is reachable.

## Security notes

- The inbound `/teams/messages` endpoint is **not** behind the fugue team-token
  middleware; it authenticates the Bot Framework JWT itself and fails closed
  (401 on a bad token, 503 if the JWKS is briefly unreachable). The JWT is
  verified against the BF JWKS with an explicit `RS256` algorithm allowlist and a
  60s clock tolerance.
- The captured `serviceUrl` (where proactive cards are POSTed, with an app-only
  bearer token attached) is **allowlisted** to Microsoft Bot Framework / Teams
  hosts (`https` only): the `*.botframework.com`, `*.skype.com`, and
  `*.smba.trafficmanager.net` subdomain suffixes, plus the exact host
  `smba.trafficmanager.net`. A forged `serviceUrl` is refused at capture and
  again before send, so the connector credential can never leak to an attacker
  host.
- A decision is only ever consumed once, at the gate it targets; a click on an
  already-resolved run records nothing. Only its clicker is told.
- With the bot transport, every decision edits the card for the whole channel; a card sent
  through a webhook does not change. One made in Teams shows the clicker's name, or their
  Entra object id if the host stopped before the click had changed the card. One made over HTTP or on the review page shows the approver's verified
  identity, such as `realm user <subject>`, once the run resumes.
- If the edit fails, the decision stands, the card looks open, the host logs why, and the
  card stays known so a later pass tries again. A click on such a card says that the review
  is over.
- Text a DAG or a downstream error supplies, including the text a gate's `show` returns, is escaped
  for Adaptive Card Markdown: it renders as written, never as a link or formatting (#232). The review
  page sets the text as `textContent`, and Telegram sends it as plain text with positional entities.
- **After upgrading,** a card the old version posted keeps its buttons when it is decided
  outside Teams: the host does not know which message it is.
- A double-click / double-approval cannot double-run side-effecting nodes — a
  single-flight Redis lock serialises processing per run.

- **Button clicks are authorized per team**, at parity with the HTTP approval
  path. The clicker's `from.aadObjectId` is resolved to teams through their Entra
  groups (`HITL_APPROVER_GROUPS`, ADR-0128) or a list (`HITL_APPROVER_TEAMS`)
  and checked against the run's owning DAG team; an unknown or non-member clicker
  is refused ("not authorized to act on this review") and nothing is recorded.
  With neither setting, no one can approve from Teams. `HITL_TEAM_CHANNELS` (`aadGroupId → team`) routes each
  team's cards to its own channel, a confidentiality measure on top of that check.
  Verified live on a test tenant on 2026-12-06 (`examples/live-e2e/README.md`,
  "Teams review cards").

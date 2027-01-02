# Runbook — Azure Bot + Entra provisioning for HITL Teams approvals

**Status:** steps 1–6 executed on a **test tenant** on 2026-12-06 with the live e2e kit (`examples/live-e2e/provision-teams-bot.sh`, `publish-teams-app.sh`); the production go-live checklist below is still the operator's (see [STATUS / HANDOFF](#status--handoff)).
**Owner of the live steps:** operator (Peter Hansen).
**Tracking:** GitHub issue [#24](https://github.com/peterstorm/fugue/issues/24) — must be completed before production HITL go-live.
**Scope:** the *in-Teams interactive* HITL transport (Bot Framework Approve/Reject Adaptive Cards). This is the operator-executed provisioning for the Teams approval transport described in
[`docs/team-security-and-capabilities.md` §7 Human-in-the-loop approvals](../team-security-and-capabilities.md#7-human-in-the-loop-approvals).

> **What this runbook is NOT.** It is *not* the runbook for the agents' own Entra
> identities (the per-agent identities capabilities mint with). That is a separate
> deliverable —
> [`docs/runbooks/entra-fugue-agents-provisioning.md`](entra-fugue-agents-provisioning.md).
> The Azure Bot below uses its **own** Entra app registration (the bot's app id /
> password), unrelated to the agents' identities. Do not conflate the two.

---

## 0. Why this is purely an ops task

The HITL Teams code is **code-complete and merged** — the remaining work is Azure
provisioning + config, no code changes. The seams that exist today (all verified
against `main` at authoring time):

| Concern | Code (verified path) | Notes |
|---|---|---|
| Inbound messaging endpoint | `packages/host/src/http/router.ts` — `registerTeamsBotRoute` mounts `app.post("/teams/messages", …)` | Registered **before** the team-token auth middleware (Teams authenticates with a Bot Framework JWT, not a `fug_` token). Only mounted when `deps.teamsBot` is wired, i.e. when `BOT_APP_ID` and its credential are set. |
| Inbound auth (fail-closed) | `packages/host/src/hitl/adapters/bot/verify.ts` | Verifies the inbound `Authorization: Bearer <jwt>` against the Bot Framework JWKS; enforces issuer `https://api.botframework.com` and **audience = the bot's app id** (`BOT_APP_ID`), RS256 only. Any failure → 401; JWKS fetch failure → 503. |
| Activity handling | `packages/host/src/hitl/adapters/bot/messages-handler.ts` | `conversationUpdate` (bot added) → persist conversation reference (default + per-team via `HITL_TEAM_CHANNELS`); `invoke adaptiveCard/action` with our verb → **authorize the clicker against the run's team** (see below), then record the decision and refresh the card. |
| **In-Teams approver authz (per-team)** | `messages-handler.ts` + `packages/host/src/hitl/identity.ts` (`parseApproverTeams`, `teamsApproverIn`), or `packages/host/src/hitl/adapters/bot/group-approvers.ts` | The button click carries the clicker's `from.aadObjectId`; it is resolved through the Entra groups of `HITL_APPROVER_GROUPS`, asked at every click (ADR-0128), or through `HITL_APPROVER_TEAMS`, parsed once at boot (fail-closed on an unknown id; a key that is not an Entra object id, or a duplicate of one, is logged as a boot warning) and gated on the SAME `canAccessDag` predicate the HTTP approve path uses, against the run's DAG-owning team. A non-member's (or unknown user's) click is refused and `recordApproval` is never called (SC-006). |
| Adaptive Card | `packages/host/src/hitl/adapters/bot/card.ts` | AdaptiveCard v1.4, Approve/Reject `Action.Execute` (verb `fugue.review`) with a required reason on reject. |
| Proactive send | `packages/host/src/hitl/adapters/bot/connector.ts`, `bot-credential.ts` | Mints an app-only connector token via `client_credentials` using `BOT_APP_ID` and its credential (`BOT_APP_CERTIFICATE_PATH` or `BOT_APP_PASSWORD`); default token endpoint `https://login.microsoftonline.com/botframework.com/oauth2/v2.0/token`, scope `https://api.botframework.com/.default`. Single-tenant bots override via `BOT_TOKEN_URL`. |
| `serviceUrl` allowlist | `packages/host/src/hitl/adapters/bot/trusted-host.ts` | The connector only ever sends its bearer token to `*.botframework.com` / `*.skype.com` / `smba.trafficmanager.net` (SSRF / credential-leak defence). |
| Suspend → 202 → poll | `packages/host/src/http/handlers/run-dag.ts` — `startHitlRun` calls `deps.hitl.startRun(admitted, input)`, returns `202 { runId, status: "queued" }` | A DAG with a `humanReview` gate runs on the durable HITL engine instead of inline. |
| Approve (HTTP parity path) | `packages/host/src/http/handlers/runs.ts` — `POST /runs/:runId/approve`, `GET /runs/:runId` | The button path mirrors this; both end in `HitlRunService.recordApproval` (`packages/host/src/hitl/approve-run.ts`). |
| Boot-time checks | `packages/host/src/domain/config.ts` (`botTransportIssues`), `packages/host/src/host.ts` (`checkBotCertificate`) | `BOT_APP_ID` set ⇒ exactly one of `BOT_APP_CERTIFICATE_PATH` and `BOT_APP_PASSWORD`; the certificate's file must be usable; `BOT_TOKEN_URL` must be `https://`. Enforced at startup, not on first review. Whether Entra knows the certificate shows at the first sign-in. |

> **In-Teams approver authorization (now enforced — read before installing).**
> As of Phase 4 (commit `86f82db`), the in-Teams button path **does** bind the
> clicking user to the run's owning team, at parity with the HTTP approve path.
> The clicker's `from.aadObjectId` is resolved through `HITL_APPROVER_GROUPS`
> (Entra group → team ids) or `HITL_APPROVER_TEAMS`
> (config map: `aadObjectId → team ids`) to an approver identity — **fail-closed on
> an unknown id** — and gated on the same `canAccessDag` check the HTTP path uses
> (`messages-handler.ts`; `createGroupApprovers` in `packages/host/src/hitl/adapters/bot/group-approvers.ts`,
> or `parseApproverTeams` and `teamsApproverIn` in `packages/host/src/hitl/identity.ts`). A
> non-member's or unmapped user's click is **refused without recording** (SC-006).
> Per-team conversation routing (`HITL_TEAM_CHANNELS`) additionally delivers each
> team's cards to its own channel.
>
> **Operational requirement:** you MUST set `HITL_APPROVER_GROUPS`, or populate
> `HITL_APPROVER_TEAMS` with the
> AAD object id → team mapping for every approver, or **no one** can approve (the
> gate fails closed — an empty/absent map authorizes nothing). The old
> "single-team-per-channel" deployment invariant is **no longer a security
> requirement** — cross-team approval is prevented by the authz gate itself —
> though per-team channels remain good practice for confidentiality.

---

## 1. Prerequisites

- A Microsoft 365 / Entra tenant with rights to create an **Azure Bot** resource
  and an **Entra app registration**, and to upload a **Teams app** (sideload or
  admin-approved) into the target team/channel.
- A **publicly reachable HTTPS** base URL for the running fugue host (the Bot
  Framework service must be able to POST to it). The messaging endpoint must be
  HTTPS.
- The fugue host deployable with environment variables (this is the only fugue-side
  change — all docs/config, no code).

---

## 2. Provision the Azure Bot + its Entra app registration

The Azure Bot resource carries a **Microsoft App ID**, and its app registration a
**certificate**; these become `BOT_APP_ID` and `BOT_APP_CERTIFICATE_PATH`. The exact creation UI
varies; the load-bearing outputs are what the host needs.

1. **Azure portal → Create a resource → Azure Bot.**
   - Bot handle: e.g. `fugue-hitl-bot`.
   - **Type of App / Microsoft App ID:** create a **new** Entra app registration
     (new Azure Bots are single-tenant, so you MUST set `BOT_TOKEN_URL` in step 4;
     the inbound Bot Framework token of a single-tenant bot passes the host's
     check, verified live on 2026-12-06). Record the **Microsoft App ID** → this is
     `BOT_APP_ID`.
2. **Create a certificate** and add it to that app registration
   ([ADR-0127](../adr/0127-the-bot-signs-in-with-a-certificate.md)):

   ```bash
   (umask 077; openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 365 \
     -subj "/CN=fugue-hitl-bot" -keyout bot-key.pem -out bot-cert.pem
    cat bot-key.pem bot-cert.pem > fugue-bot.pem)
   az ad app credential reset --id <BOT_APP_ID> --append --cert @bot-cert.pem
   ```

   Only the certificate goes to Entra. `--append` keeps the credentials that are
   already there. The last file, key and certificate together, is the one for
   `BOT_APP_CERTIFICATE_PATH`: SENSITIVE, never commit it, and delete the separate
   key file once this one is in the host's secret store.
   - Without a certificate, a client secret works as `BOT_APP_PASSWORD`
     (App registrations → your bot app → Certificates & secrets → New client
     secret). It is sent on every sign-in, so prefer the certificate.
3. **Enable the Microsoft Teams channel** on the Azure Bot
   (Azure Bot → Channels → Microsoft Teams → apply). From the CLI, `az bot msteams
   create` (azure-cli 2.91) fails server-side; PUT the `MsTeamsChannel` channel
   resource through ARM instead (`provision-teams-bot.sh` shows the call).

**Acceptance:** the bot has a Microsoft App ID, an unexpired certificate or client secret,
and the Teams channel enabled.

---

## 3. Set the messaging endpoint → `POST /teams/messages`

The Azure Bot's **Messaging endpoint** must point at the fugue host's bot route.

- Azure Bot → Configuration → **Messaging endpoint** =
  `https://<your-fugue-host>/teams/messages`
  (route verified at `registerTeamsBotRoute` in `packages/host/src/http/router.ts`).

**Acceptance:** the endpoint is saved and is HTTPS. (The route is only live once
`BOT_APP_ID` and its credential are configured on the host — see step 4 — because
`/teams/messages` is mounted only when `deps.teamsBot` is wired.)

---

## 4. Configure the fugue host

Set these on the host (cross-checked against
[`packages/host/.env.example`](../../packages/host/.env.example) and
`packages/host/src/domain/config.ts` — do not invent names):

| Variable | Value | Required? |
|---|---|---|
| `BOT_APP_ID` | the Azure Bot's Microsoft App ID (step 2.1) | enables the in-Teams transport |
| `BOT_APP_CERTIFICATE_PATH` | path of the file with key and certificate (step 2.2), readable by the host alone | **this or `BOT_APP_PASSWORD` is required when `BOT_APP_ID` is set**, never both (enforced at boot, `botTransportIssues` in `config.ts`) |
| `BOT_APP_PASSWORD` | the client secret — SENSITIVE | in place of the certificate |
| `BOT_TOKEN_URL` | `https://login.microsoftonline.com/<tenant>/oauth2/v2.0/token` | **required for single-tenant bots**; omit for multi-tenant (defaults to the `botframework.com` login). Must be `https://`. |
| `HITL_APPROVAL_BASE_URL` | your public host URL (e.g. `https://fugue.example.com`) | recommended; used to build deep-links |
| `REVIEW_PAGE_CLIENT_ID` | the realm client of the review page | optional; adds a Review button that opens the whole output. Works on single-tenant and multi-tenant hosts (the supervisor serves the page before auth and routes user calls by run target). Set up as in `packages/host/docs/hitl-teams.md`, "The review page" |
| `HITL_APPROVER_GROUPS` | JSON `Entra group object id → string[]` (team ids), e.g. `{"<group-id>":["business-sales"]}`; the group's members approve | **this or `HITL_APPROVER_TEAMS` is required for in-Teams approvals**, never both; without either no one can approve. Needs the permissions below |
| `HITL_APPROVER_TEAMS` | JSON `aadObjectId → string[]` (team ids) for every approver, e.g. `{"<aad-oid>":["business-sales"]}` | in place of the groups; a leaver keeps the right until the entry is removed and the host restarted |
| `HITL_TEAM_CHANNELS` | JSON `aadGroupId → fugue team id`, e.g. `{"<aad-group-id>":"business-sales"}` | optional; routes each team's cards to its own channel (confidentiality) |

On a multi-tenant host these go in the tenant's own secrets file, and the tenant is also registered
with the App ID as `teamsBotAppId`; without that every click is refused
([Reviews in Teams](../../packages/host/docs/multi-tenant-deployment.md#reviews-in-teams)).

Notes:
- Setting `BOT_APP_ID` and its credential **takes precedence over** `TEAMS_WEBHOOK_URL`
  when both are present (the in-Teams interactive transport wins).
- A host with **none** of the HITL vars set still boots and runs DAGs (a DAG
  declaring a `humanReview` gate returns 501 until a transport is configured).

**Acceptance:** the host boots without a config error (the bot has one credential,
its certificate is usable, and the `BOT_TOKEN_URL` https check passes), and
`GET /health` is green.

### Let Entra groups decide who approves

`HITL_APPROVER_GROUPS` needs a tenant's `BOT_TOKEN_URL` and two application permissions on
the bot's app: `GroupMember.Read.All` and `User.ReadBasic.All`. An administrator runs:

```bash
GRAPH=00000003-0000-0000-c000-000000000000
for NAME in GroupMember.Read.All User.ReadBasic.All; do
  ROLE=$(az ad sp show --id $GRAPH --query "appRoles[?value=='$NAME'].id" -o tsv)
  az ad app permission add --id <BOT_APP_ID> --api $GRAPH --api-permissions "$ROLE=Role"
done
az ad app permission admin-consent --id <BOT_APP_ID>
az ad group show --group "<group name>" --query id -o tsv   # the id for HITL_APPROVER_GROUPS
```

Entra can hand out tokens without the new permissions for up to an hour. Until then a click
is answered "could not be checked", and the log names the two permissions.
Test with one person in the group and one outside it. Then remove the first from the group,
wait half a minute for Entra to spread the change, and click again.

### Replace the certificate, or move from a client secret to one

The host logs "the bot's certificate expires soon" from 30 days before the date.

1. Create a new certificate and add it to the app beside the old credential (step 2.2).
   Entra may need a minute before it accepts it.
2. Replace the file at `BOT_APP_CERTIFICATE_PATH`. The host reads it at its next
   sign-in, without a restart. Coming from a client secret, set the variable, unset
   `BOT_APP_PASSWORD` and restart.
3. Restart the host, or wait a day: until its token expires, a running host does
   not sign in again. Then start a run with a review and check that its card
   arrives. A refusal is in the log with Entra's code; `AADSTS700027` means that
   the app registration does not have this certificate (yet).
4. Remove the old credential. Until then it still works for whoever holds it:

   ```bash
   az ad app credential list --id <BOT_APP_ID>          # client secrets
   az ad app credential list --id <BOT_APP_ID> --cert   # certificates
   az ad app credential delete --id <BOT_APP_ID> --key-id <keyId>   # with --cert for a certificate
   ```

---

## 5. Build + install the Teams app manifest

The Azure Bot needs a Teams app package (manifest + icons) so the bot can be added
to a channel.

1. Use `packages/host/teams/manifest.json` with `${{BOT_APP_ID}}` replaced by
   `BOT_APP_ID`. It is manifest v1.25 with `supportsChannelFeatures: "tier1"`:
   Teams refuses a channel app without it (the catalog upload answers 400).
2. Zip the manifest + a colour (192×192) and outline (32×32) icon; upload it to
   the tenant's app catalog (Teams admin center → Teams apps → Manage apps →
   Upload new app). Publishing through Graph (`POST /appCatalogs/teamsApps`)
   takes a signed-in user with `AppCatalog.Submit` or `AppCatalog.ReadWrite.All`;
   there is no app-only route.
3. **Add the bot to the target channel**, before any other channel of the team: the
   first one keeps the team's reviews until the bot is removed from it. A private
   channel needs the app added under *Manage channel → Apps*.
   Adding the bot fires a `conversationUpdate` activity → the host persists the
   conversation reference
   (`messages-handler.ts` → `conversation-store.ts`), which is where proactive
   review cards will be posted.

**Acceptance:** the bot appears in the channel, and the host logs
`hitl/bot: captured default conversation reference for proactive reviews`
(and `captured per-team conversation reference` when the channel's `aadGroupId` is
mapped in `HITL_TEAM_CHANNELS`). Approval authorization is enforced per-team via
`HITL_APPROVER_GROUPS` or `HITL_APPROVER_TEAMS` (§0), so a card reaching the wrong channel still cannot be
actioned by a non-member — channel placement is now confidentiality, not the
access gate.

---

## 6. Manual smoke test — suspend → card → approve → resume

This is the end-to-end acceptance for go-live. Pick (or author) a DAG that declares
a `humanReview` gate so the run parks instead of completing inline.

1. **Suspend.** Trigger the DAG (`POST /dags/:dagId/run` with a valid team token).
   Because it gates on `humanReview`, the host hands it to the durable HITL engine
   and returns **`202 { runId, status: "queued" }`** instead of an
   inline result (`startHitlRun` in `run-dag.ts`). Poll `GET /runs/:runId` until
   `status: "suspended"` with a `review.{nodeId,prompt}` (`runs.ts` `statusView`).
2. **Card delivered.** The `onHumanReview` hook fires the notifier, which posts the
   Adaptive Card (Approve/Reject, verb `fugue.review`) proactively into the channel
   via the connector (`connector.ts` → `sendToConversation`). Confirm the card
   appears in Teams with the output-under-review and the two buttons.
3. **Approve.** Click **Approve** on the card. Teams POSTs an
   `invoke adaptiveCard/action` to `https://<host>/teams/messages`; the handler
   verifies the Bot Framework JWT (`verify.ts`), parses the run/node ids
   (parse-don't-validate), confirms the gate is still open at that node, and calls
   `HitlRunService.recordApproval` (`messages-handler.ts` → `service.ts`). The card
   refreshes in place to "Approved by …".
   - *(Optional parity check: the same decision can be made out-of-band via
     `POST /runs/:runId/approve` `{ "decision": "approve" }` — `runs.ts`. Use this
     to sanity-check the engine independently of Teams.)*
4. **Resume.** `recordApproval` re-enqueues the run; the worker resumes it from its
   checkpoint and drives it to completion. Poll `GET /runs/:runId` until
   `status: "completed"` (with `output`). That transition — suspended → approved →
   completed — is the PASS condition.

**Acceptance (PASS):** a single run observed transitioning
`suspended` → (card delivered) → (Approve clicked) → `completed`, with the card
refreshing to the approved outcome. Record the `runId`, the UTC time, and the
observed final status.

> **Reject path (optional but recommended):** repeat with **Reject** + a reason and
> confirm the run resolves to `failed`/rejected per the DAG's gate handling and the
> card refreshes to "Rejected by …".

---

## STATUS / HANDOFF

**Test tenant: executed 2026-12-06. Production go-live: still the operator's (Peter Hansen).**

On a test tenant (Microsoft 365 Business Basic trial, an Azure Bot on the free F0
tier, the host behind a tunnel), steps 1–6 ran with the live e2e kit
(`examples/live-e2e/provision-teams-bot.sh`, `publish-teams-app.sh`):

- install: the host captured the team's channel per team (`HITL_TEAM_CHANNELS`);
- a parked `humanReview` run posted its card to that channel;
- a click by a user outside `HITL_APPROVER_TEAMS` was refused ("not authorized to
  act on this review") and recorded nothing; the run stayed parked;
- Approve by the mapped approver resumed the run to `completed`;
- Reject with a reason ended the run `failed` (`rejected`, with the reason).

Two changes the run needed: the manifest moved to v1.25 with
`supportsChannelFeatures: "tier1"` (Teams refused v1.16), and the Teams channel is
enabled through ARM because `az bot msteams create` fails. The checklist below is
for the production deployment and stays unticked until the operator runs it there.

### Operator checklist (tick when done)

- [ ] **Azure Bot + Entra app created** — Microsoft App ID obtained; certificate added; Teams channel enabled (§2).
- [ ] **Messaging endpoint set** to `https://<host>/teams/messages` (§3).
- [ ] **`BOT_APP_ID` / `BOT_APP_CERTIFICATE_PATH` configured** on the host (+ `BOT_TOKEN_URL` if single-tenant); host boots clean, `/health` green (§4).
- [ ] **`HITL_APPROVER_GROUPS` set** and its permissions consented to, or `HITL_APPROVER_TEAMS` populated with every approver's `aadObjectId → team ids` (§4) — without it the button-path authz gate fails closed and no approval can be recorded.
- [ ] **Teams app manifest installed + bot added to its channel(s)** (§5); set `HITL_TEAM_CHANNELS` if routing per-team cards.
- [ ] **Cross-team refusal verified** — a click from a user who may not approve for the run's team is refused with "not authorized" and records nothing (SC-006).
- [ ] **Smoke test PASS** — one run observed `suspend → Adaptive Card delivered → Approve → resume → completed` (§6).
- [ ] **Result recorded** — `runId`, UTC time, and final status captured here (or in issue #24).

### Result record (operator fills in)

```
Date (UTC):        __________
Bot App ID:        __________ (do NOT record the secret)
Messaging endpoint: __________
Smoke-test runId:  __________
Outcome:           PASS / FAIL  — final status: __________
Notes:             __________
```

**Gate:** this checklist must be fully ticked (smoke test PASS, result recorded)
**before production HITL go-live.** Tracked on GitHub issue
[#24](https://github.com/peterstorm/fugue/issues/24).

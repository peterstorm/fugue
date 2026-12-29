# Live end-to-end identity test

Runs the real host against a **throwaway** Keycloak realm and a **test** Entra tenant, so the identity chain is exercised over the wire: the realm mints an agent's assertion, Entra federates it into the agent's own Graph token, and a DAG node spends it.

This is a functional test of the code, not live verification of a deployment. The evidence template ([`docs/runbooks/identity-live-verification-evidence.md`](../../docs/runbooks/identity-live-verification-evidence.md)) only accepts results from the target tenant and realm.

## Pieces

| File | What it does |
|---|---|
| `provision-realm.sh` | Deletes and recreates the `fugue-e2e` realm to the host's realm contract (runbook §6.1): agent clients `fugue-e2e-agent-mail`, `fugue-e2e-agent-sites` and `fugue-e2e-agent-dynamics`, the `entra-exchange` audience scope, capability scopes, and a frontend client plus test user whose tokens carry `aud=fugue-host`, `entra_oid`, `entra_tid` and `teams`. |
| `provision-tenant.sh` | Under the app-registration model (runbook §9): one app per agent client, one federated credential each, pinned to that agent's service-account `sub`, and `Sites.Selected` for the sites agent. It is idempotent, so re-run it after the issuer URL changes. |
| `provision-agent-id.sh` | Under the Entra Agent ID model (runbook §8), beside the app registrations: per agent client, its own blueprint (`<client>-blueprint`, Graph beta) and principal, exactly one federated credential on it (that client's), and one agent identity under it; `Sites.Selected` for the sites agent's identity. Deletes the shared `fugue-e2e-blueprint` an earlier version made. Idempotent; records `.agentId` in `tenant.json`. |
| `provision-dataverse.sh` | For each agent granted `dynamics:read`: a Dataverse application user for each of its Entra identities (app registration, and agent identity when provisioned), holding one custom role that can only read accounts (runbook §10.3). Records the org host for `DYNAMICS_ORG_HOST`. |
| `provision-teams-bot.sh` | The in-Teams review transport (runbook `azure-bot-hitl-provisioning.md`): the bot's own Entra app and secret, an Azure Bot on the free F0 tier with the Teams channel and its endpoint at the host's tunnel, the Teams app package, and a team "Fugue e2e reviews" with the test user in it. Needs a Teams licence (a Microsoft 365 Business Basic trial) and an Azure subscription the admin is Contributor on. Records `teams.json`. |
| `provision-approver.sh` | A second Teams approver, `fugue-e2e-approver`: a licensed Entra user in the e2e team beside the employee of `provision-frontend.sh`. `run-host.sh` then lets both approve. Records `approver.json` |
| `admin-client.sh` | Sourced by the scripts that act as the admin with a Graph permission the Azure CLI's token lacks: one public client, `fugue-e2e-admin`, holding exactly `AppCatalog.ReadWrite.All`, `TeamsAppInstallation.ReadWriteForTeam` and `Sites.FullControl.All`, consented for the admin alone. One device-code sign-in, then its refresh token is kept in `$E2E_STATE/admin-client.json` (mode 600); a scope added later reaches the same token after consent propagates (it waits out `AADSTS65001`). It was first `fugue-e2e-teams-publisher`, renamed in place so an existing sign-in carries over. |
| `publish-teams-app.sh` | Publishes the Teams app package to the tenant catalog and installs it in the team, which the Azure CLI login cannot do, as the admin through `admin-client.sh`. Run it with the host up under the bot transport. |
| `provision-m365.sh` | App-mode resource grants on a tenant with Microsoft 365 licences (runbook §10.1, §10.2), for each of the mail and sites agents' Entra identities (app registration, and agent identity when provisioned). SharePoint: `read` on the root site for the sites agent (`Sites.Selected`), none on the e2e team's site (the control). Exchange, RBAC for Applications only: the test user's mailbox tagged `CustomAttribute10=fugue-e2e-mail`, a management scope over it, the identity registered with Exchange and assigned `Application Mail.Send` over that scope; the admin's mailbox is the control. It customizes a new tenant's Exchange organization first, which can take hours to reach every Exchange server (re-run until `New-ManagementScope` is accepted). Also makes `fugue-e2e-private`, a private group site without the test user, for delegated mode. Records `m365.json`. |
| `restart-host.sh` | Stops the host on its port, flushes its Redis (so no cached token survives) and starts `run-host.sh` again. `E2E_KEEP_REDIS=1` keeps Redis, and with it the Teams channel the bot captured. |
| `run-host.sh` | Boots `packages/host` with this directory as the DAG repo, configured from the state files: the identity keys from `host-env.sh`, then the secrets (the agents' realm credentials, the custody keys) and the HITL transport. Without `tenant.json` the Entra leg stays dark. `E2E_IDENTITY_MODEL=agent-id` boots the Agent ID objects, `E2E_DELEGATION=off` boots app mode with delegation provisioned, and `E2E_AGENT_IDENTITIES` / `E2E_AGENT_BLUEPRINTS` / `E2E_AGENT_CLIENT_MAP` / `E2E_AGENT_CLIENT_SCOPES` / `E2E_CAPABILITY_AUTHORITY` override the maps and the capability modes for negative controls. It boots the stock `packages/host/src/main.ts` either way. |
| `host-env.sh` | Sourced by `run-host.sh` and `provision-delegation.sh`: exports the host's identity configuration from the state files, none of it secret (`AGENT_CLIENT_MAP`, `AGENT_CLIENT_SCOPES`, the `ENTRA_*` keys, `DELEGATED_CLIENT_APPS`, `DELEGATED_SCOPE`, and `CAPABILITY_AUTHORITY` from `.delegation.agents`, ADR-0108): exactly what `fugue-onboard-agent` reads. To check the tenant against it: `source host-env.sh && host_env && bun ../../packages/host/src/main-onboard-agent.ts --all` (exit 3 names what differs). |
| `provision-delegation.sh` | Delegated mode for one agent (`E2E_DELEGATED_AGENT`, default the dynamics agent; runbook §11), under either model (`E2E_IDENTITY_MODEL`). It makes the kit's own client, `fugue-e2e-user-client` (`DELEGATED_CLIENT_APPS`), admin-consented for `offline_access` so its refresh token can be kept; records the agent's delegation under `.delegation.agents`: the capability the realm assigns it, with that capability's standard delegated permissions (`DELEGABLE_PERMISSIONS`, ADR-0109) or `E2E_DELEGATED_PERMISSIONS`, and a custody key; then onboards the agent with the production command, `fugue-onboard-agent --agent <agent> --apply`, under the configuration `run-host.sh` boots with (`host-env.sh`). That one step exposes the audience's admin-only `access_agent` scope with v2 tokens, pre-authorizes the client, admin-consents the permissions and `offline_access`, and under Agent ID declares them inheritable on the blueprint. Both delegated grants then request exactly those permissions (`<resource>/<permission>`, never `.default`, ADR-0106). |
| `sign-in-user.sh` | The test user's Entra token for `X-Fugue-Delegated-Authorization`, for the delegated audience of `E2E_IDENTITY_MODEL` and `E2E_DELEGATED_AGENT` (each delegating agent has its own audience; one kept refresh token serves them all). It redeems the refresh token kept from the last sign-in (the client is admin-consented for `offline_access`), so after the first sign-in it needs no device code until that token expires (about 90 days unused) or is revoked; `E2E_DEVICE_CODE=1` forces a new sign-in. It refuses to keep a token for anyone but the test user, such as an admin session the browser reused. |
| `provision-frontend.sh` | The browser frontend (ADR-0110). Idempotent; re-running it rotates no secret and resets no password. It sets up:<br>- **The broker app**, `fugue-e2e-keycloak-broker`: an Entra web app with the realm's broker endpoint as its redirect, the email and name optional claims, and Graph `openid profile email` admin-consented.<br>- **The SPA redirect** `<APP_ORIGIN>/redirect.html` on the kit's user client (`DELEGATED_CLIENT_APPS`), with `openid profile offline_access` consented.<br>- **A licensed employee**, `fugue-e2e-employee`.<br>- **The Keycloak identity provider** `azuread`: Entra v2 with PKCE, `storeToken` off, and mappers writing `oid` to `entra_oid` and `tid` to `entra_tid`, plus team `$E2E_TEAM`.<br>- **A public PKCE client**, `fugue-e2e-spa`.<br>Records `frontend.json` (mode 600; it holds the broker secret, the employee's password and its authenticator secret). |
| `run-frontend.sh` | Serves `examples/delegated-frontend` on the port of the app origin `provision-frontend.sh` recorded in `frontend.json` (its `APP_ORIGIN`, default `http://localhost:5173`), configured from `frontend.json` and `tenant.json`, proxying the run API to the host. |
| `webhook-receiver.ts` | Answers the review notifications with 200 (the host fails a review whose notification is not delivered, ADR-0060). Run it behind a quick tunnel. |
| `dags/e2e/sites`, `dags/e2e/mail`, `dags/e2e/dynamics` | One node each, calling `readSite`, `sendMail` or the Dataverse `read` through the brokered handle. |
| `dags/e2e/dynamics-review` | A human-review gate, then the Dataverse read: the delegated flow (establish at start, park with sealed custody, redeem on resume). |
| `dags/e2e/sites-review` | A human-review gate, then the SharePoint read (shared with `e2e-sites`, `sites-read.ts`). The browser check's re-authorization case parks it. |

Secrets (client secrets, the test user's password, the admin token) live only in `$E2E_STATE`, mode 600. No script puts a secret, token, refresh token or device code on a command line, where any local user reads it (ps, /proc/PID/cmdline): `jq` reads them from its environment (`SECRET=… jq '$ENV.SECRET'`), and `curl` reads them from stdin (`-d @-`, `--data-urlencode name@-`) or from a `/dev/fd` path (`-H @<(printf 'Authorization: Bearer %s\n' "$TOKEN")`; `printf` is a bash builtin, so it starts no process).

## Run

```sh
export E2E_STATE=$(mktemp -d)
# 1. Keycloak, reachable by Entra through a quick tunnel (the URL is the issuer host)
cloudflared tunnel --no-autoupdate --url http://127.0.0.1:8180 &       # note the https://….trycloudflare.com URL
docker run -d --name fugue-e2e-keycloak -p 127.0.0.1:8180:8080 \
  -e KC_BOOTSTRAP_ADMIN_USERNAME=admin -e KC_BOOTSTRAP_ADMIN_PASSWORD="$KC_ADMIN_PASSWORD" \
  -e KC_HOSTNAME="$TUNNEL_URL" -e KC_HOSTNAME_BACKCHANNEL_DYNAMIC=true -e KC_PROXY_HEADERS=xforwarded -e KC_HTTP_ENABLED=true \
  quay.io/keycloak/keycloak:26.8.2 start-dev
# 2. Realm, then tenant (az logged in as a tenant admin)
KC_ADMIN_PASSWORD=… E2E_TEAM=e2e ./provision-realm.sh
REALM_ISSUER="$TUNNEL_URL/realms/fugue-e2e" ./provision-tenant.sh
DATAVERSE_HOST=orgXXXX.crm4.dynamics.com ./provision-dataverse.sh     # optional: a free Power Apps Developer Plan environment
# 3. Host (Redis on 6406)
redis-server --bind 127.0.0.1 --protected-mode yes --port 6406 --save '' --appendonly no --daemonize yes
REALM_ISSUER="$TUNNEL_URL/realms/fugue-e2e" ./run-host.sh &
```

A quick tunnel gets a new URL on every start. The issuer changes with it, so re-run all three steps.

## Limits of a free tenant

Without Microsoft 365 licences there are no mailboxes and no SharePoint. The token acquisition and its refusals are real, but the final Graph call answers with a refusal (`downstream-denied`).

The success path runs through Dataverse instead, or through mail and SharePoint on a tenant with a Microsoft 365 licence ([below](#microsoft-365-mail-and-sharepoint)). A free Power Apps Developer Plan environment (sign up as a work account of the tenant) has sample accounts. `e2e-dynamics` with `{"entity":"accounts"}` returns them, and `{"entity":"contacts"}` is refused, because the agent's role reads accounts only.

## Teams review cards

```sh
HOST_PUBLIC_URL=$(…tunnel to :3077…)
HOST_PUBLIC_URL=… ./provision-teams-bot.sh                  # bot app, Azure Bot (F0), Teams channel, package, team
HOST_PUBLIC_URL=… REALM_ISSUER=… ./restart-host.sh           # run-host.sh picks the bot transport from teams.json
HOST_PUBLIC_URL=… ./provision-teams-bot.sh                  # again, with the host up: the team and its member
./publish-teams-app.sh                                       # publish and install: the host logs the captured channel
E2E_KEEP_REDIS=1 E2E_DELEGATION=off … ./restart-host.sh      # later restarts keep the captured channel
```

`run-host.sh` with `teams.json` sets `BOT_APP_ID`, `BOT_APP_PASSWORD` (or `BOT_APP_CERTIFICATE_PATH`, from `E2E_BOT_CERTIFICATE_PATH`), `BOT_TOKEN_URL` (new Azure Bots are single tenant), `HITL_APPROVER_TEAMS` (the test user may approve team `e2e`; with `approver.json`, so may that account and the employee) and `HITL_TEAM_CHANNELS` (the team's channel gets team `e2e`'s cards); `E2E_HITL_TRANSPORT=webhook` keeps the webhook instead. What the 2026-12-06 run showed, on a Business Basic trial:

| Case | Result |
|---|---|
| Install | the host captured the team's channel as team `e2e`'s (`captured per-team conversation reference`) |
| Card | `e2e-dynamics-review` parked and its card posted to the channel |
| Admin clicks Approve (not in `HITL_APPROVER_TEAMS`) | "not authorized to act on this review"; the host refused it (`approver not authorized for the run's team`) and recorded nothing; the run stayed parked |
| Test user clicks Approve | accepted (the single-tenant bot's Bot Framework token verified), the run resumed and completed with 10 accounts |
| Test user clicks Reject with a reason | the run failed `rejected` ("node 'review' rejected: testing reject") and never minted a credential |

The 2026-12-25 run, with delegated runs and two approvers (`provision-approver.sh`):

| Case | Result |
|---|---|
| Approve a delegated run | completed with the signed-in user's own rights; the audit record names channel `teams` |
| Restart the host while the run waits, then click the old card | accepted; the run completed |
| Double click | one decision, one read |
| Two approvers click the same card at once | one decision; both see who approved, and the later one is told "This review was already decided." |
| Add the app to a second channel, then remove it there | reviews stay in the first channel; the host warns |
| Remove the app from the team, then add it again | the review channel is given up, then captured again |
| Private channel | 403 until the app is added under *Manage channel → Apps*; then the card posts and its buttons work |
| Shared channel | works the same way, tested on 2026-12-28: add the app under *Manage channel → Apps*; then approve, reject and a refused clicker all work |

The 2026-12-26 run, with the `hitl-smoke` DAG on the bot transport, decided over `POST /runs/<runId>/approve` with the admin token:

| Case | Result |
|---|---|
| Approve, reject, or approve with an edited output | the card in an open channel changed within about 2 seconds, without a reload, and names the outcome and "admin" |
| Send the run back, then approve it | two cards; each keeps its own outcome |
| Restart the host between the card and the decision | the card changed |
| Click Approve in Teams | the card names the clicker |

The 2026-12-28 run, with a DAG that saves what was approved to Postgres and `HITL_APPROVER_GROUPS`, on a single-tenant host:

| Case | Result |
|---|---|
| Approve | completed, and the rows are in the database |
| Someone outside the approver group clicks | "You are not authorized to act on this review."; the run stays parked |
| Kill the host with `kill -9` while the card waits, start it, then click | completed |
| The database is away when the run is approved | failed `retry-exhausted` after about 50 seconds; the channel gets the "Run failed" card |
| A delegated run whose user lost their role before the approval | failed `downstream-denied`; nothing was read |

The same day on a multi-tenant host (ADR-0132), with the bot's settings only in the tenant's secrets file:

| Case | Result |
|---|---|
| The tenant is registered without `teamsBotAppId` | the click is answered 401 and Teams shows "Unable to reach app. Please try again."; the worker's and the supervisor's logs name the setting; the run stays parked |
| Set it, restart the host, click the same card | completed |
| Click Reject after the worker was stopped for being idle | the click started the worker and was answered about 1.6 seconds after it began to start; the run failed `rejected` with the reason |
| Someone outside the approver group clicks | "You are not authorized to act on this review." |
| Kill the worker with `kill -9`, then click Approve | completed |
| Remove the app from the team, then add it again | the review channel is given up, then captured again; the next card arrives there and its buttons work |

The multi-tenant cases again on the 0.18.0 release, where the supervisor verifies a message before it looks up the tenant, with `BOT_APP_ID` written in capitals:

| Case | Result |
|---|---|
| Approve; reject after the worker was stopped for being idle; a click from outside the approver group | as above |
| No token, a token that is no JWT, and a forged one for a registered and for an unregistered bot | the same 401 for all four; the supervisor's log names each reason |
| The tenant is registered with another bot | a genuine click is answered 401; both logs name `teamsBotAppId`; the run stays parked |
| Register the right bot, restart the host, click the same card | completed |

After the bot's endpoint was changed, a click a minute later still did not reach the new address; the next one did.

Right after the browser signed in, its open channel showed neither the edits nor a new card until it was reloaded; every later case updated by itself.

Teams refused the repository's original manifest (v1.16): it now requires manifest v1.25 with `supportsChannelFeatures: "tier1"` for a channel app, and v1.25 drops `packageName` and spells the scope `groupChat`.

## Delegated flow

```sh
./provision-delegation.sh
DATAVERSE_HOST=orgXXXX.crm4.dynamics.com DATAVERSE_ENV_ID=<environment id> ./provision-dataverse.sh   # licenses, syncs and roles the test user
bun webhook-receiver.ts & cloudflared tunnel --no-autoupdate --url http://127.0.0.1:8190 &
TEAMS_WEBHOOK_URL=https://….trycloudflare.com/hook REALM_ISSUER=… ./restart-host.sh
./sign-in-user.sh                                          # sign in as the test user
REALM_USER_TOKEN=…                                         # the realm user's access token
curl -H @<(printf 'Authorization: Bearer %s\nX-Fugue-Delegated-Authorization: Bearer %s\n' "$REALM_USER_TOKEN" "$(jq -r .access_token "$E2E_STATE/user-entra.json")") \
  -d '{"entity":"accounts"}' -H 'Content-Type: application/json' http://127.0.0.1:3077/dags/e2e-dynamics-review/run
# poll GET /runs/<runId> until suspended, POST /runs/<runId>/approve {"decision":"approve"}, poll until completed
```

The run establishes delegation at start (on-behalf-of with `offline_access`, as the agent), parks holding one sealed custody record, redeems it on approval and reads with the user's own Dataverse rights: with every role removed from the test user's Dataverse record the same read is refused, naming that user.

### Cutting a user off

The 2026-12-28 run checked the runbook's cut-offs (`docs/runbooks/entra-fugue-agents-provisioning.md`, section 15) under Agent ID. Delegated `e2e-sites-review` runs waited at their review while the user was cut off, and were approved afterwards. The user was the employee of `provision-frontend.sh`: put the `oid` and `upn` of `.employee` in `frontend.json` in `.user` of `tenant.json`, and run `provision-realm.sh` with that `oid` as `E2E_USER_OID` and the tenant's id as `E2E_TENANT_ID`.

| Case | Result |
|---|---|
| No cut-off | completed; the stored credential was deleted |
| Disable the user, approve 3, 30 and 75 seconds later | each run parked `awaiting-reauthorization{refused}` and its stored credential was destroyed. The user could not start a new run either (`delegation-not-established{refused}`) |
| Enable the user, sign in again and re-authorize one of those runs | completed |
| `revokeSignInSessions`, approve 1, 15, 45 and 110 seconds later | the same as disabling; re-authorizing after a new sign-in completed |
| An admin resets the password, approve about 10 and 140 seconds later | **both completed** |
| An admin sets a temporary password that must be changed, approve 6 and 431 seconds later | **both completed** |
| The user changes their own password in the browser, approve 13, 150 and 435 seconds later | **all three completed** |

So a password change or reset does not stop a waiting run, as the runbook says: disable the user or revoke their sessions. After the user's own change, Entra refused the refresh token of their own sign-in (`AADSTS50173`), and the runs still completed. That the user is signed out does not mean the agent is.

### Rotation, rollback and refusal rehearsals

The 2026-12-29 run rehearsed the runbook's sections 16 to 18 with `e2e-sites-review` runs waiting at their review. It found two defects, both fixed in ADR-0133; the results below are from the fixed host.

| Case | Result |
|---|---|
| Unset `ENTRA_AGENT_IDENTITIES`, or `ENTRA_TENANT_ID`, or `DELEGATED_SCOPE` | the host starts and warns. A new delegated run gets 503 `delegation-unconfigured` naming the key, and the manifest says the same. A waiting run fails when approved, and its stored credential is deleted. Before the fix the host did not start |
| An `app` run while `DELEGATED_SCOPE` is unset | 200, the site read |
| Switch the identity model, in each direction | a waiting run parks `awaiting-reauthorization{refused}` when approved. A token for the old audience is refused (`delegated-token-invalid{audience}`); with a new one it completes. Before the fix the run failed for good (`AADSTS7000110`) |
| New custody key active, old one kept | a run sealed under the old key completes; new runs are sealed under the new key |
| Old custody key removed | the waiting run parks `custody-unopenable`. Someone else's re-authorization is refused; the initiator's completes it |
| Realm client secret changed, host still on the old one | a new run is refused 503. A waiting run approved then **fails for good**; both work again with the new secret |

Refusals at the start of a delegated run, each before the host asks Entra for a credential:

| Delegated token | Answer |
|---|---|
| none | 401 `delegated-token-required` |
| another user's, or the same token with another realm user signed in | 403 `identity-binding-mismatch{oid}` |
| a realm user of another tenant | 403 `identity-binding-mismatch{tid}` |
| for another agent | 401 `delegated-token-invalid{audience}` |
| from a client that is not allowed | 401 `delegated-token-invalid{client}` |
| without the configured scope | 401 `delegated-token-invalid{scope}` |
| changed signature, or the realm token in its place | 401 `delegated-token-invalid{signature}` |
| not a token | 401 `delegated-token-invalid{malformed}` |

An expired token was not tried live.

Time to a new credential, 100 samples each and none failed, from a developer machine with the realm behind a tunnel:

| Path | p50 | p95 | max | Target p95 |
|---|---|---|---|---|
| App registration | 116 ms | 165 ms | 348 ms | 1500 ms |
| Agent ID | 174 ms | 236 ms | 416 ms | 2000 ms |
| Delegated, Agent ID | 263 ms | 305 ms | 513 ms | 2500 ms |

App-only mail and SharePoint are still refused with 401 under Agent ID, as on 2026-12-06.

### Refused realm tokens

The host of the 2026-12-28 run refused these realm tokens:

| Token | Answer |
|---|---|
| Changed signature, changed `teams` claim, `alg: none`, expired, or an agent's own token (no `fugue-host` audience) | 401 |
| A header that names an unknown extension called `network` | 401 (0.18.0 and earlier can answer 503) |
| Signed by another realm | 401 (0.18.0 and earlier answer 503 and log an outage of the realm's keys) |
| A user of another team, reading the run or starting the DAG | 403 |

## Entra Agent ID model

```sh
REALM_ISSUER=… ./provision-agent-id.sh                    # one blueprint, credential and agent identity per agent client
DATAVERSE_HOST=orgXXXX.crm4.dynamics.com ./provision-dataverse.sh   # a Dataverse user for the agent identity too
E2E_IDENTITY_MODEL=agent-id E2E_DELEGATION=off REALM_ISSUER=… ./restart-host.sh                       # app mode
E2E_IDENTITY_MODEL=agent-id ./provision-delegation.sh                                               # delegated audience = the agent's own blueprint
E2E_IDENTITY_MODEL=agent-id TEAMS_WEBHOOK_URL=… REALM_ISSUER=… ./restart-host.sh && E2E_IDENTITY_MODEL=agent-id ./sign-in-user.sh
```

Agent ID is a Microsoft preview, created through Graph beta; a free developer tenant accepted it on 2026-12-04. The host acquires a resource credential in two steps: the blueprint exchanges the agent's realm assertion for a T1 naming the agent identity (`fmi_path`), and the agent identity spends the T1. What the 2026-12-04 run showed, against the runbook's §7 items:

| Item | Result |
|---|---|
| S1 | Graph accepted the Keycloak issuer on the blueprint, and step 1 returned a T1 (`azp` the blueprint, `sub` naming the agent identity) |
| S2 | The T1 yielded Graph and Dataverse credentials issued to the agent identity (`oid` and `azp` the agent identity, `xms_par_app_azp` the blueprint) |
| S3 | One changed hex digit of the subject: `AADSTS700213`, 200 again after reverting. Step 1 issues a T1 for **any** `fmi_path`; step 2 refuses an identity outside the blueprint (`700211`) and a T1 presented as a sibling (`7002142`). The agent identity cannot use the realm assertion directly (`70025`) |
| S5 | A Dataverse application user for the agent identity reads accounts; contacts are denied |
| S6 | Sign-ins: step 1 under the blueprint (`agentIdentityBlueprintPrincipal`, with `federatedCredentialId`), step 2 under the agent identity (`agenticAppInstance`, `parentAppId` the blueprint) |
| S7 | No secret or certificate on the blueprint, its principal or the agent identities |
| D8 (a) to (c) | v2 user token with `aud` the blueprint; on-behalf-of as the agent identity through inherited, blueprint-granted consent returned a refresh credential; the delegated read ran with the user's rights (refused when the user had no Dataverse role) |
| Host | `ENTRA_IDENTITY_MODEL=agent-id`: real rows in app and delegated mode, audit naming blueprint and identity, cache reuse; refusals for an identity outside the blueprint (`federation-rejected`, `700211`) and a subject mismatch (`700213`) |
| Per-agent blueprints (rerun 2026-12-04) | With `ENTRA_AGENT_BLUEPRINTS`: app mode reads accounts (contacts denied), delegated mode completes through review with the user's rights. Two agents' identities swapped: Entra refuses step 1 (`7002134`), no credential. Two agents' blueprints swapped: `700213`. A shared blueprint: the host refuses to boot (`blueprint-shared`). On-behalf-of by the mail agent's identity with a user token for the dynamics agent's blueprint: `AADSTS82010` (the assertion audience is not the identity's parent) |
| Not run | D8 (d). S4 (Exchange) and the SharePoint half of S5 ran on 2026-12-06 under a licence: [Microsoft 365 mail and SharePoint](#microsoft-365-mail-and-sharepoint) |

**Why one blueprint per agent client.** Step 1 issues a T1 for any identity under a blueprint, so the first run, with one blueprint shared by every agent, let one agent's realm credential reach every agent identity there: with two agents' identities swapped in `E2E_AGENT_IDENTITIES`, Entra minted a credential for the other agent's identity and only its Dataverse role stopped the read. With each agent client on its own blueprint, Entra refuses that swap, and a user token for one agent's blueprint is refused to every other agent's identity. Runbook §2 and ADR 0093's amendment record this.

## Microsoft 365 mail and SharePoint

Issue #80 item 6, on a Microsoft 365 Business Basic trial (Exchange Online and SharePoint for the admin and the test user).

```sh
./provision-m365.sh                                                     # app-mode site and mailbox grants, the private control site
for a in fugue-e2e-agent-dynamics fugue-e2e-agent-mail fugue-e2e-agent-sites; do
  E2E_DELEGATED_AGENT=$a ./provision-delegation.sh                      # once per model: E2E_IDENTITY_MODEL=agent-id too
done
E2E_DELEGATED_AGENT=fugue-e2e-agent-sites ./sign-in-user.sh             # the user token for that agent's audience
# e2e-sites {"siteId": …} and e2e-mail {"from": …, "to": …}, as the test user; app mode with E2E_DELEGATION=off
```

What the 2026-12-06 run showed. This is the kit's functional test on a test tenant; it is not deployment evidence, which the evidence template takes only from the target tenant.

| Case | app-registration | agent-id |
|---|---|---|
| App, SharePoint, granted root site | 200, the site read | **401 `unauthenticated`** ("Request is allowed in this context."), with a token carrying `roles: [Sites.Selected]` and the grant in place |
| App, SharePoint, ungranted team site | 403 `accessDenied` | 401, as above |
| App, Exchange RBAC (`Test-ServicePrincipalAuthorization`) | `Application Mail.Send` InScope True on the test user's mailbox, False on the admin's | the same |
| App, sendMail from the scoped mailbox | 202, delivered (message trace) | **401, empty body** |
| App, sendMail from the admin's mailbox | 403 `ErrorAccessDenied` | 401, as above |
| Delegated, read the root site and the team site (the user can read both) | 200, both | 200, both |
| Delegated, read `fugue-e2e-private` (the user is not a member) | 403 `accessDenied` | 403 `accessDenied` |
| Delegated, sendMail from the user's own mailbox | 202, delivered | 202, delivered |
| Delegated, sendMail from the admin's mailbox | 403 `ErrorAccessDenied` | 403 `ErrorAccessDenied` |
| Delegated, a user token for the sites agent's audience presented to `e2e-mail` | 401 `delegated-token-invalid{audience}`, before any Entra call | the same |

Each delegated grant asked for the capability's one permission (`Mail.Send`, `Sites.Read.All`), never `.default` (ADR-0106).

Under Agent ID, SharePoint and Exchange refuse the agent identity's **app-only** token at authentication (401) while accepting its on-behalf-of token: delegated mode works, `app` mode does not. Microsoft documents neither; two public Microsoft Q&A threads report the same refusals ([SharePoint](https://learn.microsoft.com/en-us/answers/questions/5919010/sites-selected-per-site-write-grant-returns-401-no), [Exchange](https://learn.microsoft.com/en-us/answers/questions/5951873/do-entra-agent-id-agent-identities-support-exchang)). A deployment needing app-mode mail or SharePoint selects `app-registration` (runbook §3) until Agent ID supports it. The Exchange 401 was observed inside the 30-minute to 2-hour window Exchange takes to apply a new assignment; the app registration's identical assignment already worked, and the refusal is at authentication, not scope.

## Browser frontend

Issue #80 item 1 (ADR-0110). An employee signs in to a browser app through the realm, which brokers Entra, and starts delegated runs with no further Microsoft prompt. MSAL gets each agent's user token from the Entra session the sign-in left.

```sh
KC_ADMIN_PASSWORD=… ./provision-frontend.sh            # once; the employee, the broker, the identity provider, the SPA client
./run-frontend.sh &                                     # http://localhost:5173, the run API proxied to the host
cd ../delegated-frontend
bun verify-frontend.ts                                  # Playwright drives Chrome as the employee
THIRD_PARTY_COOKIES=blocked bun verify-frontend.ts      # Chrome's third-party cookie phase-out
REAUTHORIZE=1 bun verify-frontend.ts                    # plus revoke, approve, re-authorize from the browser
```

The checks run without anyone at the keyboard. The tenant's security defaults require MFA, so the first sign-in registers an authenticator app for the employee and keeps its secret, and every later sign-in answers with a computed code. Results are in `examples/delegated-frontend/README.md`.

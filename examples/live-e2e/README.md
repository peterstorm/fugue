# Live end-to-end identity test

Runs the real host against a **throwaway** Keycloak realm and a **test** Entra tenant, so the identity chain is exercised over the wire: the realm mints an agent's assertion, Entra federates it into the agent's own Graph token, and a DAG node spends it.

This is a functional test of the code, not live verification of a deployment. The evidence template ([`docs/runbooks/identity-live-verification-evidence.md`](../../docs/runbooks/identity-live-verification-evidence.md)) only accepts results from the target tenant and realm.

## Pieces

| File | What it does |
|---|---|
| `provision-realm.sh` | Deletes and recreates the `fugue-e2e` realm to the host's realm contract (runbook §6.1): agent clients `fugue-e2e-agent-mail`, `fugue-e2e-agent-sites` and `fugue-e2e-agent-dynamics`, the `entra-exchange` audience scope, capability scopes, and a frontend client plus test user whose tokens carry `aud=fugue-host`, `entra_oid`, `entra_tid` and `teams`. |
| `provision-tenant.sh` | Under the app-registration model (runbook §9): one app per agent client, one federated credential each, pinned to that agent's service-account `sub`, and `Sites.Selected` for the sites agent. It is idempotent, so re-run it after the issuer URL changes. |
| `provision-dataverse.sh` | For each agent granted `dynamics:read`: a Dataverse application user holding one custom role that can only read accounts (runbook §10.3). Records the org host for `DYNAMICS_ORG_HOST`. |
| `restart-host.sh` | Stops the host on its port, flushes its Redis (so no cached token survives) and starts `run-host.sh` again. |
| `run-host.sh` | Boots `packages/host` with this directory as the DAG repo, configured from the state files. Without `tenant.json` the Entra leg stays dark. |
| `provision-delegation.sh` | Delegated mode for the dynamics agent (runbook §11): the agent's app exposes an admin-only `access_agent` scope with v2 tokens; `fugue-e2e-user-client` is the only pre-authorized client; the agent is admin-consented for Dataverse `user_impersonation` and `offline_access`; a custody key is generated. It records a catalog marking `dynamics:read` delegated. |
| `sign-in-user.sh` | Device-code sign-in of the test user on the allowlisted client; writes the user's Entra token for `X-Fugue-Delegated-Authorization`. |
| `webhook-receiver.ts` | Answers the review notifications with 200 (the host fails a review whose notification is not delivered, ADR-0060). Run it behind a quick tunnel. |
| `../../scripts/live-e2e-host.ts` | The host entry `run-host.sh` uses when a delegated catalog is configured: `main.ts` plus the embedder's `capabilityCatalog`, the only way a catalog marking a capability delegated reaches the host. |
| `dags/e2e/sites`, `dags/e2e/mail`, `dags/e2e/dynamics` | One node each, calling `readSite`, `sendMail` or the Dataverse `read` through the brokered handle. |
| `dags/e2e/dynamics-review` | A human-review gate, then the Dataverse read: the delegated flow (establish at start, park with sealed custody, redeem on resume). |

Secrets (client secrets, the test user's password, the admin token) live only in `$E2E_STATE`, mode 600.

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
redis-server --port 6406 --save '' --appendonly no --daemonize yes
REALM_ISSUER="$TUNNEL_URL/realms/fugue-e2e" ./run-host.sh &
```

A quick tunnel gets a new URL on every start. The issuer changes with it, so re-run all three steps.

## Limits of a free tenant

Without Microsoft 365 licences there are no mailboxes and no SharePoint. The token acquisition and its refusals are real, but the final Graph call answers with a refusal (`downstream-denied`).

The success path runs through Dataverse instead. A free Power Apps Developer Plan environment (sign up as a work account of the tenant) has sample accounts. `e2e-dynamics` with `{"entity":"accounts"}` returns them, and `{"entity":"contacts"}` is refused, because the agent's role reads accounts only.

## Delegated flow

```sh
./provision-delegation.sh
DATAVERSE_HOST=orgXXXX.crm4.dynamics.com DATAVERSE_ENV_ID=<environment id> ./provision-dataverse.sh   # licenses, syncs and roles the test user
bun webhook-receiver.ts & cloudflared tunnel --no-autoupdate --url http://127.0.0.1:8190 &
TEAMS_WEBHOOK_URL=https://….trycloudflare.com/hook REALM_ISSUER=… ./restart-host.sh
./sign-in-user.sh                                          # sign in as the test user
curl -H "Authorization: Bearer <realm user token>" -H "X-Fugue-Delegated-Authorization: Bearer <user-entra access_token>" \
  -d '{"entity":"accounts"}' -H 'Content-Type: application/json' http://127.0.0.1:3077/dags/e2e-dynamics-review/run
# poll GET /runs/<runId> until suspended, POST /runs/<runId>/approve {"decision":"approve"}, poll until completed
```

The run establishes delegation at start (on-behalf-of with `offline_access`, as the agent), parks holding one sealed custody record, redeems it on approval and reads with the user's own Dataverse rights: with every role removed from the test user's Dataverse record the same read is refused, naming that user.

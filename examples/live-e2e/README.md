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
| `dags/e2e/sites`, `dags/e2e/mail`, `dags/e2e/dynamics` | One node each, calling `readSite`, `sendMail` or the Dataverse `read` through the brokered handle. |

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

#!/usr/bin/env bash
# run-host.sh: boot the real fugue host against the throwaway realm (and, once
# provisioned, the test Entra tenant), with examples/live-e2e as the DAG repo.
#
# Reads $E2E_STATE/realm.json (provision-realm.sh) and, when present,
# $E2E_STATE/tenant.json (provision-tenant.sh). Without tenant.json the Entra
# leg stays dark, so brokered runs fail authority-unconfigured with no egress.
# With .agentId (provision-agent-id.sh) the host can boot under the Agent ID
# model instead. With .delegation in tenant.json the delegation leg is
# configured too, and CAPABILITY_AUTHORITY marks each delegating agent's
# capability delegated with its permissions (ADR-0108).
#
# Env: E2E_STATE (required), REALM_ISSUER (required: the realm issuer URL as
#      Keycloak stamps it), PORT (default 3077), REDIS_URL (default
#      redis://127.0.0.1:6406), ADMIN_TOKEN (default: generated into
#      $E2E_STATE/admin-token), E2E_IDENTITY_MODEL (app-registration, the
#      default, or agent-id), E2E_DELEGATION (on, the default, or off),
#      E2E_CAPABILITY_AUTHORITY (replaces the CAPABILITY_AUTHORITY derived from
#      tenant.json, in either delegation state, for the negative controls). The
#      host logs to $E2E_STATE/host.log.
set -euo pipefail
: "${E2E_STATE:?}" "${REALM_ISSUER:?}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
REALM_JSON="$E2E_STATE/realm.json"
TENANT_JSON="$E2E_STATE/tenant.json"
TEAMS_JSON="$E2E_STATE/teams.json"

umask 077
[ -s "$E2E_STATE/admin-token" ] || head -c 24 /dev/urandom | base64 | tr -d '/+=' > "$E2E_STATE/admin-token"

export PORT="${PORT:-3077}"
export REDIS_URL="${REDIS_URL:-redis://127.0.0.1:6406}"
ADMIN_TOKEN="$(cat "$E2E_STATE/admin-token")"
export ADMIN_TOKEN
export DAGS_LOCAL_PATH="$HERE" DAGS_REPO_URL="local-live-e2e"
export LLM_PROVIDER=anthropic ANTHROPIC_API_KEY=sk-ant-live-e2e-placeholder
export REALM_JWT_ISSUER="$REALM_ISSUER" REALM_JWT_AUDIENCE=fugue-host

# E2E_AGENT_CLIENT_MAP / E2E_AGENT_CLIENT_SCOPES override the defaults, for the
# negative controls (a DAG mapped to an agent without its grant; a host gate
# that claims more than the realm assigned).
DEFAULT_AGENT_CLIENT_MAP='{"e2e-sites":"fugue-e2e-agent-sites","e2e-mail":"fugue-e2e-agent-mail","e2e-dynamics":"fugue-e2e-agent-dynamics","e2e-dynamics-review":"fugue-e2e-agent-dynamics"}'
AGENT_CLIENT_MAP="${E2E_AGENT_CLIENT_MAP:-$DEFAULT_AGENT_CLIENT_MAP}"
AGENT_CLIENT_SCOPES="${E2E_AGENT_CLIENT_SCOPES:-$(jq -c '.agents | map_values(.scopes)' "$REALM_JSON")}"
KEYCLOAK_AGENT_CLIENT_CREDENTIALS="$(jq -c '.agents | with_entries(.value = {clientId: .key, clientSecret: .value.secret})' "$REALM_JSON")"
export AGENT_CLIENT_MAP AGENT_CLIENT_SCOPES KEYCLOAK_AGENT_CLIENT_CREDENTIALS
# The kit sets CAPABILITY_AUTHORITY itself: one inherited from the caller's
# shell would mark capabilities delegated under E2E_DELEGATION=off.
unset CAPABILITY_AUTHORITY

if [ -s "$TENANT_JSON" ]; then
  ENTRA_TENANT_ID="$(jq -r .tenantId "$TENANT_JSON")"
  export ENTRA_TENANT_ID
  # E2E_IDENTITY_MODEL=agent-id boots the Agent ID objects provision-agent-id.sh
  # recorded (.agentId); the default is the app registrations of provision-tenant.sh.
  # E2E_AGENT_IDENTITIES overrides the agent → Entra identity map under either
  # model, and E2E_AGENT_BLUEPRINTS the agent → blueprint map under agent-id,
  # for the negative controls (an identity outside the agent's blueprint).
  case "${E2E_IDENTITY_MODEL:-app-registration}" in
    agent-id)
      [ "$(jq -r '.agentId != null' "$TENANT_JSON")" = true ] || { echo "E2E_IDENTITY_MODEL=agent-id needs provision-agent-id.sh first" >&2; exit 1; }
      export ENTRA_IDENTITY_MODEL=agent-id
      # Each agent client's own blueprint: the host refuses a shared one.
      ENTRA_AGENT_BLUEPRINTS="${E2E_AGENT_BLUEPRINTS:-$(jq -c '.agentId.agents | map_values(.blueprint.appId)' "$TENANT_JSON")}"
      ENTRA_AGENT_IDENTITIES="${E2E_AGENT_IDENTITIES:-$(jq -c '.agentId.agents | map_values(.appId)' "$TENANT_JSON")}"
      export ENTRA_AGENT_BLUEPRINTS ENTRA_AGENT_IDENTITIES ;;
    app-registration)
      export ENTRA_IDENTITY_MODEL=app-registration
      ENTRA_AGENT_IDENTITIES="${E2E_AGENT_IDENTITIES:-$(jq -c '.agents | map_values(.appId)' "$TENANT_JSON")}"
      export ENTRA_AGENT_IDENTITIES ;;
    *) echo "E2E_IDENTITY_MODEL must be app-registration or agent-id" >&2; exit 1 ;;
  esac
  DYNAMICS_ORG_HOST="$(jq -r '.dynamicsOrgHost // empty' "$TENANT_JSON")"
  [ -n "$DYNAMICS_ORG_HOST" ] && export DYNAMICS_ORG_HOST
  # E2E_DELEGATION=off boots app mode (the code catalog) even when .delegation is provisioned.
  if [ "${E2E_DELEGATION:-on}" != off ] && [ "$(jq -r '.delegation != null' "$TENANT_JSON")" = true ]; then
    DELEGATED_CLIENT_APPS="$(jq -r '.delegation.clientApps | join(",")' "$TENANT_JSON")"
    DELEGATED_SCOPE="$(jq -r .delegation.scope "$TENANT_JSON")"
    DELEGATED_CUSTODY_KEYS="$(jq -c .delegation.custodyKeys "$TENANT_JSON")"
    # Each delegating agent's capability, delegated with exactly its permissions;
    # every other capability keeps the catalog's app mode.
    CAPABILITY_AUTHORITY="$(jq -c '.delegation.agents // {} | [.[] | {key: .capability, value: {authority: "delegated", permissions}}] | from_entries' "$TENANT_JSON")"
    export DELEGATED_CLIENT_APPS DELEGATED_SCOPE DELEGATED_CUSTODY_KEYS CAPABILITY_AUTHORITY
    # Delegated runs park for human review, so HITL must be on, and the host
    # fails a review whose notification is not delivered (ADR-0060, durable-
    # delivery amendment). Without the Teams bot (below) the webhook must
    # answer 2xx: run webhook-receiver.ts behind a quick tunnel.
    if [ ! -s "$TEAMS_JSON" ] || [ "${E2E_HITL_TRANSPORT:-bot}" = webhook ]; then
      : "${TEAMS_WEBHOOK_URL:?set TEAMS_WEBHOOK_URL to an https URL that answers 2xx (webhook-receiver.ts behind a tunnel)}"
      export TEAMS_WEBHOOK_URL
    fi
  fi
fi

# A negative control's own CAPABILITY_AUTHORITY: for example a capability
# marked delegated under E2E_DELEGATION=off, which the host refuses to boot.
[ -n "${E2E_CAPABILITY_AUTHORITY:-}" ] && export CAPABILITY_AUTHORITY="$E2E_CAPABILITY_AUTHORITY"

# The in-Teams transport (provision-teams-bot.sh): Approve/Reject buttons in
# the e2e team's channel. Only the test user may approve the e2e team's runs
# (HITL_APPROVER_TEAMS), and the team's channel receives its cards
# (HITL_TEAM_CHANNELS). E2E_HITL_TRANSPORT=webhook keeps the webhook instead.
if [ -s "$TEAMS_JSON" ] && [ "${E2E_HITL_TRANSPORT:-bot}" != webhook ]; then
  unset TEAMS_WEBHOOK_URL
  BOT_APP_ID="$(jq -r .botAppId "$TEAMS_JSON")"
  BOT_APP_PASSWORD="$(jq -r .botAppPassword "$TEAMS_JSON")"
  BOT_TOKEN_URL="$(jq -r .botTokenUrl "$TEAMS_JSON")"
  E2E_TEAM_ID="${E2E_TEAM:-e2e}"
  HITL_APPROVER_TEAMS="${E2E_HITL_APPROVER_TEAMS:-$(jq -c --arg t "$E2E_TEAM_ID" '{(.user.oid): [$t]}' "$TENANT_JSON")}"
  HITL_TEAM_CHANNELS="$(jq -c --arg t "$E2E_TEAM_ID" 'if .teamId then {(.teamId): $t} else {} end' "$TEAMS_JSON")"
  export BOT_APP_ID BOT_APP_PASSWORD BOT_TOKEN_URL HITL_APPROVER_TEAMS HITL_TEAM_CHANNELS
  [ -n "${HOST_PUBLIC_URL:-}" ] && export HITL_APPROVAL_BASE_URL="$HOST_PUBLIC_URL"
fi

cd "$ROOT"
exec bun packages/host/src/main.ts >"$E2E_STATE/host.log" 2>&1

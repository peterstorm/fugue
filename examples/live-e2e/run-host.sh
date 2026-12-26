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
# capability delegated with its permissions (ADR-0108). The identity keys come
# from host-env.sh, the same ones provision-delegation.sh onboards with.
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

# The identity configuration, shared with provision-delegation.sh so the kit
# onboards an agent for exactly the configuration the host boots with
# (host-env.sh: the agents, the directory, the delegation keys and
# CAPABILITY_AUTHORITY). E2E_AGENT_CLIENT_MAP / E2E_AGENT_CLIENT_SCOPES /
# E2E_AGENT_IDENTITIES / E2E_AGENT_BLUEPRINTS override it for the negative
# controls (a DAG mapped to an agent without its grant; a host gate that claims
# more than the realm assigned; an identity outside the agent's blueprint).
# shellcheck source=host-env.sh
source "$HERE/host-env.sh"
host_env

# The secrets, which onboarding never reads.
KEYCLOAK_AGENT_CLIENT_CREDENTIALS="$(jq -c '.agents | with_entries(.value = {clientId: .key, clientSecret: .value.secret})' "$REALM_JSON")"
export KEYCLOAK_AGENT_CLIENT_CREDENTIALS
unset DELEGATED_CUSTODY_KEYS
if [ -s "$TENANT_JSON" ]; then
  DYNAMICS_ORG_HOST="$(jq -r '.dynamicsOrgHost // empty' "$TENANT_JSON")"
  [ -n "$DYNAMICS_ORG_HOST" ] && export DYNAMICS_ORG_HOST
fi
if [ "$HOST_ENV_DELEGATING" = true ]; then
  DELEGATED_CUSTODY_KEYS="$(jq -c .delegation.custodyKeys "$TENANT_JSON")"
  export DELEGATED_CUSTODY_KEYS
  # Delegated runs park for human review, so HITL must be on, and the host
  # fails a review whose notification is not delivered (ADR-0060, durable-
  # delivery amendment). Without the Teams bot (below) the webhook must
  # answer 2xx: run webhook-receiver.ts behind a quick tunnel.
  if [ ! -s "$TEAMS_JSON" ] || [ "${E2E_HITL_TRANSPORT:-bot}" = webhook ]; then
    : "${TEAMS_WEBHOOK_URL:?set TEAMS_WEBHOOK_URL to an https URL that answers 2xx (webhook-receiver.ts behind a tunnel)}"
    export TEAMS_WEBHOOK_URL
  fi
fi

# A negative control's own CAPABILITY_AUTHORITY: for example a capability
# marked delegated under E2E_DELEGATION=off, which the host refuses to boot.
[ -n "${E2E_CAPABILITY_AUTHORITY:-}" ] && export CAPABILITY_AUTHORITY="$E2E_CAPABILITY_AUTHORITY"

# The in-Teams transport (provision-teams-bot.sh): Approve/Reject buttons in
# the e2e team's channel. HITL_APPROVER_TEAMS, or HITL_APPROVER_GROUPS from
# E2E_HITL_APPROVER_GROUPS, says who may approve the e2e team's runs, and the team's channel receives its cards
# (HITL_TEAM_CHANNELS). E2E_HITL_TRANSPORT=webhook keeps the webhook instead.
if [ -s "$TEAMS_JSON" ] && [ "${E2E_HITL_TRANSPORT:-bot}" != webhook ]; then
  unset TEAMS_WEBHOOK_URL
  BOT_APP_ID="$(jq -r .botAppId "$TEAMS_JSON")"
  # E2E_BOT_CERTIFICATE_PATH signs the bot in with a certificate (ADR-0127) in place of its password.
  if [ -n "${E2E_BOT_CERTIFICATE_PATH:-}" ]; then
    unset BOT_APP_PASSWORD
    export BOT_APP_CERTIFICATE_PATH="$E2E_BOT_CERTIFICATE_PATH"
  else
    BOT_APP_PASSWORD="$(jq -r .botAppPassword "$TEAMS_JSON")"
    export BOT_APP_PASSWORD
  fi
  BOT_TOKEN_URL="$(jq -r .botTokenUrl "$TEAMS_JSON")"
  E2E_TEAM_ID="${E2E_TEAM:-e2e}"
  # The test user; with approver.json (provision-approver.sh), also that approver and the employee of provision-frontend.sh.
  APPROVER_OIDS=$(jq -r .user.oid "$TENANT_JSON")
  [ -s "$E2E_STATE/approver.json" ] && APPROVER_OIDS+=" $(jq -r .oid "$E2E_STATE/approver.json") $(jq -r .employee.oid "$E2E_STATE/frontend.json")"
  HITL_APPROVER_TEAMS="${E2E_HITL_APPROVER_TEAMS:-$(jq -nc --arg t "$E2E_TEAM_ID" --arg o "$APPROVER_OIDS" '$o | split(" ") | map({(.): [$t]}) | add')}"
  HITL_TEAM_CHANNELS="$(jq -c --arg t "$E2E_TEAM_ID" 'if .teamId then {(.teamId): $t} else {} end' "$TEAMS_JSON")"
  export BOT_APP_ID BOT_TOKEN_URL HITL_TEAM_CHANNELS
  # E2E_HITL_APPROVER_GROUPS lets Entra groups decide instead (ADR-0128); the host refuses both.
  if [ -n "${E2E_HITL_APPROVER_GROUPS:-}" ]; then
    export HITL_APPROVER_GROUPS="$E2E_HITL_APPROVER_GROUPS"
  else
    export HITL_APPROVER_TEAMS
  fi
  [ -n "${HOST_PUBLIC_URL:-}" ] && export HITL_APPROVAL_BASE_URL="$HOST_PUBLIC_URL"
fi

cd "$ROOT"
exec bun packages/host/src/main.ts >"$E2E_STATE/host.log" 2>&1

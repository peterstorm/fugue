#!/usr/bin/env bash
# run-host.sh: boot the real fugue host against the throwaway realm (and, once
# provisioned, the test Entra tenant), with examples/live-e2e as the DAG repo.
#
# Reads $E2E_STATE/realm.json (provision-realm.sh) and, when present,
# $E2E_STATE/tenant.json (provision-tenant.sh). Without tenant.json the Entra
# leg stays dark, so brokered runs fail authority-unconfigured with no egress.
# With delegation keys in tenant.json the delegation leg is configured too.
#
# Env: E2E_STATE (required), REALM_ISSUER (required: the realm issuer URL as
#      Keycloak stamps it), PORT (default 3077), REDIS_URL (default
#      redis://127.0.0.1:6406), ADMIN_TOKEN (default: generated into
#      $E2E_STATE/admin-token). The host logs to $E2E_STATE/host.log.
set -euo pipefail
: "${E2E_STATE:?}" "${REALM_ISSUER:?}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
REALM_JSON="$E2E_STATE/realm.json"
TENANT_JSON="$E2E_STATE/tenant.json"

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
DEFAULT_AGENT_CLIENT_MAP='{"e2e-sites":"fugue-e2e-agent-sites","e2e-mail":"fugue-e2e-agent-mail","e2e-dynamics":"fugue-e2e-agent-dynamics"}'
AGENT_CLIENT_MAP="${E2E_AGENT_CLIENT_MAP:-$DEFAULT_AGENT_CLIENT_MAP}"
AGENT_CLIENT_SCOPES="${E2E_AGENT_CLIENT_SCOPES:-$(jq -c '.agents | map_values(.scopes)' "$REALM_JSON")}"
KEYCLOAK_AGENT_CLIENT_CREDENTIALS="$(jq -c '.agents | with_entries(.value = {clientId: .key, clientSecret: .value.secret})' "$REALM_JSON")"
export AGENT_CLIENT_MAP AGENT_CLIENT_SCOPES KEYCLOAK_AGENT_CLIENT_CREDENTIALS

if [ -s "$TENANT_JSON" ]; then
  ENTRA_TENANT_ID="$(jq -r .tenantId "$TENANT_JSON")"
  ENTRA_AGENT_IDENTITIES="$(jq -c '.agents | map_values(.appId)' "$TENANT_JSON")"
  ENTRA_IDENTITY_MODEL="$(jq -r '.model // "app-registration"' "$TENANT_JSON")"
  export ENTRA_TENANT_ID ENTRA_AGENT_IDENTITIES ENTRA_IDENTITY_MODEL
  DYNAMICS_ORG_HOST="$(jq -r '.dynamicsOrgHost // empty' "$TENANT_JSON")"
  [ -n "$DYNAMICS_ORG_HOST" ] && export DYNAMICS_ORG_HOST
  if [ "$(jq -r '.delegation != null' "$TENANT_JSON")" = true ]; then
    DELEGATED_CLIENT_APPS="$(jq -r '.delegation.clientApps | join(",")' "$TENANT_JSON")"
    DELEGATED_SCOPE="$(jq -r .delegation.scope "$TENANT_JSON")"
    DELEGATED_CUSTODY_KEYS="$(jq -c .delegation.custodyKeys "$TENANT_JSON")"
    CAPABILITY_CATALOG="$(jq -c '.delegation.catalog // empty' "$TENANT_JSON")"
    export DELEGATED_CLIENT_APPS DELEGATED_SCOPE DELEGATED_CUSTODY_KEYS
    [ -n "$CAPABILITY_CATALOG" ] && export CAPABILITY_CATALOG
    # Delegated custody parks for human review, so HITL must be on.
    export TEAMS_WEBHOOK_URL="${TEAMS_WEBHOOK_URL:-https://example.com/fugue-live-e2e-webhook}"
  fi
fi

cd "$ROOT"
exec bun packages/host/src/main.ts >"$E2E_STATE/host.log" 2>&1

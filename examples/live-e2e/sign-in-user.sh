#!/usr/bin/env bash
# sign-in-user.sh: get the delegating user's Entra token for the delegated e2e
# runs. It starts a device-code sign-in on the allowlisted client app
# (provision-delegation.sh) for the agent's delegated scope, prints the code to
# enter at https://login.microsoft.com/device, and waits for the sign-in.
# Sign in as the ordinary test user, not an admin.
#
# Writes the token response to $E2E_STATE/user-entra.json (mode 600). Pass its
# access_token in X-Fugue-Delegated-Authorization; it lives about an hour.
#
# Env: E2E_STATE (required; tenant.json with .delegation present),
#      E2E_IDENTITY_MODEL (app-registration, the default, or agent-id).
set -euo pipefail
: "${E2E_STATE:?}"
TENANT_JSON="$E2E_STATE/tenant.json"
TID=$(jq -r .tenantId "$TENANT_JSON")
CLIENT=$(jq -r '.delegation.clientApps[0]' "$TENANT_JSON")
AGENT=$(jq -r '.delegation.agent' "$TENANT_JSON")
# The delegated audience: the agent's app, or under Agent ID the agent's own blueprint.
case "${E2E_IDENTITY_MODEL:-app-registration}" in
  agent-id) AUDIENCE=$(jq -r --arg a "$AGENT" '.agentId.agents[$a].blueprint.appId' "$TENANT_JSON") ;;
  *) AUDIENCE=$(jq -r --arg a "$AGENT" '.agents[$a].appId' "$TENANT_JSON") ;;
esac
SCOPE=$(jq -r '.delegation.scope' "$TENANT_JSON")
AUTHORITY="https://login.microsoftonline.com/$TID/oauth2/v2.0"

DEVICE=$(curl -sf "$AUTHORITY/devicecode" -d "client_id=$CLIENT" --data-urlencode "scope=api://$AUDIENCE/$SCOPE")
jq -r .message <<<"$DEVICE"
CODE=$(jq -r .device_code <<<"$DEVICE")
INTERVAL=$(jq -r '.interval // 5' <<<"$DEVICE")

umask 077
while :; do
  sleep "$INTERVAL"
  ANSWER=$(curl -s "$AUTHORITY/token" -d grant_type=urn:ietf:params:oauth:grant-type:device_code -d "client_id=$CLIENT" -d "device_code=$CODE")
  if jq -e .access_token <<<"$ANSWER" >/dev/null; then
    printf '%s\n' "$ANSWER" > "$E2E_STATE/user-entra.json"
    echo "signed in; token response in $E2E_STATE/user-entra.json"
    exit 0
  fi
  case "$(jq -r .error <<<"$ANSWER")" in
    authorization_pending) ;;
    slow_down) INTERVAL=$((INTERVAL + 5)) ;;
    *) echo "sign-in failed: $(jq -c '{error, error_codes}' <<<"$ANSWER")" >&2; exit 1 ;;
  esac
done

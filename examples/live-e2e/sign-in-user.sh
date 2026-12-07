#!/usr/bin/env bash
# sign-in-user.sh: get the delegating user's Entra token for the delegated e2e
# runs, for the agent's delegated scope on the allowlisted client app
# (provision-delegation.sh).
#
# It first redeems the refresh token kept from an earlier sign-in, with no user
# action. Only when there is none, or Entra refuses it (expired after about 90
# days unused, or revoked), does it start a device-code sign-in: it prints the
# code to enter at https://login.microsoft.com/device and waits. Sign in as the
# ordinary test user, not an admin; a private browser window avoids reusing an
# admin session. A token for anyone but the test user (tenant.json .user.oid) is
# refused and not kept.
#
# Writes the token response, refresh token included, to
# $E2E_STATE/user-entra.json (mode 600). Pass its access_token in
# X-Fugue-Delegated-Authorization; it lives about an hour, so run this again
# for a fresh one.
#
# Env: E2E_STATE (required; tenant.json with .delegation present),
#      E2E_IDENTITY_MODEL (app-registration, the default, or agent-id),
#      E2E_DELEGATED_AGENT (the agent whose audience the token is for; default
#      .delegation.agent: every delegating agent has its own audience, and one
#      kept refresh token serves them all), E2E_DEVICE_CODE=1 to skip the
#      refresh token and sign in again.
#
# No token, refresh token or device code goes on a command line, where any
# local user reads it (ps, /proc/<pid>/cmdline): curl reads them from a
# /dev/fd path (process substitution; printf is a builtin), jq from its
# environment.
set -euo pipefail
: "${E2E_STATE:?}"
TENANT_JSON="$E2E_STATE/tenant.json"
TOKEN_JSON="$E2E_STATE/user-entra.json"
TID=$(jq -r .tenantId "$TENANT_JSON")
CLIENT=$(jq -r '.delegation.clientApps[0]' "$TENANT_JSON")
AGENT=${E2E_DELEGATED_AGENT:-$(jq -r '.delegation.agent' "$TENANT_JSON")}
TEST_USER_OID=$(jq -r '.user.oid // empty' "$TENANT_JSON")
# The delegated audience: the agent's app, or under Agent ID the agent's own blueprint.
case "${E2E_IDENTITY_MODEL:-app-registration}" in
  agent-id) AUDIENCE=$(jq -r --arg a "$AGENT" '.agentId.agents[$a].blueprint.appId' "$TENANT_JSON") ;;
  *) AUDIENCE=$(jq -r --arg a "$AGENT" '.agents[$a].appId' "$TENANT_JSON") ;;
esac
SCOPE="api://$AUDIENCE/$(jq -r '.delegation.scope' "$TENANT_JSON") offline_access"
AUTHORITY="https://login.microsoftonline.com/$TID/oauth2/v2.0"

# The access token's claims (a JWT payload is base64url without padding).
claims() { jq -R 'split(".")[1] | gsub("-";"+") | gsub("_";"/") | . + ("=" * ((4 - length % 4) % 4)) | @base64d | fromjson' <<<"$1"; }

# Keep a token response only when it is the test user's, carrying the refresh
# token over when Entra did not rotate it.
keep() { # token response, how it was obtained
  local who; who=$(claims "$(jq -r .access_token <<<"$1")")
  if [ -n "$TEST_USER_OID" ] && [ "$(jq -r .oid <<<"$who")" != "$TEST_USER_OID" ]; then
    echo "signed in as $(jq -r '(.preferred_username // .upn // "?") | sub("@.*"; "")' <<<"$who"), not the test user $(jq -r '.user.upn | sub("@.*"; "")' "$TENANT_JSON"); token not kept. Sign in again as the test user, in a private window." >&2
    exit 1
  fi
  local previous=""; [ -f "$TOKEN_JSON" ] && previous=$(jq -r '.refresh_token // empty' "$TOKEN_JSON")
  umask 077
  PREVIOUS="$previous" jq 'if (.refresh_token // "") == "" and $ENV.PREVIOUS != "" then .refresh_token = $ENV.PREVIOUS else . end' <<<"$1" > "$TOKEN_JSON.next"
  mv "$TOKEN_JSON.next" "$TOKEN_JSON"
  echo "$2; token response in $TOKEN_JSON"
  exit 0
}

REFRESH=""
[ "${E2E_DEVICE_CODE:-0}" = 1 ] || { [ -f "$TOKEN_JSON" ] && REFRESH=$(jq -r '.refresh_token // empty' "$TOKEN_JSON"); }
if [ -n "$REFRESH" ]; then
  ANSWER=$(curl -s "$AUTHORITY/token" -d grant_type=refresh_token -d "client_id=$CLIENT" \
    --data-urlencode "refresh_token@"<(printf %s "$REFRESH") --data-urlencode "scope=$SCOPE")
  jq -e .access_token <<<"$ANSWER" >/dev/null && keep "$ANSWER" "refreshed with the kept refresh token, no sign-in"
  echo "the kept refresh token was refused ($(jq -c '{error, error_codes}' <<<"$ANSWER")); signing in again" >&2
fi

DEVICE=$(curl -sf "$AUTHORITY/devicecode" -d "client_id=$CLIENT" --data-urlencode "scope=$SCOPE")
jq -r .message <<<"$DEVICE"
CODE=$(jq -r .device_code <<<"$DEVICE")
INTERVAL=$(jq -r '.interval // 5' <<<"$DEVICE")

while :; do
  sleep "$INTERVAL"
  ANSWER=$(curl -s "$AUTHORITY/token" -d grant_type=urn:ietf:params:oauth:grant-type:device_code -d "client_id=$CLIENT" -d @<(printf 'device_code=%s' "$CODE"))
  jq -e .access_token <<<"$ANSWER" >/dev/null && keep "$ANSWER" "signed in"
  case "$(jq -r .error <<<"$ANSWER")" in
    authorization_pending) ;;
    slow_down) INTERVAL=$((INTERVAL + 5)) ;;
    *) echo "sign-in failed: $(jq -c '{error, error_codes}' <<<"$ANSWER")" >&2; exit 1 ;;
  esac
done

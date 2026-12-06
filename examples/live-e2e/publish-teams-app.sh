#!/usr/bin/env bash
# publish-teams-app.sh: publish the Teams app package provision-teams-bot.sh
# built ($E2E_STATE/teams-app/app.zip) to the tenant's app catalog and install
# it in the e2e team, when the Azure CLI's Graph token cannot (it carries no
# AppCatalog or TeamsAppInstallation scope).
#
# Publishing to the catalog takes a signed-in user (Graph offers it with
# delegated permissions only), so this uses its own public client,
# fugue-e2e-teams-publisher, holding exactly AppCatalog.ReadWrite.All and
# TeamsAppInstallation.ReadWriteForTeam, consented for the signed-in admin
# alone (consentType Principal), and a device-code sign-in as that admin. The
# token stays in memory.
#
# Run it with the host up under the bot transport: the install sends the bot
# the conversationUpdate the host captures the channel from.
#
# Env: E2E_STATE (required; tenant.json, teams.json and teams-app/app.zip
#      present), AZ (default az; logged in as the same tenant admin).
set -euo pipefail
: "${E2E_STATE:?}"
AZ=${AZ:-az}
G=https://graph.microsoft.com/v1.0
TENANT_JSON="$E2E_STATE/tenant.json"
TEAMS_JSON="$E2E_STATE/teams.json"
PKG="$E2E_STATE/teams-app/app.zip"
TID=$(jq -r .tenantId "$TENANT_JSON")
APP_NAME=fugue-e2e-teams-publisher
GRAPH_APP_ID=00000003-0000-0000-c000-000000000000
SCOPES="AppCatalog.ReadWrite.All TeamsAppInstallation.ReadWriteForTeam"
[ -s "$PKG" ] || { echo "no $PKG: run provision-teams-bot.sh first" >&2; exit 1; }
BOT_APP_ID=$(jq -r .botAppId "$TEAMS_JSON")
TEAM=$(jq -r '.teamId // empty' "$TEAMS_JSON")
[ -n "$TEAM" ] || { echo "teams.json names no team: run provision-teams-bot.sh with the host up first" >&2; exit 1; }

rest() { local m=$1 url=$2; shift 2; "$AZ" rest --method "$m" --url "$url" --headers Content-Type=application/json "$@"; }
retry() { local i; for i in 1 2 3 4 5 6 7 8 9 10; do "$@" && return 0; sleep 6; done; return 1; }

# 1. The publisher client: a public client asking for exactly the two scopes.
GRAPH_SP=$(rest get "$G/servicePrincipals?\$filter=appId eq '$GRAPH_APP_ID'&\$select=id,oauth2PermissionScopes" | jq -c '.value[0]')
ACCESS=$(jq -c --arg s "$SCOPES" '[.oauth2PermissionScopes[] | select(.value as $v | $s | split(" ") | index($v)) | {id, type:"Scope"}]' <<<"$GRAPH_SP")
[ "$(jq length <<<"$ACCESS")" = 2 ] || { echo "Graph does not expose both of: $SCOPES" >&2; exit 1; }
APP=$(rest get "$G/applications?\$filter=displayName eq '$APP_NAME'" | jq -c '.value[0] // empty')
[ -n "$APP" ] || APP=$(rest post "$G/applications" --body "$(jq -nc --arg n "$APP_NAME" '{displayName:$n, signInAudience:"AzureADMyOrg", isFallbackPublicClient:true,
  publicClient:{redirectUris:["https://login.microsoftonline.com/common/oauth2/nativeclient"]}}')")
CLIENT_ID=$(jq -r .appId <<<"$APP")
rest patch "$G/applications/$(jq -r .id <<<"$APP")" --body "$(jq -nc --arg g "$GRAPH_APP_ID" --argjson a "$ACCESS" \
  '{isFallbackPublicClient:true, requiredResourceAccess:[{resourceAppId:$g, resourceAccess:$a}]}')" >/dev/null
SP=$(rest get "$G/servicePrincipals?\$filter=appId eq '$CLIENT_ID'" | jq -r '.value[0].id // empty')
[ -n "$SP" ] || SP=$(retry rest post "$G/servicePrincipals" --body "$(jq -nc --arg a "$CLIENT_ID" '{appId:$a}')" | jq -r .id)

# 2. Consent for the signed-in admin only.
ME=$("$AZ" ad signed-in-user show --query id -o tsv)
GRANT=$(rest get "$G/oauth2PermissionGrants?\$filter=clientId eq '$SP' and principalId eq '$ME'" | jq -r '.value[0].id // empty')
if [ -n "$GRANT" ]; then
  rest patch "$G/oauth2PermissionGrants/$GRANT" --body "$(jq -nc --arg s "$SCOPES" '{scope:$s}')" >/dev/null
else
  retry rest post "$G/oauth2PermissionGrants" --body "$(jq -nc --arg c "$SP" --arg r "$(jq -r .id <<<"$GRAPH_SP")" --arg p "$ME" --arg s "$SCOPES" \
    '{clientId:$c, consentType:"Principal", principalId:$p, resourceId:$r, scope:$s}')" >/dev/null
fi
echo "publisher client $APP_NAME ($CLIENT_ID): $SCOPES, consented for the signed-in admin only"

# 3. A token as that admin: from the refresh token a previous run kept (so a
#    retry needs no new sign-in), else a device-code sign-in. The refresh token
#    lives in $E2E_STATE/teams-publisher.json, mode 600, like the kit's other secrets.
AUTHORITY="https://login.microsoftonline.com/$TID/oauth2/v2.0"
SCOPE_PARAM="$(sed 's#\([^ ]*\)#https://graph.microsoft.com/\1#g' <<<"$SCOPES") offline_access"
CACHE="$E2E_STATE/teams-publisher.json"
umask 077
keep() { jq -c --arg c "$CLIENT_ID" '{clientId:$c, refreshToken:.refresh_token}' <<<"$1" > "$CACHE"; }
TOKEN=""
if [ -s "$CACHE" ] && [ "$(jq -r .clientId "$CACHE")" = "$CLIENT_ID" ]; then
  ANSWER=$(curl -s "$AUTHORITY/token" -d grant_type=refresh_token -d "client_id=$CLIENT_ID" --data-urlencode "scope=$SCOPE_PARAM" \
    --data-urlencode "refresh_token=$(jq -r .refreshToken "$CACHE")")
  TOKEN=$(jq -r '.access_token // empty' <<<"$ANSWER")
  if [ -n "$TOKEN" ]; then keep "$ANSWER"; echo "signed in from the kept refresh token"; fi
fi
if [ -z "$TOKEN" ]; then
  DEVICE=$(curl -sf "$AUTHORITY/devicecode" -d "client_id=$CLIENT_ID" --data-urlencode "scope=$SCOPE_PARAM")
  echo "Sign in as the tenant admin: $(jq -r .message <<<"$DEVICE")"
  INTERVAL=$(jq -r '.interval // 5' <<<"$DEVICE"); CODE=$(jq -r .device_code <<<"$DEVICE")
  while :; do
    sleep "$INTERVAL"
    ANSWER=$(curl -s "$AUTHORITY/token" -d grant_type=urn:ietf:params:oauth:grant-type:device_code -d "client_id=$CLIENT_ID" -d "device_code=$CODE")
    TOKEN=$(jq -r '.access_token // empty' <<<"$ANSWER"); [ -n "$TOKEN" ] && { keep "$ANSWER"; echo "signed in"; break; }
    case "$(jq -r .error <<<"$ANSWER")" in
      authorization_pending) ;;
      slow_down) INTERVAL=$((INTERVAL + 5)) ;;
      *) echo "sign-in failed: $(jq -c '{error, error_codes}' <<<"$ANSWER")" >&2; exit 1 ;;
    esac
  done
fi
# Graph answers: the body on success; on failure, the status and Graph's error, then exit.
graph() {
  local m=$1 url=$2 out code; shift 2
  out=$(mktemp); code=$(curl -s -o "$out" -w '%{http_code}' -X "$m" -H "Authorization: Bearer $TOKEN" "$url" "$@")
  case "$code" in
    2??) cat "$out"; rm -f "$out" ;;
    *) echo "Graph $m ${url%%\?*} answered $code: $(jq -c '.error | {code, message}' "$out" 2>/dev/null || head -c 300 "$out")" >&2; rm -f "$out"; exit 1 ;;
  esac
}

# 4. Publish (or reuse) and install.
CATALOG_APP=$(graph GET "$G/appCatalogs/teamsApps?\$filter=externalId%20eq%20'$BOT_APP_ID'" | jq -r '.value[0].id // empty')
[ -n "$CATALOG_APP" ] || CATALOG_APP=$(graph POST "$G/appCatalogs/teamsApps" -H "Content-Type: application/zip" --data-binary "@$PKG" | jq -r .id)
echo "Teams app in the tenant catalog ($CATALOG_APP)"
INSTALLED=$(graph GET "$G/teams/$TEAM/installedApps?\$expand=teamsApp" | jq -r --arg c "$CATALOG_APP" '[.value[] | select(.teamsApp.id==$c)] | length')
if [ "$INSTALLED" = 0 ]; then
  graph POST "$G/teams/$TEAM/installedApps" -H "Content-Type: application/json" \
    -d "$(jq -nc --arg c "$CATALOG_APP" '{"teamsApp@odata.bind":"https://graph.microsoft.com/v1.0/appCatalogs/teamsApps/\($c)"}')" >/dev/null
  echo "installed in team $TEAM: the host should log the captured conversation reference"
else
  echo "already installed in team $TEAM"
fi
jq --arg c "$CATALOG_APP" '. + {catalogAppId:$c}' "$TEAMS_JSON" > "$TEAMS_JSON.next" && mv "$TEAMS_JSON.next" "$TEAMS_JSON"

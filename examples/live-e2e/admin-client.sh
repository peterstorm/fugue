# admin-client.sh: sourced by the kit's scripts that need a Graph permission
# the Azure CLI's token does not carry (it is a first-party client whose
# delegated scopes cannot be extended).
#
# One public client, fugue-e2e-admin, asks for exactly ADMIN_SCOPES and is
# consented for the signed-in admin alone (consentType Principal). The admin
# signs in with a device code once; the refresh token is kept in
# $E2E_STATE/admin-client.json (mode 600), so later runs need no sign-in until
# it expires (about 90 days unused) or is revoked. Adding a scope to
# ADMIN_SCOPES widens the consent; the kept refresh token then reaches it with
# no new sign-in.
#
# The client was first made as fugue-e2e-teams-publisher with only the Teams
# scopes; that app is renamed in place and its kept refresh token moved, so an
# existing sign-in carries over.
#
# Needs: E2E_STATE, AZ (logged in as the same tenant admin), TENANT_JSON.
# Provides: admin_token <scope...> (sets ADMIN_TOKEN) and graph <method> <url> [curl args].
#
# No token, refresh token or device code goes on a command line, where any
# local user reads it (ps, /proc/<pid>/cmdline): curl reads them from stdin or
# from a /dev/fd path (process substitution; printf is a builtin).

ADMIN_APP_NAME=fugue-e2e-admin
ADMIN_APP_OLD_NAME=fugue-e2e-teams-publisher
ADMIN_GRAPH_APP_ID=00000003-0000-0000-c000-000000000000
# Every Graph permission the kit acts with as the admin, beyond the Azure CLI's:
# publishing and installing the Teams app, and granting a site to an agent (Sites.Selected).
ADMIN_SCOPES="AppCatalog.ReadWrite.All TeamsAppInstallation.ReadWriteForTeam Sites.FullControl.All"
ADMIN_CACHE="$E2E_STATE/admin-client.json"
ADMIN_V1=https://graph.microsoft.com/v1.0

admin_rest() { local m=$1 url=$2; shift 2; "$AZ" rest --method "$m" --url "$url" --headers Content-Type=application/json "$@"; }
admin_retry() { local i; for i in 1 2 3 4 5 6 7 8 9 10; do "$@" && return 0; sleep 6; done; return 1; }

# The client, its consent for the signed-in admin, and ADMIN_CLIENT_ID. Idempotent.
admin_client() {
  local graph_sp access app sp me grant n
  graph_sp=$(admin_rest get "$ADMIN_V1/servicePrincipals?\$filter=appId eq '$ADMIN_GRAPH_APP_ID'&\$select=id,oauth2PermissionScopes" | jq -c '.value[0]')
  access=$(jq -c --arg s "$ADMIN_SCOPES" '[.oauth2PermissionScopes[] | select(.value as $v | $s | split(" ") | index($v)) | {id, type:"Scope"}]' <<<"$graph_sp")
  n=$(wc -w <<<"$ADMIN_SCOPES")
  [ "$(jq length <<<"$access")" = "$n" ] || { echo "Graph does not expose every one of: $ADMIN_SCOPES" >&2; return 1; }
  app=""
  for name in "$ADMIN_APP_NAME" "$ADMIN_APP_OLD_NAME"; do
    [ -n "$app" ] || app=$(admin_rest get "$ADMIN_V1/applications?\$filter=displayName eq '$name'" | jq -c '.value[0] // empty')
  done
  [ -n "$app" ] || app=$(admin_rest post "$ADMIN_V1/applications" --body "$(jq -nc --arg n "$ADMIN_APP_NAME" '{displayName:$n, signInAudience:"AzureADMyOrg", isFallbackPublicClient:true,
    publicClient:{redirectUris:["https://login.microsoftonline.com/common/oauth2/nativeclient"]}}')")
  ADMIN_CLIENT_ID=$(jq -r .appId <<<"$app")
  admin_rest patch "$ADMIN_V1/applications/$(jq -r .id <<<"$app")" --body "$(jq -nc --arg n "$ADMIN_APP_NAME" --arg g "$ADMIN_GRAPH_APP_ID" --argjson a "$access" \
    '{displayName:$n, isFallbackPublicClient:true, requiredResourceAccess:[{resourceAppId:$g, resourceAccess:$a}]}')" >/dev/null
  sp=$(admin_rest get "$ADMIN_V1/servicePrincipals?\$filter=appId eq '$ADMIN_CLIENT_ID'" | jq -r '.value[0].id // empty')
  [ -n "$sp" ] || sp=$(admin_retry admin_rest post "$ADMIN_V1/servicePrincipals" --body "$(jq -nc --arg a "$ADMIN_CLIENT_ID" '{appId:$a}')" | jq -r .id)
  me=$("$AZ" ad signed-in-user show --query id -o tsv)
  grant=$(admin_rest get "$ADMIN_V1/oauth2PermissionGrants?\$filter=clientId eq '$sp' and principalId eq '$me'" | jq -r '.value[0].id // empty')
  if [ -n "$grant" ]; then
    admin_rest patch "$ADMIN_V1/oauth2PermissionGrants/$grant" --body "$(jq -nc --arg s "$ADMIN_SCOPES" '{scope:$s}')" >/dev/null
  else
    admin_retry admin_rest post "$ADMIN_V1/oauth2PermissionGrants" --body "$(jq -nc --arg c "$sp" --arg r "$(jq -r .id <<<"$graph_sp")" --arg p "$me" --arg s "$ADMIN_SCOPES" \
      '{clientId:$c, consentType:"Principal", principalId:$p, resourceId:$r, scope:$s}')" >/dev/null
  fi
  # The refresh token kept under the client's first name carries over.
  if [ ! -s "$ADMIN_CACHE" ] && [ -s "$E2E_STATE/teams-publisher.json" ] && [ "$(jq -r .clientId "$E2E_STATE/teams-publisher.json")" = "$ADMIN_CLIENT_ID" ]; then
    (umask 077; cp "$E2E_STATE/teams-publisher.json" "$ADMIN_CACHE") && rm -f "$E2E_STATE/teams-publisher.json"
  fi
  echo "admin client $ADMIN_APP_NAME ($ADMIN_CLIENT_ID): $ADMIN_SCOPES, consented for the signed-in admin only"
}

# A Graph token as the admin for the given scopes (each in ADMIN_SCOPES), in ADMIN_TOKEN:
# from the kept refresh token, else a device-code sign-in.
admin_token() {
  local tid authority scope answer device interval code attempt
  [ -n "${ADMIN_CLIENT_ID:-}" ] || admin_client
  tid=$(jq -r .tenantId "$TENANT_JSON")
  authority="https://login.microsoftonline.com/$tid/oauth2/v2.0"
  scope="$(printf 'https://graph.microsoft.com/%s ' "$@")offline_access"
  ADMIN_TOKEN=""
  admin_keep() { (umask 077; jq -c --arg c "$ADMIN_CLIENT_ID" '{clientId:$c, refreshToken:.refresh_token}' <<<"$1" > "$ADMIN_CACHE"); }
  if [ -s "$ADMIN_CACHE" ] && [ "$(jq -r .clientId "$ADMIN_CACHE")" = "$ADMIN_CLIENT_ID" ]; then
    # A scope consented moments ago (admin_client) can take a minute to reach
    # the token endpoint, which answers 65001 meanwhile: wait for it.
    for attempt in 1 2 3 4 5 6 7 8; do
      answer=$(jq -j .refreshToken "$ADMIN_CACHE" | curl -s "$authority/token" -d grant_type=refresh_token -d "client_id=$ADMIN_CLIENT_ID" \
        --data-urlencode "scope=$scope" --data-urlencode refresh_token@-)
      ADMIN_TOKEN=$(jq -r '.access_token // empty' <<<"$answer" 2>/dev/null || true)
      if [ -n "$ADMIN_TOKEN" ]; then admin_keep "$answer"; echo "admin token from the kept refresh token"; return 0; fi
      jq -e '.error_codes // [] | index(65001)' <<<"$answer" >/dev/null 2>&1 || break
      echo "consent not yet effective (65001), waiting ($attempt/8)" >&2; sleep 15
    done
    echo "the kept admin refresh token was refused ($(jq -c '{error, error_codes}' <<<"$answer" 2>/dev/null)); signing in again" >&2
  fi
  device=$(curl -sf "$authority/devicecode" -d "client_id=$ADMIN_CLIENT_ID" --data-urlencode "scope=$scope")
  echo "Sign in as the tenant admin: $(jq -r .message <<<"$device")"
  interval=$(jq -r '.interval // 5' <<<"$device"); code=$(jq -r .device_code <<<"$device")
  while :; do
    sleep "$interval"
    answer=$(curl -s "$authority/token" -d grant_type=urn:ietf:params:oauth:grant-type:device_code -d "client_id=$ADMIN_CLIENT_ID" -d @<(printf 'device_code=%s' "$code"))
    ADMIN_TOKEN=$(jq -r '.access_token // empty' <<<"$answer" 2>/dev/null || true)
    if [ -n "$ADMIN_TOKEN" ]; then admin_keep "$answer"; echo "signed in"; return 0; fi
    # An answer that is not JSON (a transport hiccup) is polled again.
    case "$(jq -r '.error // "unparsed"' <<<"$answer" 2>/dev/null || echo unparsed)" in
      authorization_pending|unparsed) ;;
      slow_down) interval=$((interval + 5)) ;;
      *) echo "sign-in failed: $(jq -c '{error, error_codes}' <<<"$answer")" >&2; return 1 ;;
    esac
  done
}

# Graph as the admin: the body on success; on failure, the status and Graph's error, then exit.
graph() {
  local m=$1 url=$2 out code; shift 2
  out=$(mktemp); code=$(curl -s -o "$out" -w '%{http_code}' -X "$m" -H @<(printf 'Authorization: Bearer %s\n' "$ADMIN_TOKEN") "$url" "$@")
  case "$code" in
    2??) cat "$out"; rm -f "$out" ;;
    *) echo "Graph $m ${url%%\?*} answered $code: $(jq -c '.error | {code, message}' "$out" 2>/dev/null || head -c 300 "$out")" >&2; rm -f "$out"; exit 1 ;;
  esac
}

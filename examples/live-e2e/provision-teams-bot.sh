#!/usr/bin/env bash
# provision-teams-bot.sh: the in-Teams HITL transport for the live e2e
# (docs/runbooks/azure-bot-hitl-provisioning.md §2–§5), on the test tenant.
#
#   1. The bot's own Entra app, fugue-e2e-hitl-bot (single tenant), with one
#      client secret kept in $E2E_STATE/teams.json. It is unrelated to the
#      agents' identities.
#   2. An Azure Bot (free F0 tier) on that app, in resource group fugue-e2e,
#      with the Teams channel on and its messaging endpoint at
#      $HOST_PUBLIC_URL/teams/messages.
#   3. The Teams app package (packages/host/teams/manifest.json, the bot's app
#      id substituted, two generated icons), published to the tenant's app
#      catalog.
#   4. A team, "Fugue e2e reviews", owned by the signed-in admin, with the test
#      user (tenant.json .user) as a member, and the app installed in it. The
#      install sends the bot a conversationUpdate: run it with the host
#      already up under the bot transport (run-host.sh with teams.json), so
#      the host captures the channel reviews are posted to.
#
# New Azure Bots are single-tenant, so the host's connector token comes from
# the tenant (BOT_TOKEN_URL). Idempotent: every object is reused, and
# re-running after a new tunnel URL only moves the messaging endpoint.
#
# Env: E2E_STATE (required; tenant.json present), HOST_PUBLIC_URL (required:
#      the host's public https base URL), AZ (default az; logged in as a tenant
#      admin with the Azure subscription selected), E2E_AZURE_LOCATION
#      (default westeurope).
set -euo pipefail
: "${E2E_STATE:?}" "${HOST_PUBLIC_URL:?}"
AZ=${AZ:-az}
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
G=https://graph.microsoft.com/v1.0
TENANT_JSON="$E2E_STATE/tenant.json"
TEAMS_JSON="$E2E_STATE/teams.json"
TID=$(jq -r .tenantId "$TENANT_JSON")
APP_NAME=fugue-e2e-hitl-bot
RG=fugue-e2e
BOT_NAME=fugue-e2e-hitl-bot-${TID:0:8}
TEAM_NAME="Fugue e2e reviews"
LOCATION=${E2E_AZURE_LOCATION:-westeurope}

rest() { local m=$1 url=$2; shift 2; "$AZ" rest --method "$m" --url "$url" --headers Content-Type=application/json "$@"; }
retry() { local i; for i in 1 2 3 4 5 6 7 8 9 10; do "$@" && return 0; sleep 6; done; return 1; }
state() { [ -s "$TEAMS_JSON" ] && jq -r "$1 // empty" "$TEAMS_JSON" || true; }
record() { jq "$@" "$( [ -s "$TEAMS_JSON" ] && echo "$TEAMS_JSON" || echo /dev/null)" > "$TEAMS_JSON.next" && mv "$TEAMS_JSON.next" "$TEAMS_JSON"; }
umask 077

# 1. The bot's Entra app and its one client secret.
APP=$(rest get "$G/applications?\$filter=displayName eq '$APP_NAME'" | jq -c '.value[0] // empty')
[ -n "$APP" ] || APP=$(rest post "$G/applications" --body "$(jq -nc --arg n "$APP_NAME" '{displayName:$n, signInAudience:"AzureADMyOrg"}')")
APP_ID=$(jq -r .appId <<<"$APP"); APP_OBJ=$(jq -r .id <<<"$APP")
[ -n "$(rest get "$G/servicePrincipals?\$filter=appId eq '$APP_ID'" | jq -r '.value[0].id // empty')" ] \
  || retry rest post "$G/servicePrincipals" --body "$(jq -nc --arg a "$APP_ID" '{appId:$a}')" >/dev/null
SECRET=$(state .botAppPassword)
if [ -z "$SECRET" ] || [ "$(state .botAppId)" != "$APP_ID" ]; then
  # A secret this kit no longer holds is useless: replace every one with one fresh secret.
  for k in $(jq -r '.passwordCredentials[]?.keyId' <<<"$APP"); do
    rest post "$G/applications/$APP_OBJ/removePassword" --body "$(jq -nc --arg k "$k" '{keyId:$k}')" >/dev/null
  done
  SECRET=$(rest post "$G/applications/$APP_OBJ/addPassword" --body '{"passwordCredential":{"displayName":"fugue-e2e host"}}' | jq -r .secretText)
fi
[ -s "$TEAMS_JSON" ] || echo '{}' > "$TEAMS_JSON"
# The secret reaches jq through its environment, never its argument list (which any local user can read).
BOT_SECRET="$SECRET" record --arg a "$APP_ID" '. + {botAppId:$a, botAppPassword:$ENV.BOT_SECRET}'
echo "bot app $APP_NAME ($APP_ID), one client secret in $TEAMS_JSON"

# 2. The Azure Bot, its endpoint and the Teams channel.
ENDPOINT="$HOST_PUBLIC_URL/teams/messages"
[ "$("$AZ" provider show -n Microsoft.BotService --query registrationState -o tsv)" = Registered ] \
  || "$AZ" provider register -n Microsoft.BotService --wait >/dev/null
"$AZ" group create -n "$RG" -l "$LOCATION" -o none
if "$AZ" bot show -g "$RG" -n "$BOT_NAME" -o none 2>/dev/null; then
  "$AZ" bot update -g "$RG" -n "$BOT_NAME" --endpoint "$ENDPOINT" -o none
else
  "$AZ" bot create -g "$RG" -n "$BOT_NAME" --app-type SingleTenant --appid "$APP_ID" --tenant-id "$TID" --endpoint "$ENDPOINT" --sku F0 -o none
fi
# The Teams channel through ARM: `az bot msteams create` (azure-cli 2.91) fails server-side deserializing its body.
CHANNEL="https://management.azure.com$("$AZ" bot show -g "$RG" -n "$BOT_NAME" --query id -o tsv)/channels/MsTeamsChannel?api-version=2022-09-15"
"$AZ" rest --method put --url "$CHANNEL" --headers Content-Type=application/json \
  --body '{"location":"global","properties":{"channelName":"MsTeamsChannel","properties":{"isEnabled":true}}}' >/dev/null
record --arg tid "$TID" --arg rg "$RG" --arg b "$BOT_NAME" \
  '. + {botTokenUrl:"https://login.microsoftonline.com/\($tid)/oauth2/v2.0/token", resourceGroup:$rg, botName:$b}'
echo "Azure Bot $BOT_NAME (F0): endpoint $ENDPOINT, Teams channel on"

# 3. The Teams app package, published to the tenant catalog.
PKG="$E2E_STATE/teams-app"; mkdir -p "$PKG"
sed "s/\${{BOT_APP_ID}}/$APP_ID/g" "$ROOT/packages/host/teams/manifest.json" > "$PKG/manifest.json"
python3 - "$PKG" <<'PY'
import struct, sys, zlib
def png(path, size, pixel):
    raw = b"".join(b"\x00" + b"".join(pixel(x, y) for x in range(size)) for y in range(size))
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    open(path, "wb").write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
                           + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))
d = sys.argv[1]
png(f"{d}/color.png", 192, lambda x, y: bytes([0x5B, 0x5B, 0xD6, 0xFF]))
# The outline icon: a white ring on transparent.
png(f"{d}/outline.png", 32, lambda x, y: bytes([255, 255, 255, 255 if 9 <= ((x - 15.5) ** 2 + (y - 15.5) ** 2) ** 0.5 <= 13 else 0]))
PY
(cd "$PKG" && rm -f app.zip && python3 -c 'import zipfile; z = zipfile.ZipFile("app.zip", "w"); [z.write(f) for f in ("manifest.json", "color.png", "outline.png")]; z.close()')
# Publishing needs AppCatalog.Submit or AppCatalog.ReadWrite.All, which the
# Azure CLI's Graph token does not carry. Without it the package is uploaded by
# hand, once, and installed in the team from Teams (step 4 says how).
CATALOG_APP=""
if CATALOG=$(rest get "$G/appCatalogs/teamsApps?\$filter=externalId eq '$APP_ID'" 2>/dev/null); then
  CATALOG_APP=$(jq -r '.value[0].id // empty' <<<"$CATALOG")
  [ -n "$CATALOG_APP" ] || CATALOG_APP=$("$AZ" rest --method post --url "$G/appCatalogs/teamsApps" --headers Content-Type=application/zip --body "@$PKG/app.zip" | jq -r .id)
  record --arg c "$CATALOG_APP" '. + {catalogAppId:$c}'
  echo "Teams app published to the tenant catalog ($CATALOG_APP)"
else
  echo "Teams app package: $PKG/app.zip. This login cannot publish it: run publish-teams-app.sh (one admin device-code sign-in), or upload it once in the Teams admin center (Teams apps > Manage apps > Upload new app)."
fi

# 4. The team, the test user in it, and the app installed. The install's
#    conversationUpdate is the host's only way to learn the channel, so stop
#    here until the host serves /teams/messages (401 to an unsigned POST; a
#    host without the bot transport answers 404).
probe=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{}' "$HOST_PUBLIC_URL/teams/messages" || true)
if [ "$probe" != 401 ]; then
  echo "steps 1-3 done. The host at $HOST_PUBLIC_URL does not serve the bot transport yet (POST /teams/messages: $probe)." >&2
  echo "Restart it with teams.json in place (restart-host.sh), then re-run this script to create the team and install the app." >&2
  exit 3
fi
ME=$("$AZ" ad signed-in-user show --query id -o tsv)
USER_OID=$(jq -r .user.oid "$TENANT_JSON")
team_named() { rest get "$G/groups?\$filter=displayName eq '$TEAM_NAME'" | jq -r '.value[0].id // empty'; }
Q="'"  # Graph's key syntax quotes ids: users('<id>')
member() { jq -nc --arg u "$1" --arg q "$Q" --argjson roles "$2" \
  '{"@odata.type":"#microsoft.graph.aadUserConversationMember", roles:$roles, "user@odata.bind":"https://graph.microsoft.com/v1.0/users(\($q)\($u)\($q))"}'; }
TEAM=$(state .teamId); [ -n "$TEAM" ] || TEAM=$(team_named)
if [ -z "$TEAM" ]; then
  # POST /teams answers 202 and names the new team only in Content-Location, so find it by name.
  rest post "$G/teams" --body "$(jq -nc --arg n "$TEAM_NAME" --arg q "$Q" --argjson owner "$(member "$ME" '["owner"]')" \
    '{"template@odata.bind":"https://graph.microsoft.com/v1.0/teamsTemplates(\($q)standard\($q))", displayName:$n, description:"fugue live e2e: HITL review cards", members:[$owner]}')" >/dev/null
  for _ in $(seq 1 20); do TEAM=$(team_named); [ -n "$TEAM" ] && break; sleep 6; done
  [ -n "$TEAM" ] || { echo "the team $TEAM_NAME did not appear" >&2; exit 1; }
fi
retry rest get "$G/teams/$TEAM" >/dev/null
record --arg t "$TEAM" '. + {teamId:$t}'
# Through the team's group: Group.ReadWrite.All covers it, and Teams syncs group members.
MEMBERS=$(rest get "$G/groups/$TEAM/members?\$select=id")
[ "$(jq -r --arg u "$USER_OID" '[.value[] | select(.id==$u)] | length' <<<"$MEMBERS")" != 0 ] \
  || retry rest post "$G/groups/$TEAM/members/\$ref" --body "$(jq -nc --arg u "$USER_OID" '{"@odata.id":"https://graph.microsoft.com/v1.0/directoryObjects/\($u)"}')" >/dev/null
if [ -n "$CATALOG_APP" ]; then
  [ "$(rest get "$G/teams/$TEAM/installedApps?\$expand=teamsApp" | jq -r --arg c "$CATALOG_APP" '[.value[] | select(.teamsApp.id==$c)] | length')" != 0 ] \
    || retry rest post "$G/teams/$TEAM/installedApps" --body "$(jq -nc --arg c "$CATALOG_APP" '{"teamsApp@odata.bind":"https://graph.microsoft.com/v1.0/appCatalogs/teamsApps/\($c)"}')" >/dev/null
  echo "team $TEAM_NAME ($TEAM): admin owner, test user member, app installed"
else
  echo "team $TEAM_NAME ($TEAM): admin owner, test user member."
  echo "Now, with the host up: in Teams, Apps > Built for your org > Fugue Reviews > Add to a team > $TEAM_NAME > General."
  echo "The host logs 'captured per-team conversation reference' when it lands."
fi
echo "Teams transport recorded in $TEAMS_JSON"

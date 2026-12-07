#!/usr/bin/env bash
# publish-teams-app.sh: publish the Teams app package provision-teams-bot.sh
# built ($E2E_STATE/teams-app/app.zip) to the tenant's app catalog and install
# it in the e2e team, when the Azure CLI's Graph token cannot (it carries no
# AppCatalog or TeamsAppInstallation scope).
#
# Publishing to the catalog takes a signed-in user (Graph offers it with
# delegated permissions only), so this acts as the tenant admin through the
# kit's admin client (admin-client.sh): a device-code sign-in the first time,
# the kept refresh token after that.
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
[ -s "$PKG" ] || { echo "no $PKG: run provision-teams-bot.sh first" >&2; exit 1; }
BOT_APP_ID=$(jq -r .botAppId "$TEAMS_JSON")
TEAM=$(jq -r '.teamId // empty' "$TEAMS_JSON")
[ -n "$TEAM" ] || { echo "teams.json names no team: run provision-teams-bot.sh with the host up first" >&2; exit 1; }

# shellcheck source=admin-client.sh
. "$(dirname "${BASH_SOURCE[0]}")/admin-client.sh"
admin_token AppCatalog.ReadWrite.All TeamsAppInstallation.ReadWriteForTeam

# Publish (or reuse) and install.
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

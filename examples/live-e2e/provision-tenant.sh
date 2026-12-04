#!/usr/bin/env bash
# provision-tenant.sh: provision the test Entra tenant for the live e2e under
# the app-registration (fallback) model (runbook §9), against the throwaway
# realm provision-realm.sh built.
#
# Per realm agent client it creates (or reuses) one app registration named
# after the client, its service principal, and EXACTLY one federated
# credential: issuer = the realm, subject = that agent's service-account sub,
# audience = api://AzureADTokenExchange. The sites agent's service principal is
# granted the Graph application role Sites.Selected (never Sites.Read.All); the
# mail agent gets no Graph role (mailbox access is Exchange RBAC, §10.1).
#
# Idempotent: re-running replaces each app's federated credential, so a new
# tunnel URL (a new issuer) only needs a re-run. Writes $E2E_STATE/tenant.json.
#
# Env: E2E_STATE (required), REALM_ISSUER (required), AZ (default az; an Azure
#      CLI logged in as an admin of the test tenant), E2E_TEST_UPN (optional:
#      the ordinary test user whose object id the realm user should carry).
set -euo pipefail
: "${E2E_STATE:?}" "${REALM_ISSUER:?}"
AZ=${AZ:-az}
G=https://graph.microsoft.com/v1.0
REALM_JSON="$E2E_STATE/realm.json"
GRAPH_APP_ID=00000003-0000-0000-c000-000000000000
EXCHANGE_AUDIENCE=api://AzureADTokenExchange

rest() { local m=$1 url=$2; shift 2; "$AZ" rest --method "$m" --url "$url" --headers Content-Type=application/json "$@"; }
retry() { local i; for i in 1 2 3 4 5 6 7 8 9 10; do "$@" && return 0; sleep 3; done; return 1; }

TENANT_ID=$("$AZ" account show --query tenantId -o tsv)

app_of() { # displayName -> app json (created when absent)
  local found; found=$(rest get "$G/applications?\$filter=displayName eq '$1'" | jq -c '.value[0] // empty')
  [ -n "$found" ] && { echo "$found"; return; }
  rest post "$G/applications" --body "$(jq -nc --arg n "$1" '{displayName:$n, signInAudience:"AzureADMyOrg"}')"
}
sp_of() { # appId -> service principal json (created when absent)
  local found; found=$(rest get "$G/servicePrincipals?\$filter=appId eq '$1'" | jq -c '.value[0] // empty')
  [ -n "$found" ] && { echo "$found"; return; }
  retry rest post "$G/servicePrincipals" --body "$(jq -nc --arg a "$1" '{appId:$a}')"
}
pin_federation() { # app object id, agent client id, subject
  local fics id
  fics=$(rest get "$G/applications/$1/federatedIdentityCredentials")
  for id in $(jq -r '.value[].id' <<<"$fics"); do rest delete "$G/applications/$1/federatedIdentityCredentials/$id" >/dev/null; done
  retry rest post "$G/applications/$1/federatedIdentityCredentials" --body "$(jq -nc --arg n "realm-$2" --arg i "$REALM_ISSUER" --arg s "$3" --arg a "$EXCHANGE_AUDIENCE" \
    '{name:$n, issuer:$i, subject:$s, audiences:[$a], description:"fugue live e2e: the realm assertion of this agent client"}')" >/dev/null
}
grant_graph_role() { # sp object id, role value
  local graph role has
  graph=$(rest get "$G/servicePrincipals?\$filter=appId eq '$GRAPH_APP_ID'&\$select=id,appRoles" | jq -c '.value[0]')
  role=$(jq -r --arg v "$2" '.appRoles[] | select(.value==$v and (.allowedMemberTypes|index("Application"))) | .id' <<<"$graph")
  has=$(rest get "$G/servicePrincipals/$1/appRoleAssignments" | jq -r --arg r "$role" '[.value[] | select(.appRoleId==$r)] | length')
  [ "$has" != 0 ] || retry rest post "$G/servicePrincipals/$1/appRoleAssignments" \
    --body "$(jq -nc --arg p "$1" --arg r "$(jq -r .id <<<"$graph")" --arg role "$role" '{principalId:$p, resourceId:$r, appRoleId:$role}')" >/dev/null
}

AGENTS='{}'
for client in $(jq -r '.agents | keys[]' "$REALM_JSON"); do
  sub=$(jq -r --arg c "$client" '.agents[$c].sub' "$REALM_JSON")
  app=$(app_of "$client")
  app_id=$(jq -r .appId <<<"$app"); app_obj=$(jq -r .id <<<"$app")
  sp=$(sp_of "$app_id"); sp_obj=$(jq -r .id <<<"$sp")
  pin_federation "$app_obj" "$client" "$sub"
  if jq -e --arg c "$client" '.agents[$c].scopes | index("msgraph:sites.read")' "$REALM_JSON" >/dev/null; then grant_graph_role "$sp_obj" Sites.Selected; fi
  AGENTS=$(jq -c --arg c "$client" --arg a "$app_id" --arg o "$app_obj" --arg s "$sp_obj" '.[$c]={appId:$a, appObjectId:$o, spObjectId:$s}' <<<"$AGENTS")
  echo "agent $client -> app $app_id (federated subject pinned)"
done

USER='null'
if [ -n "${E2E_TEST_UPN:-}" ]; then
  USER=$(rest get "$G/users/$E2E_TEST_UPN?\$select=id,userPrincipalName" | jq -c '{oid:.id, upn:.userPrincipalName}')
fi

umask 077
PREV='{}'; [ -s "$E2E_STATE/tenant.json" ] && PREV=$(cat "$E2E_STATE/tenant.json")
jq -n --argjson prev "$PREV" --arg t "$TENANT_ID" --arg i "$REALM_ISSUER" --argjson agents "$AGENTS" --argjson user "$USER" \
  '$prev + {tenantId:$t, model:"app-registration", issuer:$i, agents:$agents} + (if $user == null then {} else {user:$user} end)' > "$E2E_STATE/tenant.json"
echo "tenant $TENANT_ID provisioned; state in $E2E_STATE/tenant.json"

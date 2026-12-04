#!/usr/bin/env bash
# provision-agent-id.sh: provision the test Entra tenant for the live e2e under
# the Entra Agent ID model (runbook §8), beside the app-registration objects
# provision-tenant.sh made, so the host can boot under either model.
#
#   1. One agent identity blueprint, fugue-e2e-blueprint (Graph beta), and its
#      blueprint principal. Sponsor and owner: the signed-in admin.
#   2. On the blueprint, one federated credential per realm agent client:
#      issuer = the realm, subject = that client's service-account sub,
#      audience = api://AzureADTokenExchange. (One blueprint holds at most 20.)
#   3. Under the blueprint, one agent identity per agent client, named after
#      the client (fugue-e2e-agent-*). The sites agent's identity gets the Graph application
#      role Sites.Selected; the mail agent's gets no Graph role (§10.1).
#
# No object holds a secret or certificate. Idempotent: re-running reuses the
# blueprint and identities and re-pins every federated credential, so a new
# tunnel URL (a new issuer) only needs a re-run. Writes .agentId into
# $E2E_STATE/tenant.json; run-host.sh boots under it with
# E2E_IDENTITY_MODEL=agent-id.
#
# Env: E2E_STATE (required; realm.json and tenant.json present), REALM_ISSUER
#      (required), AZ (default az; logged in as an admin of the test tenant).
set -euo pipefail
: "${E2E_STATE:?}" "${REALM_ISSUER:?}"
AZ=${AZ:-az}
G=https://graph.microsoft.com/beta
REALM_JSON="$E2E_STATE/realm.json"
GRAPH_APP_ID=00000003-0000-0000-c000-000000000000
EXCHANGE_AUDIENCE=api://AzureADTokenExchange
BLUEPRINT_NAME=fugue-e2e-blueprint

rest() { local m=$1 url=$2; shift 2; "$AZ" rest --method "$m" --url "$url" --headers Content-Type=application/json "$@"; }
retry() { local i; for i in 1 2 3 4 5 6 7 8 9 10; do "$@" && return 0; sleep 3; done; return 1; }
ME=$("$AZ" ad signed-in-user show --query id -o tsv)
SPONSOR="https://graph.microsoft.com/v1.0/users/$ME"

# 1. The blueprint and its principal.
BLUEPRINT=$(rest get "$G/applications?\$filter=displayName eq '$BLUEPRINT_NAME'" \
  | jq -c '[.value[] | select(.["@odata.type"] == "#microsoft.graph.agentIdentityBlueprint")][0] // empty')
[ -n "$BLUEPRINT" ] || BLUEPRINT=$(rest post "$G/applications" --body "$(jq -nc --arg n "$BLUEPRINT_NAME" --arg s "$SPONSOR" \
  '{"@odata.type":"Microsoft.Graph.AgentIdentityBlueprint", displayName:$n, signInAudience:"AzureADMyOrg", "sponsors@odata.bind":[$s], "owners@odata.bind":[$s]}')")
BLUEPRINT_ID=$(jq -r .appId <<<"$BLUEPRINT")
BLUEPRINT_SP=$(rest get "$G/servicePrincipals?\$filter=appId eq '$BLUEPRINT_ID'" | jq -r '.value[0].id // empty')
[ -n "$BLUEPRINT_SP" ] || BLUEPRINT_SP=$(retry rest post "$G/servicePrincipals/graph.agentIdentityBlueprintPrincipal" \
  --body "$(jq -nc --arg a "$BLUEPRINT_ID" '{appId:$a}')" | jq -r .id)
echo "blueprint $BLUEPRINT_NAME ($BLUEPRINT_ID), principal $BLUEPRINT_SP"

# 2. One federated credential per agent client, all on the blueprint.
FICS="$G/applications(appId='$BLUEPRINT_ID')/federatedIdentityCredentials"
for id in $(rest get "$FICS" | jq -r '.value[] | select(.name | startswith("realm-")) | .id'); do rest delete "$FICS/$id" >/dev/null; done

grant_graph_role() { # sp object id, role value
  local graph role has
  graph=$(rest get "$G/servicePrincipals?\$filter=appId eq '$GRAPH_APP_ID'&\$select=id,appRoles" | jq -c '.value[0]')
  role=$(jq -r --arg v "$2" '.appRoles[] | select(.value==$v and (.allowedMemberTypes|index("Application"))) | .id' <<<"$graph")
  has=$(rest get "$G/servicePrincipals/$1/appRoleAssignments" | jq -r --arg r "$role" '[.value[] | select(.appRoleId==$r)] | length')
  [ "$has" != 0 ] || retry rest post "$G/servicePrincipals/$1/appRoleAssignments" \
    --body "$(jq -nc --arg p "$1" --arg r "$(jq -r .id <<<"$graph")" --arg role "$role" '{principalId:$p, resourceId:$r, appRoleId:$role}')" >/dev/null
}

# 3. One agent identity per agent client, under the blueprint.
AGENTS='{}'
for client in $(jq -r '.agents | keys[]' "$REALM_JSON"); do
  sub=$(jq -r --arg c "$client" '.agents[$c].sub' "$REALM_JSON")
  retry rest post "$FICS" --body "$(jq -nc --arg n "realm-$client" --arg i "$REALM_ISSUER" --arg s "$sub" --arg a "$EXCHANGE_AUDIENCE" \
    '{name:$n, issuer:$i, subject:$s, audiences:[$a], description:"fugue live e2e: the realm assertion of this agent client"}')" >/dev/null
  name="$client"
  agent=$(rest get "$G/servicePrincipals?\$filter=displayName eq '$name'" \
    | jq -r --arg b "$BLUEPRINT_ID" '[.value[] | select(.["@odata.type"] == "#microsoft.graph.agentIdentity" and .agentIdentityBlueprintId == $b)][0].id // empty')
  [ -n "$agent" ] || agent=$(retry rest post "$G/servicePrincipals/Microsoft.Graph.AgentIdentity" --body "$(jq -nc --arg n "$name" --arg b "$BLUEPRINT_ID" --arg s "$SPONSOR" \
    '{displayName:$n, agentIdentityBlueprintId:$b, "sponsors@odata.bind":[$s]}')" | jq -r .id)
  if jq -e --arg c "$client" '.agents[$c].scopes | index("msgraph:sites.read")' "$REALM_JSON" >/dev/null; then grant_graph_role "$agent" Sites.Selected; fi
  AGENTS=$(jq -c --arg c "$client" --arg a "$agent" '.[$c]={appId:$a, spObjectId:$a}' <<<"$AGENTS")
  echo "agent $client -> agent identity $name ($agent), federated subject pinned on the blueprint"
done

umask 077
jq --arg b "$BLUEPRINT_ID" --arg bsp "$BLUEPRINT_SP" --argjson agents "$AGENTS" \
  '.agentId={blueprint:{appId:$b, spObjectId:$bsp}, agents:$agents}' "$E2E_STATE/tenant.json" > "$E2E_STATE/tenant.json.next" \
  && mv "$E2E_STATE/tenant.json.next" "$E2E_STATE/tenant.json"
echo "Agent ID model recorded in $E2E_STATE/tenant.json (.agentId)"

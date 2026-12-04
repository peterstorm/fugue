#!/usr/bin/env bash
# provision-agent-id.sh: provision the test Entra tenant for the live e2e under
# the Entra Agent ID model (runbook §8), beside the app-registration objects
# provision-tenant.sh made, so the host can boot under either model.
#
# Per realm agent client, nothing shared between agents:
#   1. Its own agent identity blueprint, <client>-blueprint (Graph beta), and
#      that blueprint's principal. Sponsor and owner: the signed-in admin.
#   2. On that blueprint, exactly one federated credential, realm-<client>:
#      issuer = the realm, subject = that client's service-account sub,
#      audience = api://AzureADTokenExchange.
#   3. Under that blueprint, one agent identity named after the client
#      (fugue-e2e-agent-*). The sites agent's identity gets the Graph
#      application role Sites.Selected; the mail agent's gets no Graph role
#      (§10.1).
#
# One blueprint per agent client because Entra issues a blueprint's T1 for ANY
# agent identity under it to any assertion matching any of its federated
# credentials: a shared blueprint would let one agent's realm credential reach
# every other agent's identity (runbook §2). The host refuses a shared one.
#
# An earlier version of this kit made one shared blueprint, fugue-e2e-blueprint.
# If it is still there, its agent identities and the blueprint are deleted.
#
# No object holds a secret or certificate. Idempotent: re-running reuses each
# blueprint and identity and re-pins each federated credential, so a new tunnel
# URL (a new issuer) only needs a re-run. Writes .agentId into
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
SHARED_BLUEPRINT_NAME=fugue-e2e-blueprint

rest() { local m=$1 url=$2; shift 2; "$AZ" rest --method "$m" --url "$url" --headers Content-Type=application/json "$@"; }
retry() { local i; for i in 1 2 3 4 5 6 7 8 9 10; do "$@" && return 0; sleep 3; done; return 1; }
ME=$("$AZ" ad signed-in-user show --query id -o tsv)
SPONSOR="https://graph.microsoft.com/v1.0/users/$ME"

blueprint_named() { # display name -> the blueprint application (JSON), or empty
  rest get "$G/applications?\$filter=displayName eq '$1'" \
    | jq -c '[.value[] | select(.["@odata.type"] == "#microsoft.graph.agentIdentityBlueprint")][0] // empty'
}
agent_identities_under() { # blueprint app id -> agent identity service principal ids, one per line
  # Graph filters on agentIdentityBlueprintId only through the agentIdentity cast segment.
  rest get "$G/servicePrincipals/microsoft.graph.agentIdentity?\$filter=agentIdentityBlueprintId eq '$1'" | jq -r '.value[].id'
}

# 0. The shared blueprint of an earlier kit version, with its agent identities.
SHARED=$(blueprint_named "$SHARED_BLUEPRINT_NAME")
if [ -n "$SHARED" ]; then
  for sp in $(agent_identities_under "$(jq -r .appId <<<"$SHARED")"); do rest delete "$G/servicePrincipals/$sp" >/dev/null; done
  rest delete "$G/applications/$(jq -r .id <<<"$SHARED")" >/dev/null
  echo "deleted the shared blueprint $SHARED_BLUEPRINT_NAME and its agent identities"
fi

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
  # 1. The agent's own blueprint and its principal.
  name="$client-blueprint"
  blueprint=$(blueprint_named "$name")
  [ -n "$blueprint" ] || blueprint=$(rest post "$G/applications" --body "$(jq -nc --arg n "$name" --arg s "$SPONSOR" \
    '{"@odata.type":"Microsoft.Graph.AgentIdentityBlueprint", displayName:$n, signInAudience:"AzureADMyOrg", "sponsors@odata.bind":[$s], "owners@odata.bind":[$s]}')")
  blueprint_id=$(jq -r .appId <<<"$blueprint")
  blueprint_sp=$(rest get "$G/servicePrincipals?\$filter=appId eq '$blueprint_id'" | jq -r '.value[0].id // empty')
  [ -n "$blueprint_sp" ] || blueprint_sp=$(retry rest post "$G/servicePrincipals/graph.agentIdentityBlueprintPrincipal" \
    --body "$(jq -nc --arg a "$blueprint_id" '{appId:$a}')" | jq -r .id)

  # 2. Exactly one federated credential on it: this agent client's.
  fics="$G/applications(appId='$blueprint_id')/federatedIdentityCredentials"
  for id in $(retry rest get "$fics" | jq -r '.value[].id'); do rest delete "$fics/$id" >/dev/null; done
  sub=$(jq -r --arg c "$client" '.agents[$c].sub' "$REALM_JSON")
  retry rest post "$fics" --body "$(jq -nc --arg n "realm-$client" --arg i "$REALM_ISSUER" --arg s "$sub" --arg a "$EXCHANGE_AUDIENCE" \
    '{name:$n, issuer:$i, subject:$s, audiences:[$a], description:"fugue live e2e: the realm assertion of this agent client"}')" >/dev/null

  # 3. The agent identity under it.
  agent=$(agent_identities_under "$blueprint_id" | sed -n 1p)
  [ -n "$agent" ] || agent=$(retry rest post "$G/servicePrincipals/Microsoft.Graph.AgentIdentity" --body "$(jq -nc --arg n "$client" --arg b "$blueprint_id" --arg s "$SPONSOR" \
    '{displayName:$n, agentIdentityBlueprintId:$b, "sponsors@odata.bind":[$s]}')" | jq -r .id)
  if jq -e --arg c "$client" '.agents[$c].scopes | index("msgraph:sites.read")' "$REALM_JSON" >/dev/null; then grant_graph_role "$agent" Sites.Selected; fi

  AGENTS=$(jq -c --arg c "$client" --arg a "$agent" --arg b "$blueprint_id" --arg bsp "$blueprint_sp" \
    '.[$c]={appId:$a, spObjectId:$a, blueprint:{appId:$b, spObjectId:$bsp}}' <<<"$AGENTS")
  echo "agent $client -> blueprint $name ($blueprint_id, one federated credential) -> agent identity $client ($agent)"
done

umask 077
jq --argjson agents "$AGENTS" '.agentId={agents:$agents}' "$E2E_STATE/tenant.json" > "$E2E_STATE/tenant.json.next" \
  && mv "$E2E_STATE/tenant.json.next" "$E2E_STATE/tenant.json"
echo "Agent ID model recorded in $E2E_STATE/tenant.json (.agentId)"

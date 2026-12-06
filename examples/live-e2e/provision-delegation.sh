#!/usr/bin/env bash
# provision-delegation.sh: delegated-mode setup for one agent (runbook §11).
# The delegated audience is the agent's own app under the app-registration
# model, and the agent's own blueprint under Agent ID (the host's
# delegatedAudienceFor); that audience application is the "target" below.
#
#   1. The target exposes one admin-consent-only scope (access_agent) and
#      issues v2 tokens.
#   2. A public client app, fugue-e2e-user-client (device-code sign-in), is the
#      ONLY client pre-authorized for that scope. It becomes DELEGATED_CLIENT_APPS.
#      It is also admin-consented for Graph offline_access, so sign-in-user.sh
#      keeps the test user's refresh token and needs no device code again.
#   3. The delegated permissions on-behalf-of needs, the agent's capability's
#      permissions (below) and Graph offline_access, are admin-consented: to the
#      agent's app, or under Agent ID to the agent's blueprint principal, with
#      each resource declared inheritable on that blueprint. A child agent
#      identity cannot take consent itself (AADSTS82014); it inherits what its
#      blueprint was granted.
#   4. A fresh custody keyring (one 32-byte key) for DELEGATED_CUSTODY_KEYS.
#
# Each agent delegates one capability, with the exact permissions its catalog
# entry names (ADR-0106):
#
#   fugue-e2e-agent-dynamics  dynamics:read       Dataverse user_impersonation
#   fugue-e2e-agent-mail      msgraph:mail.send   Graph Mail.Send
#   fugue-e2e-agent-sites     msgraph:sites.read  Graph Sites.Read.All
#
# Run it once per agent to delegate. Every agent provisioned is recorded under
# .delegation.agents, and the catalog marks each of their capabilities
# delegated (the others stay app).
#
# Idempotent (the scope id, client app and grants are reused; the custody key is
# kept once generated). Writes .delegation into $E2E_STATE/tenant.json.
#
# Env: E2E_STATE (required), AZ (default az), E2E_DELEGATED_AGENT (default
#      fugue-e2e-agent-dynamics), E2E_DELEGATED_SCOPE (default access_agent),
#      E2E_IDENTITY_MODEL (app-registration, the default, or agent-id; agent-id
#      needs provision-agent-id.sh first).
set -euo pipefail
: "${E2E_STATE:?}"
AZ=${AZ:-az}
# Applications (the blueprint among them) through beta; service principals and
# grants through v1.0, whose shapes (oauth2PermissionScopes) the steps below read.
G=https://graph.microsoft.com/beta
V1=https://graph.microsoft.com/v1.0
AGENT=${E2E_DELEGATED_AGENT:-fugue-e2e-agent-dynamics}
SCOPE=${E2E_DELEGATED_SCOPE:-access_agent}
MODEL=${E2E_IDENTITY_MODEL:-app-registration}
CLIENT_NAME=fugue-e2e-user-client
GRAPH_APP_ID=00000003-0000-0000-c000-000000000000
DATAVERSE_APP_ID=00000007-0000-0000-c000-000000000000
TENANT_JSON="$E2E_STATE/tenant.json"
# The agent's capability, its Entra resource and the delegated permissions it requests.
case "$AGENT" in
  fugue-e2e-agent-dynamics) CAPABILITY=dynamics:read; RESOURCE_APP_ID=$DATAVERSE_APP_ID; PERMISSIONS=user_impersonation ;;
  fugue-e2e-agent-mail) CAPABILITY=msgraph:mail.send; RESOURCE_APP_ID=$GRAPH_APP_ID; PERMISSIONS=Mail.Send ;;
  fugue-e2e-agent-sites) CAPABILITY=msgraph:sites.read; RESOURCE_APP_ID=$GRAPH_APP_ID; PERMISSIONS=Sites.Read.All ;;
  *) echo "no delegated capability known for $AGENT" >&2; exit 1 ;;
esac

rest() { local m=$1 url=$2; shift 2; "$AZ" rest --method "$m" --url "$url" --headers Content-Type=application/json "$@"; }
retry() { local i; for i in 1 2 3 4 5 6 7 8 9 10; do "$@" && return 0; sleep 3; done; return 1; }
uuid() { cat /proc/sys/kernel/random/uuid; }
sp_of() { rest get "$V1/servicePrincipals?\$filter=appId eq '$1'" | jq -c '.value[0] // empty'; }

case "$MODEL" in
  app-registration)
    TARGET_APP_ID=$(jq -r --arg a "$AGENT" '.agents[$a].appId' "$TENANT_JSON")
    TARGET_OBJ=$(jq -r --arg a "$AGENT" '.agents[$a].appObjectId' "$TENANT_JSON")
    GRANTEE_SP=$(jq -r --arg a "$AGENT" '.agents[$a].spObjectId' "$TENANT_JSON") ;;
  agent-id)
    [ "$(jq -r '.agentId != null' "$TENANT_JSON")" = true ] || { echo "agent-id needs provision-agent-id.sh first" >&2; exit 1; }
    TARGET_APP_ID=$(jq -r --arg a "$AGENT" '.agentId.agents[$a].blueprint.appId' "$TENANT_JSON")
    TARGET_OBJ=$(rest get "$G/applications(appId='$TARGET_APP_ID')?\$select=id" | jq -r .id)
    GRANTEE_SP=$(jq -r --arg a "$AGENT" '.agentId.agents[$a].blueprint.spObjectId' "$TENANT_JSON") ;;
  *) echo "E2E_IDENTITY_MODEL must be app-registration or agent-id" >&2; exit 1 ;;
esac

# 1. The delegated audience: api://<target app id>, one admin-only scope, v2 tokens.
APP=$(rest get "$G/applications/$TARGET_OBJ")
SCOPE_ID=$(jq -r --arg s "$SCOPE" '.api.oauth2PermissionScopes[] | select(.value==$s) | .id' <<<"$APP")
[ -n "$SCOPE_ID" ] || SCOPE_ID=$(uuid)
rest patch "$G/applications/$TARGET_OBJ" --body "$(jq -nc --arg uri "api://$TARGET_APP_ID" --arg id "$SCOPE_ID" --arg s "$SCOPE" '{
  identifierUris:[$uri],
  api:{requestedAccessTokenVersion:2, oauth2PermissionScopes:[{id:$id, value:$s, type:"Admin", isEnabled:true,
    adminConsentDisplayName:"Let the fugue e2e agent act for the signed-in user",
    adminConsentDescription:"Lets the fugue live e2e agent act on behalf of the signed-in user."}]}}')" >/dev/null
echo "$MODEL: $AGENT's delegated audience exposes api://$TARGET_APP_ID/$SCOPE (v2 tokens, admin consent only)"

# 2. The one allowlisted client: a public client for device-code sign-in. Its
#    requiredResourceAccess keeps the entries for the other model's audience.
CLIENT=$(rest get "$G/applications?\$filter=displayName eq '$CLIENT_NAME'" | jq -c '.value[0] // empty')
[ -n "$CLIENT" ] || CLIENT=$(rest post "$G/applications" --body "$(jq -nc --arg n "$CLIENT_NAME" '{displayName:$n, signInAudience:"AzureADMyOrg", isFallbackPublicClient:true,
  publicClient:{redirectUris:["https://login.microsoftonline.com/common/oauth2/nativeclient"]}}')")
CLIENT_APP_ID=$(jq -r .appId <<<"$CLIENT"); CLIENT_OBJ=$(jq -r .id <<<"$CLIENT")
rest patch "$G/applications/$CLIENT_OBJ" --body "$(jq -c --arg r "$TARGET_APP_ID" --arg id "$SCOPE_ID" \
  '{isFallbackPublicClient:true, requiredResourceAccess:([.requiredResourceAccess[]? | select(.resourceAppId != $r)] + [{resourceAppId:$r, resourceAccess:[{id:$id, type:"Scope"}]}])}' <<<"$CLIENT")" >/dev/null
[ -n "$(sp_of "$CLIENT_APP_ID")" ] || retry rest post "$V1/servicePrincipals" --body "$(jq -nc --arg a "$CLIENT_APP_ID" '{appId:$a}')" >/dev/null
retry rest patch "$G/applications/$TARGET_OBJ" --body "$(jq -nc --arg c "$CLIENT_APP_ID" --arg id "$SCOPE_ID" '{api:{preAuthorizedApplications:[{appId:$c, permissionIds:[$id]}]}}')" >/dev/null
echo "client $CLIENT_NAME ($CLIENT_APP_ID) is the only pre-authorized client"

# 3. On-behalf-of needs the capability's permissions and offline_access, admin-consented.
#    Per Entra resource, the delegated permissions the target asks for: Graph
#    always carries offline_access.
RESOURCE_SP=$(sp_of "$RESOURCE_APP_ID"); GRAPH_SP=$(sp_of "$GRAPH_APP_ID")
if [ "$RESOURCE_APP_ID" = "$GRAPH_APP_ID" ]; then GRAPH_SCOPES="offline_access $PERMISSIONS"; else GRAPH_SCOPES=offline_access; fi
scope_ids() { # service principal json, space-separated scope values: their ids, as resourceAccess entries
  jq -c --arg s "$2" '[.oauth2PermissionScopes[] | select(.value as $v | $s | split(" ") | index($v)) | {id, type:"Scope"}]' <<<"$1"
}
ACCESS=$(jq -nc --arg g "$GRAPH_APP_ID" --argjson ga "$(scope_ids "$GRAPH_SP" "$GRAPH_SCOPES")" '[{resourceAppId:$g, resourceAccess:$ga}]')
if [ "$RESOURCE_APP_ID" != "$GRAPH_APP_ID" ]; then
  ACCESS=$(jq -c --arg r "$RESOURCE_APP_ID" --argjson ra "$(scope_ids "$RESOURCE_SP" "$PERMISSIONS")" '. + [{resourceAppId:$r, resourceAccess:$ra}]' <<<"$ACCESS")
fi
EXPECTED=$(wc -w <<<"$GRAPH_SCOPES")
[ "$RESOURCE_APP_ID" = "$GRAPH_APP_ID" ] || EXPECTED=$((EXPECTED + $(wc -w <<<"$PERMISSIONS")))
[ "$(jq '[.[].resourceAccess | length] | add' <<<"$ACCESS")" = "$EXPECTED" ] ||
  { echo "the resource does not expose every permission of: $GRAPH_SCOPES $PERMISSIONS" >&2; exit 1; }
rest patch "$G/applications/$TARGET_OBJ" --body "$(jq -nc --argjson a "$ACCESS" '{requiredResourceAccess:$a}')" >/dev/null
grant() { # client sp object id, resource sp object id, scope: one tenant-wide admin consent
  local existing; existing=$(rest get "$V1/oauth2PermissionGrants?\$filter=clientId eq '$1' and resourceId eq '$2'" | jq -r '.value[0].id // empty')
  if [ -n "$existing" ]; then rest patch "$V1/oauth2PermissionGrants/$existing" --body "$(jq -nc --arg s "$3" '{scope:$s}')" >/dev/null
  else retry rest post "$V1/oauth2PermissionGrants" --body "$(jq -nc --arg c "$1" --arg r "$2" --arg s "$3" '{clientId:$c, consentType:"AllPrincipals", resourceId:$r, scope:$s}')" >/dev/null; fi
}
grant "$GRANTEE_SP" "$(jq -r .id <<<"$GRAPH_SP")" "$GRAPH_SCOPES"
[ "$RESOURCE_APP_ID" = "$GRAPH_APP_ID" ] || grant "$GRANTEE_SP" "$(jq -r .id <<<"$RESOURCE_SP")" "$PERMISSIONS"
# The user client keeps a refresh token (sign-in-user.sh): offline_access, admin-consented so the test user sees no prompt.
grant "$(sp_of "$CLIENT_APP_ID" | jq -r .id)" "$(jq -r .id <<<"$GRAPH_SP")" offline_access
echo "client $CLIENT_NAME admin-consented for offline_access"
if [ "$MODEL" = agent-id ]; then
  INHERITABLE="$G/applications/$TARGET_OBJ/microsoft.graph.agentIdentityBlueprint/inheritablePermissions"
  inherit() { # resource app id, space-separated scopes
    local scopes; scopes=$(jq -nc --arg s "$2" '$s | split(" ")')
    if [ -n "$(rest get "$INHERITABLE" | jq -r --arg r "$1" '.value[] | select(.resourceAppId==$r) | .resourceAppId')" ]; then
      rest patch "$INHERITABLE/$1" --body "$(jq -nc --argjson s "$scopes" '{inheritableScopes:{"@odata.type":"microsoft.graph.enumeratedScopes", scopes:$s}}')" >/dev/null
    else
      retry rest post "$INHERITABLE" --body "$(jq -nc --arg r "$1" --argjson s "$scopes" '{resourceAppId:$r, inheritableScopes:{"@odata.type":"microsoft.graph.enumeratedScopes", scopes:$s}}')" >/dev/null
    fi
  }
  inherit "$GRAPH_APP_ID" "$GRAPH_SCOPES"
  [ "$RESOURCE_APP_ID" = "$GRAPH_APP_ID" ] || inherit "$RESOURCE_APP_ID" "$PERMISSIONS"
  echo "$AGENT's blueprint principal admin-consented for $PERMISSIONS and offline_access, inheritable by its agent identity"
else
  echo "agent $AGENT admin-consented for $PERMISSIONS and offline_access"
fi

# 4. The custody keyring, generated once.
KEY=$(jq -r '.delegation.custodyKeys.keys.k1 // empty' "$TENANT_JSON")
[ -n "$KEY" ] || KEY=$(head -c 32 /dev/urandom | base64 -w0)

umask 077
# The catalog: every capability app, except each recorded agent's, delegated
# with its permissions. .delegation.agent (sign-in-user.sh's default audience)
# stays the first agent provisioned.
jq --arg agent "$AGENT" --arg cap "$CAPABILITY" --arg p "$PERMISSIONS" --arg c "$CLIENT_APP_ID" --arg s "$SCOPE" --arg k "$KEY" '
  ((.delegation.agents // {}) + {($agent): {capability:$cap, permissions:($p | split(" "))}}) as $agents
  | .delegation = {
      agent: (.delegation.agent // $agent), agents: $agents, clientApps:[$c], scope:$s,
      custodyKeys:{active:"k1", keys:{k1:$k}},
      catalog: ({"msgraph:mail.send":{authority:"app", resource:"graph"}, "msgraph:sites.read":{authority:"app", resource:"graph"}, "dynamics:read":{authority:"app", resource:"dynamics"}}
        | reduce ($agents | to_entries[].value) as $d (.; .[$d.capability] |= {authority:"delegated", resource:.resource, permissions:$d.permissions}))
    }' "$TENANT_JSON" > "$TENANT_JSON.next" && mv "$TENANT_JSON.next" "$TENANT_JSON"
echo "$AGENT delegates $CAPABILITY with $PERMISSIONS"
echo "delegation recorded in $TENANT_JSON"

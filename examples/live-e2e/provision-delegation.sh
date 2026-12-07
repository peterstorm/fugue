#!/usr/bin/env bash
# provision-delegation.sh: delegated-mode setup for one agent (runbook §11).
#
#   1. A public client app, fugue-e2e-user-client (device-code sign-in): the
#      kit's DELEGATED_CLIENT_APPS. It is admin-consented for Graph
#      offline_access, so sign-in-user.sh keeps the test user's refresh token
#      and needs no device code again.
#   2. The agent's delegation is recorded in tenant.json (.delegation.agents):
#      the capability it is assigned in the realm, with that capability's
#      standard delegated permissions (DELEGABLE_PERMISSIONS, ADR-0109), or
#      E2E_DELEGATED_PERMISSIONS. host-env.sh turns the record into
#      CAPABILITY_AUTHORITY (ADR-0108), for run-host.sh and for step 3. The
#      custody keyring (one 32-byte key, DELEGATED_CUSTODY_KEYS) is generated
#      once and recorded beside it.
#   3. The agent is onboarded with the production command, under the exact
#      configuration run-host.sh boots with:
#        fugue-onboard-agent --agent <agent> --apply
#      It makes Entra hold what that configuration delegates on the agent's
#      delegated audience (its own app, or under Agent ID its own blueprint):
#      an admin-only scope and v2 tokens, the client pre-authorized, the
#      delegated permissions and offline_access admin-consented, and under
#      Agent ID the same permissions inheritable by its agent identity.
#   4. The client app declares the audience's scope in its required access.
#
# Run it once per agent to delegate. Idempotent: the client app and its grant
# are reused, the custody key is kept once generated, and onboarding changes
# nothing in a tenant that already agrees.
#
# Env: E2E_STATE (required), AZ (default az), E2E_DELEGATED_AGENT (default
#      fugue-e2e-agent-dynamics), E2E_DELEGATED_SCOPE (default access_agent),
#      E2E_DELEGATED_PERMISSIONS (space-separated; replaces the standard
#      permissions, within the capability's bound), E2E_IDENTITY_MODEL
#      (app-registration, the default, or agent-id; agent-id needs
#      provision-agent-id.sh first).
set -euo pipefail
: "${E2E_STATE:?}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
AZ=${AZ:-az}
# Applications through beta; service principals and grants through v1.0.
G=https://graph.microsoft.com/beta
V1=https://graph.microsoft.com/v1.0
AGENT=${E2E_DELEGATED_AGENT:-fugue-e2e-agent-dynamics}
SCOPE=${E2E_DELEGATED_SCOPE:-access_agent}
MODEL=${E2E_IDENTITY_MODEL:-app-registration}
CLIENT_NAME=fugue-e2e-user-client
GRAPH_APP_ID=00000003-0000-0000-c000-000000000000
TENANT_JSON="$E2E_STATE/tenant.json"
REALM_JSON="$E2E_STATE/realm.json"

rest() { local m=$1 url=$2; shift 2; "$AZ" rest --method "$m" --url "$url" --headers Content-Type=application/json "$@"; }
retry() { local i; for i in 1 2 3 4 5 6 7 8 9 10; do "$@" && return 0; sleep 3; done; return 1; }
sp_of() { rest get "$V1/servicePrincipals?\$filter=appId eq '$1'" | jq -c '.value[0] // empty'; }

# The agent's delegated audience: the host's delegatedAudienceFor.
case "$MODEL" in
  app-registration) TARGET_APP_ID=$(jq -r --arg a "$AGENT" '.agents[$a].appId' "$TENANT_JSON") ;;
  agent-id)
    [ "$(jq -r '.agentId != null' "$TENANT_JSON")" = true ] || { echo "agent-id needs provision-agent-id.sh first" >&2; exit 1; }
    TARGET_APP_ID=$(jq -r --arg a "$AGENT" '.agentId.agents[$a].blueprint.appId' "$TENANT_JSON") ;;
  *) echo "E2E_IDENTITY_MODEL must be app-registration or agent-id" >&2; exit 1 ;;
esac

# 1. The one allowlisted client: a public client for device-code sign-in,
#    admin-consented for Graph offline_access.
CLIENT=$(rest get "$G/applications?\$filter=displayName eq '$CLIENT_NAME'" | jq -c '.value[0] // empty')
[ -n "$CLIENT" ] || CLIENT=$(rest post "$G/applications" --body "$(jq -nc --arg n "$CLIENT_NAME" '{displayName:$n, signInAudience:"AzureADMyOrg", isFallbackPublicClient:true,
  publicClient:{redirectUris:["https://login.microsoftonline.com/common/oauth2/nativeclient"]}}')")
CLIENT_APP_ID=$(jq -r .appId <<<"$CLIENT"); CLIENT_OBJ=$(jq -r .id <<<"$CLIENT")
[ -n "$(sp_of "$CLIENT_APP_ID")" ] || retry rest post "$V1/servicePrincipals" --body "$(jq -nc --arg a "$CLIENT_APP_ID" '{appId:$a}')" >/dev/null
CLIENT_SP=$(sp_of "$CLIENT_APP_ID" | jq -r .id); GRAPH_SP=$(sp_of "$GRAPH_APP_ID" | jq -r .id)
# The tenant-wide grant must hold offline_access, or sign-in keeps no refresh token: added to one that lacks it.
GRANT=$(rest get "$V1/oauth2PermissionGrants?\$filter=clientId eq '$CLIENT_SP' and resourceId eq '$GRAPH_SP' and consentType eq 'AllPrincipals'" | jq -c '.value[0] // empty')
if [ -z "$GRANT" ]; then
  retry rest post "$V1/oauth2PermissionGrants" --body "$(jq -nc --arg c "$CLIENT_SP" --arg r "$GRAPH_SP" \
    '{clientId:$c, consentType:"AllPrincipals", resourceId:$r, scope:"offline_access"}')" >/dev/null
elif ! jq -e '.scope | split(" ") | index("offline_access")' <<<"$GRANT" >/dev/null; then
  rest patch "$V1/oauth2PermissionGrants/$(jq -r .id <<<"$GRANT")" --body "$(jq -c '{scope: ((.scope | split(" ") | map(select(. != ""))) + ["offline_access"] | join(" "))}' <<<"$GRANT")" >/dev/null
fi
echo "client $CLIENT_NAME ($CLIENT_APP_ID), admin-consented for offline_access"

# 2. The agent's delegation: the capability it is assigned that has a delegable
#    bound, with its standard permissions (or E2E_DELEGATED_PERMISSIONS), as the
#    code states them.
DELEGATION=$(cd "$ROOT" && AGENT_SCOPES="$(jq -c --arg a "$AGENT" '.agents[$a].scopes // []' "$REALM_JSON")" \
  OVERRIDE="${E2E_DELEGATED_PERMISSIONS:-}" bun -e '
  import { delegableOf } from "./packages/host/src/domain/capability-catalog.ts";
  const override = (process.env.OVERRIDE ?? "").split(" ").filter((p) => p !== "");
  const delegable = JSON.parse(process.env.AGENT_SCOPES ?? "[]").flatMap((capability) => {
    const bound = delegableOf(capability);
    return bound === undefined ? [] : [{ capability, permissions: override.length > 0 ? override : [...bound.standard] }];
  });
  console.log(JSON.stringify(delegable));')
[ "$(jq length <<<"$DELEGATION")" = 1 ] || { echo "$AGENT must be assigned exactly one delegable capability, not $DELEGATION" >&2; exit 1; }
KEY=$(jq -r '.delegation.custodyKeys.keys.k1 // empty' "$TENANT_JSON")
[ -n "$KEY" ] || KEY=$(head -c 32 /dev/urandom | base64 -w0)
umask 077
# .delegation.agent (sign-in-user.sh's default audience) stays the first agent provisioned.
# The key reaches jq through its environment, never its argument list (which any local user can read).
KEY="$KEY" jq --arg agent "$AGENT" --argjson d "$DELEGATION" --arg c "$CLIENT_APP_ID" --arg s "$SCOPE" '
  .delegation = {
    agent: (.delegation.agent // $agent), agents: ((.delegation.agents // {}) + {($agent): $d[0]}), clientApps:[$c], scope:$s,
    custodyKeys:{active:"k1", keys:{k1:$ENV.KEY}}
  }' "$TENANT_JSON" > "$TENANT_JSON.next" && mv "$TENANT_JSON.next" "$TENANT_JSON"
echo "$AGENT delegates $(jq -r '.[0] | "\(.capability) with \(.permissions | join(" "))"' <<<"$DELEGATION")"

# 3. Onboard the agent with the production command, under the host's own configuration:
#    the kit's, with no per-run override of the agent maps a caller's shell may hold.
# shellcheck source=host-env.sh
source "$HERE/host-env.sh"
unset E2E_AGENT_CLIENT_MAP E2E_AGENT_CLIENT_SCOPES E2E_AGENT_IDENTITIES E2E_AGENT_BLUEPRINTS
E2E_IDENTITY_MODEL=$MODEL E2E_DELEGATION=on host_env
GRAPH_ACCESS_TOKEN="$("$AZ" account get-access-token --resource https://graph.microsoft.com --tenant "$ENTRA_TENANT_ID" --query accessToken -o tsv)" \
  bun "$ROOT/packages/host/src/main-onboard-agent.ts" --agent "$AGENT" --apply

# 4. The client declares the audience's scope in its required access; its entries
#    for other audiences (the other model's, the other agents') are kept.
SCOPE_ID=$(rest get "$G/applications(appId='$TARGET_APP_ID')?\$select=api" | jq -r --arg s "$SCOPE" '.api.oauth2PermissionScopes[] | select(.value==$s) | .id')
CLIENT=$(rest get "$G/applications/$CLIENT_OBJ")
rest patch "$G/applications/$CLIENT_OBJ" --body "$(jq -c --arg r "$TARGET_APP_ID" --arg id "$SCOPE_ID" \
  '{isFallbackPublicClient:true, requiredResourceAccess:([.requiredResourceAccess[]? | select(.resourceAppId != $r)] + [{resourceAppId:$r, resourceAccess:[{id:$id, type:"Scope"}]}])}' <<<"$CLIENT")" >/dev/null
echo "client $CLIENT_NAME requires api://$TARGET_APP_ID/$SCOPE"
echo "delegation recorded in $TENANT_JSON"

#!/usr/bin/env bash
# provision-realm.sh: build the throwaway `fugue-e2e` realm the live end-to-end
# test runs against. It honours the host's realm interface contract (runbook
# docs/runbooks/entra-fugue-agents-provisioning.md §6.1) without the production
# config-as-code package:
#   - agent clients (mail, sites, dynamics): client_credentials only, token exchange off, no full scope;
#     optional scopes = entra-exchange + their capability scopes, nothing else
#   - entra-exchange: stamps aud=api://AzureADTokenExchange, the only audience
#   - a frontend client whose user tokens carry aud=fugue-host, entra_oid,
#     entra_tid and teams (direct-access grants on, for scripted test logins)
#
# Destructive by design: it DELETES and recreates the realm. Secrets go to
# $E2E_STATE/realm.json (mode 600), never to stdout, and never to a command
# line, where any local user reads them (ps, /proc/<pid>/cmdline): jq reads
# them from its environment, curl from stdin or a /dev/fd path (process
# substitution; printf is a builtin).
#
# Env: KC_URL (default http://127.0.0.1:8180), KC_ADMIN_PASSWORD (required),
#      E2E_STATE (required, a directory), REALM (default fugue-e2e),
#      E2E_TEAM (default e2e-team), E2E_USER_OID / E2E_TENANT_ID (optional:
#      the test user's Entra object id and tenant id; zero GUIDs until known).
set -euo pipefail
KC_URL=${KC_URL:-http://127.0.0.1:8180}
REALM=${REALM:-fugue-e2e}
TEAM=${E2E_TEAM:-e2e-team}
: "${KC_ADMIN_PASSWORD:?}" "${E2E_STATE:?}"
ZERO=00000000-0000-0000-0000-000000000000
USER_OID=${E2E_USER_OID:-$ZERO}
TENANT_ID=${E2E_TENANT_ID:-$ZERO}

secret() { head -c 24 /dev/urandom | base64 | tr -d '/+=' | head -c 32; }
ADMIN=$(curl -sf -d grant_type=password -d client_id=admin-cli -d username=admin \
  --data-urlencode "password@"<(printf %s "$KC_ADMIN_PASSWORD") "$KC_URL/realms/master/protocol/openid-connect/token" | jq -r .access_token)
A="$KC_URL/admin/realms"
api() { local m=$1 p=$2; shift 2; curl -sf -X "$m" -H @<(printf 'Authorization: Bearer %s\n' "$ADMIN") -H "Content-Type: application/json" "$A$p" "$@"; }

api DELETE "/$REALM" 2>/dev/null || true
api POST "" -d "$(jq -n --arg r "$REALM" '{realm:$r, enabled:true, accessTokenLifespan:300}')"

# Admin-only custom attributes (entra_oid, entra_tid, teams): users cannot edit them.
PROFILE=$(api GET "/$REALM/users/profile")
api PUT "/$REALM/users/profile" -d "$(jq '.unmanagedAttributePolicy="ADMIN_EDIT"' <<<"$PROFILE")" >/dev/null

scope() { # name, mappers-json
  api POST "/$REALM/client-scopes" -d "$(jq -n --arg n "$1" --argjson m "$2" \
    '{name:$n, protocol:"openid-connect", attributes:{"include.in.token.scope":"true","display.on.consent.screen":"false"}, protocolMappers:$m}')"
}
aud() { jq -n --arg n "$1" --arg a "$2" '{name:$n, protocol:"openid-connect", protocolMapper:"oidc-audience-mapper",
  config:{"included.custom.audience":$a, "access.token.claim":"true", "id.token.claim":"false", "introspection.token.claim":"true"}}'; }
attr() { jq -n --arg a "$1" --arg multi "$2" '{name:$a, protocol:"openid-connect", protocolMapper:"oidc-usermodel-attribute-mapper",
  config:{"user.attribute":$a, "claim.name":$a, "jsonType.label":"String", multivalued:$multi, "access.token.claim":"true", "id.token.claim":"false", "introspection.token.claim":"true"}}'; }

scope entra-exchange "[$(aud entra-exchange-audience api://AzureADTokenExchange)]"
for s in msgraph:mail.send msgraph:sites.read dynamics:read; do scope "$s" '[]'; done
scope fugue-entra-identity "[$(attr entra_oid false), $(attr entra_tid false)]"
scope fugue-teams "[$(attr teams true)]"
scope fugue-host-audience "[$(aud fugue-host-audience fugue-host)]"

MAIL_SECRET=$(secret); SITES_SECRET=$(secret); DYNAMICS_SECRET=$(secret)
agent() { # clientId, secret, capability scopes (json array)
  CLIENT_SECRET="$2" jq -n --arg c "$1" --argjson caps "$3" '{
    clientId:$c, enabled:true, protocol:"openid-connect", publicClient:false, secret:$ENV.CLIENT_SECRET,
    serviceAccountsEnabled:true, standardFlowEnabled:false, implicitFlowEnabled:false, directAccessGrantsEnabled:false,
    fullScopeAllowed:false, attributes:{"standard.token.exchange.enabled":"false"},
    defaultClientScopes:["basic"], optionalClientScopes:(["entra-exchange"] + $caps)}' | api POST "/$REALM/clients" -d @-
}
agent fugue-e2e-agent-mail "$MAIL_SECRET" '["msgraph:mail.send"]'
agent fugue-e2e-agent-sites "$SITES_SECRET" '["msgraph:sites.read"]'
agent fugue-e2e-agent-dynamics "$DYNAMICS_SECRET" '["dynamics:read"]'

api POST "/$REALM/clients" -d "$(jq -n '{
  clientId:"fugue-e2e-frontend", enabled:true, protocol:"openid-connect", publicClient:true,
  standardFlowEnabled:false, directAccessGrantsEnabled:true, serviceAccountsEnabled:false, fullScopeAllowed:false,
  defaultClientScopes:["basic","fugue-entra-identity","fugue-teams","fugue-host-audience"], optionalClientScopes:[]}')"

USER_PW=$(secret)
USER_PW="$USER_PW" jq -n --arg oid "$USER_OID" --arg tid "$TENANT_ID" --arg team "$TEAM" '{
  username:"e2e-user", enabled:true, emailVerified:true, firstName:"E2E", lastName:"User", email:"e2e-user@example.invalid",
  attributes:{entra_oid:[$oid], entra_tid:[$tid], teams:[$team]},
  credentials:[{type:"password", value:$ENV.USER_PW, temporary:false}]}' | api POST "/$REALM/users" -d @-

# The agents' service-account subjects: Entra federated credentials pin these.
sub_of() { local id; id=$(api GET "/$REALM/clients?clientId=$1" | jq -r '.[0].id'); api GET "/$REALM/clients/$id/service-account-user" | jq -r .id; }
umask 077
MAIL_SECRET="$MAIL_SECRET" SITES_SECRET="$SITES_SECRET" DYNAMICS_SECRET="$DYNAMICS_SECRET" USER_PW="$USER_PW" jq -n --arg r "$REALM" \
  --arg msub "$(sub_of fugue-e2e-agent-mail)" --arg ssub "$(sub_of fugue-e2e-agent-sites)" --arg dsub "$(sub_of fugue-e2e-agent-dynamics)" '{
  realm:$r,
  agents:{"fugue-e2e-agent-mail":{secret:$ENV.MAIL_SECRET, sub:$msub, scopes:["msgraph:mail.send"]},
          "fugue-e2e-agent-sites":{secret:$ENV.SITES_SECRET, sub:$ssub, scopes:["msgraph:sites.read"]},
          "fugue-e2e-agent-dynamics":{secret:$ENV.DYNAMICS_SECRET, sub:$dsub, scopes:["dynamics:read"]}},
  user:{username:"e2e-user", password:$ENV.USER_PW, client:"fugue-e2e-frontend"}}' > "$E2E_STATE/realm.json"
echo "realm $REALM provisioned; state in $E2E_STATE/realm.json"

#!/usr/bin/env bash
# provision-frontend.sh: what the reference browser app (examples/delegated-frontend,
# ADR-0110) needs, beside an already provisioned realm and tenant. Additive and
# idempotent: it never deletes the realm (provision-realm.sh does, which would
# change the agents' service-account subjects the federated credentials pin).
#
#   1. Keycloak brokers Entra: an Entra web app for Keycloak's broker,
#      fugue-e2e-keycloak-broker (redirect <issuer>/broker/azuread/endpoint,
#      the email and name claims in its ID token, admin-consented for openid
#      profile email), and the realm's `azuread` identity provider over it:
#      no Entra token stored, `oid` and `tid` imported into entra_oid and
#      entra_tid on every login, the team E2E_TEAM given to every brokered user,
#      and no profile review on first login.
#   2. A public Keycloak client for the browser, fugue-e2e-spa (code flow with
#      PKCE, redirect and web origin APP_ORIGIN), whose tokens carry the same
#      claims as the frontend client's: aud=fugue-host, entra_oid, entra_tid
#      and teams.
#   3. The kit's DELEGATED_CLIENT_APPS client, fugue-e2e-user-client, as a
#      single-page application too: redirect APP_ORIGIN/redirect.html (MSAL's
#      redirect bridge), and admin-consented for openid and profile beside
#      offline_access, which MSAL requests with every token, so a silent
#      request never meets a consent page.
#   4. An Entra employee for scripted browser sign-ins, fugue-e2e-employee,
#      with a generated password and a Microsoft 365 Business Basic licence
#      (a mailbox and SharePoint, for the delegated mail and sites runs).
#
# Records $E2E_STATE/frontend.json (mode 600): the broker app's id and secret,
# the employee's UPN, object id and password, the SPA client id and the app
# origin. verify-frontend.ts adds the employee's authenticator secret there
# (employee.totpSecret) when it registers one; a password reset keeps it, a
# new employee drops it. Secrets reach jq and curl through the environment,
# stdin or a /dev/fd path, never a command line.
#
# Env: E2E_STATE, KC_ADMIN_PASSWORD, REALM_ISSUER (the realm issuer URL as
#      Keycloak stamps it: the broker endpoint is below it) (required);
#      KC_URL (default http://127.0.0.1:8180), REALM (default fugue-e2e),
#      APP_ORIGIN (default http://localhost:5173), E2E_TEAM (default e2e),
#      AZ (default az, logged in as a tenant admin).
set -euo pipefail
: "${E2E_STATE:?}" "${KC_ADMIN_PASSWORD:?}" "${REALM_ISSUER:?}"
KC_URL=${KC_URL:-http://127.0.0.1:8180}
REALM=${REALM:-fugue-e2e}
APP_ORIGIN=${APP_ORIGIN:-http://localhost:5173}
TEAM=${E2E_TEAM:-e2e}
AZ=${AZ:-az}
IDP=azuread
SPA_CLIENT=fugue-e2e-spa
BROKER_NAME=fugue-e2e-keycloak-broker
EMPLOYEE_NICK=fugue-e2e-employee
GRAPH_APP_ID=00000003-0000-0000-c000-000000000000
BUSINESS_BASIC=O365_BUSINESS_ESSENTIALS
TENANT_JSON="$E2E_STATE/tenant.json"
FRONTEND_JSON="$E2E_STATE/frontend.json"
V1=https://graph.microsoft.com/v1.0
umask 077

rest() { local m=$1 url=$2; shift 2; "$AZ" rest --method "$m" --url "$url" --headers Content-Type=application/json "$@"; }
retry() { local i; for i in 1 2 3 4 5 6 7 8 9 10; do "$@" && return 0; sleep 6; done; return 1; }
sp_of() { rest get "$V1/servicePrincipals?\$filter=appId eq '$1'" | jq -c '.value[0] // empty'; }
secret() { head -c 24 /dev/urandom | base64 | tr -d '/+=' | head -c 32; }
TENANT_ID=$(jq -r .tenantId "$TENANT_JSON")
[ -s "$FRONTEND_JSON" ] || echo '{}' > "$FRONTEND_JSON"
record() { jq "$@" "$FRONTEND_JSON" > "$FRONTEND_JSON.next" && mv "$FRONTEND_JSON.next" "$FRONTEND_JSON"; }

# The admin-consented (AllPrincipals) Graph grant of a client holds at least these scopes.
consent_graph() { # client service principal id, scopes
  local graph grant
  graph=$(sp_of "$GRAPH_APP_ID" | jq -r .id)
  grant=$(rest get "$V1/oauth2PermissionGrants?\$filter=clientId eq '$1' and resourceId eq '$graph' and consentType eq 'AllPrincipals'" | jq -c '.value[0] // empty')
  if [ -z "$grant" ]; then
    retry rest post "$V1/oauth2PermissionGrants" --body "$(jq -nc --arg c "$1" --arg r "$graph" --arg s "$2" '{clientId:$c, consentType:"AllPrincipals", resourceId:$r, scope:$s}')" >/dev/null
  else
    rest patch "$V1/oauth2PermissionGrants/$(jq -r .id <<<"$grant")" --body "$(jq -c --arg s "$2" \
      '{scope: ((.scope | split(" ")) + ($s | split(" ")) | map(select(. != "")) | unique | join(" "))}' <<<"$grant")" >/dev/null
  fi
}

# ── 1a. The broker's Entra app ────────────────────────────────────────────────
BROKER_REDIRECT="$REALM_ISSUER/broker/$IDP/endpoint"
GRAPH_SCOPES=$(sp_of "$GRAPH_APP_ID" | jq -c '[.oauth2PermissionScopes[] | select(.value == ("openid","profile","email")) | {id, type:"Scope"}]')
APP=$(rest get "$V1/applications?\$filter=displayName eq '$BROKER_NAME'" | jq -c '.value[0] // empty')
[ -n "$APP" ] || APP=$(rest post "$V1/applications" --body "$(jq -nc --arg n "$BROKER_NAME" '{displayName:$n, signInAudience:"AzureADMyOrg"}')")
BROKER_APP_ID=$(jq -r .appId <<<"$APP"); BROKER_OBJ=$(jq -r .id <<<"$APP")
rest patch "$V1/applications/$BROKER_OBJ" --body "$(jq -nc --arg r "$BROKER_REDIRECT" --arg g "$GRAPH_APP_ID" --argjson s "$GRAPH_SCOPES" '{
  web:{redirectUris:[$r]},
  optionalClaims:{idToken:[{name:"email"},{name:"given_name"},{name:"family_name"}], accessToken:[], saml2Token:[]},
  requiredResourceAccess:[{resourceAppId:$g, resourceAccess:$s}]}')" >/dev/null
[ -n "$(sp_of "$BROKER_APP_ID")" ] || retry rest post "$V1/servicePrincipals" --body "$(jq -nc --arg a "$BROKER_APP_ID" '{appId:$a}')" >/dev/null
consent_graph "$(sp_of "$BROKER_APP_ID" | jq -r .id)" "openid profile email"
if [ "$(jq -r '.broker.appId // empty' "$FRONTEND_JSON")" != "$BROKER_APP_ID" ] || [ -z "$(jq -r '.broker.secret // empty' "$FRONTEND_JSON")" ]; then
  BROKER_SECRET=$(rest post "$V1/applications/$BROKER_OBJ/addPassword" --body '{"passwordCredential":{"displayName":"keycloak-broker"}}' | jq -r .secretText)
  BROKER_SECRET="$BROKER_SECRET" record --arg a "$BROKER_APP_ID" '.broker = {appId:$a, secret:$ENV.BROKER_SECRET}'
fi
echo "broker app $BROKER_NAME ($BROKER_APP_ID), redirect $BROKER_REDIRECT"

# ── 3. The user client as a single-page application ───────────────────────────
CLIENT_APP_ID=$(jq -r '.delegation.clientApps[0]' "$TENANT_JSON")
CLIENT=$(rest get "$V1/applications(appId='$CLIENT_APP_ID')?\$select=id,spa")
rest patch "$V1/applications/$(jq -r .id <<<"$CLIENT")" --body "$(jq -c --arg r "$APP_ORIGIN/redirect.html" \
  '{spa:{redirectUris: ((.spa.redirectUris // []) + [$r] | unique)}}' <<<"$CLIENT")" >/dev/null
consent_graph "$(sp_of "$CLIENT_APP_ID" | jq -r .id)" "openid profile offline_access"
echo "user client $CLIENT_APP_ID: SPA redirect $APP_ORIGIN/redirect.html, admin-consented for openid profile offline_access"

# ── 4. The employee ───────────────────────────────────────────────────────────
DOMAIN=$(rest get "$V1/organization" | jq -r '.value[0].verifiedDomains[] | select(.isInitial) | .name')
COUNTRY=$(rest get "$V1/organization" | jq -r '.value[0].countryLetterCode')
UPN="$EMPLOYEE_NICK@$DOMAIN"
EMPLOYEE=$(rest get "$V1/users?\$filter=userPrincipalName eq '$UPN'" | jq -c '.value[0] // empty')
if [ -z "$EMPLOYEE" ] || [ -z "$(jq -r '.employee.password // empty' "$FRONTEND_JSON")" ]; then
  PASSWORD="$(secret)aA1!"
  # The password reaches jq through its environment, never its command line.
  PROFILE='{forceChangePasswordNextSignIn:false, password:$ENV.PASSWORD}'
  if [ -z "$EMPLOYEE" ]; then
    EMPLOYEE=$(rest post "$V1/users" --body @<(PASSWORD="$PASSWORD" jq -nc --arg u "$UPN" --arg n "$EMPLOYEE_NICK" --arg c "$COUNTRY" '{
      accountEnabled:true, displayName:"Fugue E2E Employee", givenName:"Fugue", surname:"Employee", mailNickname:$n,
      userPrincipalName:$u, usageLocation:$c, passwordPolicies:"DisablePasswordExpiration", passwordProfile:'"$PROFILE"'}'))
    # A new user has no authenticator registered: drop any secret kept for an earlier one.
    PASSWORD="$PASSWORD" record --arg u "$UPN" --arg o "$(jq -r .id <<<"$EMPLOYEE")" '.employee = {upn:$u, oid:$o, password:$ENV.PASSWORD}'
  else
    rest patch "$V1/users/$(jq -r .id <<<"$EMPLOYEE")" --body @<(PASSWORD="$PASSWORD" jq -nc '{passwordProfile:'"$PROFILE"', passwordPolicies:"DisablePasswordExpiration"}') >/dev/null
    # A password reset leaves the user's registered authenticator in place: keep its secret.
    PASSWORD="$PASSWORD" record --arg u "$UPN" --arg o "$(jq -r .id <<<"$EMPLOYEE")" '.employee = ((.employee // {}) + {upn:$u, oid:$o, password:$ENV.PASSWORD})'
  fi
fi
EMPLOYEE_OID=$(jq -r .id <<<"$EMPLOYEE")
SKU=$(rest get "$V1/subscribedSkus" | jq -r --arg s "$BUSINESS_BASIC" '.value[] | select(.skuPartNumber == $s) | .skuId')
[ -n "$SKU" ] || { echo "the tenant has no $BUSINESS_BASIC licence (a Microsoft 365 Business Basic trial)" >&2; exit 1; }
if ! rest get "$V1/users/$EMPLOYEE_OID/licenseDetails" | jq -e --arg s "$SKU" '.value[] | select(.skuId == $s)' >/dev/null; then
  retry rest post "$V1/users/$EMPLOYEE_OID/assignLicense" --body "$(jq -nc --arg s "$SKU" '{addLicenses:[{skuId:$s, disabledPlans:[]}], removeLicenses:[]}')" >/dev/null
fi
echo "employee $UPN ($EMPLOYEE_OID), licensed $BUSINESS_BASIC"

# ── 1b, 2. Keycloak ───────────────────────────────────────────────────────────
ADMIN=$(curl -sf -d grant_type=password -d client_id=admin-cli -d username=admin \
  --data-urlencode "password@"<(printf %s "$KC_ADMIN_PASSWORD") "$KC_URL/realms/master/protocol/openid-connect/token" | jq -r .access_token)
A="$KC_URL/admin/realms/$REALM"
kc() { local m=$1 p=$2; shift 2; curl -sf -X "$m" -H @<(printf 'Authorization: Bearer %s\n' "$ADMIN") -H "Content-Type: application/json" "$A$p" "$@"; }
# The HTTP status of a GET of $1: tells "absent" (404) from a refused or failed read.
kc_status() { curl -s -o /dev/null -w '%{http_code}' -H @<(printf 'Authorization: Bearer %s\n' "$ADMIN") "$A$1"; }

ENTRA="https://login.microsoftonline.com/$TENANT_ID"
IDP_JSON=$(BROKER_SECRET="$(jq -r .broker.secret "$FRONTEND_JSON")" jq -nc --arg alias "$IDP" --arg e "$ENTRA" --arg c "$BROKER_APP_ID" '{
  alias:$alias, displayName:"Microsoft Entra ID", providerId:"oidc", enabled:true, trustEmail:true, storeToken:false, addReadTokenRoleOnCreate:false,
  firstBrokerLoginFlowAlias:"first broker login",
  config:{issuer:($e + "/v2.0"), authorizationUrl:($e + "/oauth2/v2.0/authorize"), tokenUrl:($e + "/oauth2/v2.0/token"),
    jwksUrl:($e + "/discovery/v2.0/keys"), useJwksUrl:"true", validateSignature:"true",
    clientId:$c, clientSecret:$ENV.BROKER_SECRET, clientAuthMethod:"client_secret_post",
    defaultScope:"openid profile email", pkceEnabled:"true", pkceMethod:"S256", loginHint:"true", syncMode:"FORCE"}}')
IDP_STATUS=$(kc_status "/identity-provider/instances/$IDP")
case "$IDP_STATUS" in
  200) kc PUT "/identity-provider/instances/$IDP" -d @<(printf %s "$IDP_JSON") >/dev/null ;;
  404) kc POST "/identity-provider/instances" -d @<(printf %s "$IDP_JSON") >/dev/null ;;
  *) echo "reading the realm's identity provider $IDP answered HTTP $IDP_STATUS (an expired admin token, or Keycloak down)" >&2; exit 1 ;;
esac
# The mappers, replaced whole: Entra's oid and tid on every login, the team once.
# Read into a variable first: a failed read in a for-list would not stop the script, and the old mappers would stay.
MAPPERS=$(kc GET "/identity-provider/instances/$IDP/mappers" | jq -r '.[].id')
for m in $MAPPERS; do kc DELETE "/identity-provider/instances/$IDP/mappers/$m" >/dev/null; done
claim() { jq -nc --arg i "$IDP" --arg c "$1" --arg a "$2" '{name:$a, identityProviderAlias:$i, identityProviderMapper:"oidc-user-attribute-idp-mapper", config:{claim:$c, "user.attribute":$a, syncMode:"FORCE"}}'; }
kc POST "/identity-provider/instances/$IDP/mappers" -d "$(claim oid entra_oid)" >/dev/null
kc POST "/identity-provider/instances/$IDP/mappers" -d "$(claim tid entra_tid)" >/dev/null
kc POST "/identity-provider/instances/$IDP/mappers" -d "$(jq -nc --arg i "$IDP" --arg t "$TEAM" '{name:"teams", identityProviderAlias:$i,
  identityProviderMapper:"hardcoded-attribute-idp-mapper", config:{attribute:"teams", "attribute.value":$t, syncMode:"INHERIT"}}')" >/dev/null
# No profile review on first login: Entra's ID token names the user.
REVIEW=$(kc GET "/authentication/flows/first%20broker%20login/executions" | jq -c '.[] | select(.providerId == "idp-review-profile")')
if [ -n "$(jq -r '.authenticationConfig // empty' <<<"$REVIEW")" ]; then
  CFG=$(kc GET "/authentication/config/$(jq -r .authenticationConfig <<<"$REVIEW")")
  kc PUT "/authentication/config/$(jq -r .id <<<"$CFG")" -d "$(jq -c '.config["update.profile.on.first.login"] = "off"' <<<"$CFG")" >/dev/null
else
  kc POST "/authentication/executions/$(jq -r .id <<<"$REVIEW")/config" -d '{"alias":"review-profile-off","config":{"update.profile.on.first.login":"off"}}' >/dev/null
fi
echo "identity provider $IDP: Entra tenant $TENANT_ID, oid and tid imported, team $TEAM, no profile review"

SPA_JSON=$(jq -nc --arg c "$SPA_CLIENT" --arg o "$APP_ORIGIN" '{
  clientId:$c, enabled:true, protocol:"openid-connect", publicClient:true,
  standardFlowEnabled:true, implicitFlowEnabled:false, directAccessGrantsEnabled:false, serviceAccountsEnabled:false, fullScopeAllowed:false,
  redirectUris:[($o + "/*")], webOrigins:[$o],
  attributes:{"pkce.code.challenge.method":"S256", "post.logout.redirect.uris":($o + "/*")},
  defaultClientScopes:["basic","fugue-entra-identity","fugue-teams","fugue-host-audience"], optionalClientScopes:[]}')
SPA_ID=$(kc GET "/clients?clientId=$SPA_CLIENT" | jq -r '.[0].id // empty')
if [ -n "$SPA_ID" ]; then
  kc PUT "/clients/$SPA_ID" -d "$(jq -c --arg id "$SPA_ID" '. + {id:$id}' <<<"$SPA_JSON")" >/dev/null
else
  kc POST "/clients" -d "$SPA_JSON" >/dev/null
fi
record --arg c "$SPA_CLIENT" --arg o "$APP_ORIGIN" --arg i "$IDP" --arg u "$CLIENT_APP_ID" '.spa = {keycloakClientId:$c, idpHint:$i, entraClientId:$u, appOrigin:$o}'
echo "Keycloak client $SPA_CLIENT: public, PKCE, $APP_ORIGIN; recorded $FRONTEND_JSON"

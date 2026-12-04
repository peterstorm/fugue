#!/usr/bin/env bash
# provision-dataverse.sh: make the test Dataverse environment accept the
# dynamics agent (runbook §10.3). For every realm agent granted `dynamics:read`
# it creates (or reuses) a Dataverse application user for that agent's Entra
# app, in the root business unit, holding ONE custom role that can only read
# accounts (prvReadAccount, organization depth). No other agent gets a
# Dataverse user, so they are the negative control.
#
# Idempotent. Records dynamicsOrgHost in $E2E_STATE/tenant.json.
#
# Env: E2E_STATE (required; realm.json and tenant.json present),
#      DATAVERSE_HOST (required, e.g. orgXXXX.crm4.dynamics.com),
#      AZ (default az; logged in as an admin of the environment).
set -euo pipefail
: "${E2E_STATE:?}" "${DATAVERSE_HOST:?}"
AZ=${AZ:-az}
ORG="https://$DATAVERSE_HOST"
D="$ORG/api/data/v9.2"
ROLE_NAME=fugue-e2e-account-reader
TOKEN=$("$AZ" account get-access-token --resource "$ORG" --query accessToken -o tsv)
dv() { local m=$1 p=$2; shift 2; curl -sf -X "$m" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -H "OData-Version: 4.0" -H "Accept: application/json" "$D/$p" "$@"; }
q() { jq -rn --arg v "$1" '$v|@uri'; }

BU=$(dv GET "businessunits?\$select=businessunitid&\$filter=$(q '_parentbusinessunitid_value eq null')" | jq -r '.value[0].businessunitid')

ROLE=$(dv GET "roles?\$select=roleid&\$filter=$(q "name eq '$ROLE_NAME' and _businessunitid_value eq $BU")" | jq -r '.value[0].roleid // empty')
if [ -z "$ROLE" ]; then
  dv POST roles -d "$(jq -nc --arg n "$ROLE_NAME" --arg bu "$BU" '{name:$n, "businessunitid@odata.bind":"/businessunits(\($bu))"}')" >/dev/null
  ROLE=$(dv GET "roles?\$select=roleid&\$filter=$(q "name eq '$ROLE_NAME' and _businessunitid_value eq $BU")" | jq -r '.value[0].roleid')
fi
PRV=$(dv GET "privileges?\$select=privilegeid&\$filter=$(q "name eq 'prvReadAccount'")" | jq -r '.value[0].privilegeid')
dv POST "roles($ROLE)/Microsoft.Dynamics.CRM.AddPrivilegesRole" \
  -d "$(jq -nc --arg p "$PRV" --arg bu "$BU" '{Privileges:[{PrivilegeId:$p, BusinessUnitId:$bu, Depth:"Global", PrivilegeName:"prvReadAccount"}]}')" >/dev/null
echo "role $ROLE_NAME: read accounts (organization depth), nothing else"

for client in $(jq -r '.agents | to_entries[] | select(.value.scopes | index("dynamics:read")) | .key' "$E2E_STATE/realm.json"); do
  app=$(jq -r --arg c "$client" '.agents[$c].appId' "$E2E_STATE/tenant.json")
  user=$(dv GET "systemusers?\$select=systemuserid&\$filter=$(q "applicationid eq $app")" | jq -r '.value[0].systemuserid // empty')
  if [ -z "$user" ]; then
    dv POST systemusers -d "$(jq -nc --arg a "$app" --arg bu "$BU" '{applicationid:$a, "businessunitid@odata.bind":"/businessunits(\($bu))"}')" >/dev/null
    user=$(dv GET "systemusers?\$select=systemuserid&\$filter=$(q "applicationid eq $app")" | jq -r '.value[0].systemuserid')
  fi
  has=$(dv GET "systemusers($user)/systemuserroles_association?\$select=roleid" | jq -r --arg r "$ROLE" '[.value[] | select(.roleid==$r)] | length')
  [ "$has" != 0 ] || dv POST "systemusers($user)/systemuserroles_association/\$ref" -d "$(jq -nc --arg u "$D/roles($ROLE)" '{"@odata.id":$u}')" >/dev/null
  echo "agent $client -> Dataverse application user $user with $ROLE_NAME"
done

umask 077
jq --arg h "$DATAVERSE_HOST" '.dynamicsOrgHost=$h' "$E2E_STATE/tenant.json" > "$E2E_STATE/tenant.json.next" && mv "$E2E_STATE/tenant.json.next" "$E2E_STATE/tenant.json"

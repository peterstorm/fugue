#!/usr/bin/env bash
# provision-dataverse.sh: make the test Dataverse environment accept the
# dynamics agent (runbook §10.3). For every realm agent granted `dynamics:read`
# it creates (or reuses) a Dataverse application user for each of that agent's
# Entra identities (its app registration and, once provision-agent-id.sh ran,
# its agent identity), in the root business unit, holding ONE custom role that
# can only read accounts (prvReadAccount, organization depth). No other agent
# gets a Dataverse user, so they are the negative control.
#
# Idempotent. Records dynamicsOrgHost in $E2E_STATE/tenant.json.
#
# Env: E2E_STATE (required; realm.json and tenant.json present),
#      DATAVERSE_HOST (required, e.g. orgXXXX.crm4.dynamics.com),
#      AZ (default az; logged in as an admin of the environment),
#      DATAVERSE_ENV_ID (optional: the environment id; with it, the delegated
#      test user from tenant.json is licensed, synced and given the role).
set -euo pipefail
: "${E2E_STATE:?}" "${DATAVERSE_HOST:?}"
AZ=${AZ:-az}
ORG="https://$DATAVERSE_HOST"
D="$ORG/api/data/v9.2"
ROLE_NAME=fugue-e2e-account-reader
TOKEN=$("$AZ" account get-access-token --resource "$ORG" --query accessToken -o tsv)
# Tokens reach curl through a /dev/fd path (process substitution; printf is a
# builtin), never its argument list, which any local user can read.
dv() { local m=$1 p=$2; shift 2; curl -sf -X "$m" -H @<(printf 'Authorization: Bearer %s\n' "$TOKEN") -H "Content-Type: application/json" -H "OData-Version: 4.0" -H "Accept: application/json" "$D/$p" "$@"; }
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
 for app in $(jq -r --arg c "$client" '.agents[$c].appId, (.agentId.agents[$c].appId // empty)' "$E2E_STATE/tenant.json"); do
  user=$(dv GET "systemusers?\$select=systemuserid&\$filter=$(q "applicationid eq $app")" | jq -r '.value[0].systemuserid // empty')
  if [ -z "$user" ]; then
    dv POST systemusers -d "$(jq -nc --arg a "$app" --arg bu "$BU" '{applicationid:$a, "businessunitid@odata.bind":"/businessunits(\($bu))"}')" >/dev/null
    user=$(dv GET "systemusers?\$select=systemuserid&\$filter=$(q "applicationid eq $app")" | jq -r '.value[0].systemuserid')
  fi
  has=$(dv GET "systemusers($user)/systemuserroles_association?\$select=roleid" | jq -r --arg r "$ROLE" '[.value[] | select(.roleid==$r)] | length')
  [ "$has" != 0 ] || dv POST "systemusers($user)/systemuserroles_association/\$ref" -d "$(jq -nc --arg u "$D/roles($ROLE)" '{"@odata.id":$u}')" >/dev/null
  echo "agent $client ($app) -> Dataverse application user $user with $ROLE_NAME"
 done
done

# The delegated user (tenant.json .user, from provision-tenant.sh E2E_TEST_UPN):
# a free Power Apps developer licence, a forced sync into the environment, and
# the same read-accounts role, so a delegated read runs with that user's rights.
if [ -n "${DATAVERSE_ENV_ID:-}" ] && [ "$(jq -r '.user.oid // empty' "$E2E_STATE/tenant.json")" != "" ]; then
  G=https://graph.microsoft.com/v1.0
  OID=$(jq -r .user.oid "$E2E_STATE/tenant.json")
  SKU=$("$AZ" rest --method get --url "$G/subscribedSkus" | jq -r '.value[] | select(.skuPartNumber=="POWERAPPS_DEV") | .skuId')
  LOC=$("$AZ" rest --method get --url "$G/users/$OID?\$select=usageLocation" | jq -r '.usageLocation // empty')
  [ -n "$LOC" ] || "$AZ" rest --method patch --url "$G/users/$OID" --headers Content-Type=application/json \
    --body "$(jq -nc --arg l "$("$AZ" rest --method get --url "$G/me?\$select=usageLocation" | jq -r '.usageLocation')" '{usageLocation:$l}')"
  "$AZ" rest --method post --url "$G/users/$OID/assignLicense" --headers Content-Type=application/json \
    --body "$(jq -nc --arg s "$SKU" '{addLicenses:[{skuId:$s, disabledPlans:[]}], removeLicenses:[]}')" >/dev/null
  BAP=$("$AZ" account get-access-token --resource https://service.powerapps.com/ --query accessToken -o tsv)
  # The sync answers a transient non-2xx now and then (seen right after a role
  # change): retry, and on giving up name the status instead of exiting silently.
  status=""
  for _ in 1 2 3 4 5; do
    status=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H @<(printf 'Authorization: Bearer %s\n' "$BAP") -H "Content-Type: application/json" -d "$(jq -nc --arg o "$OID" '{objectId:$o}')" \
      "https://api.bap.microsoft.com/providers/Microsoft.BusinessAppPlatform/scopes/admin/environments/$DATAVERSE_ENV_ID/addUser?api-version=2020-10-01")
    case "$status" in 2??) break ;; esac; sleep 6
  done
  case "$status" in 2??) ;; *) echo "syncing the delegated user into the environment failed: HTTP $status" >&2; exit 1 ;; esac
  user=""
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    user=$(dv GET "systemusers?\$select=systemuserid&\$filter=$(q "azureactivedirectoryobjectid eq $OID and isdisabled eq false")" | jq -r '.value[0].systemuserid // empty')
    [ -n "$user" ] && break; sleep 6
  done
  [ -n "$user" ] || { echo "the delegated user never became an enabled Dataverse user" >&2; exit 1; }
  has=$(dv GET "systemusers($user)/systemuserroles_association?\$select=roleid" | jq -r --arg r "$ROLE" '[.value[] | select(.roleid==$r)] | length')
  [ "$has" != 0 ] || dv POST "systemusers($user)/systemuserroles_association/\$ref" -d "$(jq -nc --arg u "$D/roles($ROLE)" '{"@odata.id":$u}')" >/dev/null
  echo "delegated user $OID -> Dataverse user $user with $ROLE_NAME"
fi

umask 077
jq --arg h "$DATAVERSE_HOST" '.dynamicsOrgHost=$h' "$E2E_STATE/tenant.json" > "$E2E_STATE/tenant.json.next" && mv "$E2E_STATE/tenant.json.next" "$E2E_STATE/tenant.json"

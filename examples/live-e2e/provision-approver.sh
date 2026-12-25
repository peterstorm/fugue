#!/usr/bin/env bash
# provision-approver.sh: a second Teams approver for the live e2e, so two
# people can act on one review card.
#
# Creates (or reuses) an ordinary Entra user, fugue-e2e-approver, with a
# generated password and a Microsoft 365 Business Basic licence (Teams), and
# makes it and the employee of provision-frontend.sh members of the e2e team.
# run-host.sh then maps both as approvers.
#
# Records $E2E_STATE/approver.json (mode 600): the account's UPN, object id and
# password, and later its authenticator secret (totpSecret), which its first
# browser sign-in registers. The password reaches the Azure CLI through a
# mode-600 file and jq through the environment, never a command line.
#
# Env: E2E_STATE (required; teams.json and frontend.json present),
#      AZ (default az; logged in as an admin of the test tenant).
set -euo pipefail
: "${E2E_STATE:?}"
AZ=${AZ:-az}
V1=https://graph.microsoft.com/v1.0
NICK=fugue-e2e-approver
BUSINESS_BASIC=O365_BUSINESS_ESSENTIALS
APPROVER_JSON="$E2E_STATE/approver.json"
umask 077

rest() { local m=$1 url=$2; shift 2; "$AZ" rest --method "$m" --url "$url" --headers Content-Type=application/json "$@"; }
retry() { local i; for i in 1 2 3 4 5 6 7 8 9 10; do "$@" && return 0; sleep 6; done; return 1; }

DOMAIN=$(jq -r '.employee.upn | sub(".*@"; "")' "$E2E_STATE/frontend.json")
UPN="$NICK@$DOMAIN"
USER_ID=$(rest get "$V1/users?\$filter=userPrincipalName eq '$UPN'&\$select=id" | jq -r '.value[0].id // empty')
if [ -z "$USER_ID" ] || [ ! -s "$APPROVER_JSON" ]; then
  PASSWORD="$(head -c 24 /dev/urandom | base64 | tr -d '/+=' | head -c 28)Aa1!"
  BODY=$(mktemp); trap 'rm -f "$BODY"' EXIT
  if [ -z "$USER_ID" ]; then
    PASSWORD="$PASSWORD" jq -n --arg u "$UPN" --arg n "$NICK" '{accountEnabled:true, displayName:"Fugue E2E Approver", mailNickname:$n, userPrincipalName:$u,
      usageLocation:"DK", passwordProfile:{password:$ENV.PASSWORD, forceChangePasswordNextSignIn:false}}' > "$BODY"
    USER_ID=$(rest post "$V1/users" --body "@$BODY" | jq -r .id)
  else
    PASSWORD="$PASSWORD" jq -n '{passwordProfile:{password:$ENV.PASSWORD, forceChangePasswordNextSignIn:false}}' > "$BODY"
    rest patch "$V1/users/$USER_ID" --body "@$BODY" >/dev/null
  fi
  PASSWORD="$PASSWORD" jq -n --arg u "$UPN" --arg o "$USER_ID" '{upn:$u, oid:$o, password:$ENV.PASSWORD}' > "$APPROVER_JSON"
fi

SKU=$(rest get "$V1/subscribedSkus" | jq -r --arg s "$BUSINESS_BASIC" '.value[] | select(.skuPartNumber==$s) | .skuId')
[ -n "$SKU" ] || { echo "the tenant has no $BUSINESS_BASIC licence, which Teams needs" >&2; exit 1; }
# Assigned first: a failed lookup inside [ … ] would read as licensed.
LICENCES=$(rest get "$V1/users/$USER_ID/licenseDetails" | jq --arg s "$SKU" '[.value[] | select(.skuId==$s)] | length')
[ "$LICENCES" != 0 ] \
  || retry rest post "$V1/users/$USER_ID/assignLicense" --body "$(jq -nc --arg s "$SKU" '{addLicenses:[{skuId:$s}], removeLicenses:[]}')" >/dev/null

TEAM=$(jq -r .teamId "$E2E_STATE/teams.json")
MEMBERS=$(rest get "$V1/groups/$TEAM/members?\$select=id")
for id in "$USER_ID" "$(jq -r .employee.oid "$E2E_STATE/frontend.json")"; do
  [ "$(jq --arg u "$id" '[.value[] | select(.id==$u)] | length' <<<"$MEMBERS")" != 0 ] \
    || retry rest post "$V1/groups/$TEAM/members/\$ref" --body "$(jq -nc --arg u "$id" '{"@odata.id":"https://graph.microsoft.com/v1.0/directoryObjects/\($u)"}')" >/dev/null
done
echo "approver $NICK ($USER_ID): licensed, member of the e2e team beside the employee; state in $APPROVER_JSON"

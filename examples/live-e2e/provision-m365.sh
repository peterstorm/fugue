#!/usr/bin/env bash
# provision-m365.sh: app-mode resource authorization for the mail and sites
# agents on a tenant with Microsoft 365 licences (runbook §10.1 and §10.2),
# for each of the agent's Entra identities: its app registration's service
# principal, and its agent identity when provision-agent-id.sh made one.
#
#   SharePoint (§10.2): the sites agent holds Graph Sites.Selected (granted by
#     provision-tenant.sh / provision-agent-id.sh); this grants it `read` on
#     the in-scope site (the tenant's root site) and on no other. The control
#     is the e2e team's site (provision-teams-bot.sh), or E2E_OUT_OF_SCOPE_SITE.
#     For delegated mode it also makes a private group site, fugue-e2e-private,
#     whose only member is the admin: a site the test user cannot read.
#   Exchange (§10.1, RBAC for Applications only, no Application Access
#     Policy): the mail agent holds no Graph Mail.* role. Each identity is
#     registered with Exchange (New-ServicePrincipal, a pointer), and assigned
#     "Application Mail.Send" over a management scope holding exactly the
#     mailboxes tagged CustomAttribute10=fugue-e2e-mail: the test user's. The
#     control is the admin's mailbox. A new tenant's Exchange organization is
#     customized first (Enable-OrganizationCustomization, once per tenant).
#
# Exchange is driven through its admin API (InvokeCommand) with the Azure
# CLI's token for outlook.office365.com; the site grants through the kit's
# admin client (admin-client.sh, Sites.FullControl.All). Exchange may take 30
# minutes to 2 hours to apply a new assignment to live calls (§10.1);
# Test-ServicePrincipalAuthorization below bypasses that cache.
#
# Idempotent. Records $E2E_STATE/m365.json: the in-scope and control site
# ids, the site the test user cannot read, and the in-scope and control mailboxes.
#
# Env: E2E_STATE (required; tenant.json, and teams.json unless
#      E2E_OUT_OF_SCOPE_SITE is set), AZ (default az; a tenant admin),
#      E2E_MAIL_AGENT (default fugue-e2e-agent-mail), E2E_SITES_AGENT (default
#      fugue-e2e-agent-sites).
#
# Tokens reach curl through a /dev/fd path (process substitution; printf is a
# builtin), never its argument list, which any local user can read.
set -euo pipefail
: "${E2E_STATE:?}"
AZ=${AZ:-az}
G=https://graph.microsoft.com/v1.0
TENANT_JSON="$E2E_STATE/tenant.json"
MAIL_AGENT=${E2E_MAIL_AGENT:-fugue-e2e-agent-mail}
SITES_AGENT=${E2E_SITES_AGENT:-fugue-e2e-agent-sites}
TID=$(jq -r .tenantId "$TENANT_JSON")
TAG=fugue-e2e-mail

# shellcheck source=admin-client.sh
. "$(dirname "${BASH_SOURCE[0]}")/admin-client.sh"

# An agent's Entra identities as "<appId> <spObjectId> <label>" lines: the app
# registration's, then the agent identity's (whose app id is its object id).
identities_of() {
  jq -r --arg a "$1" '
    (.agents[$a] | select(. != null) | "\(.appId) \(.spObjectId) \($a)"),
    (.agentId.agents[$a] // empty | select(.appId != null) | "\(.appId) \(.spObjectId) \($a)-agent-identity")' "$TENANT_JSON"
}

# ── SharePoint ──────────────────────────────────────────────────────────────
admin_token Sites.FullControl.All
IN_SITE=$(graph GET "$G/sites/root" | jq -r .id)
if [ -n "${E2E_OUT_OF_SCOPE_SITE:-}" ]; then
  OUT_SITE=$E2E_OUT_OF_SCOPE_SITE
else
  TEAM=$(jq -r '.teamId // empty' "$E2E_STATE/teams.json" 2>/dev/null || true)
  [ -n "$TEAM" ] || { echo "no control site: set E2E_OUT_OF_SCOPE_SITE or run provision-teams-bot.sh" >&2; exit 1; }
  OUT_SITE=$(graph GET "$G/groups/$TEAM/sites/root" | jq -r .id)
fi
# A site the test user cannot read, for delegated mode: a private group with the admin alone.
ME=$("$AZ" ad signed-in-user show --query id -o tsv)
PRIVATE=$("$AZ" rest --url "$G/groups?\$filter=displayName eq 'fugue-e2e-private'" --query "value[0].id" -o tsv)
[ -n "$PRIVATE" ] || PRIVATE=$("$AZ" rest --method post --url "$G/groups" --headers Content-Type=application/json --query id -o tsv --body "$(jq -nc --arg me "$G/users/$ME" \
  '{displayName:"fugue-e2e-private", mailNickname:"fugue-e2e-private", mailEnabled:true, securityEnabled:false, groupTypes:["Unified"], visibility:"Private", "owners@odata.bind":[$me], "members@odata.bind":[$me]}')")
NO_ACCESS_SITE=""
for _ in $(seq 1 30); do # a new group's site takes a minute or two to appear
  NO_ACCESS_SITE=$(curl -s -H @<(printf 'Authorization: Bearer %s\n' "$ADMIN_TOKEN") "$G/groups/$PRIVATE/sites/root" | jq -r '.id // empty')
  [ -n "$NO_ACCESS_SITE" ] && break; sleep 20
done
[ -n "$NO_ACCESS_SITE" ] || { echo "the private group's site did not appear; re-run later" >&2; exit 1; }
echo "private site fugue-e2e-private (the test user is not a member)"
GRANTS=$(graph GET "$G/sites/$IN_SITE/permissions")
while read -r app _ label; do
  if jq -e --arg a "$app" '.value[] | select(.grantedToIdentitiesV2[]?.application.id == $a or .grantedToIdentities[]?.application.id == $a)' <<<"$GRANTS" >/dev/null; then
    echo "site read already granted to $label"
  else
    graph POST "$G/sites/$IN_SITE/permissions" -H "Content-Type: application/json" \
      -d "$(jq -nc --arg a "$app" --arg n "$label" '{roles:["read"], grantedToIdentities:[{application:{id:$a, displayName:$n}}]}')" >/dev/null
    echo "site read granted to $label on the root site"
  fi
  if graph GET "$G/sites/$OUT_SITE/permissions" | jq -e --arg a "$app" '.value[] | select(.grantedToIdentitiesV2[]?.application.id == $a or .grantedToIdentities[]?.application.id == $a)' >/dev/null; then
    echo "$label holds a grant on the control site; remove it" >&2; exit 1
  fi
done < <(identities_of "$SITES_AGENT")

# ── Exchange ────────────────────────────────────────────────────────────────
EXO_TOKEN=$("$AZ" account get-access-token --resource https://outlook.office365.com --query accessToken -o tsv)
# One Exchange cmdlet; prints its value array, or names the cmdlet and Exchange's error and exits.
exo() {
  local cmdlet=$1 params=$2 out
  out=$(curl -s -X POST "https://outlook.office365.com/adminapi/beta/$TID/InvokeCommand" -H @<(printf 'Authorization: Bearer %s\n' "$EXO_TOKEN") \
    -H 'Content-Type: application/json' -d "$(jq -nc --arg c "$cmdlet" --argjson p "$params" '{CmdletInput:{CmdletName:$c, Parameters:$p}}')")
  if jq -e '.error' <<<"$out" >/dev/null 2>&1; then echo "Exchange $cmdlet: $(jq -r '[.error.message] + [.error.details[]?.message] | join(": ")' <<<"$out" | head -c 600)" >&2; exit 1; fi
  jq -c '.value // []' <<<"$out"
}
# A new tenant's Exchange organization is "dehydrated" and refuses custom
# management scopes until it is customized, once per tenant.
if [ "$(exo Get-OrganizationConfig '{}' | jq -r '.[0].IsDehydrated')" = true ]; then
  exo Enable-OrganizationCustomization '{}' >/dev/null
  echo "Exchange organization customization enabled (once per tenant)"
fi
USER_UPN=$(jq -r .user.upn "$TENANT_JSON")
ADMIN_UPN=$("$AZ" ad signed-in-user show --query userPrincipalName -o tsv)
exo Set-Mailbox "$(jq -nc --arg u "$USER_UPN" --arg t "$TAG" '{Identity:$u, CustomAttribute10:$t}')" >/dev/null
SCOPE_NAME="$MAIL_AGENT-scope"
[ "$(exo Get-ManagementScope '{}' | jq --arg n "$SCOPE_NAME" '[.[] | select(.Name==$n)] | length')" = 1 ] ||
  exo New-ManagementScope "$(jq -nc --arg n "$SCOPE_NAME" --arg t "$TAG" '{Name:$n, RecipientRestrictionFilter:"CustomAttribute10 -eq '"'"'\($t)'"'"'"}')" >/dev/null
echo "mailbox $USER_UPN tagged $TAG; management scope $SCOPE_NAME"
while read -r app sp label; do
  [ "$(exo Get-ServicePrincipal '{}' | jq --arg a "$app" '[.[] | select(.AppId==$a)] | length')" = 1 ] ||
    exo New-ServicePrincipal "$(jq -nc --arg a "$app" --arg o "$sp" --arg n "$label" '{AppId:$a, ObjectId:$o, DisplayName:$n}')" >/dev/null
  ASSIGNMENT="$label-mail-send"
  [ "$(exo Get-ManagementRoleAssignment "$(jq -nc --arg o "$sp" '{RoleAssignee:$o}')" | jq --arg n "$ASSIGNMENT" '[.[] | select(.Name==$n)] | length')" = 1 ] ||
    exo New-ManagementRoleAssignment "$(jq -nc --arg n "$ASSIGNMENT" --arg o "$sp" --arg s "$SCOPE_NAME" '{Name:$n, App:$o, Role:"Application Mail.Send", CustomResourceScope:$s}')" >/dev/null
  IN=$(exo Test-ServicePrincipalAuthorization "$(jq -nc --arg o "$sp" --arg r "$USER_UPN" '{Identity:$o, Resource:$r}')" | jq -c '[.[] | select(.RoleName=="Application Mail.Send") | .InScope]')
  OUT=$(exo Test-ServicePrincipalAuthorization "$(jq -nc --arg o "$sp" --arg r "$ADMIN_UPN" '{Identity:$o, Resource:$r}')" | jq -c '[.[] | select(.RoleName=="Application Mail.Send") | .InScope]')
  echo "$label: Application Mail.Send InScope on the test user's mailbox $IN, on the admin's $OUT"
done < <(identities_of "$MAIL_AGENT")

umask 077
jq -n --arg in "$IN_SITE" --arg out "$OUT_SITE" --arg na "$NO_ACCESS_SITE" --arg mi "$USER_UPN" --arg mo "$ADMIN_UPN" \
  '{sites:{inScope:$in, outOfScope:$out, noUserAccess:$na}, mail:{inScope:$mi, outOfScope:$mo}}' > "$E2E_STATE/m365.json"
echo "recorded $E2E_STATE/m365.json"

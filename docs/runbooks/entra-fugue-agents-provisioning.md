# Runbook: per-agent Entra identity provisioning, realm deployment and live verification

**Spec:** `.claude/specs/2026-11-24-agent-identity-redesign/spec.md` (US3, US4, US6, US7; AS-014 to AS-019, AS-030; FR-030 to FR-035, FR-041). **Plan:** `.claude/plans/2026-11-24-agent-identity-redesign.md` (Phase 6, Cross-Repo Realm Work).
**Decisions:** ADR 0093 per-agent Entra identity (supersedes ADR 0055), ADR 0094 per-capability authority mode with no user exchange (partially supersedes ADR 0056 and ADR 0058), ADR 0095 delegated continuation through run-bound custody (docs/adr/0093-per-agent-entra-identity.md, docs/adr/0094-per-capability-authority-mode-no-user-exchange.md, docs/adr/0095-delegated-continuation-run-bound-custody.md).
**Owner of every live step:** the operator. Live-tenant provisioning and verification are out of the build's scope (OOS-001); this runbook is how the operator does them. [§1.1](#11-ownership-and-re-verification) names the owner of each part and when the live checks are re-run.
**Evidence:** every live result goes into the evidence template, [`identity-live-verification-evidence.md`](identity-live-verification-evidence.md). Nothing in this file is a record of a live result.

> **What this runbook is not.** It is not the Azure Bot and HITL Teams approval
> runbook. The bot has its own Entra app and certificate:
> [`azure-bot-hitl-provisioning.md`](azure-bot-hitl-provisioning.md). The bot
> approves gated steps and never starts runs (OOS-009). Do not confuse the bot's app
> with any agent identity below.

> **What this runbook replaces.** The previous version provisioned one shared
> `fugue-agents` app per host deployment (ADR 0055) and chained the user's realm
> token into a federated assertion (former spike #4). Both are gone. Only an agent's
> own identity federates into Entra, each agent client has its own Entra identity,
> and no user token is ever exchanged at the realm or presented as a federated
> assertion. The old single-app steps were never provisioned live (OOS-002), so there
> is no deployed state to migrate. The host refuses to boot with `ENTRA_CLIENT_ID`
> set and names the replacement keys.

---

## 1. Status

Status is split into four separate columns (FR-042): what the code does, what a deployment's configuration declares, what runs in an environment, and what an operator has observed live with recorded evidence. Update this table only from evidence.

| Item | Implemented | Configured | Deployed | Live-verified |
|---|---|---|---|---|
| Host: per-agent identity, Entra Agent ID model (`ENTRA_IDENTITY_MODEL=agent-id`) | Yes, with tests | No deployment declares it yet | No | No: PENDING-LIVE-VERIFICATION, see [evidence template §2 to §8](identity-live-verification-evidence.md) |
| Host: per-agent identity, fallback model (`ENTRA_IDENTITY_MODEL=app-registration`) | Yes, with tests | No deployment declares it yet | No | No: PENDING-LIVE-VERIFICATION, see [evidence template §2 to §8](identity-live-verification-evidence.md) |
| Host: `app` authority, agent-origin and user-origin runs | Yes, with tests | No | No | No: PENDING-LIVE-VERIFICATION, see [evidence template §9](identity-live-verification-evidence.md) |
| Host: `delegated` authority, custody, re-authorization | Yes, with tests. The code catalog declares every built-in capability `app`; a deployment marks one `delegated` with `CAPABILITY_AUTHORITY` (ADR-0108) | No | No | No: PENDING-LIVE-VERIFICATION, see [evidence template §4 and §10](identity-live-verification-evidence.md) |
| Realm: R1 to R6 (`entra_oid`/`entra_tid`, no token exchange on agents, exact scope checks, no stored broker tokens, idempotent re-apply, predictable subject) and the rest of the [§6.1](#61-interface-contract-with-the-host) contract, checked by R-1 to R-8 | Not in this repository: cross-repo work in the realm config-as-code package, outside this task graph. Update this column from the realm repo's acceptance results ([§6.2](#62-apply)), never from this repository | No | No | No: PENDING-LIVE-VERIFICATION, see [evidence template §5](identity-live-verification-evidence.md) |
| Entra: blueprint, agent identities or per-agent app registrations | Not code (this runbook) | n/a | Not provisioned | No: PENDING-LIVE-VERIFICATION, see [evidence template §6](identity-live-verification-evidence.md) |
| Exchange RBAC for Applications, `Sites.Selected` grants, Dataverse application users | Not code (this runbook) | n/a | Not provisioned | No: PENDING-LIVE-VERIFICATION, see [evidence template §8](identity-live-verification-evidence.md) |

The automated suite proves the host side with injected transports, including the host-added latency budgets (AS-035, AS-036). It proves nothing about a tenant. Federation matching, sign-in records, resource controls and live latency are observed only by the operator.

### 1.1 Ownership and re-verification

Fill in an owner for each part, by role, and keep the slots current. A part with an empty slot has nobody re-verifying it.

| Part | What it covers | Owner (role) | Contact or rota |
|---|---|---|---|
| Realm package | The `fugue-platform` realm's side of the [§6.1](#61-interface-contract-with-the-host) contract in the realm repository's config-as-code package (keycloakConfigAsCode), its apply ([§6.2](#62-apply)) and the checks R-1 to R-8 ([§6.3](#63-operator-checks)) | ________ | ________ |
| Entra provisioning | Blueprints, agent identities or per-agent apps, federated credentials, resource grants and delegated onboarding ([§8](#8-provision-under-the-entra-agent-id-model) to [§11](#11-delegated-mode-setup)) | ________ | ________ |
| Host identity configuration | The identity keys and secrets of [§12](#12-host-configuration-and-boot-checks), the custody keyring included, and their rotation ([§16](#16-rotation)) | ________ | ________ |
| Evidence | The filled evidence record, and this runbook's [§1](#1-status) and [§3](#3-identity-model-selection-record) | ________ | ________ |

Re-run the live verification ([§13](#13-live-verification)) into a new filled copy of the evidence template:

- after any change to the realm (a realm package apply, an agent or frontend client's scopes or mappers, a signing-key rotation), to Entra (a blueprint, agent identity or app, federated credential, resource grant or consent), or to the host's identity keys;
- and on a fixed cadence the operator records below, because Entra Agent ID is a Microsoft preview ([§7](#7-the-agent-id-tenant-spike)): its request shapes and what Exchange and SharePoint accept from an agent identity have already differed from what its documentation implies ([§7.2](#72-app-path-items-decide-the-model)).

```
Re-verification cadence:   every ________          recorded by (role): ________
Last full §13 run (UTC):   ________                evidence record: ________
Next due (UTC):            ________
```

---

## 2. Who acts at each hop

Each capability declares its authority mode in the host's capability catalog. The mode is required and has no default.

- **`app` path.** The downstream principal is the agent identity. On a user-origin run, the human is recorded for attribution only: the realm subject, the Entra object id (`oid`) and the tenant (`tid`) go into the run record and every mint audit record. The user's bearer token is never retained, exchanged or forwarded. Microsoft 365 authorizes and logs the call against the agent's own Entra identity.
- **`delegated` path.** Entra authorizes the user through the agent identity. The agent identity performs on-behalf-of with the user's Entra token, so the call is limited to that user's own Microsoft 365 permissions and Entra logs it against the user, acting through the agent identity. Agent-origin runs can never use it: a run without a human initiator that needs a `delegated` capability is refused at run start.
- **Federation, both paths.** The host mints the agent's realm assertion with client_credentials and `scope="entra-exchange <capability>"`. The `entra-exchange` scope gives the assertion `aud = api://AzureADTokenExchange`. The host checks that audience and both grants before any Entra egress, then presents the assertion to Entra as the client assertion of the agent's identity. A token whose subject is a human is never presented as a federated assertion.

| Identity model | Parent per agent client | Identity per agent client | Federated credential(s) | How the host acquires a resource credential |
|---|---|---|---|---|
| Entra Agent ID (`agent-id`) | its own agent identity blueprint, never shared | one agent identity under that blueprint | on each agent's blueprint: exactly one (subject = that client's service-account subject) | (1) client_credentials as the agent's own blueprint with the realm assertion, `scope=api://AzureADTokenExchange/.default` and `fmi_path=<agent identity>`, which yields T1; (2) client_credentials as the agent identity with T1 as client assertion, `scope=<resource>/.default`. On-behalf-of and refresh also run as the agent identity with T1. |
| Fallback (`app-registration`) | none | one ordinary app registration | on each agent's app: exactly one | client_credentials as the agent's app with the realm assertion as client assertion, `scope=<resource>/.default`. On-behalf-of and refresh also run as that app with the realm assertion. |

Under either model, no agent identity, blueprint or app holds a client secret or a certificate (FR-012). The only static secret in the chain is each agent's **Keycloak** client secret (`KEYCLOAK_AGENT_CLIENT_CREDENTIALS`). It is a realm credential that authenticates the agent to the realm's token endpoint and is never sent to Entra.

Blast radius (NFR-011): one agent client, under either model. A compromised host deployment exposes the identities it holds and no others; a leaked realm secret of one agent client reaches only that agent's own Entra identity.

**Why one blueprint per agent client.** Under Agent ID, Entra binds a T1 to the `fmi_path` it was issued for (a T1 for one agent identity is refused as a sibling, `AADSTS7002142`), but step 1 issues a T1 for **any** `fmi_path` under the blueprint to any assertion that matches **any** of its federated credentials. A federated credential authenticates the blueprint, and Microsoft documents no way to tie one to a single agent identity. A blueprint shared by several agent clients would therefore let one agent's realm credential (its Keycloak secret) reach every agent identity under it, and a delegated user token audienced to it would be usable by every one of them. The 2026-12-04 rehearsal showed this with a shared blueprint: with two agents' identities swapped in the host's map, Entra minted a resource credential for the other agent's identity, and only that identity's resource grants stopped the call. With one blueprint per agent client, agent A's assertion authenticates only blueprint A (at blueprint B it is `AADSTS700213`); blueprint A asking T1 for agent B's identity is refused at step 1 (`AADSTS7002134`); and a user token for blueprint B is refused to agent A's identity on-behalf-of (`AADSTS82010`, the assertion audience is not the identity's parent). All three were observed in the 2026-12-04 rerun. The host refuses a shared blueprint at boot (`blueprint-shared`). Under the fallback model each agent's app trusts only its own subject, so Entra refuses a swapped assertion (`AADSTS700213`).

Capability and DAG definitions are identical under both models. Switching models is a configuration change only (SC-008, [§18](#18-switching-identity-models)).

---

## 3. Identity model selection record

AS-014 requires this runbook to record which identity model the tenant spike selected. Fill this in after [§7](#7-the-agent-id-tenant-spike), from the evidence template's §2. Never fill it from an unobserved result.

```
Tenant (id / primary domain):     __________
Host deployment:                  __________
Spike run (UTC date):             __________   evidence: identity-live-verification-evidence.md §2
Spike outcome S1 to S7:           PASS / FAIL (first failing item: ____)
Selected identity model:          agent-id / app-registration          (ENTRA_IDENTITY_MODEL=________)
Delegation leg (D8 a to d):       configured / dark                     (reason: ________)
Recorded by / date:               __________
```

**Current record: no model selected.** The spike has not been run against the target tenant, so no deployment may set `ENTRA_IDENTITY_MODEL` from this runbook until the record above is filled in.

A rehearsal ran on 2026-12-04 in a throwaway developer tenant with a throwaway Keycloak realm (the live e2e kit, [`examples/live-e2e`](../../examples/live-e2e/README.md)). S1, S2, S3, S5 (Dataverse half), S6 and S7 passed, and D8 (a) to (c) passed under Agent ID. S4 and the SharePoint half of S5 were not run that day (no Exchange or SharePoint licence); they ran on 2026-12-06 on a Microsoft 365 trial ([§7.2](#72-app-path-items-decide-the-model)): under Agent ID, Exchange and SharePoint refused the agent identity's app-only token (401), so both failed; under the fallback both passed; and the delegated reads and sends passed under both models. D8 (d) was not measured. It proves the request shapes and the host's Agent ID path, not the target tenant: record nothing from it in the evidence template.

---

## 4. Prerequisites

### Roles

- **Entra:** Application Administrator (app registrations, federated credentials, app role assignments, admin consent). Under Agent ID, also the Agent ID role Microsoft documents for creating blueprints and agent identities at spike time (Agent ID Administrator or Agent ID Developer). Privileged Role Administrator or Global Administrator only where admin consent needs it.
- **Graph admin token** (`${GRAPH_ADMIN_TOKEN}`): Application.ReadWrite.All, AppRoleAssignment.ReadWrite.All, `Sites.FullControl.All` (to write `Sites.Selected` grants), `AuditLog.Read.All` (sign-in logs), User.ReadWrite.All (delegated cut-offs). Under Agent ID, add the Agent ID Graph permissions Microsoft documents at spike time.
- **Exchange Online PowerShell** (`ExchangeOnlineManagement` module): Organization Management, or a role group that can run New-ServicePrincipal, New-ManagementScope, New-ManagementRoleAssignment and Test-ServicePrincipalAuthorization.
- **Dataverse:** System Administrator in the target environment, only if `dynamics:read` is provisioned.
- **Keycloak:** an admin of the `fugue-platform` realm (`${KC_ADMIN_TOKEN}`), plus write access to the realm config-as-code worktree.
- **Host:** the deployment's config and secrets source. In multi-tenant mode, secrets go to the tenant worker's secrets source and are never handled by the supervisor (ADR 0069).

### Reachability

The realm issuer `https://<kc-host>/realms/fugue-platform` must be resolvable and reachable from the public internet. Entra fetches the issuer's OpenID metadata and JWKS to verify every federated assertion.

### Tooling and helpers

`az`, `curl`, `jq`, `openssl`, PowerShell 7 with `ExchangeOnlineManagement`.

```sh
# Decode a JWT payload (never paste a real token into a ticket or chat).
jwtpay() { cut -d. -f2 <<<"$1" | tr '_-' '/+' | awk '{l=length%4; if(l)$0=$0 substr("===",1,4-l)}1' | base64 -d 2>/dev/null | jq .; }

KC_TOKEN_URL="https://<kc-host>/realms/fugue-platform/protocol/openid-connect/token"
ENTRA_TOKEN_URL="https://login.microsoftonline.com/<tenant-id>/oauth2/v2.0/token"
JWT_BEARER_ASSERTION="urn:ietf:params:oauth:client-assertion-type:jwt-bearer"

# The host's realm mint, reproduced: client_credentials with BOTH grants.
# $1 = realm client id, $2 = its Keycloak client secret, $3 = capability scope (e.g. msgraph:mail.send)
mint() {
  curl -s -X POST "$KC_TOKEN_URL" -d grant_type=client_credentials -d client_id="$1" \
    --data-urlencode client_secret="$2" --data-urlencode "scope=entra-exchange $3" | jq -r .access_token
}

# Agent ID step 1: the blueprint exchanges the realm assertion for the agent identity's T1.
# $1 = blueprint client id, $2 = agent identity id, $3 = realm assertion
t1() {
  curl -s -X POST "$ENTRA_TOKEN_URL" -d grant_type=client_credentials -d client_id="$1" \
    -d scope=api://AzureADTokenExchange/.default -d fmi_path="$2" \
    -d client_assertion_type="$JWT_BEARER_ASSERTION" --data-urlencode client_assertion="$3"
}

# A resource credential as an Entra client authenticating with a jwt-bearer assertion.
# $1 = client id (agent identity or agent app), $2 = client assertion (T1 or realm assertion), $3 = resource
app_token() {
  curl -s -X POST "$ENTRA_TOKEN_URL" -d grant_type=client_credentials -d client_id="$1" \
    -d client_assertion_type="$JWT_BEARER_ASSERTION" --data-urlencode client_assertion="$2" \
    -d scope="$3/.default"
}

# Delegated grants ask for exactly the capability's catalog permissions, as the host does (ADR 0106):
# $4 = the space-separated scope, <resource>/<permission> each, e.g. "https://graph.microsoft.com/Sites.Read.All".
# Never <resource>/.default, which would carry every delegated permission the client is consented for.

# Delegated: on-behalf-of with offline_access, as the agent identity (T1) or the agent's app (realm assertion).
# $1 = client id, $2 = client assertion, $3 = the user's Entra token, $4 = the scope
obo() {
  curl -s -X POST "$ENTRA_TOKEN_URL" -d grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer -d client_id="$1" \
    -d client_assertion_type="$JWT_BEARER_ASSERTION" --data-urlencode client_assertion="$2" \
    --data-urlencode assertion="$3" -d requested_token_use=on_behalf_of \
    --data-urlencode "scope=$4 offline_access"
}

# Delegated: redeem a refresh credential through the same client.
# $1 = client id, $2 = client assertion, $3 = refresh credential, $4 = the scope
refresh() {
  curl -s -X POST "$ENTRA_TOKEN_URL" -d grant_type=refresh_token -d client_id="$1" \
    -d client_assertion_type="$JWT_BEARER_ASSERTION" --data-urlencode client_assertion="$2" \
    --data-urlencode refresh_token="$3" --data-urlencode "scope=$4"
}
```

Reference secrets and tokens through variables only (`${GRAPH_ADMIN_TOKEN}`, `${KC_ADMIN_TOKEN}`, `${AGENT_MAIL_SECRET}`). Never paste a token or secret into the evidence template. Record decoded claims and response codes instead.

### Placeholders

| Placeholder | Meaning |
|---|---|
| `<kc-host>` | host name of the live Keycloak |
| `<tenant-id>` / `<tenant-domain>` | the Entra tenant GUID and its primary domain |
| `<deployment>` | the host deployment's short name, used in every Entra display name |
| `<blueprint-id>` | Agent ID: an agent client's own blueprint client (application) id, which becomes its value in `ENTRA_AGENT_BLUEPRINTS` |
| `<agent-entra-id>` | an agent's Entra identity id used as `client_id` (agent identity or agent app), which becomes its value in `ENTRA_AGENT_IDENTITIES` |
| `<agent-sp-object-id>` | the object id of that identity's service principal |
| `<agent-sub>` | the agent client's service-account `sub` in its realm assertion |
| `<IN_SCOPE_SITE_ID>` / `<OUT_OF_SCOPE_SITE_ID>` | a SharePoint site the agent may use, and a control site it must not reach |
| `leaddesk@<tenant-domain>` / `control-mbx@<tenant-domain>` | an in-scope mailbox, and a control mailbox outside the agent's scope |

### Constants that must agree byte for byte

Entra matches a federated credential's `issuer`, `subject` and `audience` exactly and case-sensitively. A mismatch is a silent `AADSTS70021`, or `700211` (issuer), `700212` (audience) or `700213` (subject), which the host reports as `authority-unavailable{federation-rejected}`. The capability broker's refusal audit record (`reason: "mint-failed:federation-rejected"`) carries the AADSTS code behind the rejection as `aadsts`, so an invalid client secret (`7000215`) is told apart from a federation mismatch. Copy and paste these values. Never retype them.

| Constant | Value |
|---|---|
| Issuer | `https://<kc-host>/realms/fugue-platform`, with no trailing slash |
| Audience | `api://AzureADTokenExchange`, the only audience on an agent assertion, added by the `entra-exchange` client scope |
| Subject | `<agent-sub>`: `service-account-<clientId>` when the realm's predictable subject is on (R6, AS-019), otherwise the service account's UUID, read after the client exists |
| Agent mint | client_credentials, `scope="entra-exchange <capability>"`, with no `audience` parameter |

---

## 5. Deploy order

The order is fixed. The host rejects realm user JWTs without the `entra_oid` and `entra_tid` claims with 401 `unauthorized`, naming the missing claims, so the realm must emit them before the redesigned host serves users.

1. **Realm first** ([§6](#6-realm-fugue-platform-interface-contract-and-operator-checks)). Apply the realm's side of the [§6.1](#61-interface-contract-with-the-host) contract to `fugue-platform`, and run checks R-1 to R-8 ([§6.3](#63-operator-checks)). Purge stored broker tokens, and sign every user out so the next login imports `entra_oid` and `entra_tid`.
2. **Agent ID tenant spike** ([§7](#7-the-agent-id-tenant-spike)). Fill in the selection record in [§3](#3-identity-model-selection-record).
3. **Entra provisioning** under the selected model ([§8](#8-provision-under-the-entra-agent-id-model) or [§9](#9-provision-under-the-fallback-model)), then resource authorization ([§10](#10-resource-authorization-both-models)). If any capability is delegated, also do delegated setup ([§11](#11-delegated-mode-setup)).
4. **Host** with the new configuration ([§12](#12-host-configuration-and-boot-checks)). Remove `ENTRA_CLIENT_ID` in the same change.
5. **Live verification** ([§13](#13-live-verification)), recorded in the evidence template.

Rolling back reverses this order ([§17](#17-rollback)): the host goes back before the realm does.

---

## 6. Realm (`fugue-platform`): interface contract and operator checks

The realm changes (R1 to R6, and alongside them the full-scope pin and the `teams` mapper of ADR 0062) are delivered by the Keycloak config-as-code package in the realm repository (keycloakConfigAsCode). They are specified in `.claude/specs/2026-11-24-agent-identity-redesign/cross-repo-realm.md` and are outside the Fugue task graph. Fugue codes against the contract below and tests it with fakes. This section records the contract, how to apply it, and the operator checks that prove each realm requirement.

### 6.1 Interface contract with the host

| Item | Value | Requirement |
|---|---|---|
| User access token claims, frontend clients | `entra_oid` (the user's Entra object id) and `entra_tid` (the Entra tenant id), always present for users brokered through the `azuread` IdP; issued by the fugue-entra-identity client scope, a default scope on every frontend client and never on an agent client or realm-wide | FR-030, AS-015 |
| Agent mint | client_credentials with `scope="entra-exchange <capability>"`; `entra-exchange` adds `aud=api://AzureADTokenExchange`, the only audience on an agent assertion | AD-4 |
| Unassigned optional scope | `invalid_scope` (or an omitted scope), which the host treats as a missing grant: `authority-unavailable{federation-grant-missing}` with zero Entra egress | AS-003 |
| Agent clients | `standard.token.exchange.enabled=false`, client_credentials only | FR-031, AS-016 |
| `entra-exchange` placement | assigned only to agent clients; never a realm default or default-optional scope, never on a frontend client | FR-032, AS-017 |
| Broker tokens | `azuread` IdP `storeToken=false`, read-token role disabled; other realms untouched | FR-035 |
| Full scope | `fullScopeAllowed=false` on every agent and frontend client, so a token carries only the roles its client's scopes map | the realm package's full-scope pin, applied alongside R1 to R6; check R-7 |
| `teams` claim, frontend clients | one multivalued realm-role mapper, claim `teams`, access token only (`id.token.claim=false`), on the frontend clients' client scope; the realm-role namespace holds team roles only | the realm package's `teams` mapper (ADR 0062), applied alongside R1 to R6; check R-8 |
| Re-apply | idempotent; a malformed pre-existing client, scope or mapper is reconciled or rejected by name, never skipped | FR-034, AS-018 |
| Predictable subject (opt-in, P3) | `predictableServiceAccountSubject=true` makes each agent's `sub` equal `service-account-<clientId>` | FR-033, AS-019 |

**The user path needs the inbound Entra broker.** A realm applied without the `azuread` IdP (`FUGUE_AZURE_BUSINESS_SALES_GROUP_ID` unset in the realm repo's runner) has no Entra-sourced users, so its user tokens never carry `entra_oid`, and the host rejects every user-origin request. Agent-only deployments may run without the broker. The broker reuses the shared `AZURE_*` app, whose redirect URIs must include `https://<kc-host>/realms/fugue-platform/broker/azuread/endpoint` (see scripts/README.md in the realm repo).

### 6.2 Apply

```sh
cd <keycloakConfigAsCode checkout>                          # the realm repo, at the commit carrying the §6.1 contract
mvn -pl java-configuration test                              # jqwik checks + golden export (realm repo acceptance)
./scripts/run-configuration.sh <onr|opr> fugue-platform      # applies ONLY fugue-platform; toolbox and 2ndbrands untouched
```

Turn on the predictable service-account subject (R6) only after the realm repo's external integration test (FuguePlatformRealmExternalIntegrationTest, `-DEXTERNAL_INTEGRATION_TESTS=true`, against Keycloak 26.8.2) has shown that Keycloak emits the overridden `sub` on client_credentials. If it does not, leave the feature off and create each federated credential after its agent client exists (read-then-pin, [§8.3](#83-federated-credentials-on-the-blueprint)).

### 6.3 Operator checks

Run each check against the applied realm and record it in the evidence template's §5. A check that only shows the positive path is not a pass where a negative control is listed.

**R-1, Entra object id in user tokens (AS-015, FR-030).** Sign a test user in through the `azuread` IdP to a Fugue frontend client and decode the access token.

```sh
jwtpay "$USER_ACCESS_TOKEN" | jq '{sub, azp, entra_oid, entra_tid}'
az ad user show --id <user-upn> --query id -o tsv     # must equal entra_oid
```

Pass: `entra_oid` equals the user's Entra object id and `entra_tid` equals `<tenant-id>`. In the realm admin API, the user profile declares both attributes editable by admins only (`edit: [admin]`), so a user cannot set them through the account console. Negative control: an agent client's client_credentials token carries neither claim.

**R-2, no token exchange on agent clients (AS-016, FR-031).**

```sh
curl -s -H "Authorization: Bearer ${KC_ADMIN_TOKEN}" \
  "https://<kc-host>/admin/realms/fugue-platform/clients?first=0&max=500" \
  | jq '.[] | select(.clientId | startswith("fugue-agent-")) | {clientId, exchange: .attributes["standard.token.exchange.enabled"], serviceAccountsEnabled, standardFlowEnabled, directAccessGrantsEnabled}'
```

Pass: every agent client shows `exchange: "false"`, `serviceAccountsEnabled: true`, `standardFlowEnabled: false` and `directAccessGrantsEnabled: false`. Negative control: the realm repo's seeded test (FuguePlatformClientChecksTest, tokenExchangeEnabledViolation) fails validation and names the client. Record the test name and result.

**R-3, exact scope assignment and `entra-exchange` placement (AS-017, FR-032).**

```sh
R="https://<kc-host>/admin/realms/fugue-platform"; H="Authorization: Bearer ${KC_ADMIN_TOKEN}"
curl -s -H "$H" "$R/default-default-client-scopes"  | jq -r '.[].name'    # must NOT list entra-exchange or fugue-entra-identity
curl -s -H "$H" "$R/default-optional-client-scopes" | jq -r '.[].name'    # must NOT list entra-exchange or fugue-entra-identity
# For each client (<id> = its internal id):
curl -s -H "$H" "$R/clients/<id>/default-client-scopes"  | jq -r '.[].name'
curl -s -H "$H" "$R/clients/<id>/optional-client-scopes" | jq -r '.[].name'
```

Pass: no frontend client has `entra-exchange` as a default or optional scope, and every frontend client has fugue-entra-identity as a default scope. Each agent client's optional scopes are exactly `entra-exchange` plus its capability scopes, and those capability scopes equal the agent's entry in the host's `AGENT_CLIENT_SCOPES`: the realm is the policy decision point and the host gate must agree with it. Negative control: the seeded realm-default, frontend-assignment, missing-grant and unexpected-grant tests in the realm repo fail and report both lists (missing and unexpected).

**R-4, idempotent re-apply (AS-018, FR-034).** Re-run `./scripts/run-configuration.sh <env> fugue-platform` against the realm you just applied, then compare the export with the golden baseline.

```sh
REALM_NAME=fugue-platform KEYCLOAK_URL=https://<kc-host> ./scripts/realm-diff.sh compare
```

Pass: the second apply reports zero admin writes, and the export is byte-identical to golden-realm-export-fugue-platform.json (the `FuguePlatformRealmGoldenTest` baseline). Negative control: a pre-existing malformed object (for example a mapper of the wrong type under an expected name) makes the apply fail with a violation naming the object, rather than skipping it.

**R-5, predictable service-account subject (AS-019, FR-033, P3, opt-in).** Only when R6 is turned on:

```sh
jwtpay "$(mint fugue-agent-mail "${AGENT_MAIL_SECRET}" msgraph:mail.send)" | jq -r .sub   # expect service-account-fugue-agent-mail
```

Pass: `sub` equals `service-account-<clientId>`. Then delete the agent client, re-create it through the config-as-code run, and mint again. `sub` must be unchanged and the **unchanged** federated credential must still match (§7 S3). If R6 stays off, record "off (read-then-pin)".

**R-6, no stored broker tokens (FR-035).**

```sh
curl -s -H "Authorization: Bearer ${KC_ADMIN_TOKEN}" \
  "https://<kc-host>/admin/realms/fugue-platform/identity-provider/instances/azuread" | jq '{alias, storeToken, addReadTokenRoleOnCreate}'
```

Pass: `storeToken: false` and `addReadTokenRoleOnCreate: false`, and the purge below leaves zero stored tokens.

**R-7, no full scope on agent and frontend clients (the realm package's full-scope pin).** A client with full scope allowed puts every realm role of its user or service account into its tokens, whatever its client scopes grant.

```sh
curl -s -H "Authorization: Bearer ${KC_ADMIN_TOKEN}" \
  "https://<kc-host>/admin/realms/fugue-platform/clients?first=0&max=500" \
  | jq '.[] | {clientId, fullScopeAllowed}'    # read every agent client (fugue-agent-*) and every Fugue frontend client
jwtpay "$(mint fugue-agent-mail "${AGENT_MAIL_SECRET}" msgraph:mail.send)" | jq '{realm_access, resource_access}'
```

Pass: every agent client and every Fugue frontend client shows `fullScopeAllowed: false`. Negative control: the agent assertion carries no realm or client role claim (realm_access and resource_access both `null`), and a team member's frontend token still carries their team (R-8): with full scope off, the realm-role mapper emits only the roles mapped into the frontend client's scope, so the team roles must be mapped there.

**R-8, `teams` claim shape (the realm package's `teams` mapper; ADR 0062, ADR 0063).** The host reads `teams` from the realm user access token as a JSON array of team names. It refuses a token whose `teams` is not an array of strings (401), and reads an absent claim as no team at all.

```sh
R="https://<kc-host>/admin/realms/fugue-platform"; H="Authorization: Bearer ${KC_ADMIN_TOKEN}"
curl -s -H "$H" "$R/client-scopes" \
  | jq '.[] | {scope: .name, mapper: (.protocolMappers // [])[] | select(.config["claim.name"] == "teams")} | {scope, type: .mapper.protocolMapper, config: (.mapper.config | {multivalued, "access.token.claim", "id.token.claim", "jsonType.label"})}'
jwtpay "$USER_ACCESS_TOKEN" | jq '.teams'    # a team member, signed in as in R-1
jwtpay "$USER_ID_TOKEN" | jq '.teams'        # the same sign-in's ID token
```

Pass: exactly one `teams` mapper, on the frontend clients' client scope (ADR 0062: an `oidc-usermodel-realm-role-mapper`), with `multivalued: "true"`, `access.token.claim: "true"`, `id.token.claim: "false"` and `jsonType.label: "String"`; the team member's access token carries `teams` as an array naming their team, even when they are in one team only. Negative control: the ID token carries no `teams` (`null`), and an agent client's client_credentials token carries no `teams`.

### 6.4 Broker-token purge (FR-035)

Turning storeToken off stops new writes. It does not delete tokens stored before the change, and nothing in Fugue reads them: their Graph audience makes them unusable for on-behalf-of. Delete them for the `fugue-platform` realm only. The `toolbox` realm brokers the same Entra app and is not touched.

1. Back up the Keycloak database.
2. Count, then clear, the stored tokens. The FEDERATED_IDENTITY table and its `TOKEN` column are Keycloak 26's schema; confirm both against the deployed version before writing.

   ```sql
   SELECT COUNT(*) FROM FEDERATED_IDENTITY
    WHERE IDENTITY_PROVIDER = 'azuread' AND TOKEN IS NOT NULL
      AND REALM_ID = (SELECT ID FROM REALM WHERE NAME = 'fugue-platform');
   UPDATE FEDERATED_IDENTITY SET TOKEN = NULL
    WHERE IDENTITY_PROVIDER = 'azuread'
      AND REALM_ID = (SELECT ID FROM REALM WHERE NAME = 'fugue-platform');
   ```

   Without database access, delete each user's `azuread` link through the admin API (`DELETE /admin/realms/fugue-platform/users/{id}/federated-identity/azuread`) and let the next login re-link it. This depends on the realm's first-broker-login flow linking back to the existing user. Rehearse it on one test user first.
3. Sign every user out so the next login runs the IdP importers, which populate `entra_oid` and `entra_tid` (R1 mappers use force-sync on login):

   ```sh
   curl -s -X POST -H "Authorization: Bearer ${KC_ADMIN_TOKEN}" "https://<kc-host>/admin/realms/fugue-platform/logout-all"
   ```

4. Re-run the count. Pass: `0`. Record the before and after counts.

---

## 7. The Agent ID tenant spike

Entra Agent ID is Microsoft's preview product, and its public documentation only shows a managed identity as the blueprint's federated credential. The spike decides whether a blueprint in *this* tenant federates from the external Keycloak issuer and supports everything Fugue needs (spec Open Questions 2 and 5). Run it in the target tenant with throwaway names (`fugue-spike-<date>-*`), record every item in the evidence template's §3 and §4, then delete the spike objects. Record the Microsoft Agent ID documentation revision you followed, because preview request shapes change.

Every item has a positive and a negative control. A green positive path alone is not a pass.

### 7.1 Setup

Create, under Agent ID ([§8.1](#81-the-blueprint) to [§8.4](#84-agent-identities)): one blueprint, one federated credential on it for one spike agent client (for example a dedicated realm client fugue-agent-spike holding `entra-exchange` and `msgraph:mail.send`), and one agent identity under it.

### 7.2 App-path items (decide the model)

| Item | Procedure | Pass | Fail |
|---|---|---|---|
| **S1** The blueprint accepts the Keycloak issuer | Add the federated credential ([§8.3](#83-federated-credentials-on-the-blueprint)), then `t1 <blueprint-id> <agent-entra-id> "$(mint fugue-agent-spike "$SECRET" msgraph:mail.send)"` | Entra accepts the credential and step 1 returns 200 with an `access_token` (T1). Record T1's decoded `aud`, `sub` and appid/`azp`, never the token. | The portal or Graph refuses a non-managed-identity issuer on a blueprint, or step 1 returns `AADSTS70021`/`700211`/`700212`/`700213` with byte-identical constants |
| **S2** T1 yields a resource credential issued to the agent identity | `app_token <agent-entra-id> "$T1" https://graph.microsoft.com` | 200. The decoded token's `oid` is the agent identity's service principal, its `azp`/appid is `<agent-entra-id>`, its `roles` lists exactly the roles granted to that agent identity, and it has no `scp` | Any non-2xx with T1 issued, or the credential is issued to the blueprint rather than the agent identity |
| **S3** Federation matching is exact, and identities are confined | (a) Flip the case of one character of the credential's subject, mint, run `t1`, then revert. A GUID subject (R6 off, read-then-pin) cannot be case-flipped: Graph stores it lower-cased, so read the stored subject back and, if it is unchanged, change one hex digit instead. (b) Run `t1` with an `fmi_path` naming an identity **not** under this blueprint (for example another app's id), then `app_token <that id> "$T1" https://graph.microsoft.com`. (c) Create a second agent identity B under the blueprint, run `t1` for agent identity A, then `app_token <B> "$T1_A" https://graph.microsoft.com`. | (a) `AADSTS70021` (or `700213`), then 200 again after reverting. (b) step 1 returns a T1 (it issues one for any `fmi_path`; confinement is at step 2), and step 2 is refused, `AADSTS700211`. (c) refused, `AADSTS7002142`. Record every code. | (a) succeeds with a changed subject, (b) step 2 yields a resource credential, or (c) a T1 for A yields B's credential |
| **S4** Exchange RBAC for Applications accepts the agent identity | [§10.1](#101-exchange-mailbox-scoping-with-rbac-for-applications) for the agent identity's service principal | Test-ServicePrincipalAuthorization shows `InScope: True` for `leaddesk@` and False for `control-mbx@`; Graph `sendMail` as the agent returns 202 for `leaddesk@` and 403 for `control-mbx@` | Exchange refuses to register or assign the agent identity's service principal, the control mailbox is not denied, or `sendMail` returns 401 for every mailbox (the data plane refuses the agent identity's app-only token at authentication, whatever its scope) |
| **S5** Per-site SharePoint and (if used) Dataverse grants to the agent identity | [§10.2](#102-sharepoint-sitesselected), and [§10.3](#103-dataverse-dynamicsread) if `dynamics:read` is provisioned | in-scope site 200, out-of-scope site 403 `accessDenied`; Dataverse application user creatable for the agent identity, scoped read allowed, out-of-scope read denied | a `Sites.Selected` grant or Dataverse application user cannot name the agent identity, the out-of-scope control is not denied, or the in-scope site returns 401 `unauthenticated` (the data plane refuses the agent identity's app-only token) |
| **S6** Sign-in records attribute to the agent identity | [§10.5](#105-sign-in-attribution) after S1 and S2 | entries name the blueprint for step 1 and the agent identity for step 2, distinguishable per agent. Record the exact field names, including any federated-credential id | step 2 cannot be told apart per agent identity |
| **S7** Zero secrets and zero certificates | [§10.4](#104-zero-secrets-zero-certificates) on the blueprint, its principal and the agent identity | every passwordCredentials and keyCredentials array is `[]`, and S1 and S2 succeeded without any | any secret or certificate is required or present |

**Model decision rule.** Select `agent-id` only if S1 to S7 all pass. Any failure selects the fallback, `app-registration`; record the first failing item. After selecting the fallback, run [§9](#9-provision-under-the-fallback-model) and repeat S3 to S7 there: the same controls apply to each agent's app, and they are the fallback's acceptance. Observed on a test tenant on 2026-12-06 ([live e2e kit](../../examples/live-e2e/README.md#microsoft-365-mail-and-sharepoint)): S4 and S5's SharePoint half failed that way. Exchange registered the agent identity and `Test-ServicePrincipalAuthorization` showed it in scope, and the site grant named it, yet `sendMail` and the site read returned 401 to its app-only token; the same identity's on-behalf-of token was accepted (delegated mode passed), and each agent's app passed S4 and S5. Re-run S4 and S5 on the target tenant: Agent ID is in preview and this may change. Under Agent ID, one blueprint holds at most 20 federated credentials, one per agent client, so a deployment with more than 20 agent clients needs the fallback model or a second deployment.

### 7.3 Delegated items D8 (decide the delegation leg)

Run these only if the deployment will serve a `delegated` capability. Run them under the selected model: at the agent's blueprint for Agent ID, at the agent's app for the fallback. Get the user token ([§11](#11-delegated-mode-setup)) through a dedicated spike client that is pre-authorized on the delegated scope, then remove that client after the spike. Each item states what the host does when it fails. The build fails closed on all of them, so a failure costs availability, never authority.

| Item | Procedure | Pass | Fail, and what the host does |
|---|---|---|---|
| **D8 (a)** On-behalf-of with `offline_access` returns a refresh credential | On-behalf-of as the agent identity (T1) or the agent's app (realm assertion): `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`, `assertion=<user token>`, `requested_token_use=on_behalf_of`, `scope=<resource>/<permission> offline_access` with the capability's catalog permissions, never `<resource>/.default` (ADR 0106; for example `scope=https://graph.microsoft.com/Sites.Read.All offline_access`) | 200 whose body has both `access_token` and `refresh_token` (record key presence only, never values) | no `refresh_token`. The host refuses establishment with `run-authority-refused{delegation-not-established{unconfigured}}`, naming `offline_access`, with zero custody writes. Keep the delegation leg dark. |
| **D8 (b)** Admin consent of inheritable delegated permissions lets the child identity do on-behalf-of | Under Agent ID, grant tenant-wide admin consent of the blueprint's inheritable delegated permissions, then run (a) as the agent identity. Under the fallback, grant admin consent of the delegated permissions on the agent's app. | the on-behalf-of in (a) returns 2xx | `AADSTS82014` (a child agent identity cannot take interactive consent) or `AADSTS65001`. The host classifies both as `unconfigured` (`delegated-permission-consent`) and establishment refuses with 503. Under Agent ID, re-run D8 under the fallback; if it passes there and delegation is required, select the fallback. |
| **D8 (c)** v2 user tokens | Set `api.requestedAccessTokenVersion = 2` on the blueprint (or the agent's app), obtain a user token for its scope, then decode it | `ver: "2.0"`, `iss: https://login.microsoftonline.com/<tenant-id>/v2.0`, `aud: <blueprint-id>` (or the agent's app id) | v1 tokens. The host refuses every presentation with `delegated-token-invalid{version}`. Under Agent ID, if the blueprint does not honour the setting, apply the same rule as (b). |
| **D8 (d)** Does Conditional Access sign-in frequency refuse refresh before the custody cap? | With the tenant's Conditional Access policies in force for the spike user, redeem the refresh credential from (a) (`grant_type=refresh_token`) at intervals (1 h, 4 h, 24 h, then daily) up to the effective custody cap: `DELEGATED_CUSTODY_MAX_SEC` if set, otherwise min(7 days, `HITL_RUN_TTL_SEC`) ([§12](#12-host-configuration-and-boot-checks)). Record the effective cap in seconds. | record the first refused interval, or "not refused within the cap" | this is a measurement, not a gate. A refusal (`invalid_grant`, `interaction_required`) parks a HITL run `awaiting-reauthorization{refused}`, so the observed interval tells the operator how often re-authorization ([§14](#14-re-authorization-procedure)) will happen in this tenant |

**Delegation leg decision.** Configure the delegation leg ([§11](#11-delegated-mode-setup), [§12](#12-host-configuration-and-boot-checks)) only if (a), (b) and (c) pass under the selected model. Otherwise leave every `DELEGATED_*` key unset. The leg stays dark, and delegated runs are refused `delegation-unconfigured`, which names the missing keys.

The former spike #4 (user-token chaining at the realm) is superseded: no user token is exchanged at the realm under any mode (ADR 0094).

---

## 8. Provision under the Entra Agent ID model

Follow Microsoft's Agent ID documentation current at the time, using the admin center or the Graph **beta** API. The shapes below are the preview's at authoring time; record in the evidence template the requests you actually sent.

### 8.1 The blueprint

One blueprint **per agent client**, named `fugue-<deployment>-<agent-client-id>-blueprint`, single tenant, with no redirect URI. Never let two agent clients share one: a blueprint issues T1 for any agent identity under it ([§2](#2-who-acts-at-each-hop)), and the host refuses a shared blueprint at boot (`blueprint-shared`). In Graph beta this is an application of type agentIdentityBlueprint (`POST /beta/applications` with `"@odata.type": "Microsoft.Graph.AgentIdentityBlueprint"`, `displayName`, and the sponsors and owners Microsoft requires). Record each client id as that agent's `<blueprint-id>`, which becomes its value in `ENTRA_AGENT_BLUEPRINTS`.

### 8.2 The blueprint principal

Create each blueprint's service principal in the tenant (Graph beta: `POST /beta/servicePrincipals/graph.agentIdentityBlueprintPrincipal` with `{"appId": "<blueprint-id>"}`, or the admin center equivalent).

### 8.3 Federated credentials on the blueprint

Add exactly one federated credential to each agent's blueprint, for that agent client alone (so Entra's limit of 20 federated credentials per application never binds):

```sh
curl -s -X POST -H "Authorization: Bearer ${GRAPH_ADMIN_TOKEN}" -H "Content-Type: application/json" \
  "https://graph.microsoft.com/beta/applications(appId='<blueprint-id>')/federatedIdentityCredentials" \
  -d '{"name":"fugue-<deployment>-<agent-client-id>","issuer":"https://<kc-host>/realms/fugue-platform","subject":"<agent-sub>","audiences":["api://AzureADTokenExchange"],"description":"realm assertion of <agent-client-id>"}'
```

- `<agent-sub>`: with R6 on, `service-account-<clientId>`, which can be written before the client exists. With R6 off, mint once as the agent (`mint …`), decode it, and copy the `sub` verbatim (read-then-pin). In that case, re-creating the realm client changes its `sub`, and the credential must be updated before that agent can federate again.
- Never add a client secret or certificate to a blueprint, and never a second agent's credential.

### 8.4 Agent identities

Create one agent identity per agent client under **that agent's own** blueprint, named `fugue-<deployment>-<agent-client-id>` (Graph beta: `POST /beta/servicePrincipals/Microsoft.Graph.AgentIdentity` with `displayName`, `agentIdentityBlueprintId: "<blueprint-id>"` and sponsors, as an administrator or as the blueprint per Microsoft's documentation). Record for each:

- the id that works as `client_id` and `fmi_path` (S2 proved it), which becomes its value in `ENTRA_AGENT_IDENTITIES` (`<agent-entra-id>`);
- its service principal object id (`<agent-sp-object-id>`), used for app role assignments and Exchange.

An agent identity holds no credentials of its own: it authenticates only through its blueprint's T1.

### 8.5 Application permissions, per agent identity

Grant each agent identity only the Graph application roles its capabilities need, and never `Mail.Send` or any `Mail.*` role: mailbox access comes only from Exchange RBAC for Applications ([§10.1](#101-exchange-mailbox-scoping-with-rbac-for-applications)).

| Realm capability scope | Entra side | Where |
|---|---|---|
| `msgraph:mail.send` | **no Entra role**; Exchange role `Application Mail.Send` over a management scope | §10.1 |
| `msgraph:sites.read` | Graph application role `Sites.Selected` (never `Sites.Read.All`) plus a per-site grant | §10.2 |
| `dynamics:read` | Dataverse application user with a read-scoped security role | §10.3 |

```sh
GRAPH_SP=$(curl -s -H "Authorization: Bearer ${GRAPH_ADMIN_TOKEN}" \
  "https://graph.microsoft.com/v1.0/servicePrincipals(appId='00000003-0000-0000-c000-000000000000')?\$select=id,appRoles")
ROLE_ID=$(jq -r '.appRoles[] | select(.value=="Sites.Selected" and (.allowedMemberTypes|index("Application"))) | .id' <<<"$GRAPH_SP")
curl -s -X POST -H "Authorization: Bearer ${GRAPH_ADMIN_TOKEN}" -H "Content-Type: application/json" \
  "https://graph.microsoft.com/v1.0/servicePrincipals/<agent-sp-object-id>/appRoleAssignments" \
  -d "{\"principalId\":\"<agent-sp-object-id>\",\"resourceId\":\"$(jq -r .id <<<"$GRAPH_SP")\",\"appRoleId\":\"$ROLE_ID\"}"
```

Acceptance: each agent identity's appRoleAssignments lists exactly the roles in the table for its own capabilities, and no other agent's. This per-agent permission set is the reason for the redesign.

---

## 9. Provision under the fallback model

Use this model when the spike selects it, or for a deployment that cannot use Agent ID.

1. For each agent client, register one app: `fugue-<deployment>-<agent-client-id>`, single tenant, no redirect URI. Record its Application (client) id (`<agent-entra-id>`, its value in `ENTRA_AGENT_IDENTITIES`) and its service principal object id (`<agent-sp-object-id>`).
2. Add **exactly one** federated credential to that app, with the [§8.3](#83-federated-credentials-on-the-blueprint) body on `/v1.0/applications(appId='<agent-entra-id>')/federatedIdentityCredentials`: issuer the realm, subject that agent client's `<agent-sub>`, audience `api://AzureADTokenExchange`.
3. Grant application permissions per [§8.5](#85-application-permissions-per-agent-identity), on this app's service principal.
4. Positive check: `app_token <agent-entra-id> "$(mint <realm-client> "$SECRET" msgraph:sites.read)" https://graph.microsoft.com` returns 200, and the decoded token's `azp`/appid is `<agent-entra-id>`.
5. Negative check: mint as agent client A and present the assertion to agent B's app. Pass: `AADSTS70021`, because B's app trusts only B's subject.

Acceptance: one app per agent client, one federated credential per app, no shared app (the host refuses a shared identity at boot, `agent-identity-shared`), no blueprint (`ENTRA_AGENT_BLUEPRINTS` is forbidden under this model and the host refuses it, `blueprint-forbidden`).

---

## 10. Resource authorization (both models)

The resource credential is app-only and cannot be narrowed per request. These grants and their **denials** are the only containment Entra and the resource provide. Each step has a negative control, and the step is not done until that control is denied.

### 10.1 Exchange mailbox scoping with RBAC for Applications

Exchange scoping uses **RBAC for Applications only**. Do not create an Application Access Policy (New-ApplicationAccessPolicy). It is the legacy mechanism, and its successor is what AS-014 requires. Because an Entra-consented `Mail.*` application permission grants access to every mailbox and adds to any RBAC scope, the agent identity must hold no Entra `Mail.*` grant (§8.5).

```powershell
Connect-ExchangeOnline
# 1. Register the agent identity's service principal with Exchange (a pointer; no credential).
New-ServicePrincipal -AppId <agent-entra-id> -ObjectId <agent-sp-object-id> -DisplayName "fugue-<deployment>-<agent-client-id>"

# 2. A management scope over exactly the mailboxes this agent may act on. Tag them first, e.g.
#    Set-Mailbox leaddesk@<tenant-domain> -CustomAttribute10 "fugue-<deployment>-mail"
New-ManagementScope -Name "fugue-<deployment>-<agent-client-id>-scope" `
  -RecipientRestrictionFilter "CustomAttribute10 -eq 'fugue-<deployment>-mail'"

# 3. Assign the narrowest role over that scope.
New-ManagementRoleAssignment -Name "fugue-<deployment>-<agent-client-id>-mail-send" `
  -App <agent-sp-object-id> -Role "Application Mail.Send" `
  -CustomResourceScope "fugue-<deployment>-<agent-client-id>-scope"

# 4. Test (bypasses the authorization cache).
Test-ServicePrincipalAuthorization -Identity <agent-sp-object-id> -Resource leaddesk@<tenant-domain>     # Application Mail.Send InScope: True
Test-ServicePrincipalAuthorization -Identity <agent-sp-object-id> -Resource control-mbx@<tenant-domain>  # InScope: False

# 5. No legacy policy for this identity.
Get-ApplicationAccessPolicy | Where-Object { $_.AppId -eq "<agent-entra-id>" }   # expect no output
```

A live call may not reflect a change for between 30 minutes and 2 hours (Exchange's authorization cache). Re-run the Graph checks after that window before recording a result.

Acceptance, per agent: `POST https://graph.microsoft.com/v1.0/users/leaddesk@<tenant-domain>/sendMail` with the agent's resource credential returns **202** and the message arrives. The same call for `control-mbx@<tenant-domain>` returns **403** (`ErrorAccessDenied`). `Get-ManagementRoleAssignment -RoleAssignee <agent-sp-object-id>` lists only this agent's assignment, Get-ApplicationAccessPolicy shows nothing for the identity, and the identity's appRoleAssignments holds no Graph `Mail.*` role.

### 10.2 SharePoint `Sites.Selected`

With `Sites.Selected` granted (§8.5), grant each site the agent may use:

```sh
curl -s -X POST -H "Authorization: Bearer ${GRAPH_ADMIN_TOKEN}" -H "Content-Type: application/json" \
  "https://graph.microsoft.com/v1.0/sites/<IN_SCOPE_SITE_ID>/permissions" \
  -d '{"roles":["read"],"grantedToIdentities":[{"application":{"id":"<agent-entra-id>","displayName":"fugue-<deployment>-<agent-client-id>"}}]}'
```

Use `["write"]` only for an agent that must write. Acceptance: `GET /v1.0/sites/<IN_SCOPE_SITE_ID>/drive/root/children` with the agent's credential returns **200**, and the same call for `<OUT_OF_SCOPE_SITE_ID>` returns **403** (`accessDenied`).

### 10.3 Dataverse (`dynamics:read`)

Only if provisioned. In the Power Platform admin center (Environment, Settings, Users + permissions, Application users), add an application user for `<agent-entra-id>` with a security role that can read only the needed tables. Acceptance: a scoped read succeeds, and a read of an out-of-scope table is denied.

Set `DYNAMICS_ORG_HOST` to the environment's bare host name, as the admin center's environment URL shows it without `https://` (for example `org.crm4.dynamics.com`). The capability's audience is built as `https://<host>`, so the value takes no scheme, port (`:443`), path or trailing dot: any of them fails the boot with a config error naming the key.

### 10.4 Zero secrets, zero certificates

```sh
for id in <blueprint-id-1-or-skip> <blueprint-id-2-or-skip> <agent-entra-id-1> <agent-entra-id-2>; do
  curl -s -H "Authorization: Bearer ${GRAPH_ADMIN_TOKEN}" \
    "https://graph.microsoft.com/beta/applications(appId='$id')?\$select=displayName,passwordCredentials,keyCredentials" | jq -c .
done
for sp in <blueprint-principal-object-id-1-or-skip> <blueprint-principal-object-id-2-or-skip> <agent-sp-object-id-1> <agent-sp-object-id-2>; do
  curl -s -H "Authorization: Bearer ${GRAPH_ADMIN_TOKEN}" \
    "https://graph.microsoft.com/beta/servicePrincipals/$sp?\$select=displayName,passwordCredentials,keyCredentials" | jq -c .
done
```

Under Agent ID, agent identities have no application object: check their service principals only. A 404 on `applications(appId=…)` for an agent identity is expected.

Acceptance (hard invariant, AS-014, FR-012): every passwordCredentials and keyCredentials array is `[]`. A present secret or certificate is a hard stop: delete it and re-check before going on.

### 10.5 Sign-in attribution

After a real acquisition per agent, wait about 15 minutes, then:

```sh
curl -s -H "Authorization: Bearer ${GRAPH_ADMIN_TOKEN}" \
  "https://graph.microsoft.com/beta/auditLogs/signIns?\$filter=signInEventTypes/any(t: t eq 'servicePrincipal') and createdDateTime ge <UTC-start>&\$top=50" \
  | jq '.value[] | {createdDateTime, appId, appDisplayName, servicePrincipalId, federatedCredentialId, clientCredentialType, status}'
```

Agent ID sign-ins appear among the service-principal sign-ins, with an `agent` object. In the 2026-12-04 rehearsal, step 1 entries named the blueprint (`agent.agentType: agentIdentityBlueprintPrincipal`, `resourceDisplayName: AAD Token Exchange Endpoint: Public`, `federatedCredentialId` set to the matching credential, and refusals logged with their AADSTS code) and step 2 entries named the agent identity (`agent.agentType: agenticAppInstance`, `agent.parentAppId` the blueprint). In a tenant without an Entra ID premium licence the `createdDateTime` filter is refused (`Authentication_RequestFromNonPremiumTenantOrB2CTenant`), but filtering on `appId eq '<blueprint-id>'` or `appId eq '<agent-entra-id>'` together with the `signInEventTypes` filter works. Record where they show up. Acceptance: each agent's acquisition appears under its own Entra identity (`appId` = `<agent-entra-id>`), and two agents are never indistinguishable. Record the exact discriminating fields; the [old spike #1](../spikes/2026-06-10-spike-1-fic-signin-attribution.md) lists the fields to look for.

---

## 11. Delegated mode setup

Only for a deployment that serves a `delegated` capability, and only after D8 (a) to (c) passed. The **delegated audience** is the agent's own blueprint (Agent ID) or the agent's own app (fallback). The host derives it in one place and publishes it in each DAG's manifest authority block (`GET /dags/:id/manifest`). Each agent client that serves a delegated capability is onboarded once, on its own audience, by one command (ADR-0109).

1. **Choose what each capability is delegated with.** Mark each delegated capability in `CAPABILITY_AUTHORITY` ([§12](#12-host-configuration-and-boot-checks), ADR-0108) with its permissions. Each built-in capability may be delegated only within its bound (`DELEGABLE_PERMISSIONS` in `packages/host/src/domain/capability-catalog.ts`). Use the standard set unless the deployment needs the other permitted one:

   | Capability | Standard | Permitted | Why |
   |---|---|---|---|
   | `msgraph:mail.send` | `Mail.Send` | `Mail.Send`, `Mail.Send.Shared` | sends from the user's own mailbox, or from a shared mailbox the user may send from |
   | `msgraph:sites.read` | `Sites.Read.All` | `Sites.Read.All`, `Sites.Selected` | every site the user can read, or only those also granted to the agent |
   | `dynamics:read` | `user_impersonation` | `user_impersonation` | Dataverse's only delegated permission |

   Delegated, "All" never exceeds the user's own rights. Any other permission refuses boot with `capability-catalog-invalid` (`permissions-beyond-capability`).
2. **Choose the scope and the clients (D4).** `DELEGATED_SCOPE` is the scope name the audiences expose (for example access_agent). `DELEGATED_CLIENT_APPS` holds exactly the client applications that may obtain user tokens for it (for example the LeadDesk frontend). Neither has a default.
3. **Onboard the agent.** Run the command with the host's own environment, so it onboards for exactly the configuration the host boots with. It reads no secret: no custody key and no realm credential. `fugue-onboard-agent` is `packages/host/src/main-onboard-agent.ts`; from a checkout, run it as `bun packages/host/src/main-onboard-agent.ts`.

   ```bash
   fugue-onboard-agent --agent <agentClientId>           # check: reports what differs, exit 3; exit 0 when Entra agrees
   fugue-onboard-agent --agent <agentClientId> --apply   # make Entra agree
   fugue-onboard-agent --all                             # every agent client: a deployment check
   ```

   On the agent's audience it makes Entra hold exactly what the configuration delegates:
   - the identifier URI `api://<audience-id>`, v2 tokens (`api.requestedAccessTokenVersion = 2`; the host accepts only `ver: "2.0"` tokens from `https://login.microsoftonline.com/<tenant-id>/v2.0`), and the scope, admin consent only and enabled;
   - exactly the `DELEGATED_CLIENT_APPS` pre-authorized for that scope, and no other client;
   - the delegated permissions of the agent's delegated capabilities, plus Graph `offline_access`, declared as the audience's required access and admin-consented tenant-wide to its service principal (the blueprint principal under Agent ID). A consent one user gave for themselves on Graph or Dataverse is revoked: tenant-wide admin consent is the only one;
   - under Agent ID, the same permissions declared inheritable on the blueprint, so its agent identity does on-behalf-of without interactive consent (D8 b). An agent identity cannot take consent itself (AADSTS82014).

   On Graph and Dataverse, consent and inheritance are made exact: a permission the configuration does not name is removed. App roles (app mode's, [§8.5](#85-application-permissions-per-agent-identity)), other scopes and other resources are left as they are. Run it without `--apply` first to see the plan. With `--apply` it writes the plan in order, then waits, reads Entra and plans again, until the plan is empty or a bounded number of rounds has run. A lost answer, a throttle or 5xx, and a 400, 404, 409 or 412 (Entra still replicating an object just written) are reconciled by that next round, never by repeating the write blind; a 400 that is not replication lag therefore fails only once the rounds run out. Any other refusal (for example a 403) stops that agent at once, naming what it had already written; with `--all` the other agents still run, and the exit is 1. A write Graph did not clearly answer (no answer, or a 5xx, which often lands) is listed apart ("Graph did not say whether it landed") until a fresh read shows Entra agreeing; a change whose read before its write failed sent nothing and is not listed. Running it again is safe: it plans against what Entra now holds, so a change is written again only while a read still lags it, and then it sets what Entra already holds or is refused as lag.

   `--all` takes every agent client of the directory. Each one the configuration delegates for is onboarded; each one it does not is planned as offboarding and only checked, even with `--apply`, so a delegation left behind (an agent switched back to app mode without offboarding, or a consent added by hand) shows as a difference with exit 3 and the hint `run with --offboard --apply`. A check of `--all` exiting 0 therefore means every audience holds exactly what the configuration says.

   An embedder whose host boots with its own capability catalog (`createHost({ capabilityCatalog })`) onboards with that catalog: `process.exit(await runFugueOnboardAgent({ catalog }))`, exported from `@fuguejs/host`. Such a deployment must not use the `fugue-onboard-agent` binary, which loads the code catalog: it refuses an agent assigned a capability that catalog lacks (`assignment-uncatalogued`), but it cannot tell a built-in capability the embedder's catalog redefines (marked delegated there, say), and onboarding for the wrong catalog makes consent exact to the wrong permissions.

   Exit codes: 0 Entra agrees (or was made to), 3 Entra disagrees (a check, or an agent `--all` only checks), 1 onboarding failed or Entra still differs once its retries ran out, 2 the command, the configuration or the admin token was refused. A refusal names the agent and the reason: an agent the configuration does not map, an agent whose capabilities are not marked delegated (it suggests `CAPABILITY_AUTHORITY` entries with each capability's standard permissions, to merge into the existing value), delegation keys missing, or an invalid identity configuration.

   **Credentials.** It acts with an Entra administrator's Graph token: `GRAPH_ACCESS_TOKEN`, else the Azure CLI's (`az login --tenant <tenant-id>`). It refuses a token not issued for Microsoft Graph, issued by a tenant other than `ENTRA_TENANT_ID`, or expiring within 4 minutes, and never prints it. It checks the token again before each agent and asks the Azure CLI again, which renews its token 5 minutes before expiry, so a long `--all` run never starts an agent on a token about to expire. A `GRAPH_ACCESS_TOKEN` that comes to expire mid-run stops the run before the next agent, naming the agents not reached (exit 2, or 1 when an agent before it failed). A Graph outage can stretch one agent's run past the margin; the expired token's 401 then fails that agent, naming what it had written. The Azure CLI is run with only its own variables (home, path, locale, `AZURE_CONFIG_DIR`, proxies, CAs), never the host's secrets. Tenant-wide consent to Microsoft Graph permissions needs Global Administrator or Privileged Role Administrator. The 2026-12-06 rehearsal used a Global Administrator's Azure CLI token.
4. **Disable user consent for it.** With the scope admin-consent-only and the tenant's user-consent setting off for this app, no non-allowlisted client can obtain a token for the scope without an administrator. Record the tenant consent setting.
5. **Offboarding.** First change the configuration so it no longer delegates for the agent. There are two ways, and they mean different things:
   - mark the capabilities `app` in `CAPABILITY_AUTHORITY` (or remove their entries): the agent keeps them in app mode, but so does every other agent assigned them. Agents still delegating other capabilities shrink to those on their next `--apply`; an agent left delegating nothing keeps its consent until it is offboarded too (`--agent` refuses it as delegating nothing, and `--all --apply` only checks it);
   - take the capabilities from the agent's realm assignment and its `AGENT_CLIENT_SCOPES` entry together (R-3: the two must stay equal): the agent loses them in every mode.

   Then run `fugue-onboard-agent --agent <agentClientId> --offboard --apply`. It removes the pre-authorizations, revokes the consent, withdraws the inheritance and disables the scope. It refuses an agent the configuration still delegates for. `--all --offboard` selects every agent that no longer delegates anything; it refuses a configuration delegating nothing for any agent (`nothing-delegated`: most likely `CAPABILITY_AUTHORITY` is missing from the environment), and offboarding every agent then takes naming each with `--agent`.

   Offboard before anything that takes the agent or its audience out of the command's view: removing the agent from `AGENT_CLIENT_MAP` or `ENTRA_AGENT_IDENTITIES` (it is then refused as unmapped), changing `DELEGATED_SCOPE` (it manages only the configured scope), or changing the identity model (it manages only that model's audience).

**What the command writes.** These are the Graph requests, for reading its report or a tenant's audit log:
- applications through beta (`/beta/applications/<object-id>`), and `oauth2PermissionGrant`s through v1.0 (service principals are only read: a missing one is a fault for the administrator);
- a grant per resource, with `clientId` = the audience principal's object id and `consentType: AllPrincipals`;
- under Agent ID, one `/beta/applications/<blueprint-object-id>/microsoft.graph.agentIdentityBlueprint/inheritablePermissions` entry per resource, with `{"resourceAppId":"<resource app id>","inheritableScopes":{"@odata.type":"microsoft.graph.enumeratedScopes","scopes":[…]}}`.

A scope is inherited only when its resource is declared inheritable on the blueprint **and** the scope is granted to the blueprint principal. A blueprint's object id equals its client id. Two Graph beta shapes differ from v1.0: `api.preAuthorizedApplications[].permissionIds` (v1.0: `delegatedPermissionIds`; the command reads both and writes `permissionIds`), and a service principal's scopes are `publishedPermissionScopes` (v1.0: `oauth2PermissionScopes`, which the command reads). Graph replaces a collection whole, so a change to the scopes, the pre-authorizations or the required access reads the application just before writing and writes the collection back with only the managed part set: the managed scope over the one with its id, the configured clients for the managed scope, the managed resources' delegated entries. Everything else, including an entry another administrator added since the plan, is written back as read.

6. **The browser frontend (ADR-0110).** Register the frontend as a single-page application client: redirect URI `<origin>/redirect.html`, no secret, listed in `DELEGATED_CLIENT_APPS`, so step 3 pre-authorizes it on every audience and users see no consent page. Its tokens then come silently from MSAL through `@fuguejs/delegation-client`. For that silence the `fugue-platform` realm brokers Entra:
   - an `oidc` identity provider on the tenant's v2 endpoints, backed by an Entra web app whose redirect URI is `<issuer>/broker/<alias>/endpoint`, holding Graph `openid profile email`, admin-consented;
   - `storeToken` off, as [§6](#6-realm-fugue-platform-interface-contract-and-operator-checks) requires;
   - importer mappers writing the Entra `oid` claim to the user attribute `entra_oid` and `tid` to `entra_tid`, with sync mode `FORCE`;
   - the frontend sending the identity provider's alias as its sign-in hint (keycloak-js `login({ idpHint })`), so employees sign in once, at Entra.

   A realm that does not broker Entra still works. Each user's first delegated run of a browser session then costs one interactive Microsoft sign-in, and the realm must carry `entra_oid` and `entra_tid` from another source. The live e2e kit's `provision-frontend.sh` sets all of this up on a test tenant.

The run-starting caller presents the user's Entra token in `X-Fugue-Delegated-Authorization: Bearer <token>`, beside the realm token in `Authorization`. The host verifies it before any slot or egress: RS256 signature against the tenant's keys, issuer, tenant, audience, `azp` in `DELEGATED_CLIENT_APPS`, expiry with 60 s skew, `oid`, `scp` containing `DELEGATED_SCOPE`, `ver = 2.0`. It then binds the token to the realm user by equal `oid` and `tid`. A refusal names the failed check, never a claim value. The header on a run that needs no delegation is refused with 400.

---

## 12. Host configuration and boot checks

Set these in the deployment's config and secrets source (keys from `packages/host/src/domain/config.ts`; see also [`packages/host/.env.example`](../../packages/host/.env.example)). Remove `ENTRA_CLIENT_ID` in the same change.

| Key | Value | Notes |
|---|---|---|
| `REALM_JWT_ISSUER`, `REALM_JWT_AUDIENCE` | the realm issuer; the host's audience | unchanged |
| `KEYCLOAK_TOKEN_URL` | optional https override | the mint posts the agent's Keycloak secret here |
| `KEYCLOAK_AGENT_CLIENT_CREDENTIALS` | `{"<agentClientId>":{"clientId":"…","clientSecret":"…"}}` | **sensitive**, realm credentials, never sent to Entra |
| `AGENT_CLIENT_MAP` / `AGENT_CLIENT_SCOPES` | DAG id to agent client; agent client to its capability scopes | `AGENT_CLIENT_SCOPES` must equal the realm assignment (R-3) |
| `ENTRA_TENANT_ID` | `<tenant-id>` | Entra leg presence key |
| `ENTRA_AGENT_IDENTITIES` | `{"<agentClientId>":"<agent-entra-id>", …}` | Entra leg presence key; one distinct identity per mapped agent client |
| `ENTRA_IDENTITY_MODEL` | `agent-id` or `app-registration`, from the [§3](#3-identity-model-selection-record) record | **no default**; required once the leg is configured |
| `ENTRA_AGENT_BLUEPRINTS` | `{"<agentClientId>":"<blueprint-id>", …}` | `agent-id` only: one blueprint per mapped agent client, never shared; forbidden under `app-registration` |
| `DELEGATED_CUSTODY_KEYS` | `{"active":"k1","keys":{"k1":"<base64 of 32 bytes>"}}` | **sensitive**, delegation leg presence key; generate with `openssl rand -base64 32` |
| `DELEGATED_CLIENT_APPS` | comma-separated client GUIDs | delegation leg presence key (§11 step 2) |
| `DELEGATED_SCOPE` | one scope token, e.g. access_agent | delegation leg presence key (§11 step 2) |
| `DELEGATED_CUSTODY_MAX_SEC` | optional positive integer | unset: min(604800, `HITL_RUN_TTL_SEC`); above `HITL_RUN_TTL_SEC` is refused at boot |
| `CAPABILITY_AUTHORITY` | `{"msgraph:sites.read":{"authority":"delegated","permissions":["Sites.Read.All"]}}` | optional; each capability this deployment runs delegated, with its exact permissions, within the capability's delegable bound ([§11](#11-delegated-mode-setup) step 1; ADR-0106, ADR-0108, ADR-0109). Unset, every built-in capability is `app`. Under `agent-id`, mail and SharePoint need it ([§7.2](#72-app-path-items-decide-the-model) S4, S5) |

**Boot checks.** The Entra leg is configured only when both `ENTRA_TENANT_ID` and `ENTRA_AGENT_IDENTITIES` are set. A configured leg must be complete and consistent, or `createHost` refuses to start with `identity-config-invalid`, naming every offender: `identity-model-missing`, `identity-model-unknown`, `blueprint-missing` (a mapped agent client without its own blueprint), `blueprint-orphan`, `blueprint-shared` (one blueprint held by two agent clients), `blueprint-forbidden`, `agent-identity-missing` (a mapped agent client without an Entra identity), `agent-identity-orphan`, `agent-identity-shared`, `custody-max-exceeds-run-ttl`, and `removed-key` for `ENTRA_CLIENT_ID`. A `CAPABILITY_AUTHORITY` entry naming a capability the catalog lacks, setting any field other than `authority` and `permissions`, or breaking the mode and permissions grammar refuses boot with `capability-catalog-invalid`. With only one presence key set, or none, the leg stays dark: the boot log carries one warning naming the missing keys and the ignored ones (names only, never values), and every brokered capability fails `authority-unavailable{authority-unconfigured}` with zero realm and Entra egress. The delegation leg is configured only when all three `DELEGATED_*` presence keys are set; otherwise it is dark with a warning, and delegated runs are refused `delegation-unconfigured`. When either leg is dark and `CAPABILITY_AUTHORITY` marks capabilities delegated, a second warning names them ("this host does not delegate"); the host still starts (ADR-0133).

Acceptance: the host boots with no `identity-config-invalid` and no dark-leg warning for a leg you meant to configure. `GET /dags/:id/manifest` shows each brokered capability's mode, and, for a delegating DAG, the header, tenant, scope and audience.

---

## 13. Live verification

Run these after [§5](#5-deploy-order) steps 1 to 4, against the deployed host, and record every result in the evidence template ([`identity-live-verification-evidence.md`](identity-live-verification-evidence.md) §6 to §11). In summary:

1. **Federation matching** per agent: positive acquisition, and the subject-mismatch negative control (§7 S3: a case flip, or one changed hex digit for a GUID subject).
2. **Sign-in records** per agent (§10.5).
3. **Resource controls** per capability: in-scope allowed, out-of-scope denied (§10.1 to §10.3).
4. **Agent-origin run**: a granted capability succeeds. An ungranted one is refused before any realm or Entra egress, and no sign-in record exists for it.
5. **User-origin `app` run**: succeeds under the agent identity. The mint audit record carries the initiator's `oid` and `tid`, and no log line, audit record or response contains a bearer token (search the window's logs for the JWT prefix eyJ; the expected count is 0). A HITL run resumed after the user's realm token expired still succeeds.
6. **Delegated run** (if configured): establishment, a HITL suspend and resume through custody, the cut-offs in [§15](#15-delegated-cut-offs) (disable the user, revoke sessions), the password-reset control (a password reset does NOT revoke: the redeem still succeeds), and the re-authorization in [§14](#14-re-authorization-procedure).
7. **Latency**: cold acquisition p95 per path (fallback, Agent ID, delegated on-behalf-of including binding) against the live targets stated in the evidence template's §11, measured as that section describes.

Update the [§1](#1-status) status rows to Live-verified only after the matching evidence sections are filled in and signed.

---

## 14. Re-authorization procedure

A delegated run needs its initiator's delegated authority. The run never falls back to `app` authority.

- When Entra refuses the refresh credential, or the run's custody cannot be redeemed, a **HITL** run parks `awaiting-reauthorization` at that node and keeps its custody slot while its window is open. The host logs Entra's codes for a refused refresh as `entra-refresh-refused`: 7000110 means the agent's Entra identity changed. Its `reason` is a `ReauthorizationReason` (CT-2; the set is listed in [CONTEXT.md](../../CONTEXT.md)'s Re-authorization entry). Two point to something the operator did or can check: `refused` follows a disabled account, revoked sessions, or Conditional Access including sign-in frequency ([§15](#15-delegated-cut-offs)), or a change of the agent's Entra identity or of the identity model ([§16.3](#163-an-agents-entra-identity-client-replacement), [§18](#18-switching-identity-models)), and `custody-unopenable` follows a keyring change that dropped the record's kid ([§16.5](#165-custody-keyring)), which the warn log names. Every reason is answered the same way, by the initiator re-authorizing.
- A **sync** run cannot park. It fails with 401 `reauthorization-required`, and the caller starts a new run.
- A **run start** whose first on-behalf-of exchange Conditional Access refuses answers 403 `delegation-not-established{refused}` with `claims` in `details.refusal`, and stores nothing. `@fuguejs/delegation-client`'s `startRun` asks for one fresh token carrying them and starts again (ADR-0111).

Steps:

1. **Notice.** The run's owner-team notification channel (Teams card or webhook) receives one "Re-authorization required" notice per park. It names the DAG, node, run, capability and reason, and states what to present (a delegated token issued to the audience, in the `X-Fugue-Delegated-Authorization` header), where (`POST /runs/<runId>/delegation`) and until when. It carries no credential.
2. **Status.** `GET /runs/<runId>` returns `status: "awaiting-reauthorization"` and a `reauthorization` block with `nodeId`, `capability`, `reason`, `until` (epoch ms) and `window`. While `window` is `open`, the block also holds `audience` (the agent's delegated audience), `tenant` (`ENTRA_TENANT_ID`), `scope` (`DELEGATED_SCOPE`), `header` and `endpoint`: the same tenant, scope and audience the DAG's manifest publishes, so a browser client can request the token from this block alone. When Entra refused with a Conditional Access claims challenge (an MFA or authentication-context policy, or a continuous-access-evaluation revocation), the open block also holds `claims`: the claims the next token must carry, parsed and bounded by the host (ADR-0111). When the host cannot name an audience (the agent left `ENTRA_AGENT_IDENTITIES`, or the delegation leg is dark), `audience` is that gap's `{kind}` and the block holds no `tenant` or `scope`. Once it is `closed`, the run cannot be recovered: past the run deadline, it is settled `failed` and its custody is released.
3. **Present.** Only the **original initiator** can re-authorize; an approver, a team token or an admin cannot. The initiator signs in again to obtain a fresh realm token and a fresh Entra user token from the block's `tenant`, for its `audience` with its `scope`, through an allowlisted client, then:

   ```sh
   curl -s -X POST "https://<fugue-host>/runs/<runId>/delegation" \
     -H "Authorization: Bearer ${INITIATOR_REALM_TOKEN}" \
     -H "X-Fugue-Delegated-Authorization: Bearer ${INITIATOR_ENTRA_TOKEN}"
   ```

   With `claims` in the block, request the token with them (MSAL's `claims` request parameter), so Entra asks the user for exactly the missing step. A token without them is refused again.

   A browser frontend does this with `@fuguejs/delegation-client`'s `reauthorize(runId)`. It reads the block, asks Entra for a new token (never one MSAL holds from before the refusal) carrying the block's `claims`, and posts it to the block's endpoint. When the user's sessions were revoked, that means a Microsoft sign-in; under a step-up policy, the step it names (an MFA approval, for instance).

4. **Outcome.**
   - **202** `{ok: true, data: {runId, status: "reauthorized"}}`: the host ran a fresh on-behalf-of exchange and replaced custody with a fresh window, min(now + `DELEGATED_CUSTODY_MAX_SEC`, run deadline). The run deadline is never extended. The run resumes from its checkpoint at the parked node.
   - **409** `run-not-awaiting-reauthorization`: the run is not parked, is unknown, or another presentation won.
   - A `run-authority-refused` refusal names the failed check in `details.refusal`: `reauthorization-initiator-mismatch` (someone else presented), `reauthorization-window-closed`, `reauthorization-token-required`, `reauthorization-agent-unmapped`, `delegated-token-invalid{reason}`, `identity-binding-mismatch{field}` or `delegation-not-established{reason}`. The run stays parked, and the refusal is audited. A `delegation-not-established{refused}` that Conditional Access caused names `claims` too: request a token with them and present again. `@fuguejs/delegation-client` does this once; a second refusal is the policy refusing the user.

How often this happens in a tenant is the D8 (d) measurement.

---

## 15. Delegated cut-offs

Entra evaluates every refresh. A password change or reset does NOT revoke the delegated refresh credential, so it is not a cut-off, even when it signs the user out of their own apps. To stop a delegated run from acting for a user:

| Cut-off | How | Effect |
|---|---|---|
| Disable the user | `PATCH https://graph.microsoft.com/v1.0/users/<oid>` with `{"accountEnabled": false}` | Entra refuses the next refresh. A HITL run parks `awaiting-reauthorization{refused}`, a sync run fails 401, and custody is marked revoked and its ciphertext dropped. |
| Revoke the user's sessions | `POST https://graph.microsoft.com/v1.0/users/<oid>/revokeSignInSessions` | the same as above, at the next refresh |
| End the run | reject it at its HITL gate (`POST /runs/<runId>/approve` with `{"decision":"reject"}`), or let a parked run reach its deadline | the run ends, and custody is deleted at teardown |
| Deployment-wide emergency | add a new custody key, make it `active`, and drop every old kid (§16.5) | no existing custody opens (`custody-unopenable`; the warn log names each record's kid). Every delegated run needs re-authorization or fails. New runs are unaffected. |

An access credential already issued stays valid until it expires (about an hour). The run's in-memory delegated cell is scoped to that run.

---

## 16. Rotation

No Entra secret or certificate exists, so there is none to rotate. What does rotate:

### 16.1 Keycloak agent client secrets

These are the only static secrets in the chain, and they are realm credentials. In the realm, regenerate the client's secret (`POST /admin/realms/fugue-platform/clients/<id>/client-secret`). Unless the realm's client policy keeps the rotated secret valid for a grace period, the old secret stops working at once, so update `KEYCLOAK_AGENT_CLIENT_CREDENTIALS` and roll the workers in the same window. During any gap the realm answers `invalid_client`, which the host reports as `authority-unconfigured`, with no Entra egress. A new delegated run is refused 503 and stores nothing, so it can be started again. A run already waiting for review is different: if it is approved during the gap, it **fails for good**. Do not approve waiting runs until the workers have the new secret. Acceptance: a mint with the new secret succeeds, and one with the old secret is refused.

### 16.2 Realm signing keys (the federation trust anchor)

Entra verifies assertions against the realm's published JWKS, which it caches. Publish a new key before signing with it: add the new RS256 key **passive** (published, not signing), wait at least 24 h, make it active, then retire the old key once no assertion signed with it can still be live. Agent assertions are minted per acquisition and are short-lived. Acceptance: a federated acquisition succeeds after each step.

### 16.3 An agent's Entra identity (client replacement)

1. Create the replacement: an agent identity under the agent's own blueprint, or a new app with its one federated credential.
2. Grant it the same permissions, RBAC assignment and site grants (§8.5, §10). Run §10.4 and the §10.1 and §10.2 controls on it.
3. Switch that agent's value in `ENTRA_AGENT_IDENTITIES` and roll the workers.
4. Remove the old identity's role assignments, Exchange service principal and site grants, then delete it.

Delegated runs of that agent hold refresh credentials issued to the old identity, and Entra refuses them for the new one. Each such HITL run parks `awaiting-reauthorization{refused}` when it next needs the credential, and completes once its initiator has re-authorized ([§14](#14-re-authorization-procedure)). Each such sync run fails. Drain or end them first where that matters.

### 16.4 Federated credential subjects

With R6 off, re-creating a realm agent client changes its `sub`. Update the credential (on the agent's blueprint, or on the agent's app) to the new `sub` before that agent can federate again; until then the agent fails `federation-rejected`. With R6 on, the subject is stable and nothing needs updating.

### 16.5 Custody keyring

`DELEGATED_CUSTODY_KEYS` seals each run's refresh credential (AES-256-GCM, with the run binding as associated data).

1. Generate a new key: `openssl rand -base64 32`.
2. Add it under a new kid, set `active` to that kid, keep every old kid, and roll the workers. New custody seals under the new kid, and live custody still opens under its own kid.
3. After `DELEGATED_CUSTODY_MAX_SEC` (default min(604800 s, `HITL_RUN_TTL_SEC`)) has elapsed since step 2, remove the old kids and roll again.

Removing a kid early makes that kid's custody unopenable, which is the §15 emergency cut-off. Only the keyring changes here; custody is written once per establishment or re-authorization, and a redeem never writes it (ADR 0095; [`packages/host/docs/data-handling.md`](../../packages/host/docs/data-handling.md#how-it-is-held), "Written once").

### 16.6 Delegated client allowlist and scope

To add or remove a client, change `DELEGATED_CLIENT_APPS` and run `fugue-onboard-agent --all --apply` ([§11](#11-delegated-mode-setup) step 3). It pre-authorizes exactly the listed clients on each delegating agent's scope, and a removed client's tokens are then refused `delegated-token-invalid{client}`. Changing `DELEGATED_SCOPE` requires every caller to request the new scope; tokens without it are refused `delegated-token-invalid{scope}`. The command exposes and pre-authorizes the new scope but leaves the old one as it is (it manages only the configured scope). Once no caller requests the old scope, remove it from each audience by hand: first remove its id from every client's `api.preAuthorizedApplications[].permissionIds` (Entra refuses to disable a scope a client is pre-authorized for), then set its `isEnabled` to false. Better still, offboard with the old scope configured before changing it (§11 step 5).

---

## 17. Rollback

Roll back in the reverse of the [§5](#5-deploy-order) order. Every rollback fails closed: no gap degrades into broader authority, and no delegated run falls back to `app`.

| What | How | Effect |
|---|---|---|
| All Entra access, at once (kill switch) | unset `ENTRA_AGENT_IDENTITIES` (or `ENTRA_TENANT_ID`) and roll the workers | the Entra leg is dark; the workers start, and every brokered capability fails with zero realm and Entra egress: `authority-unavailable{authority-unconfigured}`, or `delegation-unconfigured` at the start of a delegated run. The boot warning names the missing key. A delegated run approved meanwhile fails for good. Leave `CAPABILITY_AUTHORITY` as it is |
| Delegated mode only | unset `DELEGATED_SCOPE` (or any `DELEGATED_*` presence key) | new delegated runs are refused `delegation-unconfigured`; a waiting delegated run that is approved fails for good (`authority-unconfigured`) and its custody is deleted; `app` runs are unaffected. Do not mark the capabilities `app` instead: their next runs would act with the agent's own rights, not the user's |
| One agent | remove its Exchange role assignment, site grants and app roles, or disable its service principal (`accountEnabled=false`) | Entra or the resource refuses that agent only. The host keeps booting, because the agent still has a mapped identity. |
| Identity model | switch per [§18](#18-switching-identity-models) to identities already provisioned under the other model | configuration only; delegated runs need re-authorization (§16.3) |
| Exchange scoping | Remove-ManagementRoleAssignment, Remove-ManagementScope, Remove-ServicePrincipal | the agent loses mailbox access. Never re-introduce an Application Access Policy. |
| Host version | roll the host back **before** the realm. The pre-redesign host cannot reach Entra on any path, and its single-app configuration was never provisioned (OOS-002), so a host rollback runs with the Entra leg dark. | brokered capabilities unavailable, everything else unchanged |
| Realm | only after the host has been rolled back. Never roll the realm below R1 while the redesigned host serves users, because the host rejects every realm user JWT without `entra_oid`/`entra_tid` with 401. Do not re-enable storeToken (FR-035). | as the realm version dictates |

Record every rollback, including rehearsals, in the evidence template's §12.

---

## 18. Switching identity models

Switching models changes configuration only. Capability and DAG definitions stay the same (SC-008).

1. Provision the target model completely (§8 or §9, §10, and §11 if delegated) and pass its controls.
2. Change `ENTRA_IDENTITY_MODEL`, set or unset `ENTRA_AGENT_BLUEPRINTS`, and point every value in `ENTRA_AGENT_IDENTITIES` at the target identities, all in one change. Roll the workers.
3. If delegated: the delegated audience changes (the agent's blueprint to its app, or the reverse), so callers must request tokens for the audience the manifest now publishes. Refresh credentials issued under the old identities are refused, so a waiting run parks when it is approved, and completes once its initiator has re-authorized with a token for the new audience (§14).
4. Update the [§3](#3-identity-model-selection-record) record and repeat §13 for the new model.
5. Decommission the old model's identities as described in §16.3 step 4.

---

## 19. References

- Evidence template: [`identity-live-verification-evidence.md`](identity-live-verification-evidence.md)
- Spec and plan: `.claude/specs/2026-11-24-agent-identity-redesign/spec.md`; `.claude/plans/2026-11-24-agent-identity-redesign.md`; realm work items `.claude/specs/2026-11-24-agent-identity-redesign/cross-repo-realm.md`
- ADRs: docs/adr/0093-per-agent-entra-identity.md, docs/adr/0094-per-capability-authority-mode-no-user-exchange.md, docs/adr/0095-delegated-continuation-run-bound-custody.md; superseded or partially superseded: [ADR 0055](../adr/0055-one-entra-app-per-trust-boundary.md), [ADR 0056](../adr/0056-fic-variant-a-per-agent-client.md), [ADR 0058](../adr/0058-two-path-inbound-host-auth.md)
- Host docs: [`packages/host/docs/auth.md`](../../packages/host/docs/auth.md); [`packages/host/docs/data-handling.md`](../../packages/host/docs/data-handling.md) (custody hold, bind, cap and delete; attribution retention); [`packages/host/docs/identity-chain-sequence.md`](../../packages/host/docs/identity-chain-sequence.md) (every token by issuer, subject, authorized party, audience, holder and verifier)
- Earlier spikes, still useful for the controls they describe: [#1 sign-in attribution](../spikes/2026-06-10-spike-1-fic-signin-attribution.md), [#2 subject matching](../spikes/2026-06-10-spike-2-subclaim-fic-matching.md), [#3 resource scoping](../spikes/2026-06-10-spike-3-resource-scoping-coverage.md); [#4](../spikes/2026-06-10-spike-4-identity-chaining-e2e.md) is superseded
- Host code: `packages/host/src/domain/config.ts`, `packages/host/src/domain/authority-legs.ts`, `packages/host/src/adapters/entra-agent-id-authority.ts`, `packages/host/src/adapters/entra-app-registration-authority.ts`, `packages/host/src/adapters/entra-token-endpoint.ts`, `packages/host/src/domain/token-endpoint-error.ts`
- HITL Teams approval (a separate app): [`azure-bot-hitl-provisioning.md`](azure-bot-hitl-provisioning.md)

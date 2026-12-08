# Evidence template: per-agent identity live verification

**Companion of:** [`entra-fugue-agents-provisioning.md`](entra-fugue-agents-provisioning.md), the runbook. Each section here names the runbook section that says how to produce its evidence.
**Spec:** `.claude/specs/2026-11-24-agent-identity-redesign/spec.md` (FR-041, NFR-002, SC-011; live verification is the operator's, OOS-001).
**Status of this record:** blank. No live evidence is recorded yet, so nothing on any path is live-verified.

## How to fill this in

- Copy this file per tenant and deployment (for example `identity-live-verification-evidence-<deployment>-<YYYY-MM-DD>.md`) and fill in the copy. Keep this file as the blank template.
- Record **observations only**: HTTP status codes, AADSTS codes, decoded claim values, object ids, counts, timings and command output. Never record a token, a client secret, a refresh credential or a custody key. Where proof needs a token, record its decoded claims, or its presence as a key, instead.
- Every item with a negative control needs both results. A positive result alone is recorded as FAIL (control not run).
- Mark each item PASS, FAIL or N/A (with the reason). Never mark an item PASS from documentation, a test suite or another tenant.
- When a section is complete and signed (§13), update the matching row of the runbook's §1 status table to Live-verified, citing the filled copy's path.

---

## 1. Run metadata

```
Operator:                              __________
Tenant id / primary domain:            __________ / __________
Host deployment (<deployment>):        __________
Host commit (git rev-parse HEAD):      __________
Realm package commit (R1 to R6, full-scope pin, `teams` mapper):  __________   Keycloak version: __________ (expected 26.8.2)
Realm issuer (verbatim):               https://__________/realms/fugue-platform
Agent ID docs revision followed:       __________ (URL + "last updated" date)
Evidence window (UTC):                 __________ to __________
```

---

## 2. Identity model selection (runbook §3, §7)

Decided from §3 and §4 below, then copied into the runbook's §3 record.

```
S1 to S7 all PASS?                     YES / NO      first failing item: ____
Selected model:                        agent-id / app-registration
ENTRA_IDENTITY_MODEL set to:           __________
Delegation leg:                        configured / dark       D8 a ____ b ____ c ____ (under model ________)
If agent-id failed D8 b or c and delegation is required, D8 re-run under app-registration:   PASS / FAIL / N/A
Decision recorded in runbook §3 on:    __________ (UTC)
```

---

## 3. Agent ID tenant spike, app-path items (runbook §7.2)

Spike objects (delete them afterwards and record the deletion):

```
Blueprint client id / object id:       __________ / __________
Blueprint principal object id:         __________
Spike realm client / its <agent-sub>:  __________ / __________
Spike agent identity id (client_id):   __________   service principal object id: __________
Federated credential id / name:        __________ / __________
Requests sent (blueprint, principal, agent identity creation): paste method + URL + body keys, no secrets
Spike objects deleted (UTC):           __________
```

| Item | Positive result (observed) | Negative control (observed) | Result |
|---|---|---|---|
| S1 the blueprint accepts the Keycloak issuer | credential accepted: Y/N; step 1 HTTP ____; T1 claims aud ____ sub ____ appid/azp ____ | n/a (S3 covers matching) | |
| S2 T1 yields a credential issued to the agent identity | step 2 HTTP ____; token oid ____ azp/appid ____ roles ____ scp absent Y/N | issued to the blueprint instead? Y/N | |
| S3 exact matching, identities confined | n/a | (a) case-flipped subject: AADSTS ____, after revert HTTP ____; (b) foreign fmi_path: HTTP ____ AADSTS ____ | |
| S4 Exchange RBAC for Applications accepts the agent identity | Test-ServicePrincipalAuthorization leaddesk InScope ____; sendMail leaddesk HTTP ____, delivered Y/N | control-mbx InScope ____; sendMail control-mbx HTTP ____ (expect 403) | |
| S5 per-site and Dataverse grants | in-scope site HTTP ____; Dataverse scoped read ____ / N/A | out-of-scope site HTTP ____ (expect 403); out-of-scope table ____ / N/A | |
| S6 sign-in attribution | step 1 entry names ____; step 2 entry names ____; fields ____ | two agents distinguishable Y/N | |
| S7 zero secrets, zero certificates | blueprint app ____; blueprint principal ____; agent identity ____ (each `[]`/`[]`) | n/a | |

---

## 4. Delegated spike items D8 (runbook §7.3)

Run under model: `agent-id` / `app-registration`. Spike client id (pre-authorized, removed after): __________.

| Item | Observation | Pass criterion | Result |
|---|---|---|---|
| D8 (a) refresh credential returned | on-behalf-of HTTP ____; body keys: access_token Y/N, refresh_token Y/N | refresh_token present | |
| D8 (b) consent through inheritable delegated permissions (Agent ID) or on the agent's app (fallback) | admin consent granted (UTC) ____; on-behalf-of HTTP ____ AADSTS ____ | 2xx; not 82014 or 65001 | |
| D8 (c) v2 user tokens | requestedAccessTokenVersion set to 2: Y/N; token ver ____ iss ____ aud ____ | ver 2.0, v2 issuer, aud = delegated audience | |
| D8 (d) Conditional Access sign-in frequency vs the custody cap | effective cap ____ s (`DELEGATED_CUSTODY_MAX_SEC` if set, else min(604800, `HITL_RUN_TTL_SEC`), runbook §12); CA policies in force ____; refresh at 1 h ____ 4 h ____ 24 h ____, then daily while within the effective cap: day 2 ____ ... day N ____ (N = last whole day ≤ the cap; day 7 only when the cap is 7 days) | measurement: first refused interval ____ or "not refused within the cap" | n/a |

Expected host behaviour on failure: (a) `delegation-not-established{unconfigured}` naming `offline_access`, zero custody writes; (b) `unconfigured` (503); (c) `delegated-token-invalid{version}`; (d) a refused refresh parks a HITL run `awaiting-reauthorization{refused}`.

---

## 5. Realm checks (runbook §6.3, §6.4)

| Check | Requirement | Observation | Negative control | Result |
|---|---|---|---|---|
| R-1 `entra_oid`/`entra_tid` in frontend user tokens | AS-015, FR-030 | entra_oid ____ = Entra object id ____ Y/N; entra_tid ____ | agent client_credentials token carries neither: Y/N | |
| R-2 no token exchange on agent clients | AS-016, FR-031 | per agent client: `standard.token.exchange.enabled` ____, service accounts ____, standard flow ____, direct grants ____ | seeded realm test fails naming the client: test ____ result ____ | |
| R-3 exact scope assignment, `entra-exchange` placement | AS-017, FR-032 | realm default / default-optional lists ____; frontend clients ____; agent optional scopes ____ = `AGENT_CLIENT_SCOPES` + entra-exchange Y/N | seeded realm-default, frontend, missing and unexpected grant tests fail and report both lists: ____ | |
| R-4 idempotent re-apply | AS-018, FR-034 | second apply admin writes: ____ (expect 0); realm-diff compare: identical Y/N | seeded malformed object rejected by name: ____ | |
| R-5 predictable subject (opt-in) | AS-019, FR-033 | on/off ____; sub ____; after re-create sub ____, unchanged credential still matches Y/N | n/a | |
| R-6 broker tokens not stored | FR-035 | storeToken ____, addReadTokenRoleOnCreate ____ | n/a | |
| R-7 no full scope on agent and frontend clients | the realm package's full-scope pin, applied alongside R1 to R6 | per client: `fullScopeAllowed` ____ (expect false) | agent assertion carries no realm_access / resource_access: Y/N; team member's token still carries the team: Y/N | |
| R-8 `teams` claim shape | the realm package's `teams` mapper (ADR 0062, ADR 0063), applied alongside R1 to R6 | `teams` mappers ____ (expect 1); scope ____ (expect the frontend clients' client scope); type ____ (expect `oidc-usermodel-realm-role-mapper`); multivalued ____ (expect true); access token ____ (expect true); ID token ____ (expect false); jsonType.label ____ (expect String); access token `teams` is an array naming the team, even for a member of one team: Y/N | ID token carries no `teams`: Y/N; agent token carries no `teams`: Y/N | |
| Broker-token purge | FR-035 | stored tokens before ____, after ____ (expect 0); method SQL / API; logout-all at (UTC) ____ | toolbox realm untouched: Y/N | |

Realm repo acceptance (`mvn -pl java-configuration test`, and the external integration test against Keycloak 26.8.2): ____ tests, ____ failures. Observed answer for an unassigned scope: invalid_scope / omitted.

---

## 6. Per-agent provisioning record (runbook §8 or §9, §10.4)

One row per agent client the deployment maps (`AGENT_CLIENT_MAP`).

| Agent client | Entra identity id (client_id) | SP object id | Credential: issuer / subject / audience (verbatim) | Federated credential id | Secrets | Certificates | Graph app roles | Exchange role assignment / scope | Site grants | Dataverse user |
|---|---|---|---|---|---|---|---|---|---|---|
| | | | | | `[]`? | `[]`? | | | | |
| | | | | | `[]`? | `[]`? | | | | |

```
Model-level objects:     one blueprint per agent client, none shared ____ (agent-id) / none (app-registration)
Blueprint secrets/certs: ____ / ____ (agent-id only, every blueprint; expect [] / [])
ENTRA_AGENT_BLUEPRINTS matches the blueprints above:  Y/N (agent-id only)
Application Access Policies for any agent identity:   ____ (expect none)
Graph Mail.* application roles on any agent identity: ____ (expect none)
ENTRA_AGENT_IDENTITIES matches this table:             Y/N
```

---

## 7. Live federation matching and sign-in records (runbook §7 S3, §9, §10.5)

| Agent client | Acquisition HTTP | Assertion aud (string or array) | Case-flip control AADSTS (then reverted) | Cross-agent control (fallback: A's assertion to B's app) | Sign-in entry: appId / servicePrincipalId / federatedCredentialId / category | Result |
|---|---|---|---|---|---|---|
| | | | | | | |
| | | | | | | |

Captured sign-in JSON, one entry per agent (structure only, no tokens):

```json
{
  "createdDateTime": "____",
  "appId": "<agent-entra-id>",
  "servicePrincipalId": "____",
  "federatedCredentialId": "____",
  "clientCredentialType": "____",
  "status": { "errorCode": 0 }
}
```

---

## 8. Positive and negative resource controls (runbook §10.1 to §10.3)

| Agent / capability | Positive (in scope) | Negative (out of scope) | Result |
|---|---|---|---|
| mail agent / `msgraph:mail.send` | sendMail leaddesk@ HTTP ____ (expect 202), delivered Y/N; InScope ____ | sendMail control-mbx@ HTTP ____ (expect 403); InScope ____ | |
| sites agent / `msgraph:sites.read` | GET in-scope site HTTP ____ (expect 200) | GET out-of-scope site HTTP ____ (expect 403) | |
| `dynamics:read` (if provisioned) | scoped read ____ | out-of-scope read ____ | |
| cross-agent: mail agent's credential against the sites agent's site | n/a | HTTP ____ (expect 403) | |

Exchange cache window respected (≥ 2 h after the last RBAC change before recording): Y/N.

---

## 9. Host end to end, `app` authority (runbook §12, §13)

| Check | Observation | Result |
|---|---|---|
| Boot: no `identity-config-invalid`, no dark-leg warning for a configured leg | boot log excerpt (keys only) ____ | |
| Manifest authority block shows modes (and, for delegating DAGs, header, tenant, scope, audience) | `GET /dags/<id>/manifest` excerpt ____ | |
| Agent-origin run, granted capability | node result ____; mint audit record: agentClientId ____ entraIdentity ____ authority ____ | |
| Agent-origin run, ungranted capability | refusal ____ (policy refusal before egress); Entra sign-in entries for it: ____ (expect 0) | |
| User-origin `app` run | succeeds Y/N; mint audit initiator oid ____ tid ____ = the user Y/N; Microsoft 365 audit shows the agent identity as actor Y/N | |
| User-origin `app` HITL run resumed after the user's realm token expired | token exp ____, resumed at ____, downstream call ____ | |
| No credential material observable | log lines containing the JWT prefix eyJ in the window ____ (expect 0); audit and HTTP responses checked ____ | |
| Ungranted scope at the realm (scope removed in the realm, kept in `AGENT_CLIENT_SCOPES`) | `authority-unavailable{federation-grant-missing}` ____; Entra sign-ins for it ____ (expect 0) | |

---

## 10. Host end to end, `delegated` authority (runbook §11, §14, §15)

N/A if the delegation leg is dark (§2). Delegated DAG and test capability used: ____ (the code catalog declares every built-in capability `app`; record the `CAPABILITY_AUTHORITY` entry that marks this one `delegated`, ADR 0108: ____).

| Check | Observation | Result |
|---|---|---|
| Run start with matching realm and Entra tokens | admitted Y/N; establishment HTTP ____; custody record holds only ciphertext (kid, iv, ciphertext) Y/N | |
| Positive resource control (delegated: Entra authorizes the user through the agent identity) | Graph call on a resource the initiator can access: HTTP ____ | |
| Negative resource control (delegated) | Graph call on a resource the initiator cannot access, though the agent identity's own grants could: HTTP ____ (expect 403) | |
| Binding negative controls | oid mismatch ____; tid mismatch ____; wrong audience ____; non-allowlisted client ____; missing scope ____; expired ____; no header ____ (each refused before any on-behalf-of: on-behalf-of sign-ins ____ (expect 0)) | |
| HITL suspend and resume through custody | suspended at ____, approved by ____ (a different approver), resumed acting for the initiator Y/N, approver recorded separately Y/N | |
| Cut-off: disable the user | next delegated invocation → parked `awaiting-reauthorization{refused}` Y/N; custody revoked Y/N | |
| Cut-off: revokeSignInSessions | same as above Y/N | |
| Control: password reset does NOT revoke | after reset, the next redeem succeeds Y/N (expected: Y) | |
| Re-authorization notice and status | owner-team notice received Y/N, no credential in it Y/N; `GET /runs/<id>` reauthorization block: reason ____ window ____ until ____ audience ____ tenant ____ scope ____ (audience, tenant and scope equal the manifest's: Y/N) | |
| Re-authorization by the initiator | `POST /runs/<id>/delegation` HTTP ____ (expect 202); resumed at node ____; new custody expiry ____ ≤ run deadline ____ (unchanged) Y/N | |
| Re-authorization by someone else | HTTP ____ refusal ____ (expect `reauthorization-initiator-mismatch`); run stays parked Y/N; audited Y/N | |
| Sync delegated run with refused refresh | HTTP ____ (expect 401 `reauthorization-required`), no `app` fallback Y/N | |
| Teardown | custody key absent after completion / rejection Y/N | |

---

## 11. Latency (NFR-002, NFR-003, SC-011)

### 11.1 Automated suite (host-added time, injected transports)

From the p95 values the acceptance budget tests print (`capability-authority-budget.acceptance.test.ts`, `run-authority-admission-budget.acceptance.test.ts`), run at the host commit in §1:

| Measure | Budget | Observed p95 |
|---|---|---|
| AS-035 cold host-added acquisition, agent-id, `app` | ≤ 10 ms | |
| AS-035 cold host-added acquisition, app-registration, `app` | ≤ 10 ms | |
| AS-035 cold host-added acquisition, delegated | ≤ 10 ms | |
| AS-035 cache hit, zero transport calls | ≤ 5 ms | |
| AS-036 run-start validation through the proxy | ≤ 50 ms | |

### 11.2 Live cold acquisition (operator)

Cold acquisition is the network sequence the host performs on a cache miss, plus the host-added time from §11.1. Measure the network sequence from a machine in the host's network, with the runbook §4 helpers, at least 100 samples per row, then report p95 (nearest rank) as measured + the §11.1 p95.

```sh
# Inputs (identifiers, never secrets in this file): KC_CLIENT / KC_SECRET = the agent's realm client and its Keycloak
# secret (from the secrets source); AGENT_APP = the agent's app id (fallback); BLUEPRINT / AGENT_IDENTITY = the
# blueprint and agent identity ids (Agent ID); DELEGATED_CAPABILITY = a capability scope the deployment declares
# `delegated` and the agent holds in AGENT_CLIENT_SCOPES; USER_TOKEN = a bound user token for the delegated audience.
p95() { sort -n | awk '{v[NR]=$1} END {r=int(NR*0.95); if (r<NR*0.95) r++; print v[r]}'; }
ms() { echo $(( $(date +%s%N) / 1000000 )); }

# Fallback model: realm mint + one Entra request.
for i in $(seq 1 100); do s=$(ms)
  app_token "$AGENT_APP" "$(mint "$KC_CLIENT" "$KC_SECRET" msgraph:sites.read)" https://graph.microsoft.com | jq -e .access_token >/dev/null || echo "sample $i failed" >&2
  echo $(( $(ms) - s )); done | p95

# Agent ID model: realm mint + blueprint exchange (T1) + agent identity request.
for i in $(seq 1 100); do s=$(ms)
  T1=$(t1 "$BLUEPRINT" "$AGENT_IDENTITY" "$(mint "$KC_CLIENT" "$KC_SECRET" msgraph:sites.read)" | jq -r .access_token)
  app_token "$AGENT_IDENTITY" "$T1" https://graph.microsoft.com | jq -e .access_token >/dev/null || echo "sample $i failed" >&2
  echo $(( $(ms) - s )); done | p95

# Delegated on-behalf-of: realm mint (+ T1 under Agent ID) + on-behalf-of; add the §11.1 AS-036 p95 for binding.
for i in $(seq 1 100); do s=$(ms)
  A=$(mint "$KC_CLIENT" "$KC_SECRET" "$DELEGATED_CAPABILITY")
  T1=$(t1 "$BLUEPRINT" "$AGENT_IDENTITY" "$A" | jq -r .access_token)          # fallback: skip this line
  obo "$AGENT_IDENTITY" "$T1" "$USER_TOKEN" | jq -e .access_token >/dev/null || echo "sample $i failed" >&2
  # fallback: replace the obo line with: obo "$AGENT_APP" "$A" "$USER_TOKEN" (the realm assertion $A, not $T1)
  echo $(( $(ms) - s )); done | p95
```

| Path | Target p95 | Samples | Failed samples | Network p95 | + host-added p95 | Cold acquisition p95 | Result |
|---|---|---|---|---|---|---|---|
| Per-agent app registration (fallback) | ≤ 1500 ms | | | | | | |
| Entra Agent ID (two-step) | ≤ 2000 ms | | | | | | |
| Delegated on-behalf-of incl. identity binding | ≤ 2500 ms | | | | | | |

Live latency targets are recorded evidence, not a gate for the feature (NFR-002). Record a miss together with where the time went (realm or Entra), and raise it with the platform owner.

---

## 12. Rotation and rollback rehearsals (runbook §16, §17)

| Rehearsal | Observation | Result |
|---|---|---|
| Keycloak agent client secret rotated | old secret refused ____; new secret mints ____ | |
| Custody keyring rotation | new kid active at ____; a run sealed under the old kid still redeems ____; old kid removed at ____ (≥ custody max later) | |
| Kill switch (Entra leg dark) | boot warning names ____; brokered capability → `authority-unconfigured` ____; Entra sign-ins ____ (expect 0) | |
| Delegation leg dark | new delegated run → `delegation-unconfigured` ____; `app` runs unaffected ____ | |
| Model switch rehearsal (if both models provisioned) | config-only change Y/N; capability and DAG definitions unchanged Y/N; §7 and §8 re-run ____ | |

---

## 13. Sign-off

```
Live verification sign-off

Operator:                  __________
Date (UTC):                __________
Tenant / deployment:       __________ / __________
Selected model:            agent-id / app-registration         (runbook §3 updated: Y/N)
Spike S1 to S7:            ____    D8 a ____ b ____ c ____ d (interval) ____
Realm R-1 to R-8:          ____    (R-7, R-8: the full-scope pin and the `teams` mapper)    broker tokens after purge: ____
Zero secrets / certificates on every identity:   CONFIRMED / FAILED
Exchange scoping by RBAC for Applications only:  CONFIRMED / FAILED
Resource controls (positive AND negative):       ____
Federation matching + sign-in attribution:       ____
App path (agent-origin, user-origin, HITL resume): ____
Delegated path (or N/A, leg dark):               ____
Latency p95 (fallback / Agent ID / delegated; targets in §11): ____ / ____ / ____
Overall:                   PASS / PASS-with-documented-exceptions / BLOCKED
Exceptions and follow-ups: __________
Runbook §1 status rows updated to Live-verified (list): __________
```

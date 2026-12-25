# Fugue Host — Identity Chain Sequence

This document shows which token carries which identity at each hop of the three
capability chains, and which trust boundary each hop crosses:

- the **agent chain**: a run started with a team or admin token, with no human
  initiator;
- the **`app` user-origin chain**: a run started by a human (realm JWT) whose
  capabilities are all `app` mode;
- the **`delegated` user-origin chain**: a run started by a human whose DAG
  requires at least one `delegated` capability.

For each token, the [token register](#token-register) gives the issuer,
subject, authorized party, audience, holder and verifier. The per-hop tables
under each chain repeat those six fields for every token at that hop.

Decision records: ADRs 0093 (per-agent Entra identity), 0094 (per-capability
authority mode, no user token exchange), 0095 (delegated continuation and
run-bound custody), 0096 (the framework park seam), 0097 (run-bound
authority), 0098 (realm assertion mint with the `entra-exchange` scope), 0099
(two-pass run-start admission), 0100 (the delegated user token contract), 0105
(resume-time authority drift), 0106 (a delegated capability requests exactly the
permissions its catalog entry names), 0107 (unattended runs act under `app`
authority; delegation is never standing), 0108 (a deployment sets a
capability's authority mode with `CAPABILITY_AUTHORITY`), 0109 (one command
onboards a delegating agent in Entra), 0110 (a browser starts a delegated run
with the user's Entra token, acquired silently), 0111 (a Conditional Access
claims challenge reaches the client, parsed and bounded) and 0113 (the team
token store keys its digests under a host keyring). The ADRs live in the monorepo's
`docs/adr/` directory, which is not shipped with this package. The inbound
identities are described in [`auth.md`](./auth.md).

## Who acts downstream

| Chain | Principal the downstream resource authorizes | What is recorded about the human |
|---|---|---|
| Agent | The agent's own Entra identity | Nothing: there is no human initiator |
| `app` user-origin | The agent's own Entra identity. The human is recorded for attribution only | The initiator (realm `sub`, Entra `oid` and `tid`) on the run record and on every mint, reuse and refusal audit record. No human token is held, exchanged or forwarded |
| `delegated` user-origin | Entra authorizes the initiator through the agent identity: the on-behalf-of credential is issued to the agent identity for that user, limited to the delegated permissions granted to the agent and to the user's own access | The initiator, as above, and the run-bound refresh credential in custody, sealed and capped by the run deadline |

A run can mix modes. Each capability in a `delegated` run's `app` map still runs
through the agent's own credential, and each capability in its `delegated` map
runs through the on-behalf-of credential. Neither credential can be reached
through the other's handle. `executesAsOf` (`src/domain/run-authority-views.ts`) states
the split, and approval cards print it.

## Trust boundaries

| Id | Boundary | What crosses it |
|---|---|---|
| TB-1 | Caller ↔ host HTTP edge (in multi-tenant deployments, through the supervisor's UDS proxy to the tenant worker; the proxy replaces only `X-Fugue-Tenant`) | TK-0, TK-1, TK-5 as bearer headers |
| TB-2 | Host ↔ realm token endpoint (`KEYCLOAK_TOKEN_URL`, https only, or `<REALM_JWT_ISSUER>/protocol/openid-connect/token`) | The agent client's secret (request), TK-2 (response) |
| TB-3 | Host ↔ Entra token endpoint (`https://login.microsoftonline.com/<ENTRA_TENANT_ID>/oauth2/v2.0/token`) | TK-2 or TK-3 as `client_assertion`, TK-5 and TK-7 as grant inputs. TK-3, TK-4, TK-6, TK-7 and TK-8 in responses. Never a client secret or a certificate |
| TB-4 | Entra ↔ realm (the federation trust) | Entra verifies TK-2 against the realm's published signing keys and a federated credential matching (issuer, subject, audience) |
| TB-5 | Host ↔ signing-key endpoints (the realm JWKS for TK-1, the tenant's discovery/v2.0/keys for TK-5) | Public keys only |
| TB-6 | Host ↔ Redis (custody at rest) | TK-7 as AES-256-GCM ciphertext only, under `fugue:<tenant>:authority:custody:<runId>` |
| TB-7 | Host ↔ the Microsoft 365 resource (Graph `https://graph.microsoft.com`, or Dataverse `https://<DYNAMICS_ORG_HOST>`) | TK-4 or TK-8 as the bearer of one narrowed operation |

Inside the host, nodes never see a token. A node receives an operation-narrowed
handle (`buildGraphHandle`), and the access token exists only inside that
handle's closure. Every credential the host holds in memory is a
`RedactedSecret`, which serializes as `[redacted]`.

## Token register

Placeholders: `<kc-host>` is the realm host, `<tid>` the `ENTRA_TENANT_ID`, and
`<agent>` the agent client a DAG maps to through `AGENT_CLIENT_MAP`.

| Id | Token | Issuer | Subject | Authorized party | Audience | Holder | Verifier |
|---|---|---|---|---|---|---|---|
| TK-0 | Team token (`fug_…`) or `ADMIN_TOKEN`: opaque, not a JWT | The host: `POST /admin/teams` mints team tokens. `ADMIN_TOKEN` comes from the environment | None. It resolves to `{team, label}`, or to `admin` | None | This host only: the digest lives in this tenant's Redis keyspace | The calling service. The host stores only a digest: an HMAC under the host keyring (`FUGUE_TOKEN_STORE_KEYS`, ADR 0113), or SHA-256 on a host without one | Host auth middleware: constant-time compare for admin, digest lookup for team |
| TK-1 | Realm user JWT | `REALM_JWT_ISSUER` (`https://<kc-host>/realms/fugue-platform`) | The realm user (`sub`, recorded as `realmSub`). It also carries `entra_oid`, `entra_tid` (required) and `teams` | The frontend or BFF client that obtained it (`azp`) | Must contain `REALM_JWT_AUDIENCE` (default `fugue-host`) | The caller. The host reads it for one request, keeps only `sub`, `entra_oid` and `entra_tid` as the run's initiator, and drops the token | The host: `createRealmJwtVerifier` checks the signature against the realm JWKS (`REALM_JWKS_URL`, or `<issuer>/protocol/openid-connect/certs`), then `validateRealmJwtClaims` and `authorizeUserRun` run |
| TK-2 | Realm agent assertion, minted by `client_credentials` with `scope="entra-exchange <capability>"` and no `audience` parameter | `REALM_JWT_ISSUER` | The agent client's service-account subject, assigned by the realm (or derivable from the client id with the realm package's predictable-subject option) | The agent client id `<agent>` | Must contain `api://AzureADTokenExchange` (stamped by the `entra-exchange` scope). `scope` must contain `entra-exchange` and the capability | The host, in memory, for one acquisition. A fresh assertion is minted per cache miss, per establishment and per redeem. It is never cached or persisted | The host first runs `inspectFederatedAssertion`, a check of the grants before any Entra egress, not a trust decision. Entra then verifies the signature and matches a federated credential on (issuer, subject, audience): on the blueprint (`agent-id`) or on the agent's own app (`app-registration`) |
| TK-3 | T1: the blueprint-exchange token (`agent-id` model only) | The Entra tenant `<tid>` | Assigned by Entra for the agent identity named in `fmi_path`. Record the observed value in the live-verification evidence | The agent's own blueprint (its `ENTRA_AGENT_BLUEPRINTS` entry) | The token-exchange audience (requested as `api://AzureADTokenExchange/.default`) | The host, in memory, for exactly the one grant it was exchanged for. It is never cached | The Entra token endpoint, when the agent identity presents it as `client_assertion` |
| TK-4 | Entra app access token (`client_credentials` to `<resource>/.default`) | The Entra tenant `<tid>`, in the token version the resource accepts (Graph and Dataverse issue v1 tokens: `https://sts.windows.net/<tid>/`) | The agent identity's (or the agent app's) service principal | The agent identity or agent app: `ENTRA_AGENT_IDENTITIES[<agent>]` (appid or `azp`) | `https://graph.microsoft.com` or `https://<DYNAMICS_ORG_HOST>`. It carries the application permissions (`roles`) granted to that identity | The host's boot-scoped app access cell, keyed (Entra identity, `app`, capability), in memory until shortly before `expires_in`. It is revealed only into the narrowed handle's closure | The resource. It authorizes the agent identity's application permissions, bounded by `Sites.Selected`, RBAC for Applications in Exchange, and the identity's Dataverse application-user role |
| TK-5 | Entra user token, presented in `X-Fugue-Delegated-Authorization: Bearer …` | `https://login.microsoftonline.com/<tid>/v2.0` (`ver` must be `2.0`) | The human. The binding reads `oid` and `tid`, never the pairwise `sub` | One of `DELEGATED_CLIENT_APPS` (`azp`) | `delegatedAudienceFor`: the agent's own blueprint client id (`agent-id`) or the agent's own app id (`app-registration`). `scp` must contain `DELEGATED_SCOPE` | The caller. The host holds it as a `RedactedSecret` through admission and the one on-behalf-of exchange, then drops it. It is never persisted | The host: `verifyEntraUserToken` checks RS256 against the tenant's keys. `validateEntraUserTokenClaims` then checks, in order: malformed, version, issuer, tenant, audience, client, expired, not-yet-valid, not-delegated, scope (60 s skew). `bindDelegatedPrincipal` requires `oid` and `tid` equal to TK-1's `entra_oid` and `entra_tid`. Entra then validates it as the on-behalf-of `assertion` |
| TK-6 | On-behalf-of access token (establishment) | The Entra tenant `<tid>`, in the resource's token version | The human (`oid`) | The agent identity or agent app | The resource of the first delegated capability the gate passes | The host drops it on receipt. Establishment keeps only TK-7 | None: it is never presented |
| TK-7 | Refresh credential (from on-behalf-of with `offline_access`) | The Entra tenant `<tid>` | The human, bound by Entra to the user and the client | The agent identity or agent app. Only that client, with its own client assertion, can redeem it | Entra's token endpoint (an opaque credential: no readable claims) | Redis custody, sealed under the active kid of `DELEGATED_CUSTODY_KEYS`. The AAD is (run id, agent client, `oid`, `tid`, custody expiry). Written once at establishment, and replaced only by a re-authorization's fenced commit, or by the revoked marker (no ciphertext) after Entra refuses a redeem. The TTL is the custody expiry, at most `DELEGATED_CUSTODY_MAX_SEC` and never past the run deadline. Deleted at every terminal state. Plaintext exists only inside the cipher and the redeem request body | The Entra token endpoint, at every redeem. Entra evaluates the account state, revoked sign-in sessions and Conditional Access on each refresh |
| TK-8 | Delegated access token (redeemed from TK-7) | The Entra tenant `<tid>`, in the resource's token version | The human (`oid`) | The agent identity or agent app | The capability's own resource, requested as `<resource>/<permission>` for each admitted permission, never `<resource>/.default` (ADR 0106) | The run-scoped delegated access cell, keyed (Entra identity, `delegated`, `oid`, capability), in memory. It dies with the run, and is revealed only into the narrowed handle's closure. A refresh credential in the redeem answer is never read | The resource. It authorizes the human through the agent identity: the delegated permissions granted to the agent, limited to what the user may access |

The values Entra stamps into T1 and into resource tokens (exact `sub` formats,
the v1 or v2 issuer a resource receives) come from Entra, not from this code.
The operator records the observed values during live verification.

## Agent chain

The run is started by a service holding a team token (or by an admin). There is
no human, so the run's authority is `agent{agentClientId, access}`. Every
brokered capability runs in `app` mode. A DAG that requires a `delegated`
capability is refused at run start (`delegated-capability-requires-user`),
before any node runs, any concurrency slot is taken, or any token leaves the
host.

```mermaid
sequenceDiagram
  box Caller
    participant C as Service or scheduler
  end
  box Fugue host (one team)
    participant H as HTTP edge and admission
    participant N as Node and capability authority
  end
  box fugue-platform realm
    participant K as Realm token endpoint
  end
  box Entra tenant
    participant E as Entra token endpoint
  end
  box Microsoft 365
    participant R as Graph or Dataverse
  end
  C->>H: A1 POST /dags/{id}/run with Bearer TK-0 (team token)
  H->>H: digest lookup, canAccessDag, planRunAuthority gives agent{agentClientId, app access}
  N->>N: routeRequirement gives app, gateAdmitted checks AGENT_CLIENT_SCOPES, identityOf resolves the Entra identity
  N->>K: A2 client_credentials as the agent client, scope "entra-exchange {capability}"
  K-->>N: TK-2 realm agent assertion
  N->>N: inspectFederatedAssertion checks aud and both scope grants
  alt ENTRA_IDENTITY_MODEL = agent-id
    N->>E: A3 client_credentials as the agent's blueprint, client_assertion TK-2, fmi_path {agent identity}
    E-->>N: TK-3 (T1)
    N->>E: A4 client_credentials as the agent identity, client_assertion TK-3, scope {resource}/.default
  else ENTRA_IDENTITY_MODEL = app-registration
    N->>E: A4 client_credentials as the agent's app, client_assertion TK-2, scope {resource}/.default
  end
  E-->>N: TK-4 app access token, cached in the app access cell
  N->>R: A5 one narrowed operation with Bearer TK-4
  R-->>N: result, authorized for the agent identity
```

Each refusal before A2 is decided with zero egress and audited where it has a
federation subject. The refusals are: an unassigned scope (`policy-refusal`), a
Dynamics capability with no `DYNAMICS_ORG_HOST`, a dark Entra or realm leg
(`authority-unavailable{authority-unconfigured}`), and a capability the run was
not admitted with (`capability-not-admitted`). A realm answer missing either
grant or the exchange audience is `authority-unavailable{federation-grant-missing}`,
before any Entra egress.

| Hop | Boundary | Token | Issuer | Subject | Authorized party | Audience | Holder | Verifier |
|---|---|---|---|---|---|---|---|---|
| A1 | TB-1 | TK-0 team token | Host | None (team) | None | This host | Service, host for one request | Host auth middleware |
| A2 | TB-2 | TK-2 (returned) | Realm | Agent service account | `<agent>` | `api://AzureADTokenExchange` | Host, one acquisition | Host inspection, then Entra (TB-4) |
| A3 (`agent-id`) | TB-3 | TK-2 (presented) | Realm | Agent service account | `<agent>` | `api://AzureADTokenExchange` | Host | Entra: the agent's blueprint's federated credential |
| A3 (`agent-id`) | TB-3 | TK-3 (returned) | Entra `<tid>` | Agent identity (Entra-assigned) | Blueprint | Token-exchange audience | Host, one grant | Entra, at A4 |
| A4 | TB-3 | TK-3 (`agent-id`) or TK-2 (`app-registration`), presented | See A3 / A2 | See A3 / A2 | See A3 / A2 | See A3 / A2 | Host | Entra: the agent's federated credential (`app-registration`) or T1 (`agent-id`) |
| A4 | TB-3 | TK-4 (returned) | Entra `<tid>` | Agent identity's service principal | Agent identity or app | Resource | Host app access cell | Resource, at A5 |
| A5 | TB-7 | TK-4 (presented) | Entra `<tid>` | Agent identity's service principal | Agent identity or app | Resource | Narrowed handle closure | Graph or Dataverse |

## `app` user-origin chain

A human signs in to the `fugue-platform` realm (federated from Entra) and starts
the run with the realm JWT. The run's authority is
`user-app{agentClientId, initiator, access}`. Every downstream token is the
agent's own, exactly as in the agent chain: **the downstream principal is the
agent identity, and the human is recorded for attribution only.** The realm JWT
is dropped after the request. Zero user-token exchanges occur, so a run that
outlives the realm JWT, or resumes after a HITL suspension, needs no user token:
attribution comes from the durable run record.

```mermaid
sequenceDiagram
  box Caller
    participant C as BFF or frontend for a signed-in human
  end
  box Fugue host (one team)
    participant H as HTTP edge and admission
    participant N as Node and capability authority
  end
  box fugue-platform realm
    participant J as Realm JWKS
    participant K as Realm token endpoint
  end
  box Entra tenant
    participant E as Entra token endpoint
  end
  box Microsoft 365
    participant R as Graph or Dataverse
  end
  C->>H: B1 POST /dags/{id}/run with Bearer TK-1 (realm user JWT)
  H->>J: B2 fetch the realm signing keys (cached)
  J-->>H: public keys
  H->>H: verify the signature, validateRealmJwtClaims, authorizeUserRun (teams claim)
  H->>H: planRunAuthority gives user-app{agentClientId, initiator{realmSub, oid, tid}, app access}. TK-1 is dropped
  Note over H,N: From here the hops are the agent chain's A2 to A5, unchanged
  N->>K: B3 client_credentials as the agent client, scope "entra-exchange {capability}"
  K-->>N: TK-2 (its subject is the agent, never the human)
  N->>E: B4 TK-2 (or T1 under agent-id) as client_assertion, scope {resource}/.default
  E-->>N: TK-4 issued to the agent identity
  N->>N: audit record with the agent client, Entra identity, mode app and initiator{realmSub, oid, tid}
  N->>R: B5 one narrowed operation with Bearer TK-4
  R-->>N: result, authorized for the agent identity
```

| Hop | Boundary | Token | Issuer | Subject | Authorized party | Audience | Holder | Verifier |
|---|---|---|---|---|---|---|---|---|
| B1 | TB-1 | TK-1 realm user JWT | Realm | The human (`sub`), with `entra_oid` and `entra_tid` | Frontend or BFF client | `REALM_JWT_AUDIENCE` | Caller, host for one request | Host (signature, claims, `authorizeUserRun`) |
| B2 | TB-5 | None: public keys | Realm | — | — | — | Host key cache | — |
| B3 | TB-2 | TK-2 (returned) | Realm | Agent service account | `<agent>` | `api://AzureADTokenExchange` | Host, one acquisition | Host inspection, then Entra (TB-4) |
| B4 | TB-3 | TK-2 or TK-3 (presented), TK-4 (returned) | As A3 and A4 | Agent (never the human) | Agent identity or app | Resource | Host app access cell | Entra, then the resource |
| B5 | TB-7 | TK-4 (presented) | Entra `<tid>` | Agent identity's service principal | Agent identity or app | Resource | Narrowed handle closure | Graph or Dataverse |

No token in this chain carries the human. The human appears only in the run
record and the audit records, as `initiator{realmSub, oid, tid}`.

## `delegated` user-origin chain

The DAG requires at least one `delegated` capability, so the run's authority is
`user-delegated{agentClientId, initiator, access, delegation}`. The request
carries two tokens from the same person: the realm JWT (inbound identity) and
an Entra user token audienced to the agent's own blueprint (`agent-id`) or to
the agent's own app (`app-registration`). The host verifies both and binds them
on equal `oid` and `tid`. Then, once, before the run executes, the agent
identity performs one on-behalf-of exchange with `offline_access`, and the
refresh credential is sealed into custody. **Entra authorizes the user through
the agent identity**: every delegated access token is issued to the agent
identity on behalf of the initiator.

### Admission and establishment

```mermaid
sequenceDiagram
  box Caller
    participant C as BFF or frontend for a signed-in human
  end
  box Fugue host (one team)
    participant H as HTTP edge and admission
    participant L as Run-authority lifecycle
  end
  box Deployment data store
    participant S as Redis custody
  end
  box fugue-platform realm
    participant K as Realm token endpoint
  end
  box Entra tenant
    participant P as Tenant signing keys
    participant E as Entra token endpoint
  end
  C->>H: C1 POST /dags/{id}/run with Bearer TK-1 and X-Fugue-Delegated-Authorization Bearer TK-5
  H->>H: verify TK-1 as in B1 and B2
  H->>H: pass 1 planRunAuthority gives a verify-delegated step (tenant, audience, clients, scope)
  H->>P: C2 fetch the tenant's discovery/v2.0/keys (cached)
  P-->>H: public keys
  H->>H: RS256 signature, validateEntraUserTokenClaims, bindDelegatedPrincipal (oid and tid equal)
  H->>L: admitted run with the verified grant (TK-5 as a RedactedSecret)
  L->>K: C3 client_credentials as the agent client, scope "entra-exchange {first delegated capability}"
  K-->>L: TK-2
  opt ENTRA_IDENTITY_MODEL = agent-id
    L->>E: C4 blueprint exchange with TK-2 and fmi_path {agent identity}
    E-->>L: TK-3 (T1)
  end
  L->>E: C5 jwt-bearer on_behalf_of as the agent identity or app, client_assertion TK-2 or TK-3, assertion TK-5, scope {resource}/{permission} per catalog permission, plus offline_access (ADR 0106)
  E-->>L: TK-6 access token (dropped) and TK-7 refresh credential
  L->>L: open the delegation window (run deadline fixed once), seal TK-7 with AES-256-GCM under the binding AAD
  L->>S: C6 put the sealed TK-7 once, TTL equal to the custody expiry
  S-->>L: stored
  L->>L: TK-5 and the plaintext TK-7 are dropped. The run executes
```

An answer from C5 without a refresh credential means `offline_access` was not
granted, and nothing is written to custody. Every establishment failure
returns to the lifecycle, which releases the run.

### Delegated node invocation

```mermaid
sequenceDiagram
  box Fugue host (one team)
    participant N as Node and capability authority
    participant X as Run custody cell
  end
  box Deployment data store
    participant S as Redis custody
  end
  box fugue-platform realm
    participant K as Realm token endpoint
  end
  box Entra tenant
    participant E as Entra token endpoint
  end
  box Microsoft 365
    participant R as Graph or Dataverse
  end
  N->>N: routeRequirement gives delegated. On a miss in the run's delegated access cell, ask the custody cell
  X->>S: C7 get custody under custodyBindingOf(run)
  S-->>X: sealed TK-7
  X->>X: open with the binding AAD (any other run, agent, user or expiry fails to open)
  X->>K: C8 client_credentials as the agent client, scope "entra-exchange {capability}"
  K-->>X: TK-2
  opt ENTRA_IDENTITY_MODEL = agent-id
    X->>E: blueprint exchange with TK-2, giving TK-3 (T1)
  end
  X->>E: C9 refresh_token grant as the agent identity or app, client_assertion TK-2 or TK-3, refresh_token TK-7, scope {resource}/{permission} per the capability's admitted permissions
  alt Entra issues
    E-->>X: TK-8 delegated access token (a refresh credential in the answer is never read)
    X-->>N: TK-8, cached in the run's delegated access cell
    N->>R: C10 one narrowed operation with Bearer TK-8
    R-->>N: result, authorized for the initiator through the agent identity
  else Entra refuses the refresh
    E-->>X: refusal
    X->>S: mark custody revoked (guarded on the bytes read)
    X-->>N: authority-unavailable{reauthorization-required{refused}}, never an app fallback
  end
```

A HITL run that meets `reauthorization-required` (Entra refused C9 above, or
C7 found no custody the cell can redeem; its reason is a
`ReauthorizationReason`, whose set is listed in its doc comment in
[CT-2](../src/domain/capability-authority-contract.ts) and in the monorepo's
CONTEXT.md Re-authorization entry)
parks at that node in `awaiting-reauthorization`. The owner
team is notified, and `GET /runs/:runId` shows what to present and until when.
A synchronous run fails with the typed re-authorization-required error (HTTP
401). Custody is deleted at every terminal state. A run evicted while awaiting
re-authorization loses its custody by TTL.

### Re-authorization

The run's recorded initiator, and nobody else, presents fresh tokens to
`POST /runs/:runId/delegation`: TK-1 in `Authorization`, TK-5 in
`X-Fugue-Delegated-Authorization`. The host repeats C2's checks, requires `oid`
and `tid` equal to the recorded initiator, and repeats C3 to C5. It then
commits the run record and the new custody in one write fenced on the record's
bytes (`setAllIfValues`), so either both land or neither does. The new custody
window never extends the run deadline. On success the run resumes at the
parked node. If another presentation committed first, the answer is 409
`run-not-awaiting-reauthorization`.

When Entra refuses C9 with a Conditional Access claims challenge, the parked
run's open awaiting block names `claims`: the claims the fresh TK-5 must carry,
parsed and bounded by `parseClaimsChallenge`, never Entra's text (ADR 0111). A
re-authorization whose repeated C5 is refused with a challenge answers 403
`delegation-not-established{refused}` naming `claims`, and the run stays parked.
The client requests TK-5 with those claims, so Entra prompts only for the
missing step.

| Hop | Boundary | Token | Issuer | Subject | Authorized party | Audience | Holder | Verifier |
|---|---|---|---|---|---|---|---|---|
| C1 | TB-1 | TK-1 realm user JWT | Realm | The human (`sub`, `entra_oid`, `entra_tid`) | Frontend or BFF client | `REALM_JWT_AUDIENCE` | Caller, host for one request | Host |
| C1 | TB-1 | TK-5 Entra user token | Entra `<tid>` v2.0 | The human (`oid`, `tid`) | One of `DELEGATED_CLIENT_APPS` | The agent's own blueprint (`agent-id`) or the agent's app (`app-registration`) | Caller. The host holds it through C5, then drops it | Host (signature, claims, binding), then Entra at C5 |
| C2 | TB-5 | None: public keys | Entra | — | — | — | Host key cache | — |
| C3 | TB-2 | TK-2 (returned) | Realm | Agent service account | `<agent>` | `api://AzureADTokenExchange` | Host, one establishment | Host inspection, then Entra (TB-4) |
| C4 (`agent-id`) | TB-3 | TK-3 (returned) | Entra `<tid>` | Agent identity (Entra-assigned) | Blueprint | Token-exchange audience | Host, one grant | Entra, at C5 |
| C5 | TB-3 | TK-2 or TK-3 and TK-5 (presented) | As above | Agent (client assertion), the human (assertion) | As above | As above | Host | Entra |
| C5 | TB-3 | TK-6 (returned) | Entra `<tid>` | The human (`oid`) | Agent identity or app | First delegated capability's resource | Dropped on receipt | None |
| C5 | TB-3 | TK-7 (returned) | Entra `<tid>` | The human, bound to the agent client | Agent identity or app | Entra token endpoint (opaque) | Host, until C6 | Entra, at C9 |
| C6 | TB-6 | TK-7 (sealed) | Entra `<tid>` | The human | Agent identity or app | Entra token endpoint | Redis custody, ciphertext only | Entra, at C9 |
| C7 | TB-6 | TK-7 (sealed, read back) | Entra `<tid>` | The human | Agent identity or app | Entra token endpoint | Custody cell, opened in memory for one redeem | Host cipher (AAD binding), then Entra |
| C8 | TB-2 | TK-2 (returned) | Realm | Agent service account | `<agent>` | `api://AzureADTokenExchange` | Host, one redeem | Host inspection, then Entra (TB-4) |
| C9 | TB-3 | TK-2 or TK-3 and TK-7 (presented) | As above | Agent (client assertion), the human (refresh) | Agent identity or app | As above | Host | Entra (account state, revoked sessions, Conditional Access) |
| C9 | TB-3 | TK-8 (returned) | Entra `<tid>` | The human (`oid`) | Agent identity or app | The capability's resource | Run-scoped delegated access cell | Resource, at C10 |
| C10 | TB-7 | TK-8 (presented) | Entra `<tid>` | The human (`oid`) | Agent identity or app | Resource | Narrowed handle closure | Graph or Dataverse, authorizing the user through the agent identity |

## Approval does not lend authority

A HITL approval (`POST /runs/:runId/approve`, or a Teams card verified by the
Bot Framework token) records the approver beside the decision in one
first-writer-wins write. It never changes the run's authority. A `delegated`
run keeps acting on behalf of its original initiator, whoever approves, and
`app` capabilities keep running as the agent identity. The Bot Framework token
authenticates the click at TB-1. It never reaches a capability hop.

## Status

| Chain | Implemented | Configured | Deployed | Live-verified |
|---|---|---|---|---|
| Agent | Yes, in this package (`capability-authority.ts`, `realm-assertion-mint-http.ts`, `entra-agent-id-authority.ts`, `entra-app-registration-authority.ts`; decided by `capability-authority.acceptance.test.ts`) | When `REALM_JWT_ISSUER`, `KEYCLOAK_AGENT_CLIENT_CREDENTIALS`, `AGENT_CLIENT_MAP`, `AGENT_CLIENT_SCOPES`, `ENTRA_TENANT_ID`, `ENTRA_IDENTITY_MODEL`, `ENTRA_AGENT_IDENTITIES` (and `ENTRA_AGENT_BLUEPRINTS` under `agent-id`) are set. A missing leg stays dark and fail-closed, with one boot warning | No evidence recorded | No: test-tenant functional run only, of its hops A2 to A5, which the `app` user-origin chain shares (see the note below) |
| `app` user-origin | Yes (`src/domain/run-authority.ts`, `realm-jwt-verifier.ts`, plus the agent chain; decided by `user-run-attribution.acceptance.test.ts`) | As the agent chain | No evidence recorded | No: test-tenant functional run only (see the note below) |
| `delegated` user-origin | Yes (`entra-user-token-verifier.ts`, `delegation-establishment.ts`, `run-custody-cell.ts`, `custody-cipher.ts`, `delegated-custody-store-redis.ts`; decided by `run-authority-admission.acceptance.test.ts`, `delegated-continuation.acceptance.test.ts` and `run-reauthorization.acceptance.test.ts`). The code catalog declares every built-in capability `app`; a deployment marks one `delegated` with `CAPABILITY_AUTHORITY` (ADR 0108), or an embedder passes a data catalog (`HostDeps.capabilityCatalog`) | As the agent chain, plus `DELEGATED_CUSTODY_KEYS`, `DELEGATED_CLIENT_APPS`, `DELEGATED_SCOPE` (`DELEGATED_CUSTODY_MAX_SEC` optional), and `CAPABILITY_AUTHORITY` marking the capability `delegated` | No evidence recorded | No: test-tenant functional run only, with `examples/delegated-frontend` too, re-authorization of a parked run included (see the note below) |

The automated suite proves these chains with injected transports. A
Live-verified cell that reads "test-tenant functional run only" means the kit
in `examples/live-e2e`, and any other kit the cell names
(`examples/delegated-frontend`), ran that chain over the wire against a
throwaway realm and a test tenant, with the results in each kit's README. That is a functional test of the code, not live verification
of a deployment, and no evidence record exists for it. Live verification against the
target tenant and realm, including the T1 and resource-token claim values
flagged above, is the operator's job. The procedure and the evidence template are in the
monorepo's runbooks: docs/runbooks/entra-fugue-agents-provisioning.md and
docs/runbooks/identity-live-verification-evidence.md.

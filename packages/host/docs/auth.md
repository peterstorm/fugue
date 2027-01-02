# Fugue Host — Authentication & Authorization

## Overview

Each Fugue Host instance serves one team. Inbound requests authenticate with a bearer token in one of three tiers:

| Tier | Source | Purpose |
|------|--------|---------|
| **Admin** | `ADMIN_TOKEN` env var | Platform ops: team provisioning, monitoring, full access |
| **User (OIDC)** | `fugue-platform` realm JWT (`REALM_JWT_ISSUER` / `REALM_JWT_AUDIENCE`) | Human-initiated runs. The verified user is recorded on the run as its **initiator** (realm subject, Entra object id, tenant). What the run may do downstream is decided per capability by its authority mode (see [Agent identity and authority modes](#agent-identity-and-authority-modes)) |
| **Team** | Generated via `POST /admin/teams` | Application credential: what services use to call DAGs |

This separation ensures applications never hold the admin key. A leaked team token can be revoked without restarting the host.

Downstream, **only an agent's own identity federates into Entra**. Each agent client has its own Entra identity; the human who started a run never becomes a downstream principal of an `app` capability, and a `delegated` capability reaches the resource only through the agent identity.

**Decisions.** This model is governed by ADR 0093 per-agent Entra identity, which supersedes ADR 0055 (one shared `fugue-agents` Entra app), and ADR 0094 per-capability authority mode with no user token exchange, which partially supersedes ADR 0056 (one federated credential per agent-type realm client on the shared app, matched by that client's own service-account assertion) and ADR 0058 (the user path that carried the inbound user's subject token downstream). The rest of the identity model is decided in:

- ADR 0095 delegated continuation through run-bound custody
- ADR 0096 durable park on a caller-classified node failure
- ADR 0097 run-bound authority
- ADR 0098 realm assertion mint with the `entra-exchange` scope
- ADR 0099 two-pass run-start admission
- ADR 0100 the delegated user token contract
- ADR 0101 the `authority-unavailable` taxonomy
- ADR 0102 the approval record
- ADR 0103 a doc-lint over the identity docs (`scripts/check-identity-docs.ts`): it checks their structure, wording and evidence links (status matrix, banned claims, live-verification evidence), not that they agree with the code
- ADR 0104 identity ports in `packages/host/src/domain/port/`
- ADR 0105 resume-time authority drift
- ADR 0106 a delegated credential carries exactly its catalog entry's permissions
- ADR 0107 unattended runs act under app authority; delegation is never standing
- ADR 0108 `CAPABILITY_AUTHORITY` sets a capability's mode by configuration
- ADR 0109 one-command onboarding of a delegating agent (`fugue-onboard-agent`)
- ADR 0110 browser clients acquire the delegated user token silently ([Browser clients](#browser-clients))

The ADRs live in the monorepo's `docs/adr/` directory, which is not shipped with this package.

What the host stores about a run's initiator and approvers, how long it keeps it, and how it handles the delegated refresh credential is in [`data-handling.md`](./data-handling.md). For the Teams approval, cancellation and Bot Framework endpoints (`POST /runs/:runId/approve`, `POST /runs/:runId/cancel`, `POST /teams/messages`), see [`hitl-teams.md`](./hitl-teams.md).

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                         Request Flow                                         │
│                                                                             │
│  Caller                                                                     │
│  Authorization: Bearer <admin | realm JWT | fug_...>                        │
│  [X-Fugue-Delegated-Authorization: Bearer <Entra user token>]               │
│       │                                                                     │
│       ▼                                                                     │
│  ┌─────────────────────────────────────────────────────────────────────┐   │
│  │ Auth Middleware  (order admin → JWT → team is load-bearing)          │   │
│  │                                                                       │   │
│  │  1. Is it ADMIN_TOKEN?  (constant-time comparison)                   │   │
│  │     → identity = admin  → full access                                │   │
│  │                                                                       │   │
│  │  2. JWT-shaped (a.b.c, not fug_) AND REALM_JWT_ISSUER set?           │   │
│  │     → verify signature against the realm JWKS                        │   │
│  │     → validate claims (iss = realm, aud = REALM_JWT_AUDIENCE, exp,   │   │
│  │       entra_oid and entra_tid present and GUIDs)                     │   │
│  │     → identity = { user, sub, azp, entra{oid, tid}, canRunDag }      │   │
│  │     FAIL CLOSED: any failure → 401/503, never falls through          │   │
│  │     (REALM_JWT_ISSUER unset → JWT-shaped tokens 401)                 │   │
│  │                                                                       │   │
│  │  3. fug_-shaped? → the store digests it → Redis lookup               │   │
│  │     (not fug_-shaped → 401, no lookup)                               │   │
│  │     → identity = { team, label }  → team-scoped access              │   │
│  │                                                                       │   │
│  │  4. Not found → 401 Unauthorized                                     │   │
│  └─────────────────────────────────────────────────────────────────────┘   │
│       │                                                                     │
│       ▼                                                                     │
│  ┌─────────────────────────────────────────────────────────────────────┐   │
│  │ DAG access check                                                     │   │
│  │  identity.kind === "admin" → always allowed                          │   │
│  │  identity.team === dag.team → allowed                                │   │
│  │  identity.kind === "user" → the verified `teams` claim must          │   │
│  │    include dag.team (authorizeUserRun) → else 403                    │   │
│  └─────────────────────────────────────────────────────────────────────┘   │
│       │                                                                     │
│       ▼                                                                     │
│  ┌─────────────────────────────────────────────────────────────────────┐   │
│  │ Run-start authority admission (brokered hosts only)                  │   │
│  │  pass 1 (pure): classify every node's `requires` against the         │   │
│  │    capability catalog, decide the run's authority or refuse          │   │
│  │  only if a delegated capability needs it: verify the Entra user      │   │
│  │    token, then pass 2 (pure): claims + oid/tid binding               │   │
│  │  every refusal happens before the HITL fork, a concurrency slot     │   │
│  │    or any downstream egress                                          │   │
│  └─────────────────────────────────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────────────────────────────┘
```

Two listeners run this order: the host's Hono auth middleware (`packages/host/src/http/middleware/auth.ts`) and the supervisor's `Bun.serve` listener (`packages/host/src/http/authenticate-identity.ts`). Each step they share (the admin compare, the JWT-shape pre-filter, realm-JWT authentication and its failure log, the team-token lookup) has one framework-neutral owner in `packages/host/src/http/auth-resolution.ts`, which returns a typed result. Each listener shapes that result into its own answer, a Hono response or a host error.

## Multi-tenant signed-in users

A multi-tenant supervisor finds a team token's tenant from its owning team. A realm user JWT (`kind: "user"`) has no single owning team, so `resolveTenant` resolves it in this order, failing closed to the same non-leaking 404 `tenant-unknown` when no rule matches or several do:

1. **Run target.** For a `/runs/:runId…` request, the supervisor reads each active tenant's run record key (`packages/host/src/adapters/tenant-run-work.ts`) and, when one holds the run, resolves to that tenant if the user's `teams` claim admits its team. An unowned run id does not fall through.
2. **Unique frontend client.** The active tenant whose `keycloakClientMapping.clientId` equals the token's `azp` uniquely, and whose team the user admits. Two tenants sharing a client id make it ambiguous and it resolves to no tenant.
3. **Unique team.** The one active tenant whose team the user's `teams` claim admits.

A user with teams in several tenants can therefore use `/runs/:runId` routes, including the review page's reads and decisions, by run target, and other routes when its frontend client id names one tenant. `/dags` and `/reviews` have no run target and need that unique client id or one matching team. The supervisor serves the review page itself before authentication; the page's API calls carry the reviewer's token and are routed by the run target. The tenant decision is pure over the registry view (`packages/host/src/domain/tenant.ts`); only the run-owner lookup touches Redis.

---

## Status Matrix

Each capability below is reported on four separate axes. **Implemented** means the code is merged in this package and covered by the named tests. **Configured** names the settings that switch it on; nothing below is switched on by a default value except where stated. **Deployed** and **Live-verified** are claims about a running environment and an operator's evidence. This document records neither for any row: every Deployed cell reads "No evidence recorded", and every Live-verified cell reads either that or "No: test-tenant functional run only" (below). A Live-verified cell that reads "No: test-tenant functional run only" means the row's path was exercised on a test tenant only, with the kit in `examples/live-e2e` unless the cell names another (the browser check in `examples/delegated-frontend`), and the kit's README holds the results. That is a functional test of the code, not live verification of a deployment: it is never entered in the evidence template, so no evidence record exists for it. An operator records live evidence in a filled copy of the evidence template, `docs/runbooks/identity-live-verification-evidence.md` in the monorepo. That template is its own file, a companion of the provisioning runbook `docs/runbooks/entra-fugue-agents-provisioning.md`, and neither is shipped with this package. A row moves to live-verified only when that evidence exists (ADR 0103).

| Capability | Implemented | Configured | Deployed | Live-verified |
|---|---|---|---|---|
| Admin token | Yes (`packages/host/src/http/middleware/auth.ts`, `packages/host/src/http/auth-resolution.ts`; `packages/host/src/__tests__/middleware/auth.test.ts`) | Required: `ADMIN_TOKEN` (≥ 16 chars); the host refuses to boot without it | No evidence recorded | No evidence recorded |
| Team tokens (`fug_`) | Yes (`packages/host/src/http/handlers/admin/`, `packages/host/src/adapters/token-store.ts`) | Always on; tokens are provisioned with `POST /admin/teams` | No evidence recorded | No evidence recorded |
| Realm user JWT inbound, with the Entra principal claims | Yes (`packages/host/src/domain/jwt-validation.ts`, `packages/host/src/adapters/realm-jwt-verifier.ts`; `packages/host/src/__tests__/middleware/auth.test.ts`) | Off until `REALM_JWT_ISSUER` is set (`REALM_JWT_AUDIENCE` defaults to `fugue-host`, `REALM_JWKS_URL` optional) | No evidence recorded | No: test-tenant functional run only (see above) |
| Capability brokering (per-node narrowed handles) | Yes (`packages/host/src/adapters/capability-authority.ts`, `packages/host/src/adapters/run-authority-wiring.ts`; `packages/host/src/__tests__/acceptance/capability-authority.acceptance.test.ts`) | Off until `REALM_JWT_ISSUER` is set; the scope gate is `AGENT_CLIENT_SCOPES`, the DAG-to-agent map `AGENT_CLIENT_MAP` | No evidence recorded | No: test-tenant functional run only (see above) |
| Realm federation assertion mint (`entra-exchange <capability>`) | Yes (`packages/host/src/adapters/realm-assertion-mint-http.ts`, `packages/host/src/domain/federated-assertion.ts`) | `KEYCLOAK_AGENT_CLIENT_CREDENTIALS` plus a token endpoint (`KEYCLOAK_TOKEN_URL`, or derived from `REALM_JWT_ISSUER`) | No evidence recorded | No: test-tenant functional run only (see above) |
| Entra agent identity, `agent-id` model (one blueprint and one agent identity per agent client) | Yes (`packages/host/src/adapters/entra-agent-id-authority.ts`; `packages/host/src/adapters/__tests__/entra-agent-id-authority.test.ts`) | `ENTRA_TENANT_ID`, `ENTRA_AGENT_IDENTITIES`, `ENTRA_IDENTITY_MODEL=agent-id`, `ENTRA_AGENT_BLUEPRINTS` | No evidence recorded | No: test-tenant functional run only (see above) |
| Entra agent identity, `app-registration` model (one app per agent) | Yes (`packages/host/src/adapters/entra-app-registration-authority.ts`; `packages/host/src/adapters/__tests__/entra-app-registration-authority.test.ts`) | `ENTRA_TENANT_ID`, `ENTRA_AGENT_IDENTITIES`, `ENTRA_IDENTITY_MODEL=app-registration` | No evidence recorded | No: test-tenant functional run only (see above) |
| `app` authority mode | Yes (`packages/host/src/domain/capability-catalog.ts`, `packages/host/src/domain/run-authority.ts`; `packages/host/src/__tests__/acceptance/user-run-attribution.acceptance.test.ts`) | Per capability in the catalog; needs the mint and an Entra model wired | No evidence recorded | No: test-tenant functional run only (see above) |
| `delegated` authority mode: run-start verification of the Entra user token | Yes (`packages/host/src/domain/entra-user-token.ts`, `packages/host/src/adapters/entra-user-token-verifier.ts`; `packages/host/src/__tests__/acceptance/run-authority-admission.acceptance.test.ts`) | Per capability in the catalog; needs the Entra leg plus `DELEGATED_CUSTODY_KEYS`, `DELEGATED_CLIENT_APPS`, `DELEGATED_SCOPE` | No evidence recorded | No: test-tenant functional run only (see above) |
| Delegated custody (AES-256-GCM sealed refresh credential in Redis) | Yes (`packages/host/src/adapters/custody-cipher.ts`, `packages/host/src/adapters/delegated-custody-store-redis.ts`, `packages/host/src/adapters/run-authority-lifecycle.ts`; `packages/host/src/__tests__/acceptance/delegated-continuation.acceptance.test.ts`) | As the delegated mode; cap `DELEGATED_CUSTODY_MAX_SEC` (default min(604800, `HITL_RUN_TTL_SEC`)) | No evidence recorded | No: test-tenant functional run only (see above) |
| Re-authorization of a parked HITL run (`POST /runs/:runId/delegation`) | Yes (`packages/host/src/hitl/reauthorize-run.ts`, `packages/host/src/http/handlers/runs.ts`; `packages/host/src/__tests__/acceptance/run-reauthorization.acceptance.test.ts`) | As the delegated mode, plus a HITL transport and queue backend | No evidence recorded | No: test-tenant functional run only, with the browser check in `examples/delegated-frontend` (see above) |
| Resume-time authority drift check | Yes (`packages/host/src/domain/run-authority-drift.ts` `checkAdmittedAuthority`; `packages/host/src/__tests__/acceptance/authority-drift.acceptance.test.ts`) | Always on for brokered HITL runs | No evidence recorded | No evidence recorded |
| Approval recorded with its approver, every attempt audited | Yes (`packages/host/src/hitl/decision.ts`, `packages/host/src/hitl/adapters/decision-store.ts`; `packages/host/src/__tests__/acceptance/hitl-decision-record.acceptance.test.ts`) | On with HITL | No evidence recorded | No evidence recorded |
| Manifest authority block (`GET /dags/:id/manifest`) | Yes (`packages/host/src/http/handlers/manifest.ts`; `packages/host/src/__tests__/handlers/manifest-authority.test.ts`) | Always on | No evidence recorded | No evidence recorded |
| Realm-side prerequisites (`entra_oid`/`entra_tid` user claims, `entra-exchange` optional scope, no user token exchange on agent clients, `storeToken=false` on the Entra IdP) | Not in this repository (Keycloak realm configuration, separate repository) | Realm configuration, deployed before the host | No evidence recorded | No evidence recorded |

---

## Agent Identity and Authority Modes

Every brokered capability declares its **authority mode** in the host's capability catalog (`packages/host/src/domain/capability-catalog.ts`). There is no default mode: a catalog entry without `authority`, or with a mode other than `app` or `delegated`, refuses boot (`capability-catalog-invalid`). The mode is read only from the catalog; a DAG cannot choose it (ADR 0094). A deployment sets a capability's mode, and when delegated its permissions, with `CAPABILITY_AUTHORITY`, applied over the catalog at boot. It can never add a capability or change its resource (ADR 0108).

Every acquisition, whatever its mode, starts the same way. The host asks the realm for the agent's **federation assertion**: a `client_credentials` request as the agent's Keycloak client with `scope="entra-exchange <capability>"` and no `audience` parameter. The host checks that the assertion's `aud` contains `api://AzureADTokenExchange` and its `scope` contains both `entra-exchange` and the capability. If either is missing, or the realm answers `invalid_scope`, the host fails `authority-unavailable{federation-grant-missing}` and makes no Entra request. The realm therefore authorizes each capability at every mint (ADR 0098).

The assertion is then presented to Entra under the agent's own identity, in the deployment's identity model (ADR 0093):

- **`agent-id`**: the agent's own blueprint exchanges the assertion for the agent identity (`fmi_path`), yielding an intermediate token (T1). The grant is then made as the agent identity, authenticating with T1. Each agent client has its own blueprint: Entra issues a blueprint's T1 for any agent identity under it, so a shared blueprint would let one agent's realm credential reach another agent's identity. The host refuses a shared blueprint at boot.
- **`app-registration`**: the agent's own app registration authenticates with the assertion as its `client_assertion`.

No request carries a client secret or a certificate to Entra. The host never performs an RFC 8693 token exchange of a user's token, in the realm or anywhere else.

### The `app` path

An `app` capability is acquired with `client_credentials` to `<resource>/.default` as the agent identity. **The downstream principal is the agent identity; the human is recorded for attribution only.** A user-origin run that uses only `app` capabilities records its initiator (realm subject, Entra object id, tenant) on the run, in its audit records and on its approval cards. That record is attribution only and lends the run no authority. The host never retains, registers or binds the inbound user bearer token for such a run. If the caller sends `X-Fugue-Delegated-Authorization` to a run that delegates nothing, the request is refused with 400 `delegated-token-unexpected`.

### The `delegated` path

A `delegated` capability acts on behalf of the run's initiator: **Entra authorizes the user through the agent identity.** The resource sees the user, and the token is issued to the agent identity. The resource never receives the user's inbound token or a token issued to any other client. The token contract is ADR 0100; continuation through run-bound custody is ADR 0095.

1. **At run start** the caller presents an Entra user token in `X-Fugue-Delegated-Authorization: Bearer <JWT>`, beside the realm JWT in `Authorization`. The host verifies it against the configured tenant's signing keys (`https://login.microsoftonline.com/<tenant>/discovery/v2.0/keys`, RS256 only). The claims are then checked in a fixed order: version `2.0`, issuer `https://login.microsoftonline.com/<tenant>/v2.0`, tenant, audience, authorized party in `DELEGATED_CLIENT_APPS`, `exp` and `nbf` within 60 s, a delegated token, and `scp` containing `DELEGATED_SCOPE` as a whole token. The token's `oid` and `tid` must equal the realm JWT's `entra_oid` and `entra_tid`. A refusal names the failed check, never a claim value.
2. **Establishment** is one on-behalf-of exchange with `offline_access`, made as the agent identity for exactly the **delegated permissions** the first delegated capability's catalog entry names: `<resource>/<permission>` for each, never `<resource>/.default` (ADR 0106). The returned refresh credential is sealed and written once to the run's custody in Redis (see [`data-handling.md`](./data-handling.md#delegated-refresh-credential-custody)). The user token itself is held only as a redacted value in memory and is dropped when establishment returns.
3. **Each delegated mint** reads the custody record, opens it, and redeems it through the agent identity for a resource access credential carrying exactly that capability's delegated permissions, as the run was admitted with them. A redeem never writes a new credential. There is **no fallback to `app` authority**.
4. **When the credential needs its initiator again** (Entra refuses the redeem, or the run's custody cannot be redeemed; the reason is a `ReauthorizationReason`, see [Re-authorization](#re-authorization-hitl-runs)), the mint fails `authority-unavailable{reauthorization-required}`. A synchronous run fails with 401. A HITL run parks `awaiting-reauthorization` at that node until its initiator re-authorizes it (see [Re-authorization](#re-authorization-hitl-runs)) or its deadline passes. The run parks only when every node that failed in that wave failed `reauthorization-required`; if any other node failed for another reason, the run fails with that error instead (ADR 0096).

A `delegated` catalog entry names its permissions (`{"authority": "delegated", "resource": "graph", "permissions": ["Sites.Read.All"]}`); an `app` entry names none, since a client-credentials grant accepts only `.default`. The host refuses to boot on a delegated entry without permissions, an empty or malformed list (whitespace, a leading `.`, or an OpenID Connect scope such as `offline_access`, which it adds itself), or permissions on an app entry. So a delegated credential carries only what its capability declares, whatever else the agent has been consented for at that resource. A built-in capability may name only permissions its handle can use (`DELEGABLE_PERMISSIONS`, ADR 0109): `Mail.Send` or `Mail.Send.Shared` for `msgraph:mail.send`, `Sites.Read.All` or `Sites.Selected` for `msgraph:sites.read`, `user_impersonation` for `dynamics:read`. Any other refuses boot (`permissions-beyond-capability`), from a catalog entry or a `CAPABILITY_AUTHORITY` override alike. A permission the agent is not consented for fails the grant as `unconfigured{delegated-permission-consent}`, at establishment or at a later capability's redeem: an operator fault that fails the run, never a re-authorization the user could not resolve (ADR 0106). The admitted permissions are persisted with the run; a resume slice whose catalog now names different ones fails `authority-changed` (`permissions-changed`).

The audience a delegated user token must carry is the agent's own blueprint client id (`agent-id`) or the agent's own app id (`app-registration`), so a user token for one agent is never usable by another. `GET /dags/:id/manifest` publishes it for each DAG, together with the header name, the tenant, the required scope, and each delegated capability's permissions, which is what the operator consents the agent's blueprint or app for. The client allowlist is not published. The operator does not consent by hand: `fugue-onboard-agent --agent <id> --apply`, run with the host's environment, makes Entra hold exactly what the configuration delegates (the scope, the pre-authorized clients, the consent and, under Agent ID, the blueprint's inheritable permissions), and without `--apply` it reports any difference and exits 3 (ADR 0109; runbook §11).

### Unbrokered hosts

With `REALM_JWT_ISSUER` unset the host brokers no capability. Runs use the boot-scoped static capability set, the user JWT path is disabled, and identity keys that are set are ignored with one boot warning naming them.

---

## Run-Start Admission

On a brokered host every run passes admission after lookup, DAG access and input validation, and before the HITL fork, a concurrency slot or any downstream egress. Admission is two passes (ADR 0099), and the authority it decides is bound to the run for its whole life (ADR 0097). Pass 1 is pure. The host calls the Entra signing-key endpoint only when pass 1 cannot refuse the run statically and a delegated capability needs the token. Refusals take precedence in this order, and each refusal's HTTP status is:

| Refusal | Status | When |
|---|---|---|
| `capability-unknown` | 503 | A requirement in a brokered namespace (`msgraph`, `dynamics`, or any catalog prefix) the catalog does not define; names every such node and capability |
| `agent-client-unmapped` | 503 | The DAG has no agent client in `AGENT_CLIENT_MAP` |
| `delegated-capability-requires-user` | 403 | A delegated capability on a run started by an admin or team token |
| `delegated-token-unexpected` | 400 | The delegated header on a run that delegates nothing |
| `delegation-unconfigured` | 503 | A delegated capability on a host whose delegation leg is dark; names the unset keys |
| `agent-client-unmapped` | 503 | A delegated capability whose mapped agent client the Entra directory (`ENTRA_AGENT_IDENTITIES`) does not hold, so it has no delegated audience. Checked only after the delegation leg, which owns the directory. Boot already refuses a mapped agent with no Entra identity, so this is the fail-closed backstop, never a default audience |
| `delegated-token-required` | 401 | A delegated capability with no delegated header; names the header and the audience |
| `delegated-token-invalid` | 401 | The token fails signature or a claim check; names the check (`malformed`, `signature`, `version`, `issuer`, `tenant`, `audience`, `client`, `expired`, `not-yet-valid`, `not-delegated`, `scope`) |
| `identity-binding-mismatch` | 403 | The Entra token's `oid` or `tid` differs from the realm token's |
| `delegation-not-established` | 403 / 500 / 502 / 503 | Establishment failed (`refused`, `grant-missing` 403; `defect` 500; `federation-rejected` 502; `unreachable`, `unconfigured` 503) |

### Failures during a run

A node's mint failure becomes the node's framework error. `authority-unavailable` maps to HTTP by cause (ADR 0101):

| Cause | Status | Meaning |
|---|---|---|
| `federation-grant-missing` | 403 | The realm did not grant `entra-exchange` or the capability to the agent |
| `capability-not-admitted` | 403 | A brokered capability the run was not admitted with (a DAG changed after admission cannot widen a run) |
| `authority-unconfigured` | 503 | A leg is dark or Entra refused the agent's configuration; names the missing keys |
| `federation-rejected` | 502 | Entra refused the federated assertion: an issuer, subject or audience mismatch, or no federated credential matched it (AADSTS 70021). The cause carries Entra's AADSTS code (`aadsts`, digits only) in the run's persisted failure and in the broker audit record, for the operator; the HTTP body omits it |
| `reauthorization-required` | 401 | The delegated credential needs its initiator again, for a `ReauthorizationReason` (see Re-authorization below) |
| `authority-changed` | 409 | A HITL run resumed after the catalog or brokering changed an admitted capability: its mode changed, it was removed, its resource changed, or a name the run passed through is now brokered. The run fails before any node runs (ADR 0105) |

A 429 or 5xx from the realm or Entra, a timeout or a network failure is `infra-unreachable` (retriable). The host never retries internally.

Every cause above keeps its message and its `details` (scope, agent client, cause) in the answer. An `infra-unreachable` answers 503 with the generic message `An unexpected error occurred`; its detail, which can carry a provider's transport error, goes to the operator log under the run id (ADR 0112).

---

## Token Table

| Token | Issuer | Principal | Audience | Holder | Verifier | Kept |
|---|---|---|---|---|---|---|
| Admin token | Operator | Platform admin | This host | Operator | Host, constant-time compare | `ADMIN_TOKEN` env only |
| Team token (`fug_`) | This host | The team | This host | The team's applications | Host, digest lookup | Digest only, in Redis (HMAC under the host keyring) |
| Realm user JWT | `fugue-platform` realm (`REALM_JWT_ISSUER`) | The user (`sub`), via a frontend client (`azp`); carries `entra_oid`, `entra_tid`, `teams` | `REALM_JWT_AUDIENCE` | Caller | Host: realm JWKS signature, `iss`, `aud`, `exp`, Entra principal claims | Per request; never stored |
| Entra user token (delegated header) | Entra v2.0, configured tenant | The user (`oid`, `tid`), via a client in `DELEGATED_CLIENT_APPS` | The agent's delegated audience | Caller | Host: tenant JWKS (RS256) and claim checks; then Entra at on-behalf-of | Redacted in memory until establishment returns; delegating runs only |
| Federation assertion | `fugue-platform` realm | The agent's Keycloak client | `api://AzureADTokenExchange`, scope `entra-exchange <capability>` | Host, one grant | Host inspection, then Entra (federated credential) | Never kept beyond the grant |
| T1 (`agent-id` model only) | Entra | The agent identity, via the agent's own blueprint | `api://AzureADTokenExchange` | Host, one grant | Entra | Never kept beyond the grant |
| `app` access credential | Entra | The agent identity (app-only) | The resource (Graph, Dynamics) | Host token cell, keyed (agent identity, `app`, capability) | The resource | In memory until expiry |
| Delegated access credential | Entra | The user, through the agent identity | The resource | Run-scoped token cell, keyed (agent identity, `delegated`, user `oid`, capability) | The resource | In memory, for the run's bracket only |
| Delegated refresh credential | Entra | The user and the agent identity | Entra token endpoint | Run custody | Entra, at every redeem | AES-256-GCM ciphertext in Redis, capped, deleted at the run's end ([`data-handling.md`](./data-handling.md)) |

---

## Re-authorization (HITL Runs)

When a delegated mint in a HITL run fails `reauthorization-required`, the run parks `awaiting-reauthorization{nodeId, capability, reason}` with `reason` a `ReauthorizationReason`; the set is listed in the doc comment on that type in [CT-2](../src/domain/capability-authority-contract.ts), and in the monorepo's CONTEXT.md Re-authorization entry. Re-authorization answers every reason alike. Its custody is kept while the window is open. The host sends one `reauthorization-required` notice to the run's owner-team channel (Teams webhook or bot). `GET /runs/:runId` shows the awaiting block: node, capability, reason, `until` (the run deadline) and, while the window is open, what to present and where: the `audience`, `tenant` and `scope` the new Entra user token must carry (the same values the DAG's manifest publishes, so a browser client can request the token from this block alone), the `header` and the `endpoint`. When Entra refused with a Conditional Access claims challenge, the open block also names `claims`: the claims the new token must carry, parsed and bounded by `parseClaimsChallenge`, never Entra's text (ADR 0111). When the host cannot name an audience (the agent left the Entra directory, or the delegation leg is dark), `audience` is that gap's `{kind}` and no tenant or scope is shown. Neither the block nor the notice carries credential material.

The run's **initiator** re-authorizes with `POST /runs/:runId/delegation`, presenting a fresh realm JWT and a fresh Entra user token in `X-Fugue-Delegated-Authorization`. Both must pass every run-start check, and the `oid` and `tid` must equal the recorded initiator's. The host then performs a fresh on-behalf-of exchange and replaces the run's custody and record in one guarded write. The run resumes at the parked node. Answers:

| Answer | When |
|---|---|
| 202 `{status: "reauthorized"}` | Accepted; the run is woken |
| 403 `reauthorization-initiator-mismatch` | Not the recorded initiator (`identity`, `oid` or `tid`) |
| 410 `reauthorization-window-closed` | Under one second of the run deadline left |
| 401 `reauthorization-token-required` / `delegated-token-invalid` | Header missing or token refused |
| 503 `delegation-unconfigured` / `reauthorization-agent-unmapped` | The delegation leg is dark, or the agent left the Entra directory |
| 409 `run-not-awaiting-reauthorization` | Unknown run, not awaiting, or another presentation won first |
| 403 `delegation-not-established{refused}` | Entra refused the fresh on-behalf-of exchange; under Conditional Access it names `claims` (present again with a token carrying them) |

Re-authorization never extends the run's deadline, which is fixed when custody is first established. The new custody gets a fresh window capped at `DELEGATED_CUSTODY_MAX_SEC` and never beyond that deadline. A parked run whose deadline passes is settled `failed` and its custody deleted. Every call is audited (`delegation-reauthorization`). A synchronous run never parks; it fails with 401.

---

## Browser Clients

A browser frontend gets the delegated header's Entra user token with `@fuguejs/delegation-client`, a separate package of the monorepo (ADR 0110). It reads what the host publishes and presents one token per agent. Starting a run uses the DAG manifest's `delegatedHeader`; re-authorizing uses the run's awaiting block. With MSAL.js the frontend gets that token without a prompt whenever Entra already knows the user. The package's core is pure and parses every host answer with a schema. It never sends a token to an endpoint other than the host's own `/runs/<id>/delegation`, and it never returns a token issued to an Entra account other than the one the realm token names in `entra_oid` and `entra_tid`.

- **A realm that brokers Entra** (an Entra identity provider in Keycloak, importing `oid` to `entra_oid` and `tid` to `entra_tid`, `storeToken` off). The employee signs in to the frontend once, at Entra, through Keycloak. That leaves an Entra session in the browser, so MSAL gets each agent's token silently. The first token comes through a hidden iframe (`ssoSilent`), and every later one from MSAL's cache. No Entra page is shown after sign-in.
- **Blocked third-party cookies** (Safari, Firefox's strict mode, Chrome with the setting on). The hidden iframe gets no session cookie. The fallback the frontend chose then costs one top-level redirect to Entra, where the cookie is first-party, and Entra answers it without a page. MSAL's cache serves the rest of the browser session.
- **A realm that does not broker Entra.** The browser has no Entra session, so the first delegated run costs one interactive Microsoft sign-in, by redirect or popup. MSAL's refresh token serves every agent after it. The realm must still carry each user's `entra_oid` and `entra_tid`.
- **Re-authorization** always asks Entra for a new token, never one MSAL holds from before. When Entra revoked the user's sessions, that means an interactive sign-in.
- **Conditional Access step-up** (ADR 0111). When a policy on the downstream resource needs a step the user's token lacks (MFA, an authentication context), Entra refuses on-behalf-of or refresh with a claims challenge. The host hands it back parsed and bounded: in a run start's or re-authorization's 403 `delegation-not-established{refused}` (`details.refusal.claims`), and in a parked run's open block (`claims`). The client asks MSAL for a token with those claims, so Entra prompts for exactly the missing step, and starts or presents once more. A second refusal is reported as the host answered it.

The frontend's Entra application is a single-page application client listed in `DELEGATED_CLIENT_APPS`. `fugue-onboard-agent` pre-authorizes it on every delegating agent's scope, so no consent page appears. The host sends no CORS headers, so serve the frontend from the host's origin, or proxy `/dags` and `/runs` to the host from the frontend's own origin.

---

## Approvals

A HITL decision and its approver are written as one value in one first-writer-wins write (ADR 0102). An accepted decision cannot exist without its approver. The approver is a realm user (realm subject and Entra principal), a team token, the admin, a Teams user (Entra object id), or a Telegram user (Telegram user id), and the decision records which channel it came from. An HTTP approval may also carry an optional `actedBy` attribution beside the approver; it is display and audit text, not authentication, and authorization and duplicate checks still use the authenticated identity. Every attempt is audited as `hitl-decision` with its outcome (`accepted`, `duplicate`, `not-pending`, `unauthorized`). The review card and the accepted record state the principal the gated step will act as: the agent, and for a delegating run the initiator it acts on behalf of and for which capabilities. Approval lends no authority: approving a step does not change whose authority it runs under. Anyone who may decide a run may withdraw it with `POST /runs/:runId/cancel`, authorized against the run's owning team like an approval; each attempt is audited as `hitl-cancel` (`accepted`, `duplicate`, `already-ended`, `unauthorized`, `run-unknown`) with the authenticated approver and optional `actedBy`. A terminal run accepts neither a decision nor a cancellation.

---

## Identity Configuration

| Key | Leg | Meaning |
|---|---|---|
| `REALM_JWT_ISSUER` | Realm | Enables the user JWT path and capability brokering |
| `REALM_JWT_AUDIENCE` | Realm | Required `aud` of realm user JWTs (default `fugue-host`) |
| `REALM_JWKS_URL` | Realm | Optional key-fetch URL (split-horizon); requires `REALM_JWT_ISSUER` |
| `REVIEW_PAGE_CLIENT_ID` | Realm | Optional public client the review page signs reviewers in with (ADR-0124, [`hitl-teams.md`](./hitl-teams.md#the-review-page)); on a multi-tenant supervisor one static page is served before authentication and signed-in users route as above; not a secret |
| `KEYCLOAK_AGENT_CLIENT_CREDENTIALS` | Keycloak | Agent client id → `{clientId, clientSecret}` for the assertion mint (sensitive) |
| `KEYCLOAK_TOKEN_URL` | Keycloak | Optional https token endpoint; else derived from `REALM_JWT_ISSUER` |
| `AGENT_CLIENT_MAP` | Brokering | DAG id → agent client id; an unmapped DAG is refused |
| `AGENT_CLIENT_SCOPES` | Brokering | Agent client id → assigned capabilities; checked before any egress |
| `ENTRA_TENANT_ID` | Entra (presence) | The tenant every agent identity lives in |
| `ENTRA_AGENT_IDENTITIES` | Entra (presence) | Agent client id → Entra application id (GUIDs) |
| `ENTRA_IDENTITY_MODEL` | Entra | `agent-id` or `app-registration`; no default |
| `ENTRA_AGENT_BLUEPRINTS` | Entra | JSON: agent client id → the client id of its own blueprint. Required under `agent-id` (one per mapped agent client, never shared), refused under `app-registration` |
| `DELEGATED_CUSTODY_KEYS` | Delegation (presence) | Custody keyring `{active, keys: {kid: base64 32 bytes}}` (sensitive) |
| `DELEGATED_CLIENT_APPS` | Delegation (presence) | Comma-separated client GUIDs whose user tokens are accepted |
| `DELEGATED_SCOPE` | Delegation (presence) | The one scope a delegated user token must carry |
| `DELEGATED_CUSTODY_MAX_SEC` | Delegation | Custody cap in whole seconds; default min(604800, `HITL_RUN_TTL_SEC`); above `HITL_RUN_TTL_SEC` refuses boot |
| `CAPABILITY_AUTHORITY` | Brokering | JSON: capability name → `{"authority":"app"}` or `{"authority":"delegated","permissions":[…]}`, applied over the catalog (ADR 0108). Unset, the catalog's modes stand. A name the catalog lacks, any other field, or a broken mode or permissions refuses boot (`capability-catalog-invalid`); marking one delegated on a host that does not delegate boots with a warning; a user's new run is refused `delegation-unconfigured`, and a waiting one fails if approved (ADR 0133); ignored with a warning when unbrokered |
| `DYNAMICS_ORG_HOST` | Brokering | The bare Dataverse org host (e.g. `org.crm4.dynamics.com`); a `dynamics:*` capability's audience is `https://<host>`. Unset, every `dynamics:*` capability is refused before any egress; a value that is not a bare host name refuses boot |

**Gating.** The Keycloak leg is configured only when `KEYCLOAK_AGENT_CLIENT_CREDENTIALS` is set and a token endpoint is known (`KEYCLOAK_TOKEN_URL`, or derived from `REALM_JWT_ISSUER`). Without them, it names exactly the keys that are absent: credentials with no endpoint name `KEYCLOAK_TOKEN_URL` alone. The type `KeycloakLeg` holds, per key, whether the credentials and the endpoint are set, at least one absent while the leg is dark, and `keycloakMissingOf` (`packages/host/src/domain/authority-legs.ts`) derives the keys it names. The Entra leg is configured only when both `ENTRA_TENANT_ID` and `ENTRA_AGENT_IDENTITIES` are set. The delegation leg is configured only when all three `DELEGATED_*` presence keys are set. A leg with missing keys stays **dark**: the host boots, logs one warning naming the missing keys (never values), and fails closed. App acquisitions fail `authority-unconfigured` naming the keys, with zero realm or Entra egress, and delegated runs are refused `delegation-unconfigured`. When the Entra or the delegation leg is dark and `CAPABILITY_AUTHORITY` marks capabilities delegated, a second warning names them. So unsetting a key turns a leg off, whatever is marked delegated (ADR 0133). A configured Entra leg with a missing or unknown model, a blueprint rule broken, or a mapped agent client without an Entra identity refuses boot with `identity-config-invalid` naming every offender. `ENTRA_CLIENT_ID` (the retired single shared app) refuses boot with a migration hint in every leg state.

**Deploy order.** Deploy the realm with the `entra_oid`/`entra_tid` claims before the host. The host answers 401 to a realm user JWT that lacks them, naming the claims.

---

## Setup Guide

### 1. Generate and set the admin token

The admin token is the root of trust. Generate it once, store it securely.

```bash
# Generate (any strong random method)
ADMIN_TOKEN=$(openssl rand -base64 32)
echo "Admin token: $ADMIN_TOKEN"
# Store in your secret manager (Vault, 1Password, K8s secrets)
```

Requirements:
- Minimum 16 characters (enforced at startup — host won't boot without it)
- Recommended: 32+ bytes of cryptographic randomness

### 2. Start the host

```bash
ADMIN_TOKEN="$ADMIN_TOKEN" \
REDIS_URL="redis://localhost:6379" \
DAGS_REPO_URL="https://github.com/your-org/team-dags.git" \
LLM_PROVIDER=openai \
OPENAI_API_KEY=sk-proj-team-key \
bun --no-env-file packages/host/src/main.ts
```

Every host entrypoint refuses a `.env` file in its working directory unless you pass `--env-file <file>` or `--no-env-file` (ADR-0149). The package binary is `fugue-host`.

### 3. Provision the team (one-time at deploy)

```bash
curl -X POST http://fugue-host:3000/admin/teams \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "team": "cx",
    "label": "CX team production"
  }'
```

**Response (201 Created):**
```json
{
  "ok": true,
  "token": "fug_a3x8k9m2pL4vR8nT1wF6jH3cY5aD0gEabc123xyzQ_dK-abcdef",
  "team": "cx",
  "label": "CX team production"
}
```

> ⚠️ **The token is shown ONCE.** Only its digest is stored in Redis (an HMAC under `FUGUE_TOKEN_STORE_KEYS`, or SHA-256 on a host without one). Save it immediately.

A deployment can seed team tokens at boot instead of calling `POST /admin/teams`: `TEAM_TOKENS_BOOTSTRAP` (inline JSON) or `TEAM_TOKENS_BOOTSTRAP_PATH` (file, which wins) maps each team to a raw `fug_...` token or `{ "digest": "<64 hex or hmac-sha256:<kid>:<64 hex>>", "label": "...", "createdAt": 0 }` (ADR-0149). A digest seed lets a host restore a team without storing its raw token; it must name a digest the store can read under its posture (the active keyring child and tenant, or unkeyed SHA-256).

### 4. Configure the team's applications

Store the `fug_...` token wherever the team's services read secrets from:

```bash
# Kubernetes secret
kubectl create secret generic fugue-token \
  --namespace=cx-apps \
  --from-literal=FUGUE_TOKEN="fug_a3x8k9m2pL4vR8nT1wF6jH3cY5aD0gEabc123xyzQ_dK-abcdef"

# Or in CI/CD variables, 1Password, Vault, etc.
```

### 5. Applications call DAGs

```bash
curl -X POST http://fugue-host:3000/dags/customer-summary/run \
  -H "Authorization: Bearer fug_a3x8k9m2pL4vR8nT1wF6jH3cY5aD0gEabc123xyzQ_dK-abcdef" \
  -H "Content-Type: application/json" \
  -d '{"customerId": "cust-001"}'
```

A user-initiated run of a DAG with a delegated capability adds the Entra user token:

```bash
curl -X POST http://fugue-host:3000/dags/mail-triage/run \
  -H "Authorization: Bearer $REALM_USER_JWT" \
  -H "X-Fugue-Delegated-Authorization: Bearer $ENTRA_USER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"mailbox": "inbox"}'
```

---

## Admin API Reference

All admin endpoints require `Authorization: Bearer <ADMIN_TOKEN>`.

### POST /admin/teams — Create a team token

**Request:**
```json
{
  "team": "cx",
  "label": "CX team production"
}
```

| Field | Required | Rules |
|-------|----------|-------|
| `team` | Yes | Lowercase alphanumeric + hyphens. Start/end with alphanumeric. Regex: `^[a-z0-9]([a-z0-9-]*[a-z0-9])?$` |
| `label` | No | Free-text. Defaults to `"<team> token"` |

**Valid team names:** `cx`, `team-a`, `ml-platform`, `data-eng-v2`
**Invalid:** `Team-A` (uppercase), `-team` (leading hyphen), `team_a` (underscore)

**Responses:**

| Status | When |
|--------|------|
| 201 | Token created — `{ ok, token, team, label }` |
| 400 | Missing/invalid team name |
| 409 | Team already has a token (revoke first) |
| 403 | Not using admin token |

**Race safety:** Uses Redis `SETNX` for atomic team claim. Concurrent creates for the same team: one wins, other gets 409.

---

### GET /admin/teams — List teams

**Response (200):**
```json
{
  "ok": true,
  "teams": [
    { "team": "cx", "label": "CX team production", "createdAt": 1716393600000 }
  ],
  "count": 1
}
```

No tokens or hashes are returned.

---

### DELETE /admin/teams/:team — Revoke a token

```bash
curl -X DELETE http://fugue-host:3000/admin/teams/cx \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

**Response (200):**
```json
{ "ok": true, "team": "cx", "revoked": true }
```

- **Immediate** — next request with old token gets 401
- **Idempotent** — revoking non-existent team returns 200
- In-flight requests with the old token will complete; new ones are rejected

---

## Replacing a Team Token

No explicit endpoint. Workflow is revoke → re-create:

```bash
# 1. Revoke old token
curl -X DELETE http://fugue-host:3000/admin/teams/cx \
  -H "Authorization: Bearer $ADMIN_TOKEN"

# 2. Create new token
curl -X POST http://fugue-host:3000/admin/teams \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"team": "cx", "label": "CX team (replaced 2026-06)"}'

# 3. Update team's applications with new token
```

**Downtime window:** Between revoke and app update, requests fail with 401. Minimize by:
- Coordinating during maintenance window
- Having the app retry on 401 and alert for credential refresh

---

## Security Model

### Token anatomy

```
fug_a3x8k9m2pL4vR8nT1wF6jH3cY5aD0gEabc123xyzQ_dK-abcdef
│    └──────────────────────────────────────────────────────┘
│    43+ chars of base64url-encoded cryptographic randomness (32 bytes = 256 bits)
│
└── "fug_" prefix — makes tokens greppable in logs, .env files, audit trails
```

### What's stored where

| Datum | Location | Notes |
|-------|----------|-------|
| Admin token | `ADMIN_TOKEN` env var (host process memory) | Never persisted to Redis |
| Raw team token (`fug_...`) | Returned once at creation | Never stored server-side |
| Token digest | `fugue:<tenant>:tokens:<digest>` in Redis | Used for lookup on each request; see "Token-store digests" |
| Team→digest reverse index | `fugue:<tenant>:teams:<team>` in Redis | Names the digest the team token is under, and every retired digest an older copy may sit under, so revocation deletes every copy; also used for listing |
| Realm user JWT, Entra user token | Request scope only | Never stored; the Entra token is redacted in memory |
| Run initiator, approvers | HITL run record, decision and checkpoint keys; audit log | See [`data-handling.md`](./data-handling.md) |
| Delegated refresh credential | `fugue:<tenant>:authority:custody:<runId>` in Redis | AES-256-GCM ciphertext only; see [`data-handling.md`](./data-handling.md) |
| Resource access credentials | Host memory (token cells) | Never persisted |

### Timing attack prevention

- **Admin token:** Constant-time comparison (`constantTimeEqual`, in `packages/host/src/http/auth-resolution.ts`) — iterates full max-length regardless of content
- **Team token:** the presented `fug_` token is digested and each digest the host reads is looked up as a Redis key, so the token itself is never compared byte by byte and a lookup cannot reveal how much of a token matched. The lookup's own latency is observable: see "What an unauthenticated peer can observe".

### What happens when Redis goes down

- Admin token still works (env var comparison, no Redis)
- Team token resolution fails → 503 "auth-service-unavailable" (not 401)
- A delegated mint that cannot read custody fails `infra-unreachable` (retriable); it never falls back to `app`
- Host enters `degraded` state, recovers automatically when Redis returns

### What an unauthenticated peer can observe

Every `fug_`-shaped bearer that is not the admin token is digested and looked up in Redis before it is refused. A bearer that is neither the admin token, a realm JWT taken by the realm JWT path, nor `fug_`-shaped is refused 401 without a lookup (ADR 0113), so it never reaches Redis. An unknown team token's 401 therefore takes measurably longer than a missing header's 401, and while Redis is down the same token gets 503 `auth-service-unavailable` instead. The 503 is correct fail-closed behavior: a host that cannot check a token must not call it invalid. The cost is that a peer without credentials can tell when the token store is down; the timing difference is the only other signal, and no answer names Redis. Where that matters, keep the host off networks it does not serve and rate-limit unauthenticated and failed requests at the edge ([`deployment.md`](./deployment.md#http-response-hardening)).

### Token-store digests

The store never holds a team token. It keys each grant by a digest of the token (ADR 0113):

- **Keyed** (`FUGUE_TOKEN_STORE_KEYS` set): HMAC-SHA256 of the token under a key derived per tenant from the keyring's active key (HKDF-SHA256, info `fugue-token-store|<tenant>`). The record sits under `fugue:<tenant>:tokens:hmac-sha256:<kid>:<hex>`. A Redis reader without the keyring cannot tell which token a digest belongs to, and one token gets different digests in different tenants' stores and in the supervisor's platform store.
- **Unkeyed** (no keyring): the SHA-256 hex of the token, under `fugue:<tenant>:tokens:<hex>`, as before ADR 0113. A token carries 256 bits of randomness, so a digest cannot be reversed by an offline search, but anyone who can read Redis can match a token they already hold against the store. Every boot says so: a warning under the supervisor and its workers, information on a single-tenant host.

The store owns the scheme: `TokenStorePort.resolve(token)` and `store(team, token, grant)` take the token, and no caller holds key material. With a keyring, a lookup reads every digest the host reads in parallel: the active kid's, every other kid's, and SHA-256 while `FUGUE_TOKEN_STORE_LEGACY_READ` is true (the default). A hit under anything but the active digest moves the record to the active digest in one guarded Redis transaction, so existing tokens keep working and migrate on their next use. A move never fails a request. Revoking a team deletes its record under every digest a copy may sit under.

At boot the host and the supervisor log the posture and a census of the team records: how many are on the active digest, how many await migration, and how many are under a digest the host no longer reads (a warning: those tokens stopped authenticating). Enabling the keyring, turning legacy read off and rotating a key are in [`deployment.md`](./deployment.md#token-store-keyring). Whatever the posture, Redis must require authentication and stay inside the cluster: the grants (team, label, creation time) are readable by anyone who can read Redis.

---

## DAG Ownership

A DAG's team is determined by (in precedence order):

1. **`fugue.yaml` `team` field** — explicit declaration (recommended)
2. **Path convention** — `dags/{team}/{dag-name}/dag.ts`

Since you deploy one host per team, all DAGs in the repo typically belong to the same team. The `fugue.yaml` makes this explicit:

```yaml
# dags/cx/customer-summary/fugue.yaml
team: cx
```

Authorization check: `identity.team === dag.team` → allowed. Admin always allowed. A `user` identity is allowed when its verified `teams` claim includes the DAG's team (`authorizeUserRun`, a required part of the realm JWT wiring); otherwise 403, before any concurrency slot is taken. A user is not bound to a single host-side team the way a team token is. What the run may do downstream is then decided by admission and, per node, by the capability authority and the realm.

---

## API Endpoint Overview

### Unauthenticated (health probes)

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/health` | Liveness — always `200` if process alive. `failedAuditWrites` counts refused audit writes; above zero the status is `degraded` (ADR-0129) |
| `GET` | `/review` | The review page's static document, with `REVIEW_PAGE_CLIENT_ID` set. It holds the realm's address and the client id; the runs it shows need the reviewer's token |
| `GET` | `/readiness` | Readiness — `200` with `dagCount` when serving |

### Admin (`ADMIN_TOKEN` required)

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/admin/teams` | Create team token |
| `GET` | `/admin/teams` | List teams |
| `DELETE` | `/admin/teams/:team` | Revoke team token |
| `GET` | `/admin/capabilities/health` | Capability health |

### DAG endpoints (any valid token with access to the DAG's team)

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/dags` | List registered DAGs |
| `GET` | `/dags/:id/manifest` | DAG schema/structure manifest, with the authority block (modes, delegated header requirement, audience, scope, tenant) |
| `POST` | `/dags/:id/run` | Execute a DAG |
| `POST` | `/<custom-route>` | Execute via route override |

### HITL run endpoints (HITL configured)

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/reviews` | The open reviews of the caller's teams (ADR-0142), with pipelined per-stage reads |
| `GET` | `/runs/:runId` | Run status, review block (with the acting principal) or awaiting-reauthorization block; `endedAtMs` when ended and `rejectionReason` when rejected |
| `POST` | `/runs/:runId/approve` | One approval attempt at the run's current gate, with optional `actedBy` and an optional reject reason |
| `POST` | `/runs/:runId/cancel` | One cancellation attempt (ADR-0147): empty body or optional `actedBy`; 200 accepted/duplicate, 409 already ended |
| `POST` | `/runs/:runId/delegation` | The initiator's re-authorization of a parked run |

---

## Operational Runbook

### Team lost their token

```bash
# Revoke (it's gone anyway)
curl -X DELETE http://fugue-host:3000/admin/teams/cx \
  -H "Authorization: Bearer $ADMIN_TOKEN"

# Re-create
curl -X POST http://fugue-host:3000/admin/teams \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"team": "cx", "label": "CX team (re-issued 2026-06-09)"}'

# Distribute new token to team's apps
```

### Redis wiped / recovered from backup

All team tokens are in Redis. If wiped:
1. Admin token still works (env var)
2. Re-provision the team: `POST /admin/teams`, or restart with `TEAM_TOKENS_BOOTSTRAP` / `TEAM_TOKENS_BOOTSTRAP_PATH` holding the saved raw tokens or digest seeds (ADR-0149; a digest seed restores the same token without the raw value in the host secret)
3. Distribute new token if the raw value was not saved

Delegated custody and HITL run records are lost with the wipe. A synchronous delegated run still in flight finds its custody absent at its next delegated mint and fails with 401; it never continues under `app` authority.

### Audit who has access

```bash
curl -H "Authorization: Bearer $ADMIN_TOKEN" http://fugue-host:3000/admin/teams
```

### Suspect a token is compromised

```bash
# Revoke immediately
curl -X DELETE http://fugue-host:3000/admin/teams/cx \
  -H "Authorization: Bearer $ADMIN_TOKEN"

# Issue new token
curl -X POST http://fugue-host:3000/admin/teams \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"team": "cx", "label": "CX team (replaced after compromise)"}'
```

The old token stops working immediately on revocation.

### Cut off a user's delegated authority

There are two ways to stop a run acting on a user's behalf, and they work differently.

**Cut the user off at Entra.** Disable the user in Entra, or revoke the user's sign-in sessions (Microsoft Graph revokeSignInSessions). Entra evaluates the delegated refresh credential at every redeem, so it refuses the run's next delegated mint. The host replaces the custody ciphertext with the revoked marker, and the run parks `awaiting-reauthorization{refused}` (HITL) or fails with 401 (synchronous). This applies to every delegated run of that user.

**End the run.** Reject it at its approval gate, or let it reach its deadline. The run ends and the run-authority lifecycle deletes its custody, so no credential is left to redeem. This touches only that one run.

Neither way lets a run continue under `app` authority: a delegated capability never falls back to `app`.

A password change or reset is not a cut-off (see [`data-handling.md`](./data-handling.md#how-it-stops-working)).

---

## FAQ

**Q: Why not just use the admin token for everything?**
Separation of privilege. If an application credential leaks, you revoke just that team token without restarting the host or affecting admin access. The admin token is for ops, the team token is for apps.

**Q: Can the admin token call DAGs?**
Yes. Admin identity bypasses team checks — useful for debugging and monitoring. An admin- or team-started run has no human initiator, so a DAG with a delegated capability is refused `delegated-capability-requires-user`.

**Q: Can one team have multiple tokens?**
Not currently. One token per team name. If you need multiple app credentials (staging service, cron job, etc.), model them as separate teams: `cx-api`, `cx-cron`.

**Q: What's the token entropy?**
32 bytes (256 bits) via `crypto.getRandomValues()`. Computationally infeasible to brute-force.

**Q: Is there rate limiting?**
Not at the auth layer. Per-DAG concurrency limits (`maxConcurrent`) provide backpressure — excess requests get 429 with `Retry-After`.

**Q: What if `ADMIN_TOKEN` isn't set?**
Host refuses to start with a config validation error. It's non-negotiable.

**Q: Can I share the same `ADMIN_TOKEN` across multiple host instances?**
Yes. It's a simple string comparison — no Redis coordination needed. Useful if one ops team manages multiple host instances.

**Q: Does a user-started run reach Graph with the user's permissions?**
Only for `delegated` capabilities, where Entra authorizes the user through the agent identity. For `app` capabilities the downstream principal is the agent identity, and the human is recorded for attribution only.

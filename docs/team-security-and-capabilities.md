# Fugue Team Security & Capabilities — Single Source of Truth

**Status:** living reference (canonical). Reconciled with the code on
2026-12-07, after the agent identity redesign and the #80 follow-ups (ADRs 0093
to 0113).
**Scope:** how teams and tenants are isolated, how hosts and DAGs are secured
inbound, and how DAG nodes reach downstream systems (Microsoft Graph, Dynamics)
with per-node authority through the `fugue-platform` realm and Entra.

> **How to read this doc.** Sections 1 to 8 describe the system as the code
> implements it today. Every status claim is split into four axes:
> Implemented, Configured, Deployed and Live-verified ([§3](#3-status-matrix)).
> No path is described as live: no deployment evidence is recorded in this
> repository. The kit in `examples/live-e2e` has exercised the chains on a test
> tenant (results in its README); that is a functional test, not live
> verification of a deployment. [§9](#9-decision-history-and-the-replaced-2026-06-design)
> keeps the 2026-06 design that the redesign replaced, clearly marked as
> history.
>
> Companion documents:
> - [`packages/host/docs/identity-chain-sequence.md`](../packages/host/docs/identity-chain-sequence.md):
>   the sequence diagrams and the per-hop token table (issuer, subject,
>   authorized party, audience, holder, verifier) for the agent, `app`
>   user-origin and `delegated` user-origin chains.
> - [`packages/host/docs/auth.md`](../packages/host/docs/auth.md): the inbound
>   identities, run admission refusals and HTTP statuses.
> - [`docs/runbooks/entra-fugue-agents-provisioning.md`](runbooks/entra-fugue-agents-provisioning.md):
>   the operator's Entra provisioning procedure for both identity models.
> - [`docs/runbooks/azure-bot-hitl-provisioning.md`](runbooks/azure-bot-hitl-provisioning.md):
>   the HITL Teams bot's own provisioning.

---

## Contents

1. [The mental model (read this first)](#1-the-mental-model-read-this-first)
2. [DAG repo & deployment topology](#2-dag-repo--deployment-topology)
3. [Status matrix](#3-status-matrix)
4. [Inbound: securing the host per team](#4-inbound-securing-the-host-per-team)
5. [Outbound: capabilities, authority modes and agent identities](#5-outbound-capabilities-authority-modes-and-agent-identities)
6. [Delegated continuation, custody and re-authorization](#6-delegated-continuation-custody-and-re-authorization)
7. [Human-in-the-loop approvals](#7-human-in-the-loop-approvals)
8. [Configuration reference](#8-configuration-reference)
9. [Decision history and the replaced 2026-06 design](#9-decision-history-and-the-replaced-2026-06-design)
10. [Appendix — cross-side constants and references](#appendix--cross-side-constants-and-references)

---

## 1. The mental model (read this first)

**Per-team isolation is a *deployment* boundary, not a *code* boundary. The
realm and Entra do not replace that. They sit on top of it to secure two
separate axes: who may *trigger* a host (inbound) and what a DAG node may
*reach outward* (capabilities).** Conflating those two axes is the usual source
of confusion.

Three layers, and where security lives in each:

| Layer | What it is | Security responsibility |
|---|---|---|
| `@fuguejs/framework` (fugue) | The DAG engine. **Provider-agnostic. No auth, no Keycloak or Entra.** | None, by design (ADR-0032 framework independence). It defines the `CapabilityBroker` port, a pass-through default, the `authority-unavailable` error kind and a vendor-neutral park seam (`DagRunOpts.parkOn`, ADR 0096). |
| `@fuguejs/host` (the deployment) | The HTTP server that registers and runs DAGs. **This is the trust boundary.** | All of it: inbound auth, run admission, capability minting, Entra federation, delegated custody. |
| `fugue-dags` (e.g. oister-flexii/fugue-dags) | The DAG definitions a team authors and deploys onto a host. | Ownership tag: the `team` field in `fugue.yaml`. |

**One deployed host process = one team** (PR #13, 2026-06-09, `ce45dff`). Under
the multi-tenant supervisor, one tenant worker is one team
([`multi-tenant-deployment.md`](../packages/host/docs/multi-tenant-deployment.md)).
Each team's host brings its own env, provider keys, token store and agent
identities. Per-team provider config is therefore correct by construction.

> **Anti-goal:** do not build per-team client resolution into the host. It
> would re-create the multi-tenancy the deployment model rejects. The
> per-agent dimension *within* one team's host (scoped downstream authority,
> attribution, metering) is what the capability authority (§5) addresses.

> **Terminology: "agent" ≠ LLM node.** Throughout this doc and the realm and
> Entra config, **"agent" means an autonomous *service identity*, not an LLM
> node.** Three orthogonal axes are involved:
>
> - **Node kind** (`"fetch" | "transform" | "llm" | "guardrail" | "eval-judge"`):
>   what a node *does*. A `fetch` or `transform` node is plain deterministic
>   code.
> - **Run origin**: *who* started the run. An **agent-origin** run has no human
>   initiator (team or admin token: cron, services). A **user-origin** run was
>   started by a human with a realm JWT.
> - **Authority mode**, per capability (`app` or `delegated`, §5.1): *which
>   principal* the downstream resource authorizes.
>
> These axes are independent. A deterministic DAG that never touches an LLM and
> runs on a schedule is an agent-origin run: the normal, intended case.

The published `@fuguejs` packages never reference Keycloak or Entra. The
`fugue-platform` realm, the per-agent Entra identities, the federated
credentials and the scope mirror are **deployment artifacts of our host
instance**, not framework features (see
[Framework-only embedders](#framework-only-embedders)).

---

## 2. DAG repo & deployment topology

This is the deployment-side counterpart to "host = team" (§1): where DAG code
lives, what gets built, and what lands inside a running host.

### 2.1 Two things, only one of which can be shared

| Thing | What it is | Shared across teams? |
|---|---|---|
| **The source repo** | where DAGs are authored (`fugue-dags`) | **Yes** — a shared monorepo is fine |
| **What lands inside a running host** — the baked image *or* the cloned tree | sits *inside* the trust boundary | **No** — must be exactly one team |

Why the second is a hard "no": **host = team = trust boundary** (§1). One host
has *one* set of LLM/provider keys, *one* `DOCUMENTS_FS_ROOT` data volume, and
*one* set of agent clients and Entra agent identities. The moment a host serves
two teams, those teams share keys, data, and downstream identity — the
isolation collapses. So you cannot run two teams on one host, and therefore
**the image (or clone) feeding a team's host must contain only that team's
DAGs + data.**

> **Critical nuance — API isolation ≠ confidentiality at rest.** The host loads
> **every** DAG in the root it is given (`module-loader.ts` scans `dags/**/dag.ts`,
> any depth) and isolates at the **API** layer via `canAccessDag` on the
> `fugue.yaml` `team` field (§4.2). That governs *who can trigger* a DAG — it does
> **not** protect code/prompts/embedded data *at rest*. Bake all teams into one
> image and team B's code + workbooks physically sit inside team A's image even
> though A's token can't run them. Inside a trust boundary, that is a leak.

### 2.2 The two supported deployment mechanisms

1. **Git-sync** (the host's own `packages/host/Dockerfile`, ADR-0041/0034). The
   host clones `DAGS_REPO_URL` at boot and polls every `DAGS_POLL_INTERVAL_MS`.
   The generic default; "push = deploy".
2. **Baked image + `DAGS_LOCAL_PATH`** (what `fugue-dags` uses today). The local
   git adapter's clone/pull/install become no-ops (`packages/host/src/adapters/git-sync.ts`); the
   DAGs — with `node_modules` installed at **image-build** time (no runtime
   npm/registry egress) — are baked into an image, and a Kubernetes initContainer
   copies `/dags` into a volume the host mounts at `DAGS_LOCAL_PATH`. Sensitive
   workbook data rides a separate data image (fugue-dags/Dockerfile.data),
   staged the same way into `DOCUMENTS_FS_ROOT`.

Both mechanisms obey the §2.1 rule: in git-sync mode a host clones the **whole**
repo (there is no sparse-checkout/subdir knob — config is only `DAGS_REPO_URL`,
`DAGS_REPO_BRANCH`, `DAGS_LOCAL_PATH`), so a multi-team repo would put every
team's code on every host's disk. Scoping must therefore happen at the build/clone
step, not be relied upon from `canAccessDag`. The baked-image path does this
(per-team `ARG TEAM`, §2.4); git-sync scoping is not built.

> **Layout & team derivation (ADR-0041 amended, ADR-0061).** Discovery is
> depth-agnostic: `dags/{team}/.../{dag}/dag.ts`. The **team is the first folder
> under dags/** (`extractTeam`); deeper folders are free-form intra-team
> grouping, e.g. dags/business-sales/leads/lead-scoring/. The `fugue.yaml`
> `team` field is the source of truth and overrides the path; keep it equal to the
> top-level folder so the per-team image scope (`COPY dags/${TEAM}/`) matches.

### 2.3 Current state of `fugue-dags`

One repo, **currently one team** (`business-sales`), ADR-0041 layout with
intra-team grouping under leads/:

```
fugue-dags/
├── Dockerfile          # per-team baked image: ARG TEAM + COPY dags/${TEAM}/ (NOT COPY . .)
├── Dockerfile.data     # bakes the real .xlsx workbooks (CVR/AM data) — team-confidential
├── lib/  packages/contract/                          # shared code + private contract (workspace member)
└── dags/business-sales/leads/{lead-scoring,lead-opener}/   # fugue.yaml → team: business-sales
```

The `Dockerfile.data` image is implicitly team-scoped (it carries only the
business-sales/leads workbooks) — keep it that way.

### 2.4 Recommendation (decided — ADR-0061)

- **Repo: shared monorepo** (preferred). Keep `fugue-dags` with
  `dags/{team}/…`; it keeps the shared lib/ + contract-package ergonomics.
  Per-team repos are also valid if you'd rather make the boundary structural.
- **Image + host: one per team.** `image = team = host = trust boundary`. Build
  one image per team, scoped to that team's subtree + that team's data.

**Implemented (2026-06-15):** the `fugue-dags` `Dockerfile` is per-team —
`ARG TEAM=business-sales` + explicit `COPY dags/${TEAM}/` (plus shared
lib/ / `packages/`), replacing the leaky `COPY . .`. Build with
`--build-arg TEAM=<team>` and tag the image per team.

Remaining options if needed later:
- **git-sync scoping** — add a DAGS_SUBDIR/sparse-checkout option to the host's
  git-sync path (not built); until then, git-sync clones the whole repo, so prefer
  the baked-image path or a repo per team for git-sync deployments.
- **repo per team** — the simplest way to make the guarantee structural rather
  than dependent on a correct `COPY`.

Never ship a single all-teams image to multiple hosts, and never run more than one
team on one host.

---

## 3. Status matrix

Four separate axes, for every leg:

- **Implemented**: merged in this repository and covered by the named tests.
- **Configured**: the settings that switch the leg on. Each leg is gated on
  its own keys, with no global flag and no default identity value. A leg whose
  keys are absent or partial stays **dark and fail-closed**, named in one boot
  warning. It is never silently live.
- **Deployed** and **Live-verified**: claims about a running environment and
  an operator's evidence. This repository records neither for any row: every
  Deployed cell reads "No evidence recorded", and every Live-verified cell
  reads either that or "No: test-tenant functional run only". A
  Live-verified cell that reads "No: test-tenant functional run only" means the
  row's path was exercised on a test tenant only, with the kit in
  `examples/live-e2e` unless the cell names another (the browser check in
  `examples/delegated-frontend`), and the kit's README holds the results. That
  is a functional test of the code, never entered as evidence, so no evidence
  record exists for it. The operator records them in the
  [live-verification evidence template](runbooks/identity-live-verification-evidence.md), following the
  [provisioning runbook](runbooks/entra-fugue-agents-provisioning.md).
  A row moves to live-verified only when that evidence exists (ADR 0103).

| Leg | Implemented | Configured | Deployed | Live-verified |
|---|---|---|---|---|
| Admin token | Yes (`packages/host/src/http/middleware/auth.ts`; `packages/host/src/__tests__/middleware/auth.test.ts`) | Required: `ADMIN_TOKEN` | No evidence recorded | No evidence recorded |
| Team tokens (`fug_`) and `canAccessDag` | Yes (`packages/host/src/domain/auth.ts`, `packages/host/src/adapters/token-store.ts`) | Always on; provisioned by `POST /admin/teams` | No evidence recorded | No evidence recorded |
| Realm user JWT (JWKS signature, claims incl. `entra_oid`/`entra_tid`, `teams` authorization) | Yes (`packages/host/src/adapters/realm-jwt-verifier.ts`, `packages/host/src/domain/jwt-validation.ts`) | On when `REALM_JWT_ISSUER` is set (`REALM_JWT_AUDIENCE` defaults to `fugue-host`, `REALM_JWKS_URL` optional). Unset: JWT-shaped tokens get 401 | No evidence recorded | No: test-tenant functional run only (see above) |
| Capability catalog with a required authority mode | Yes (`packages/host/src/domain/capability-catalog.ts`; `packages/host/src/__tests__/boot-capability-catalog.test.ts`, `packages/host/src/__tests__/authority-mode.matrix.test.ts`) | Always on. The code catalog declares `app` for every built-in capability. A data catalog (`HostDeps.capabilityCatalog`) is parsed at boot, and one without a valid mode refuses the boot. `CAPABILITY_AUTHORITY` overrides a built-in's mode and permissions at boot (ADR 0108) | No evidence recorded | No evidence recorded |
| Run-start admission (two passes, before the HITL fork or a concurrency slot) | Yes (`packages/host/src/domain/run-authority.ts`, `packages/host/src/adapters/run-authority-admission.ts`; `packages/host/src/__tests__/acceptance/run-authority-admission.acceptance.test.ts`) | On for a brokered host (`REALM_JWT_ISSUER` set); `AGENT_CLIENT_MAP` maps each DAG to its agent client | No evidence recorded | No evidence recorded |
| Realm federation assertion mint (`client_credentials`, `scope="entra-exchange <capability>"`) | Yes (`packages/host/src/adapters/realm-assertion-mint-http.ts`, `packages/host/src/domain/federated-assertion.ts`) | `KEYCLOAK_AGENT_CLIENT_CREDENTIALS` and a token endpoint (`KEYCLOAK_TOKEN_URL`, or derived from `REALM_JWT_ISSUER`) | No evidence recorded | No: test-tenant functional run only (see above) |
| Scope gate before any egress | Yes (`packages/host/src/domain/capability-gate.ts`, `packages/host/src/adapters/capability-authority.ts`; `packages/host/src/__tests__/acceptance/capability-authority.acceptance.test.ts`) | `AGENT_CLIENT_SCOPES`. Unset is an empty policy: everything is refused | No evidence recorded | No evidence recorded |
| Entra agent identity, `agent-id` model (blueprint, then agent identity through T1) | Yes (`packages/host/src/adapters/entra-agent-id-authority.ts`, `packages/host/src/adapters/entra-token-endpoint.ts`) | `ENTRA_TENANT_ID`, `ENTRA_AGENT_IDENTITIES`, `ENTRA_IDENTITY_MODEL=agent-id`, `ENTRA_AGENT_BLUEPRINTS`. A configured but inconsistent leg (a shared blueprint included) refuses the boot (`packages/host/src/__tests__/boot-identity-refusal.test.ts`) | No evidence recorded | No: test-tenant functional run only (see above) |
| Entra agent identity, `app-registration` model (one app per agent client) | Yes (`packages/host/src/adapters/entra-app-registration-authority.ts`) | `ENTRA_TENANT_ID`, `ENTRA_AGENT_IDENTITIES`, `ENTRA_IDENTITY_MODEL=app-registration` | No evidence recorded | No: test-tenant functional run only (see above) |
| `app` mode on user-origin runs (initiator attribution, no user token held) | Yes (`packages/host/src/adapters/broker-audit.ts`; `packages/host/src/__tests__/acceptance/user-run-attribution.acceptance.test.ts`) | As the mint and Entra legs | No evidence recorded | No: test-tenant functional run only (see above) |
| `delegated` mode: Entra user token verification and binding | Yes (`packages/host/src/domain/entra-user-token.ts`, `packages/host/src/adapters/entra-user-token-verifier.ts`; `packages/host/src/__tests__/delegated-audience.matrix.test.ts`) | The Entra leg plus `DELEGATED_CUSTODY_KEYS`, `DELEGATED_CLIENT_APPS`, `DELEGATED_SCOPE`, and a capability marked `delegated`: by `CAPABILITY_AUTHORITY` (ADR 0108) or a data catalog | No evidence recorded | No: test-tenant functional run only (see above) |
| Delegated establishment and custody (on-behalf-of, AES-256-GCM sealed refresh credential in Redis) | Yes (`packages/host/src/adapters/delegation-establishment.ts`, `packages/host/src/adapters/custody-cipher.ts`, `packages/host/src/adapters/delegated-custody-store-redis.ts`, `packages/host/src/adapters/run-custody-cell.ts`; `packages/host/src/__tests__/acceptance/delegated-continuation.acceptance.test.ts`, `packages/host/src/__tests__/custody-release.matrix.test.ts`) | As the delegated mode; cap `DELEGATED_CUSTODY_MAX_SEC` (default min(604800, `HITL_RUN_TTL_SEC`)) | No evidence recorded | No: test-tenant functional run only (see above) |
| Re-authorization of a parked HITL run (`POST /runs/:runId/delegation`) | Yes (`packages/host/src/hitl/reauthorize-run.ts`, `packages/host/src/http/handlers/runs.ts`; `packages/host/src/__tests__/acceptance/run-reauthorization.acceptance.test.ts`) | As the delegated mode, plus HITL | No evidence recorded | No: test-tenant functional run only, with the browser check in `examples/delegated-frontend` (see above) |
| Resume-time authority drift check | Yes (`checkAdmittedAuthority` in `packages/host/src/domain/run-authority-drift.ts`; `packages/host/src/__tests__/acceptance/authority-drift.acceptance.test.ts`) | Always on for brokered HITL runs | No evidence recorded | No evidence recorded |
| HITL approval recorded with its approver, every attempt audited | Yes (`packages/host/src/hitl/decision.ts`, `packages/host/src/hitl/adapters/decision-store.ts`; `packages/host/src/__tests__/acceptance/hitl-decision-record.acceptance.test.ts`) | On with HITL; Teams approvers through `HITL_APPROVER_GROUPS` or `HITL_APPROVER_TEAMS` | No evidence recorded | No evidence recorded |
| HITL run withdrawal (`POST /runs/:runId/cancel`) and cancellation audit | Yes (`packages/host/src/hitl/cancel-run.ts`, `packages/host/src/hitl/adapters/run-store.ts`, `packages/host/src/http/handlers/runs.ts`; `packages/host/src/hitl/__tests__/cancel-run.test.ts`, `packages/host/src/hitl/adapters/__tests__/run-store-cancel.test.ts`) | On with HITL; authorized against the run's owning team like an approval | No evidence recorded | No evidence recorded |
| Resource containment (`Sites.Selected`, RBAC for Applications in Exchange, Dataverse application user) | Not code: Entra and resource configuration, per agent identity | The provisioning runbook | No evidence recorded | No: test-tenant functional run only; under Agent ID, Exchange and SharePoint refused the agent identity's app-only token (see above) |
| Realm prerequisites (`entra_oid`/`entra_tid` claims, `entra-exchange` optional scope only on agent clients, no standard token exchange on agent clients) | Not in this repository (the realm config-as-code package) | Realm configuration, deployed before the host | No evidence recorded | No evidence recorded |

**What "brokered" means.** Setting `REALM_JWT_ISSUER` makes the host
*brokered* (`brokeringOf`, `packages/host/src/domain/authority-legs.ts`): every
requirement in a brokered namespace (`msgraph`, `dynamics`, or any catalog
prefix) is classified against the catalog and minted per node. With it unset,
the host brokers nothing, accepts only admin and team tokens, and runs use the
boot-scoped static capability set. One boot warning names every `ENTRA_*` and
`DELEGATED_*` key it ignores.

---

## 4. Inbound: securing the host per team

Source of truth: `packages/host/src/domain/auth.ts`,
`packages/host/src/domain/jwt-validation.ts` and
[`auth.md`](../packages/host/docs/auth.md).

### 4.1 Three inbound identities

| Identity | How it resolves |
|---|---|
| `admin` | `ADMIN_TOKEN`, constant-time compare, no Redis, full access. Used to provision teams. |
| `team` | Opaque `fug_<base64url>` bearer token, SHA-256 hash, Redis lookup, giving `{ team, label }`. |
| `user` | A human with a `fugue-platform` realm JWT, giving `{ sub, azp, entra, canRunDag }`. Entered only when `REALM_JWT_ISSUER` is set and the token is not `fug_`-shaped. |

**Team tokens** are minted with `crypto.getRandomValues()` (32 bytes), formatted
as `fug_<base64url>` by `formatToken`, and stored hashed (SHA-256, no salt:
the tokens are high-entropy) under tenant-prefixed keys:
`fugue:<tenant>:tokens:<hash>`, `fugue:<tenant>:teams:<team>` and the
`fugue:<tenant>:teams-index` SET (the per-tenant ACL denies `SCAN`; see
`docs/migrations/tenant-key-namespacing.md`). `isTeamTokenShape` narrows an
inbound string to `TeamTokenShaped`. Shape is all it asserts: a forged
`fug_aaaa…` resolves to nothing, because resolution is hash-based.

**Realm user JWTs** pass three checks, in order:

1. The signature, against the realm JWKS (`createRealmJwtVerifier`, jose remote
   key set; `REALM_JWKS_URL`, or `<REALM_JWT_ISSUER>/protocol/openid-connect/certs`).
2. The claims (`validateRealmJwtClaims`): `iss`, `aud` ∋ `REALM_JWT_AUDIENCE`,
   `exp`, `sub`, `azp`, the `teams` claim (hand-parsed, fail-closed, ADR-0063),
   and the **required** `entra_oid` and `entra_tid` (GUIDs). A token without a
   valid Entra principal is refused (`entra-principal-invalid`), so the realm
   with those mappers must deploy before the host.
3. Authorization: `authorizeUserRun(user, dagTeam)` = the `teams` claim
   contains the DAG's team (ADR-0062).

A `user` identity cannot exist without the verifier group, and that group
cannot be built without the `authorizeUserRun` policy (a required member of
`RealmJwtDeps`). "Verifier wired but authorization undecided" is
unrepresentable in the types.

### 4.2 Authorization

`canAccessDag(identity, dagTeam)` (pure): `admin` reaches any DAG, `team` only
DAGs whose `team` equals its own, `user` delegates to `canRunDag`. DAG ownership
is `RegisteredDag.team`, from `fugue.yaml`. The check runs after the registry
lookup and before run admission (§5.2), so a denied request takes no
concurrency slot.

**Securing a team is:** deploy a host for it, mint it a `fug_` token or give
its people the team realm role, and tag its DAGs with its team.

---

## 5. Outbound: capabilities, authority modes and agent identities

The per-invocation authority axis (ADR-0053, ADR-0054). Connection pools stay
boot-scoped; authority is per run and per node. A node declares what it needs
in `requires` and receives an **operation-narrowed handle** (`sendMail`,
`read`), never a token or a raw Graph or Dataverse client (SC-007).

### 5.1 The capability catalog: every capability declares its authority mode

`packages/host/src/domain/capability-catalog.ts` holds the one catalog. Every
entry declares `authority` (`app` or `delegated`) and `resource` (`graph` or
`dynamics`). There is **no default mode and no fallback** (ADR 0094):

| Capability | Authority | Resource |
|---|---|---|
| `msgraph:mail.send` | `app` | Graph |
| `msgraph:sites.read` | `app` | Graph |
| `dynamics:read` | `app` | Dynamics (`https://<DYNAMICS_ORG_HOST>`) |

- A code entry without a mode does not compile. A catalog arriving as data
  (`HostDeps.capabilityCatalog`) is parsed once at boot, and one with a missing
  or unknown mode refuses the boot (`capability-catalog-invalid`) naming every
  offender.
- **`app`**: the downstream resource authorizes **the agent identity**. On a
  user-origin run, **the human is recorded for attribution only.**
- **`delegated`**: **Entra authorizes the user through the agent identity**:
  the agent identity holds an on-behalf-of credential for the initiator,
  limited to the delegated permissions granted to the agent and to the user's
  own access (§6).

The built-in catalog declares no `delegated` capability. A deployment marks
one delegated with `CAPABILITY_AUTHORITY` (ADR 0108), naming its exact
permissions within the capability's delegable bound (ADR 0109):

| Capability | Standard delegated permissions | Permitted |
|---|---|---|
| `msgraph:mail.send` | `Mail.Send` | `Mail.Send`, `Mail.Send.Shared` |
| `msgraph:sites.read` | `Sites.Read.All` | `Sites.Read.All`, `Sites.Selected` |
| `dynamics:read` | `user_impersonation` | `user_impersonation` |

Any other permission refuses boot (`permissions-beyond-capability`), so no
configuration widens a handle's token beyond what the handle can use. Each
delegating agent is then onboarded with one admin command,
`fugue-onboard-agent --agent <id> --apply`, which makes Entra hold exactly
what the configuration delegates (runbook §11).

### 5.2 Run-start admission

Before the HITL fork, before a concurrency slot and before any downstream
egress, every run on a brokered host passes a two-pass admission (ADR 0099,
`packages/host/src/domain/run-authority.ts`):

1. **Pass 1, pure** (`planRunAuthority`): classifies every requirement against
   the catalog, then refuses in one fixed order: `capability-unknown` (a
   brokered-namespace name the catalog lacks), `agent-client-unmapped` (the
   DAG has no agent client in `AGENT_CLIENT_MAP`),
   `delegated-capability-requires-user` (an agent-origin run needing
   `delegated`), `delegated-token-unexpected`, `delegation-unconfigured`,
   `agent-client-unmapped` again (a delegating run whose mapped agent the
   Entra directory, `ENTRA_AGENT_IDENTITIES`, does not hold, so it has no
   delegated audience; the directory belongs to the delegation leg, so this
   check follows `delegation-unconfigured`), `delegated-token-required`,
   `delegated-token-invalid{malformed}`.
2. **Signature**, only when a `delegated` capability needs the Entra user
   token: RS256 against the tenant's published keys.
3. **Pass 2, pure** (`admitDelegatedPresentation`): the claim policy and the
   binding (§6.1).

The admitted `RunAuthority` is one of `agent`, `user-app`, `user-delegated` or
`unbrokered`. It carries the run's admitted access (which names go `app`,
which go `delegated`, which pass through), and it is persisted with the HITL
run record: the authority is bound to the run for its whole life (ADR 0097).
At every HITL resume slice, `checkAdmittedAuthority` compares that access with
the current catalog. If a mode changed, a capability was removed, a
capability's resource changed, or a passed-through name is now brokered, the
run fails
`authority-unavailable{authority-changed}` before any node runs (ADR 0105).
The manifest (`GET /dags/:id/manifest`) publishes the same description, so a
caller can see which header a run needs before submitting it.

### 5.3 One Entra identity per agent, in one of two models (ADR 0093)

Each realm agent client (`fugue-agent-mail`, `fugue-agent-sites`, …) has **its
own Entra identity**. This replaces the single shared `fugue-agents` app of
ADR-0055. Downstream permissions, sign-in logs and revocation are therefore
per agent. The deployment declares its model explicitly in
`ENTRA_IDENTITY_MODEL`; there is no default:

| Model | Shape | One grant is |
|---|---|---|
| `agent-id` (Entra Agent ID) | Per agent client, its own **blueprint** (`ENTRA_AGENT_BLUEPRINTS`) with one federated credential, and one **agent identity** under it (`ENTRA_AGENT_IDENTITIES`) | Two requests: the agent's blueprint presents the agent's realm assertion with `fmi_path=<agent identity>` and receives T1, then the agent identity authenticates with T1 |
| `app-registration` (fallback) | One ordinary Entra app per agent client (`ENTRA_AGENT_IDENTITIES`), each with one federated credential | One request: the agent's app authenticates with its realm assertion |

Which model a tenant can use is decided by the operator's Agent ID tenant spike
(can a blueprint accept a federated credential from the realm issuer?). Both
models are built and tested, and switching is configuration only. Capability
and DAG definitions are identical under both.

Under `agent-id` no two agent clients share a blueprint. Entra issues a
blueprint's T1 for **any** agent identity under it to **any** assertion that
matches any of its federated credentials, and a user token audienced to a
blueprint is usable by any agent identity under it. A shared blueprint would
therefore let one agent's realm credential, or a user's token for one agent,
reach every other agent's identity. With one blueprint per agent client,
agent A's assertion authenticates only blueprint A, blueprint A is refused
T1 for agent B's identity (AADSTS7002134), and a user token for blueprint B is
refused to agent A's identity (AADSTS82010). The host refuses a shared
blueprint at boot.

A configured Entra leg must be complete and consistent, or the boot is
refused naming every offender: no model, an unknown model, under `agent-id` a
mapped agent client without its own blueprint, a blueprint for an unmapped
agent client or one blueprint shared by two agent clients, any blueprint under
`app-registration`, or a mapped agent client with no Entra identity. The removed `ENTRA_CLIENT_ID` is refused by name in
every leg state.

### 5.4 The agent chain, hop by hop

The full diagrams and the per-hop token table are in
[`identity-chain-sequence.md`](../packages/host/docs/identity-chain-sequence.md).
In short, for one `app` capability on a cache miss:

1. **Route** (`routeRequirement`) over the run's admitted access: `app`,
   `delegated`, pass-through, or `capability-not-admitted` (zero egress).
2. **Gate** (`gateAdmitted`): the capability must be in the agent client's
   `AGENT_CLIENT_SCOPES` entry, and a Dynamics capability needs
   `DYNAMICS_ORG_HOST`. A refusal is `policy-refusal` with zero egress and one
   audit record. The gate reads the org host as parsed at boot and derives the
   resource audience from the admitted capability; it is the only minter of a
   gated capability and its audience, held by lint (ADR 0114).
3. **Identity** (`identityOf`): the agent's Entra identity. A dark Entra leg is
   `authority-unavailable{authority-unconfigured}`, zero egress.
4. **Realm mint**: `client_credentials` as the agent's own realm client, with
   `scope="entra-exchange <capability>"` and no `audience` parameter. The realm
   is the policy decision point: it grants the capability scope only if it is
   assigned to that client (ADR-0057). `inspectFederatedAssertion` then requires
   `aud` ∋ `api://AzureADTokenExchange` and both scope grants. A missing grant
   is `authority-unavailable{federation-grant-missing}` naming it, before any
   Entra egress (ADR 0098).
5. **Entra**: under `agent-id`, the agent's own blueprint exchange gives T1, then
   `client_credentials` as the agent identity. Under `app-registration`,
   `client_credentials` as the agent's app. Either way the scope is
   `<resource>/.default`, and the client authenticates with a jwt-bearer
   `client_assertion`, never a client secret or certificate.
6. **Handle**: the access token is cached in the boot-scoped app access cell,
   keyed (Entra identity, `app`, capability) with single flight, and revealed
   only into the narrowed handle's closure.

No token in this chain carries the human. On a user-origin `app` run, the
initiator (`realmSub`, Entra `oid` and `tid`) is recorded on the run and on
every mint, reuse and refusal audit record, **for attribution only**. No user
token is held, exchanged or forwarded. A run that outlives the realm JWT, or
resumes after HITL approval, keeps working under the agent identity, with the
initiator read from the durable run record.

### 5.5 Why per-agent identities, and where containment lives

The host process is still the trust boundary (one team per host), and a host
compromise still yields every federation path the host holds. Per-agent
identities buy what one shared app could not: Entra sign-in logs, permissions
and revocation **per agent**, and a blast radius bounded to the one agent:
each agent has its own blueprint or app, so one agent's realm credential
reaches only its own Entra identity.

Least privilege is enforced at three points:

- **Before Entra**: the host's scope gate and the realm's optional client
  scopes, both fail-closed with zero Entra egress.
- **At Entra**: each agent identity holds only the application permissions its
  capabilities need.
- **At the resource**, because an app-only token carries every role granted
  to that identity:
  - **`Sites.Selected`** (never `Sites.Read.All`): only explicitly granted
    SharePoint sites.
  - **RBAC for Applications** in Exchange Online (not the legacy Application
    Access Policy): `Mail.Send` limited to the intended mailboxes.
  - A **Dataverse application user** per agent identity, with a scoped security
    role.

The runbook gives the procedure and the negative controls.

### 5.6 No static Entra secret

Every Entra request authenticates with a jwt-bearer client assertion: the
agent's realm assertion, or T1. No body carries a client secret or a
certificate, and every agent identity (and every blueprint) must hold **zero
client secrets and zero certificates**. The realm-side credential
(`KEYCLOAK_AGENT_CLIENT_CREDENTIALS`) is a realm client secret for the
`client_credentials` mint, sent only to the realm token endpoint and never to
Entra. The `api://AzureADTokenExchange` audience on the realm assertion is
rejected by every internal resource server, so the assertion cannot be
replayed inside the platform.

### 5.7 Failure taxonomy

A capability acquisition fails with a typed `FrameworkError` (ADR-0059,
extended by ADR 0101). The identity-specific kind is
`authority-unavailable{cause}`, non-retriable, with these causes:

| Cause | Meaning |
|---|---|
| `federation-grant-missing` | The realm did not grant `entra-exchange` or the capability (names the grant) |
| `authority-unconfigured` | A dark leg, or a configuration fault the realm or Entra reports (e.g. the realm rejecting the agent's client credentials, missing admin consent of the delegated permissions) |
| `federation-rejected` | Entra refused the assertion: an issuer, subject or audience mismatch, or no federated credential matched it (AADSTS 70021, a missing federated credential). The refusal audit record and the cause itself carry the AADSTS code behind the rejection as `aadsts` (digits only); the HTTP answer omits it |
| `reauthorization-required` | The delegated credential needs its initiator again, for a `ReauthorizationReason` (§6.3) |
| `capability-not-admitted` | The node requires a capability the run was not admitted with |
| `authority-changed` | A resume slice found the admitted authority drifted from the catalog (ADR 0105) |

Transient failures stay `infra-unreachable` (retriable). There are no internal
retries. Gate refusals are `policy-refusal`. No error, audit record or log line
carries credential material (FR-022, checked by sentinel assertions in the
acceptance suite).

<a id="programmatic-nodes-reading-graphdynamics"></a>
### 5.8 Programmatic nodes reading Graph or Dynamics (the no-LLM case)

A plain deterministic node that reads SharePoint (`msgraph:sites.read`) or
Dynamics (`dynamics:read`) is the primary shape, not an edge case:

```ts
const fetchSites = createFetchNode({
  requires: ["msgraph:sites.read"],            // or "dynamics:read"
  run: async (ctx) => {
    const res = await ctx["msgraph:sites.read"].read(/* … */);  // app-only, zero LLM
    // … deterministic transform of the rows …
  },
});
```

| | **Option A: static, boot-scoped** | **Option B: brokered per node** |
|---|---|---|
| When | One fixed identity reads the same data for every run | Per-agent identity, per-run attribution and audit, or `delegated` access |
| Wiring | A boot-scoped capability outside the brokered namespaces (like the documents capability with its `MSGRAPH_*` settings), or any capability on an unbrokered host | A brokered host (§3): the agent chain of §5.4 |
| Per-run identity | None | The agent identity per invocation, audited on (run, node, agent client, Entra identity, initiator) |

For "pull data on a schedule" pipelines, Option A is the simplest correct
choice. Option B is what gives per-agent attribution and the `delegated` mode.

### 5.9 The LLM capability

The LLM client (Anthropic, OpenAI, Azure OpenAI) is a vendor API key, not an
identity hop: no realm and no Entra. Per-run metering and spend budgets are
covered by ADR-0082 and ADR-0083.

### Framework-only embedders

An app embedding `@fuguejs/framework` directly (no host) brings its own
imperative shell and identity substrate:

| Embedder | Identity substrate | Uses our agent identities? |
|---|---|---|
| Our fugue host | `fugue-platform` realm plus the per-agent blueprints or apps | Yes: they are this deployment's |
| Internal org app, framework-only | Own broker implementation; *may* register as a `fugue-platform` client for SSO | **No**: its own Entra identities and federated credentials |
| External or third-party app | Entirely its own (any IdP or none); pass-through broker by default | No |

What it inherits from the framework types: `requires` declarations,
operation-narrowed handles, no raw credentials, the `authority-unavailable`
error kind and the park seam. What it must **not** do: federate into our
agent identities (different process, different trust boundary).

---

## 6. Delegated continuation, custody and re-authorization

ADR 0095 (continuation and custody), ADR 0096 (the park seam) and ADR 0100
(the delegated user token contract). `delegated` mode is implemented and
tested. No built-in capability uses it yet.

### 6.1 Run start: two tokens from the same person

A run needing a `delegated` capability must come from a human, carrying:

- the realm JWT in `Authorization` (§4.1), and
- an Entra user token in `X-Fugue-Delegated-Authorization: Bearer <JWT>`.

The Entra user token is checked in a fixed order: malformed, version (`ver`
2.0), issuer (`https://login.microsoftonline.com/<ENTRA_TENANT_ID>/v2.0`),
tenant, audience (the agent's own blueprint under `agent-id`, the agent's own
app under `app-registration`), client (`azp` ∈ `DELEGATED_CLIENT_APPS`), expired,
not-yet-valid (60 s skew), not-delegated (no `scp`), scope (`scp` ∋
`DELEGATED_SCOPE`). Its `oid` and `tid` must equal the realm JWT's `entra_oid`
and `entra_tid`. A refusal names the failed check, never a claim value. A run
that delegates nothing and still sends the header gets 400.

### 6.2 Establishment and custody

Once admitted, and before the run executes, the agent identity performs **one
on-behalf-of exchange** with `offline_access`. The realm assertion (and T1
under `agent-id`) is the client assertion, and the user token is the
assertion. An answer without a refresh credential means `offline_access` was
not granted: nothing is stored, and the run is refused. The access token from
that exchange is dropped. The **refresh credential** is then:

- **sealed** with AES-256-GCM under the active kid of `DELEGATED_CUSTODY_KEYS`.
  The additional authenticated data is the binding (run id, agent client,
  initiator `oid` and `tid`, custody expiry), so a record replayed under
  another run, agent or user fails to open;
- **stored once** in Redis at `fugue:<tenant>:authority:custody:<runId>`, with
  a TTL equal to the custody expiry. A redeem never writes a credential, and a
  refresh credential in a redeem answer is never read;
- **capped** at `DELEGATED_CUSTODY_MAX_SEC` (default min(604800 s,
  `HITL_RUN_TTL_SEC`), never above `HITL_RUN_TTL_SEC`) and never past the run
  deadline, which is fixed once at establishment;
- **deleted** at every terminal state (completed, failed, cancelled, evicted).
  A record evicted before a sweep loses custody by its own TTL.

The user token is held as a `RedactedSecret` only through admission and that
exchange, then dropped. It is never persisted.

### 6.3 Each delegated invocation

On a miss in the run-scoped delegated access cell, keyed (Entra identity,
`delegated`, `oid`, capability), the run's custody cell reads and opens the
custody record. The realm then mints the agent's assertion for the capability,
and the agent identity redeems the refresh credential for that capability's
resource. **Entra authorizes the user through the agent identity** on every
redeem, and there is never an `app` fallback. Entra evaluates each refresh:

- **Cut-offs that work:** disabling the user, revoking the user's sign-in
  sessions (Graph revokeSignInSessions), Conditional Access (including sign-in
  frequency), or ending the run (reject it at its gate, or let it expire).
- A password change or reset is not a cut-off for this credential (ADR 0095).

A refused refresh marks the custody revoked and drops the ciphertext. Custody
the cell cannot redeem gives the same answer,
`authority-unavailable{reauthorization-required}`. Either way the cause's
reason is a `ReauthorizationReason` (CT-2), naming which; the set is listed in
[CONTEXT.md](../CONTEXT.md)'s Re-authorization entry.

### 6.4 Park and re-authorization

- **A HITL run** parks at that node in `awaiting-reauthorization`, through the
  framework park seam (`parkOn`). Sibling outputs are kept. The owner team
  receives one notice, and `GET /runs/:runId` shows what to present and until
  when. A parked run whose deadline passes is settled `failed`, and its
  custody is released.
- **A synchronous run** has no suspension and fails with the typed
  re-authorization-required error (401).
- **Re-authorization**: only the run's recorded initiator can call
  `POST /runs/:runId/delegation` with a fresh realm JWT and Entra user token.
  The same checks apply, plus equality with the recorded `oid` and `tid`. A
  fresh on-behalf-of exchange runs, and the run record and the new custody are
  committed in one write fenced on the record's bytes (both or neither). The
  new custody window never extends the run deadline. The run resumes at the
  parked node (202). If another presentation won first, the answer is 409.
  Every attempt is audited.

---

## 7. Human-in-the-loop approvals

ADR-0060 (suspend and resume). Approvals come from `POST /runs/:runId/approve`
(realm user, team or admin) or from the Teams bot (Bot Framework token verified;
the clicker's `aadObjectId` is authorized through their Entra groups
(`HITL_APPROVER_GROUPS`, ADR 0128) or the list `HITL_APPROVER_TEAMS`, with the
same `canAccessDag` predicate, and conversations route per team through
`HITL_TEAM_CHANNELS`), or, on a single-tenant host, from a Telegram bot (the user id
of whoever pressed is authorized the same way through the list
`HITL_TELEGRAM_APPROVERS`, ADR 0138). An app that shows the
reviews itself reads them at `GET /reviews`, scoped to its token's team, and decides
through the same route (ADR 0142).

- **One decision, one write.** The whole decision and its approver are stored
  in one first-writer-wins write (ADR 0102). Every attempt (accepted, duplicate,
  not-pending, unauthorized) is audited.
- **Approval lends no authority.** A `delegated` run keeps acting on behalf of
  its original initiator, whoever approves. `app` capabilities keep running as
  the agent identity. The approver is recorded separately.
- **The approver sees the acting principal.** The review card and the
  `GET /runs/:runId` review block state whom the gated step acts as: the agent,
  or the initiator through delegation (`executesAsOf`).
- **A decision says who acted.** An HTTP approval or cancellation may carry an
  optional `actedBy` (trimmed, printable, at most 256 characters). It is stored
  and audited beside the authenticated approver and shown as the framework actor,
  but authorization and duplicate checks still use the token's identity
  (ADR 0147).
- **A run can be withdrawn.** `POST /runs/:runId/cancel` is authorized against
  the owning team, records the terminal `cancelled` status once through a
  compared-and-written metadata update, releases custody and closes the review
  card where the transport can edit it. Each attempt is audited as `hitl-cancel`;
  a run already `completed` or `failed` answers 409 `run-already-ended` and a
  repeat answers 200 with `outcome: "duplicate"` (ADR 0147).
- **Rejection reason and end time are structured.** `GET /runs/:runId` adds
  `rejectionReason` (the reviewer's reason or `null` when none was given) for a
  rejected run and `endedAtMs` for every completed, failed or cancelled run. A
  reject with no reason is accepted as `reason: ""`.
- **The review list is pipelined.** `GET /reviews` and the reconciliation sweep
  issue each stage's per-run reads at once, so a poll costs one Redis round trip
  per stage instead of one per run.

The Teams bot's own Entra app is distinct from the agent identities. Its
provisioning is in the
[Azure Bot runbook](runbooks/azure-bot-hitl-provisioning.md).

---

## 8. Configuration reference

Every identity key is optional with no default, unless stated. Malformed
values refuse the boot naming their key. Secrets are never logged.

| Leg | Keys |
|---|---|
| Inbound user JWT, and brokering | `REALM_JWT_ISSUER` (turns both on), `REALM_JWT_AUDIENCE` (default `fugue-host`), `REALM_JWKS_URL` |
| Agent mapping and scope gate | `AGENT_CLIENT_MAP` (DAG id → realm agent client id; unmapped DAGs are refused), `AGENT_CLIENT_SCOPES` (agent client → capability names; unset is an empty policy), `CAPABILITY_AUTHORITY` (capability → its mode and, delegated, its permissions, over the catalog; ADR 0108) |
| Realm mint | `KEYCLOAK_AGENT_CLIENT_CREDENTIALS` (agent client → `{clientId, clientSecret}`; sensitive), `KEYCLOAK_TOKEN_URL` (https only; else derived from the issuer) |
| Entra identity | `ENTRA_TENANT_ID` and `ENTRA_AGENT_IDENTITIES` (presence keys), `ENTRA_IDENTITY_MODEL` (`agent-id` or `app-registration`), `ENTRA_AGENT_BLUEPRINTS` (`agent-id` only: each agent client's own blueprint). `ENTRA_CLIENT_ID` is removed and refused by name |
| Delegation (inside a wired Entra leg) | `DELEGATED_CUSTODY_KEYS` (`{active, keys: {kid: base64 32 bytes}}`; sensitive), `DELEGATED_CLIENT_APPS` (comma-separated GUIDs), `DELEGATED_SCOPE` (one scope token), `DELEGATED_CUSTODY_MAX_SEC` |
| Dynamics | `DYNAMICS_ORG_HOST` (without it, `dynamics:*` capabilities are refused with zero egress) |
| HITL | `HITL_RUN_TTL_SEC` (default 604800), `HITL_APPROVER_GROUPS` or `HITL_APPROVER_TEAMS`, `HITL_TEAM_CHANNELS`, `BOT_APP_ID`, `BOT_APP_CERTIFICATE_PATH` or `BOT_APP_PASSWORD`; or `HITL_TELEGRAM_BOT_TOKEN` (sensitive), `HITL_TELEGRAM_CHATS`, `HITL_TELEGRAM_APPROVERS` |

Each leg is wired only when its own keys are present
(`planAuthorityLegs`). A Keycloak leg missing keys names exactly those keys:
credentials with no token endpoint name `KEYCLOAK_TOKEN_URL` alone (#73). Minting is wired only when both the realm mint leg and
the Entra leg are wired. If either is dark, both stay dark, and no realm
request is made for an Entra leg that cannot use it.

---

## 9. Decision history and the replaced 2026-06 design

### ADRs

- **0051** extensible capability registry · **0052** document source capability ·
  **0053** per-invocation capability axis: **partially superseded by ADR
  0097** (the run-bound host broker; the axis stands)
- **0054** capability broker port and pass-through default: **partially
  superseded by ADR 0097** (the run-bound host broker; the framework port and
  default stand)
- **0055** one Entra app per trust boundary: **superseded by ADR 0093**
  (per-agent Entra identity)
- **0056** federated credential variant A per agent client: **partially
  superseded by ADR 0094**
- **0057** Keycloak optional scopes mirror permissions: **amended by ADR
  0098** (still in force: the realm is the policy decision point)
- **0058** two/three-path inbound host auth: **partially superseded by ADR
  0094** (no user token exchange; the inbound paths stand)
- **0059** capability failure taxonomy (extended by `authority-unavailable`) ·
  **0060** HITL suspend/resume primitive
- **0061** per-team DAG image scoping · **0062** team modeling via realm roles ·
  **0063** `teams` claim defensive parse
- **0093** per-agent Entra identity · **0094** per-capability authority mode,
  no user token exchange · **0095** delegated continuation and run-bound
  custody · **0096** durable park on a caller-classified node failure
- **0097** run-bound authority · **0098** realm assertion mint with the
  `entra-exchange` scope · **0099** two-pass run-start admission ·
  **0100** the delegated user token contract
- **0101** the `authority-unavailable` taxonomy · **0102** the approval record ·
  **0103** a doc-lint of the identity docs' structure, wording and evidence
  links (`scripts/check-identity-docs.ts`; it does not compare them with the
  code) · **0104** identity ports in
  `packages/host/src/domain/port/` · **0105** resume-time authority drift
- **0106** a delegated capability requests exactly its catalog permissions,
  never `<resource>/.default` · **0107** unattended runs act under `app`
  authority, and delegation is never standing · **0108** `CAPABILITY_AUTHORITY`
  sets a capability's authority mode by configuration, never its existence
- **0109** one command (`fugue-onboard-agent`) makes Entra match the host's
  delegation configuration · **0110** a browser starts a delegated run with the
  user's Entra token, acquired silently (`@fuguejs/delegation-client`) ·
  **0111** a Conditional Access claims challenge reaches the client, parsed and
  bounded
- **0112** a run's failure tells its caller only what its class allows ·
  **0113** the team token store keys its digests under a host keyring

### What the 2026-06 design was, and why it was replaced (history)

This subsection is history. It does not describe current behaviour.

The 2026-06 design (consolidated here on 2026-06-15, wired on
feat/keycloak-entra-wiring) had:

- **One shared Entra app, `fugue-agents`**, holding the union of all
  application permissions, with one federated credential per agent client.
- **Agent-origin runs**: the agent's realm `client_credentials` token
  presented to Entra as the client assertion. That token lacked the
  `api://AzureADTokenExchange` audience, so the exchange could not succeed.
- **User-origin runs**: a Keycloak standard token exchange (since deleted) of
  the user's realm JWT, keeping `sub` = the human, then that token presented to
  Entra. Entra
  federated credentials are pinned to agent subjects, so a human-subject
  assertion could not match (issue #42). The final Entra token was app-only
  anyway: Graph authorized the shared app, not the human. A process-local
  run → user-token registry held the raw JWT for the run's life, and a HITL
  resume had no user token at all.

The redesign (ADRs 0093 to 0105) replaced all of it:

- one Entra identity per agent, in the `agent-id` or `app-registration` model;
- an `entra-exchange <capability>` grant on every realm assertion;
- a declared authority mode per capability: `app` acts as the agent identity
  with the human recorded for attribution only, and `delegated` has Entra
  authorize the user through the agent identity;
- run-bound sealed custody for delegated continuation.

The shared-app broker, the user token exchange, the run → token registry and
their adapters are deleted from the code, with no shims.

### Spikes

The four 2026-06 spikes (`docs/spikes/2026-06-10-spike-*.md`) were written
against the replaced design. All four are superseded by the redesign; each
banner says where its question is now answered. No spike has a recorded live
pass. The live checks
the current design needs, including the Agent ID tenant spike and the delegated
items (refresh credential returned with `offline_access`, consent inheritance
through the blueprint, v2 user tokens, Conditional Access sign-in frequency),
are in the [provisioning runbook](runbooks/entra-fugue-agents-provisioning.md),
with results recorded in its
[evidence template](runbooks/identity-live-verification-evidence.md). The
Agent ID spike and the delegated items were run against a test tenant with the
kit in `examples/live-e2e` (results in its README): a functional test, not
live verification of a deployment.

---

## Appendix — cross-side constants and references

### Cross-side constants (the realm and Entra sides must agree byte-for-byte)

| Constant | Value | Where it must match |
|---|---|---|
| Realm issuer | `https://<kc-host>/realms/fugue-platform` (no trailing slash) | `REALM_JWT_ISSUER`; the `issuer` of every federated credential |
| Federation audience | `api://AzureADTokenExchange` | Stamped by the realm's `entra-exchange` optional scope; the `audience` of every federated credential |
| Federated credential subject | The agent client's service-account `sub` (realm-assigned, or derivable with the realm package's predictable-subject option) | The realm assertion's `sub` |
| Agent clients | e.g. `fugue-agent-mail`, `fugue-agent-sites` | `AGENT_CLIENT_MAP` values; keys of `AGENT_CLIENT_SCOPES`, `KEYCLOAK_AGENT_CLIENT_CREDENTIALS`, `ENTRA_AGENT_IDENTITIES` |
| Federated credential holder | Each agent's own blueprint (`agent-id`) or each agent's own app (`app-registration`) | `ENTRA_AGENT_BLUEPRINTS` / `ENTRA_AGENT_IDENTITIES` |
| Delegated audience | The agent's own blueprint client id (`agent-id`) or the agent's app id (`app-registration`) | The `aud` of every Entra user token presented in `X-Fugue-Delegated-Authorization` |
| Delegated scope | The scope each agent's blueprint (or app) exposes, pre-authorized only for `DELEGATED_CLIENT_APPS`, user consent disabled | `DELEGATED_SCOPE` |
| Entra principal claims | `entra_oid`, `entra_tid` on realm user access tokens | Required by the host; bound to the Entra user token's `oid` and `tid` |

### External references

- [Keycloak token exchange](https://www.keycloak.org/securing-apps/token-exchange)
  (history only: the replaced 2026-06 user path, §9; the current design makes
  no token exchange)
- [Entra workload identity federation](https://learn.microsoft.com/en-us/entra/workload-id/workload-identity-federation) ·
  [client credentials with a federated credential](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-client-creds-grant-flow#third-case-access-token-request-with-a-federated-credential) ·
  [on-behalf-of flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-on-behalf-of-flow)
- [Sites.Selected](https://learn.microsoft.com/en-us/graph/permissions-selected-overview) ·
  [RBAC for Applications in Exchange Online](https://learn.microsoft.com/en-us/exchange/permissions-exo/application-rbac)
- Code seams: `packages/host/src/domain/auth.ts`,
  `packages/host/src/domain/capability-catalog.ts`,
  `packages/host/src/domain/run-authority.ts`,
  `packages/host/src/domain/authority-legs.ts`,
  `packages/host/src/adapters/capability-authority.ts`,
  `packages/host/src/adapters/run-authority-wiring.ts`,
  `packages/host/src/domain/delegated-custody.ts`
- BFF/dashboard (non-security): `docs/plans/2026-06-09-lead-desk-bff-dashboard.md`

# Spike #4 — Identity-chaining end-to-end (user → agent → Entra) — SUPERSEDED

> **Status: SUPERSEDED (2026-12-02). Never executed, and it will not be.**
>
> The chain this spike set out to verify ran a user's realm token through a
> realm-side token exchange and on to Entra. The agent identity redesign
> ([peterstorm/fugue#42](https://github.com/peterstorm/fugue/issues/42); spec
> `.claude/specs/2026-11-24-agent-identity-redesign/spec.md`) removed that
> chain. These replace it:
>
> - [ADR 0093 — per-agent Entra identity](../adr/0093-per-agent-entra-identity.md)
>   (supersedes ADR-0055)
> - [ADR 0094 — per-capability authority mode, no user exchange](../adr/0094-per-capability-authority-mode-no-user-exchange.md)
>   (partially supersedes ADR-0056 and ADR-0058)
> - [ADR 0095 — delegated continuation and run-bound custody](../adr/0095-delegated-continuation-run-bound-custody.md)
> - Live verification of the replacement chains belongs to the operator:
>   [Entra provisioning runbook](../runbooks/entra-fugue-agents-provisioning.md)
>   and its [evidence template](../runbooks/identity-live-verification-evidence.md).
>
> The original procedure (curl steps, the Keycloak 26.6 config excerpts and the
> 2026-06-10 environment probes) is kept in git history at commit `a251fad3`.
> It is not reproduced here because it describes a path the host no longer has.

---

## 1. What the spike was

The spike was the hard gate for the old *user-initiated* capability path. It was
meant to prove that one broker invocation could compose these hops on Keycloak
26.6:

| Hypothesis | Claim under test |
|---|---|
| H1 | Standard Token Exchange V2 of the user's realm access token, performed by the agent's client, keeps `sub` = the user and sets `azp` = the agent |
| H2 | A token carrying the `entra-exchange` client scope has exactly `aud: api://AzureADTokenExchange` |
| H3 | The exchanged token can be carried forward to the Entra-audienced assertion in the same broker run |
| H4 | Entra's federated identity credential on `fugue-agents` matches that assertion and returns an **app-only** Graph token |

It was recorded as pending on 2026-06-10 because no container runtime was running,
the realm config pinned Keycloak 26.3.1, the `fugue-platform` realm did not exist,
and no Entra tenant was provisioned.

## 2. Why it is superseded

- **The chain could never act for the user.** H4 itself expected an app-only
  token: the federated credential is pinned to the agent's service-account
  subject, so the Entra principal at the end of the chain was always the agent.
  Running the user's token through the realm added no user authority at Entra.
  It only added a hop that had to be secured: a user-subject assertion cannot
  match an agent-pinned federated credential, it is capped at a 5-minute
  lifetime, and its audience does not match (spec 2026-11-24, US1).
- **The exchange is deleted.** The RFC 8693 user exchange, the subject-token
  registry and the subject-token side channel were removed from the host with no
  shims (ADR 0094). The INV-1 lint rule
  (`.claude/linter/rules/inv-1-no-rfc8693-token-exchange.json`) keeps the
  token-exchange grant out of production source. H1 and H3 therefore test
  nothing the host does.
- **The remaining questions moved.** H2 is now a host-side check on every mint
  (below). H4, Entra accepting a realm-issued assertion, is now a question about
  two identity models: Entra Agent ID, and one app registration per agent. It is
  answered by the operator's tenant spike in the provisioning runbook, not here.
- **The original blockers are stale.** The realm repository pins Keycloak
  **26.8.2**, and its `fugue-platform` realm package exists with the
  `entra-exchange` scope and its hardcoded `api://AzureADTokenExchange`
  audience mapper. Entra provisioning remains the operator's (OOS-001).

| Original hypothesis | Disposition | Where it is decided now |
|---|---|---|
| H1 | Withdrawn: no user token is exchanged. The initiator is recorded from the verified realm token (`sub`, `entra_oid`, `entra_tid`) for attribution only | `packages/host/src/__tests__/acceptance/user-run-attribution.acceptance.test.ts` |
| H2 | Kept, as a host check: every realm assertion must carry `aud` ∋ `api://AzureADTokenExchange`, `scope` ∋ `entra-exchange` and `scope` ∋ the capability, before any Entra egress (`inspectFederatedAssertion`) | `packages/host/src/domain/__tests__/federated-assertion.test.ts`, `packages/host/src/__tests__/acceptance/capability-authority.acceptance.test.ts` |
| H3 | Withdrawn: no chain passes through a user token | INV-1 lint rule; CT-2 captures every realm request body as client_credentials |
| H4 | Moved to live verification of both identity models | [Provisioning runbook](../runbooks/entra-fugue-agents-provisioning.md) and [evidence template](../runbooks/identity-live-verification-evidence.md) |

## 3. The chains the host implements instead

All three chains share one mint path for the agent's own credential. Every realm
request is client_credentials **as the agent's own realm client**, with
`scope="entra-exchange <capability>"`, so the realm (the policy decision point)
grants both on every mint. Every Entra request authenticates with a jwt-bearer
`client_assertion`, and never with a client secret or a certificate.

- **Entra Agent ID model** (`ENTRA_IDENTITY_MODEL=agent-id`): the deployment's
  blueprint exchanges the agent's realm assertion for the agent identity
  (`fmi_path`) and receives T1. The agent identity then authenticates with T1.
- **Fallback model** (`ENTRA_IDENTITY_MODEL=app-registration`): the agent's own
  app registration authenticates with its realm assertion directly.

Both models sit behind one contract, so capability and DAG definitions do not
change between them (FR-011, SC-008). The model is declared, never defaulted: a
configured Entra leg without it refuses to boot (FR-019).

| Run | Run authority | Downstream principal | The human |
|---|---|---|---|
| Agent-origin (schedule, event, admin, team) | `agent` | The agent identity | None |
| User-origin, `app` capabilities only | `user-app` | The agent identity | Recorded for attribution only (realm `sub`, Entra `oid`, `tid`), on the run record and on every mint audit record. No user token is kept or exchanged |
| User-origin, any `delegated` capability | `user-delegated` | The user, through the agent identity | Entra authorizes the user through the agent identity by on-behalf-of. The delegation is limited to that user's own permissions |

**The `app` path.** The downstream principal is the agent identity, and the
human is recorded for attribution only. A user-origin `app` run resumes after
the user's tokens expire, because nothing in its credential path depends on
them (AS-007).

**The `delegated` path.** The caller presents an Entra user token in
`X-Fugue-Delegated-Authorization`. Its audience is the blueprint under Agent ID,
or the agent's own app under the fallback model. The host verifies its
signature, issuer, tenant, audience, expiry and version, that it is a delegated
token, that its `azp` is in `DELEGATED_CLIENT_APPS` and that its `scp` contains
`DELEGATED_SCOPE`. It then checks that the token's `oid`/`tid` match the realm
token's `entra_oid`/`entra_tid`. The agent identity performs on-behalf-of with
`offline_access`, so Entra authorizes the user through the agent identity. The
returned refresh credential is held in run-bound custody:

- sealed with AES-256-GCM and bound to (run, agent identity, `oid`, `tid`,
  custody expiry), the cipher's additional authenticated data;
- written to Redis once, and never replaced by a later redeem;
- capped at `DELEGATED_CUSTODY_MAX_SEC`, which defaults to
  min(604800 s, `HITL_RUN_TTL_SEC`);
- deleted when the run ends.

When Entra refuses a refresh, or custody is absent or expired, the run never
falls back to `app`. A HITL run parks `awaiting-reauthorization` until the
initiator presents fresh tokens at `POST /runs/:runId/delegation`. A sync run
fails with `reauthorization-required` (ADR 0095). The token-by-token view of
every hop is in
[`identity-chain-sequence.md`](../../packages/host/docs/identity-chain-sequence.md).

## 4. Status matrix

As of 2026-12-02. "Implemented" means code and tests in this repository. No
row is claimed live, because no live evidence exists.

| Chain or component | Implemented | Configured | Deployed | Live-verified |
|---|---|---|---|---|
| Agent-origin `app` path (`agent`) | Yes: `capability-authority.ts`, `realm-assertion-mint-http.ts`, both Entra authority adapters; CT-2 acceptance | No deployment in this repository sets the Entra leg (`ENTRA_TENANT_ID`, `ENTRA_AGENT_IDENTITIES`, `ENTRA_IDENTITY_MODEL`). The path is live on configuration: once those keys and `KEYCLOAK_AGENT_CLIENT_CREDENTIALS` are set, the wiring selects the HTTP adapters (`mintLegsOf`). Without them, every acquisition fails closed `authority-unconfigured` | No | No. PENDING-LIVE-VERIFICATION, recorded in the [evidence template](../runbooks/identity-live-verification-evidence.md) |
| User-origin `app` path (`user-app`, attribution only) | Yes: `run-authority.ts` planner, initiator on the run record and audit; CT-1 and CT-4 acceptance | As the agent-origin row. The realm must also issue `entra_oid`/`entra_tid` on user tokens (realm item R1). The host refuses a user token without them | No | No. PENDING-LIVE-VERIFICATION, recorded in the [evidence template](../runbooks/identity-live-verification-evidence.md) |
| Delegated path (`user-delegated`: on-behalf-of, custody) | Yes: `entra-user-token-verifier.ts`, `delegation-establishment.ts`, `run-custody-cell.ts`, `custody-cipher.ts`, `delegated-custody-store-redis.ts`; CT-1 and CT-3 acceptance. The catalog declares no `delegated` capability yet | No: the delegation leg (`DELEGATED_CUSTODY_KEYS`, `DELEGATED_CLIENT_APPS`, `DELEGATED_SCOPE`) is unset everywhere. A delegating run is refused `delegation-unconfigured`, naming the key | No | No. Spike items D8 (a) to (d) are open. PENDING-LIVE-VERIFICATION, recorded in the [evidence template](../runbooks/identity-live-verification-evidence.md) |
| Re-authorization (`POST /runs/:runId/delegation`) | Yes: `reauthorizeRun`, `createReauthorizeRunHandler`; CT-3 `run-reauthorization.acceptance.test.ts` | Needs the delegated path's configuration | No | No. PENDING-LIVE-VERIFICATION, recorded in the [evidence template](../runbooks/identity-live-verification-evidence.md) |
| Realm side (`fugue-platform`, cross-repo items R1 to R6) | Partial: the realm package has the `entra-exchange` scope and its audience mapper on Keycloak 26.8.2. R1 to R6 are not implemented: the realm has no `entra_oid` mapper | No | Not evidenced | No |
| Entra Agent ID model vs fallback model | Both adapters implemented and tested over injected transports (`entra-agent-id-authority.test.ts`, `entra-app-registration-authority.test.ts`) | No tenant is provisioned. Which model a tenant uses is the runbook's Agent ID spike's decision | No | No. PENDING-LIVE-VERIFICATION, recorded in the [evidence template](../runbooks/identity-live-verification-evidence.md) |

## 5. References

- Decisions: [ADR 0093](../adr/0093-per-agent-entra-identity.md) ·
  [ADR 0094](../adr/0094-per-capability-authority-mode-no-user-exchange.md) ·
  [ADR 0095](../adr/0095-delegated-continuation-run-bound-custody.md) ·
  [ADR 0096](../adr/0096-durable-park-on-caller-classified-node-failure.md)
  (the park seam re-authorization uses).
- Operator procedures: [Entra provisioning runbook](../runbooks/entra-fugue-agents-provisioning.md)
  (both models, the Agent ID spike, delegated-scope hardening, cut-offs,
  re-authorization) and the
  [live verification evidence template](../runbooks/identity-live-verification-evidence.md).
- Host docs: [auth](../../packages/host/docs/auth.md) ·
  [identity chain sequence](../../packages/host/docs/identity-chain-sequence.md) ·
  [data handling](../../packages/host/docs/data-handling.md).
- Consolidated model: [team-security-and-capabilities.md](../team-security-and-capabilities.md).
- Spec and plan: `.claude/specs/2026-11-24-agent-identity-redesign/spec.md`,
  `.claude/plans/2026-11-24-agent-identity-redesign.md`.

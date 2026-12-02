# ADR-0093: One capability-facing contract, two Entra identity adapters, explicit model in configuration

## Status
Accepted (2026-12-02). Supersedes [ADR-0055](0055-one-entra-app-per-trust-boundary.md) (one Entra app per trust boundary, the single `fugue-agents` app).

## Context

Under ADR-0055 every agent client federated into one shared Entra app,
`fugue-agents`, which held the union of all agents' application permissions.
Every downstream credential was therefore issued to the same principal. Entra
sign-in logs could not tell agents apart. Revoking one agent meant revoking all
of them. Each agent's Entra ceiling was the union. The redesign requires that
two agent clients on one host receive credentials issued to distinct Entra
identities (AS-004), and that the blast-radius unit is one host deployment, not
the whole tenant (NFR-011).

Entra offers two ways to give each agent its own identity. **Entra Agent ID**
puts one *blueprint* per host deployment in front of one *agent identity* per
agent client. The blueprint federates with the realm and obtains an
intermediate token (T1) for a named agent identity, and that agent identity
then authenticates with T1. The alternative is one ordinary **app registration**
per agent client, each trusting the realm through its own federated credential.
Whether a tenant can use Agent ID with a non-Microsoft issuer is not known until
the operator runs the tenant spike (spec Open Question 2;
[runbook §7](../runbooks/entra-fugue-agents-provisioning.md)). Agent ID also
caps a blueprint at 20 federated credentials, so a deployment with more agent
clients needs the fallback.

Two constraints hold for both models. Switching models must need no change to
any capability or DAG definition (FR-011, SC-008). No Entra request may present
a static client secret or a certificate (FR-012). The model also has to be
declared rather than guessed (FR-019, AS-033): a default would silently pick a
grant shape the tenant may not support.

## Options Considered

1. **One port, two adapters, model declared in configuration with no default** (chosen)
   - Pros: capability and DAG code depends on one contract, so the model is
     invisible above the wiring. Both models are built and tested before the
     spike answers. A tenant that fails the spike, or has more than 20 agents,
     switches by configuration alone. An undeclared model fails at boot, not
     at the first mint.
   - Cons: two adapters to maintain and to verify live. Operators must set one
     more key.

2. **Agent ID only, or Agent ID as the default model**
   - Pros: one adapter, and the model Microsoft positions for agents.
   - Cons: the tenant spike is unresolved, so the host could ship on a grant
     shape the tenant rejects, with no fallback short of a code change. A
     default hides that choice from the operator. It also cannot serve more than
     20 agent clients per deployment.

3. **Keep the shared `fugue-agents` app as a third model**
   - Pros: no migration for existing deployments.
   - Cons: it cannot meet AS-004 or per-agent revocation, which are the reasons
     for the redesign. A third model also widens the configuration and test
     matrix for a shape that is being retired.

## Decision

**The `EntraAgentAuthority` port has two adapters, one per identity model. The adapter is chosen by the `EntraDirectory` variant that `ENTRA_IDENTITY_MODEL` declares, and there is no default.**

- **Port.** `EntraAgentAuthority { acquireApp, establishDelegation, redeemDelegation }`
  is declared once in `packages/host/src/domain/capability-authority-contract.ts`
  and named by `packages/host/src/domain/port/entra-agent-authority.ts`. Each
  operation takes the agent's `EntraIdentityRef` and its realm assertion
  (ADR 0098). No implementation answers a failed delegation with app authority.
- **Agent ID adapter.** `createAgentIdAuthority`
  (`packages/host/src/adapters/entra-agent-id-authority.ts`) makes every grant in
  two requests. Step 1 is client_credentials as the blueprint
  (`client_id=<blueprint>`, `scope=api://AzureADTokenExchange/.default`,
  `fmi_path=<agent identity>`, `client_assertion=<realm assertion>`), yielding
  T1. Step 2 is made as the agent identity with `client_assertion=T1`:
  client_credentials to `<resource>/.default`, on-behalf-of, or the refresh
  redeem. A failed step 1 ends the grant, so step 2 is never sent. T1 is per
  grant and never kept.
- **App-registration adapter.** `createAppRegistrationAuthority`
  (`packages/host/src/adapters/entra-app-registration-authority.ts`) makes every
  grant in one request as the agent's own app, with
  `client_assertion=<realm assertion>`: client_credentials, on-behalf-of, or the
  refresh redeem.
- **Shared endpoint.** Request bodies and fault classification for both adapters
  live in `packages/host/src/adapters/entra-token-endpoint.ts`. Every body uses
  the jwt-bearer `client_assertion`; none carries a secret or certificate.
- **Model in configuration.** `ENTRA_IDENTITY_MODEL` is `agent-id` or
  `app-registration`. `planAuthorityLegs` (`packages/host/src/domain/authority-legs.ts`)
  parses it with `ENTRA_TENANT_ID`, `ENTRA_BLUEPRINT_CLIENT_ID` and
  `ENTRA_AGENT_IDENTITIES` into the `EntraDirectory` ADT
  (`packages/host/src/domain/run-authority-contract.ts`). The `agent-id` variant
  carries the blueprint; the `app-registration` variant cannot hold one. A
  configured Entra leg is refused at boot (`identity-config-invalid`) for a
  missing or unknown model, a missing blueprint under `agent-id`, a blueprint set
  under `app-registration`, or an agent client that is mapped with no identity,
  given an identity with no mapping, or shares an identity with another agent.
- **Selection.** `packages/host/src/adapters/run-authority-wiring.ts` matches
  exhaustively on the directory's `model` to build the one adapter. Capability
  and DAG definitions never see the model. A dark Entra leg gets
  `createUnwiredMintPath`'s Entra authority, which holds no transport and fails every
  grant closed.
- **Per-identity separation.** The token cache key
  (`packages/host/src/domain/token-cache.ts`) includes every component of the
  identity (model, tenant, blueprint under `agent-id`, agent identity), so one
  agent's credential is never returned to another. The delegated user token's
  audience follows the model through `delegatedAudienceFor`: the blueprint under
  `agent-id`, the agent's own app under `app-registration`.
- **Removed.** `ENTRA_CLIENT_ID` and the single `fugue-agents` app are gone,
  together with the old single-app WIF adapter. A leftover `ENTRA_CLIENT_ID` is refused by name
  at boot with a migration hint (`removed-key`), in every leg state, so it can
  never go silently dark.

## Consequences

**Positive:**
- Each agent's credentials are issued to its own Entra identity. Sign-in logs,
  downstream permissions and revocation are per agent, and a host compromise
  exposes only the identities under that deployment's blueprint or fallback set.
- Switching model is a configuration change. Capability and DAG definitions are
  identical under both.
- The model is explicit and complete at boot. A half-configured topology refuses
  to start and names every offender, instead of failing at the first mint.
- No Entra request in either model carries a static secret or certificate.

**Negative:**
- Two grant shapes must be maintained and each verified live. Until the operator
  records a spike result, no deployment has a selected model.
- Agent ID costs two token-endpoint round trips per grant (T1 is not cached),
  and a blueprint holds at most 20 federated credentials, which limits agents per
  deployment.
- More Entra objects to provision: one identity per agent client, plus the
  blueprint under Agent ID. Each new agent needs its own identity and consent,
  which is the per-agent ceremony ADR-0055 avoided.
- Deployments on `fugue-agents` must migrate before they upgrade, because the
  removed key refuses boot rather than being ignored.

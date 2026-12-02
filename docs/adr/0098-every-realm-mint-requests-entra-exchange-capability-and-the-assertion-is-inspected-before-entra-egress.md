# ADR-0098: Every realm mint requests `entra-exchange <capability>`, and the assertion is inspected before Entra egress

## Status
Accepted (2026-12-02). Amends [ADR-0057](0057-keycloak-optional-scopes-mirror-permissions.md): the token request and where its grants are checked.

## Context

Every Entra-federated credential the host acquires for an agent starts with a
realm assertion: a Keycloak token minted for the agent's own realm client and
presented to Entra as a jwt-bearer `client_assertion` (ADR 0093). Entra accepts
it only when its `aud` is exactly `api://AzureADTokenExchange`, the audience
pinned in every federated credential (ADR 0056). The realm stamps that audience
through its `entra-exchange` optional client scope.

The previous mint asked for the capability scope alone and narrowed the token
with an `audience` parameter set to the downstream resource. The assertion
therefore lacked the Entra-exchange audience, and every federated acquisition
failed at Entra (FR-001, SC-001).

Fixing the audience must not move policy out of the realm. ADR 0057 makes the
realm the policy decision point: an agent may use a capability only if its
client has that capability's optional scope assigned, and an ungranted
capability is refused before any Entra egress (FR-013). Keycloak handles an
unassigned optional scope in one of two ways. It rejects the request with
`invalid_scope`, or it silently drops the scope and still issues a token.
Without a check, a dropped grant reaches Entra and comes back as an opaque
AADSTS error, or federates a token the realm never authorized for that
capability (AS-003).

## Options Considered

1. **Request `entra-exchange <capability>` on every mint and inspect the assertion before egress (chosen)**
   - Pros: the audience fix and the capability grant come from one realm
     decision on every mint, so the realm stays the policy decision point.
     Both Keycloak behaviours, rejection and silent drop, end in the same typed
     refusal before any Entra request. The refusal names the missing grant, so
     an operator knows which scope assignment to fix.
   - Cons: one decode and inspection on every cache miss. The inspection reads
     an unverified payload, so it is a sanity check, not a trust decision.

2. **Request `entra-exchange` alone and check the capability locally**
   - Pros: one realm scope per agent, and a simpler realm configuration.
   - Cons: the host decides the capability grant, which bypasses the realm as
     the policy decision point (ADR 0057, FR-013). The assertion would federate
     every capability the Entra identity holds, not the one requested.

3. **Request both grants and trust the minted token without inspection**
   - Pros: no decoding in the host.
   - Cons: a silently dropped scope surfaces later as an opaque Entra AADSTS
     error, or as a federated token for a capability the realm did not grant.
     AS-003 (a typed error naming the grant, with no Entra egress) cannot be
     met.

4. **Keep the `audience` parameter and add `entra-exchange`**
   - Pros: a smaller change to the old request.
   - Cons: the `audience` parameter competes with the scope's audience mapper.
     The realm configuration validators forbid any audience mapper on an agent assertion
     other than `entra-exchange`, so the request must not ask for one.

## Decision

**Every realm mint is `client_credentials` as the agent's own realm client with `scope="entra-exchange <capability>"` and no `audience` parameter, and the minted assertion is inspected for the Entra-exchange audience and both grants before it can reach Entra.**

- **Port.** `RealmAssertionMint.mintFederationAssertion(agent, capability, signal)`
  is declared in `packages/host/src/domain/capability-authority-contract.ts`
  and named in `packages/host/src/domain/port/realm-assertion-mint.ts`. It
  returns `Result<FederatedAssertion, AppAcquisitionFault>` and never rejects.
  Its only callers are the app path in
  `packages/host/src/adapters/capability-authority.ts`, delegation
  establishment in `packages/host/src/adapters/delegation-establishment.ts` and
  the custody redeem in `packages/host/src/adapters/run-custody-cell.ts`.
  Every Entra acquisition, app or delegated, therefore starts with this mint.
- **HTTP adapter.** `packages/host/src/adapters/realm-assertion-mint-http.ts`
  posts `grant_type=client_credentials`, the agent's `client_id` and
  `client_secret` from `KEYCLOAK_AGENT_CLIENT_CREDENTIALS`, and the scope with
  the grants in the order `entra-exchange`, then the capability. There is no
  `audience` and no subject token; no user token is ever exchanged (FR-003).
  An agent with no credential entry fails `unconfigured{absent}` with no
  egress. A dark Keycloak or Entra leg selects
  the realm mint of `packages/host/src/adapters/unwired-mint-path.ts`, which fails
  `unconfigured{absent}` naming the missing keys.
- **Inspection.** `inspectFederatedAssertion` in
  `packages/host/src/domain/federated-assertion.ts` is pure. It decodes the
  compact JWT payload and requires that `aud` contains
  `api://AzureADTokenExchange`, that `scope` contains `entra-exchange`, and that
  `scope` contains the capability's name. A claim of the wrong type, or a
  payload that cannot be decoded, proves nothing. It is the only builder of the
  branded `FederatedAssertion`, which holds the token as a `RedactedSecret`.
  Every `EntraAgentAuthority` operation takes a `FederatedAssertion`, so an
  uninspected token cannot reach Entra by type.
- **Refusal.** A realm `invalid_scope` (through `classifyTokenEndpointError` in
  `packages/host/src/domain/token-endpoint-error.ts`), a 2xx with no usable
  `access_token`, or an assertion missing a grant is the fault `grant-missing`.
  It names every missing grant, `entra-exchange` first. An absent exchange
  audience counts as the missing `entra-exchange` grant.
  `packages/host/src/domain/acquisition-fault.ts` projects it to
  `authority-unavailable{federation-grant-missing, grants}`, which
  `packages/host/src/domain/framework-error-http.ts` maps to 403, a settled
  denial that does not count toward the circuit breaker (ADR 0101). No refusal
  carries the token.
- **Caching.** The capability stays in both token-cache keys
  (`packages/host/src/domain/token-cache.ts`), so the realm is consulted per
  capability and a grant for one capability never answers for another.

## Consequences

**Positive:**
- The assertion carries the audience Entra's token exchange requires, so
  federated acquisition works under both identity models (ADR 0093).
- The realm authorizes each capability at every mint, so revoking an agent's
  scope assignment takes effect at the next cache miss, without a host change.
- Both Keycloak behaviours for an unassigned scope become one typed, actionable
  refusal before any Entra egress (AS-003).
- The brand makes "inspected before egress" a property of the types, not of
  call-site discipline.

**Negative:**
- Each cache miss decodes and inspects one JWT. The cost falls within the
  acquisition overhead budget (NFR-002).
- The inspection does not verify the signature. It trusts the realm's TLS
  endpoint for authenticity and leaves signature verification to Entra. A
  forged payload would pass the check and then fail at Entra.
- Correct behaviour depends on realm configuration outside this repository:
  the `entra-exchange` scope with its fixed audience mapper, assigned only to
  agent clients, and one optional scope per capability. A misconfigured realm
  shows up as `federation-grant-missing` at run time, not at host boot.
- Caching per capability means more realm mints than a single agent-wide
  assertion would need.

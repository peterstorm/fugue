# ADR-0104: New identity ports are owned by the domain (flagged convention conflict)

## Status
Accepted (2026-12-02)

## Context

The agent identity redesign (ADR 0093, ADR 0094) adds three I/O collaborators
to the host:

- the **realm assertion mint**, the Keycloak token endpoint that issues an
  agent's `entra-exchange <capability>` assertion (ADR 0098);
- the **Entra agent authority**, the Entra token endpoint for one identity
  model (Agent ID or app registration), used app-only or on behalf of the run's
  initiator;
- the **delegated custody store**, the Redis record that holds a run's sealed
  refresh credential (ADR 0095).

Each needs a seam. When either identity leg is dark, the mint and the Entra
authority must make zero egress (CT-2), so each needs a production
implementation that refuses. The redeem decision and the custody lifecycle
matrix must also be testable without a Redis server (D2). A fourth candidate,
the Entra user-token verifier (ADR 0100), talks to a JWKS endpoint.

The binding Loom architecture rule says a port is owned by the domain, and the
Loom TypeScript rule puts port type aliases in a domain/port directory. The
host had no such directory. Its local conventions are different:

- host-wide ports go in the type-only root aggregator
  `packages/host/src/ports.ts` (`RedisPort`, `LogPort`, `TokenStorePort`);
- subsystem ports have their own file, such as `packages/host/src/hitl/ports.ts`;
- supervisor ports are declared in the modules that use them;
- some seams are declared in an adapter file, such as `EntraClient` in
  `packages/host/src/adapters/entra-token-endpoint.ts` and the seams in the
  former Keycloak token-endpoint adapter (deleted with the legacy broker).

When a rule disagrees with local convention, the rule wins and the conflict is
flagged. This ADR records that conflict.

## Options Considered

1. **New ports in `packages/host/src/domain/port/`, adapters in
   `packages/host/src/adapters/`**
   - Pros: follows the binding rule. The domain module in
     `.claude/linter/rules/config.json` and boundary B of
     `packages/host/src/__tests__/architecture/import-boundaries.test.ts`
     already let the domain import from inside itself, so no new grant is
     needed. Pure code that every implementation of a port shares can sit
     beside the port, under the domain's purity rules.
   - Cons: the host now has a fifth place where ports live. Readers must know
     that the identity ports live somewhere different from the older ones.

2. **Declare each port in its adapter file (local convention)**
   - Pros: matches `packages/host/src/adapters/entra-token-endpoint.ts` and the
     deleted Keycloak token-endpoint adapter. No new directory.
   - Cons: the domain-typed contract then belongs to the vendor side. A second
     adapter (the unwired one, or the in-memory fake) would import its contract
     from a sibling HTTP or Redis adapter. That inverts the rule's "the port
     belongs to the consumer".

3. **Add them to the root aggregator `packages/host/src/ports.ts`**
   - Pros: one existing home for host-wide ports.
   - Cons: boundary C keeps that aggregator free of runtime exports. The
     custody store's shared key, encoding and read parser could not live
     there, so the Redis store and the fake could drift apart. The file would
     also mix infrastructure primitives (`RedisPort`) with domain capability
     ports.

4. **Make the user-token verifier a port as well**
   - Pros: all four identity seams would look the same.
   - Cons: the verifier has only one implementation, and admission pass 1
     reaches it only on a wired leg. The rule's "do not port-ify a seam with
     no second implementation" applies. The JWKS transport is already the
     seam tests need.

Moving the existing ports into the new directory was not considered. That is
a refactor of shipped code and outside this redesign's scope.

## Decision

**New identity ports are owned by `packages/host/src/domain/`, their adapters
live in `packages/host/src/adapters/`, and each port has at least two
implementations. A port a contract file declares is imported from that
contract; `packages/host/src/domain/port/` holds the ports with a module of
their own (amended 2026-12-26, #75).**

- `RealmAssertionMint` is declared once, by CT-2, in
  `packages/host/src/domain/capability-authority-contract.ts`. It has two
  implementations: `packages/host/src/adapters/realm-assertion-mint-http.ts`
  (`createHttpRealmAssertionMint`) and the dark mint path's in
  `packages/host/src/adapters/unwired-mint-path.ts`
  (`unconfigured{why: absent}` naming the missing keys).
- `EntraAgentAuthority` is declared in the same contract. It has three
  implementations: `packages/host/src/adapters/entra-agent-id-authority.ts`,
  `packages/host/src/adapters/entra-app-registration-authority.ts` and the
  dark mint path's in `packages/host/src/adapters/unwired-mint-path.ts`.
- `packages/host/src/domain/port/delegated-custody-store.ts` holds the half
  that every implementation of `DelegatedCustodyStore` shares. The port type
  itself is declared in CT-3's
  `packages/host/src/domain/delegated-custody-contract.ts`. The shared half is
  pure: `custodyKeyOf`, `encodeCustody`, `readCustody` (the only builder of
  `CustodyVersion` and `HeldRead`), `establishmentOf` and `revocationOf`. Its
  implementations are
  `packages/host/src/adapters/delegated-custody-store-redis.ts`
  (`createRedisDelegatedCustodyStore`, used in every deployment) and the
  in-memory fake
  `packages/host/src/__tests__/fixtures/delegated-custody-store-fake.ts`.
- **One selection decides both mint-path implementations.**
  `packages/host/src/adapters/run-authority-wiring.ts` builds the mint and the
  Entra authority together in `mintPathOf(mintLegsOf(legs), transports)`. If
  either leg is dark, both are unwired and the `EntraIdentityResolver`
  refuses, so a dark Entra leg makes no realm egress. The capability authority
  is given only the resolver, never the legs.
- **The verifier is not a port.** `verifyEntraUserToken` in
  `packages/host/src/adapters/entra-user-token-verifier.ts` is a plain adapter
  function. Its seam is `JwksTransport`
  (`packages/host/src/domain/run-authority-contract.ts`), which reaches it
  through `createEntraJwks`.
- **Invariants.** Modules in the port directory do no I/O and import nothing
  from adapters. The domain lint module and import boundary B enforce this.
  Adapters depend on the domain and never the other way round. Existing ports
  in `packages/host/src/ports.ts`, `packages/host/src/hitl/ports.ts`, the
  supervisor and adapter files such as
  `packages/host/src/adapters/entra-token-endpoint.ts` keep their places.

## Consequences

**Positive:**
- The identity seams are owned by the consumer and typed in domain terms. No
  adapter imports its contract from another adapter.
- The custody store's key, record format and read parsing are written once,
  so the Redis store and the fake cannot drift apart. The redeem decision and
  the lifecycle matrices run against the fake without a Redis server.
- The unwired implementations are real production code. A dark leg is a
  selected implementation, not a branch inside the HTTP adapters.
- Not making the verifier a port keeps the seam count honest: only seams that
  earn a second implementation become ports.

**Negative:**
- The host now has six places where ports live (the root aggregator, the
  HITL ports file, inline supervisor ports, seams declared in adapter files
  such as `EntraClient`, the domain contract files, and the new port
  directory), and nothing marks which convention new code should follow outside this
  redesign. This is the flagged conflict. Unifying the conventions is a
  separate decision.
- The port directory is not the full list of identity ports: those a contract
  declares are found in the contract. Until 2026-12-26 two modules there only
  re-exported a contract's type, and importers disagreed on which path to use;
  they were deleted (#75).
- The custody port module is not types-only, as the TypeScript rule's layout
  describes the port directory. It holds pure functions on purpose, so that
  the store implementations stay aligned.
- `RealmAssertionMint` has only one implementation that does egress. Its
  second implementation is the unwired one, which the dark-leg rule requires.
  It is not there for swappability, and tests fake the mint with plain
  objects.

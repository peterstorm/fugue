# ADR-0054: CapabilityBroker port + pass-through default in the framework; Keycloak/Entra impl in the host

> **Consolidated reference:** the live, end-to-end team-security picture this decision feeds into lives in [`docs/team-security-and-capabilities.md`](../team-security-and-capabilities.md). This ADR remains the immutable "why".

## Status

Accepted; partially superseded by [ADR 0097 — run-bound authority replaces the process-global subject-token side channel](0097-run-bound-authority-replaces-the-process-global-subject-token-side-channel.md) (2026-12-02).

> **Successor pointer.** The decision below is the historical record. Its wording is unchanged; the only edit is that identifiers which no longer exist in the code (deleted files) lost their code formatting, so they no longer read as live references. Read it with these changes.
>
> **Superseded:**
>
> - **The live broker (host only).** packages/host/src/adapters/keycloak-broker.ts was deleted. The host's broker is the per-run broker that `forRun` on `createCapabilityAuthority` (`packages/host/src/adapters/capability-authority.ts`) builds, closed over the run's bound authority ([ADR 0097](0097-run-bound-authority-replaces-the-process-global-subject-token-side-channel.md)). It never reads `inv.origin` and does not dispatch on the origin's kind: per requirement, the pure `routeRequirement` over the run's admitted access chooses `app`, `delegated`, `pass-through` or `refused-not-admitted`.
> - **No user token exchange.** No origin is minted through Token Exchange V2 ([ADR 0094](0094-per-capability-authority-mode-no-user-exchange.md)). Every realm mint is `client_credentials` as the agent's own realm client ([ADR 0098](0098-every-realm-mint-requests-entra-exchange-capability-and-the-assertion-is-inspected-before-entra-egress.md)).
> - **The host broker's `provides`.** It claims every name the run's routing does not route `pass-through`, rather than every well-formed `<provider>:<operation>` name.
>
> **Still in force:**
>
> - The `CapabilityBroker` port and the pass-through default live in `@fuguejs/framework`; the live broker lives only in the host (FR-206), under the Rule of Three.
> - The provider-agnostic boundary (FR-204). The framework's `InvocationOrigin` is unchanged ([ADR 0097](0097-run-bound-authority-replaces-the-process-global-subject-token-side-channel.md)).

## Context

Identity-scoped capabilities introduce a new authority axis: given one node
invocation and the `requires` it declares, *something* must resolve the scoped
client set that invocation is allowed to use — minting narrowly-scoped,
operation-narrowed downstream tokens per hop. Today there is no such seam. The
host's `extractClients` builds a static client record once and that same record
is handed to every node of every run regardless of identity. Authority is global
and unscoped.

The question is **where the authority seam lives**. The obvious path is to grow
the minting machinery host-side only, beside the existing `extractClients`. But
`@fuguejs/framework` is consumed two ways: through the host (the deployed
process), and *directly* by framework-only embedders that bring their own
identity substrate and never run the host at all. The flagship security feature
of this effort — per-invocation, fail-closed, narrowed capabilities — is exactly
the kind of feature that must not be host-exclusive. A framework-only embedder
that declares `requires: ["msgraph:mail.send"]` must be able to plug in *its own*
broker and get the same authority discipline.

Two forces are in tension. (1) The seam (the port and its default) must live in
the framework, the same layer `CapabilityHandle` occupies, so any embedder can
target it — and it must reference no concrete identity provider (FR-204). (2)
The concrete Keycloak/Entra implementation is large, provider-specific, and
operationally coupled to the deployed process; it belongs in the host
(FR-206). And cutting across both: the migration to this new seam must be
**zero-regression** — every DAG and embedder that compiles and runs today must
keep byte-identical capability behavior with no migration step (FR-203,
SC-005, US3).

## Options Considered

1. **Grow `mintFor` machinery host-side only (rejected seed).**
   - Pros: One place to write it; no new framework surface; the host already
     owns `extractClients` and all provider config.
   - Cons: Framework-only embedders get nothing — the flagship security feature
     becomes host-exclusive, contradicting the reason it exists (FR-206, US3).
     The seam never gets defined in the layer that owns capabilities, so a later
     "lift it into the framework" extraction is forced — a painful refactor of a
     shipped, security-critical authority path with live token flows, done under
     worse conditions than now.

2. **Define the `CapabilityBroker` port + a pass-through default in the framework;
   put the Keycloak/Entra implementation only in the host (chosen).**
   - Pros: The authority seam lives where capabilities live, so any embedder can
     supply a broker. The pass-through default reproduces today's behavior exactly
     and *is itself the migration path* — zero-regression by construction. The
     provider-specific code stays out of the framework (no Keycloak/Entra import,
     type, or string literal crosses the boundary).
   - Cons: Two artifacts to maintain (port + default) instead of one inline change.
     A second, host-only concrete broker must be kept in lockstep with the port's
     contract.

3. **Ship the Keycloak broker in the framework directly (or in a mandatory adapter).**
   - Pros: Every embedder gets the live broker out of the box.
   - Cons: Forces a concrete identity provider on every framework consumer,
     violating FR-204 and defeating the whole point of a substrate-agnostic
     seam. Couples the framework to Keycloak/Entra operational concerns. Rejected.

## Decision

**The `CapabilityBroker` port and a zero-regression pass-through default live in
`@fuguejs/framework`; the live Keycloak/Entra broker lives only in the host.**

### The port (framework)

`packages/framework/src/types/capability-broker.ts` defines the authority seam in
the same layer as `CapabilityHandle`. The two axes are deliberately orthogonal:

- `CapabilityHandle` owns **lifecycle** (`connect`/`close`/`healthCheck`,
  connection pools) — BOOT-scoped, opened once, shared across runs. The broker
  does not touch it (FR-205).
- `CapabilityBroker` owns **authority** — per node / run / identity.

The port is two methods over named types — a required `mintFor` and an
optional `provides?`:

```ts
interface CapabilityBroker {
  mintFor(
    inv: Invocation,
    requires: readonly Capability[],
  ): Promise<Result<ScopedCapabilityHandle, FrameworkError>>;

  provides?(cap: Capability): boolean;
}
```

- `Invocation` carries the correlation triple (`runId`/`dagId`/`nodeId`) and an
  `InvocationOrigin` discriminated union — `{ kind: "agent" }` or
  `{ kind: "user" }`, never an ambiguous blend. The pass-through default ignores
  `origin` entirely; the live Keycloak broker dispatches on it to select the
  authority strategy.
- `ScopedCapabilityHandle = Partial<{ readonly [K in Capability]: CapabilityRegistry[K] }>`
  mirrors `extractClients`' output shape, so a broker drops in wherever a static
  client record was consumed.
- Errors flow on the `Result` channel as `FrameworkError`, never thrown across
  the boundary.
- `mintFor` is `async` because real brokers reach a token endpoint; the default
  resolves synchronously-wrapped (no I/O).
- `provides?(cap)` answers "does this broker mint `cap` per-invocation rather
  than expecting it on the boot-scoped base context?" Run-start capability
  validation (`validateCapabilities`) consults it: a broker-provided capability
  is minted per node at dispatch, so the run-start check must not fail it as
  `missing-capability`; everything else is still validated against the base
  context. It is optional and defaults to "provides nothing" — the pass-through
  broker omits it, so the zero-regression path validates exactly as before; the
  host's Keycloak broker implements it to claim the well-formed
  `"<provider>:<operation>"` scope names it resolves at dispatch.

**Invariant — provider-agnostic boundary (FR-204):** neither the port nor the
pass-through default references Keycloak or Entra — no import, no type name, no
string literal. Verified: a grep for `keycloak`/`entra` across
`capability-broker.ts` and `passthrough-broker.ts` returns nothing.

### The pass-through default (framework)

`packages/framework/src/shared/passthrough-broker.ts` ships
`createPassthroughBroker(clients)`. Its `mintFor` resolves to `ok(clients)` for
every invocation — **the same object reference it was constructed with, never a
copy** — ignoring both `inv` and `requires`:

```ts
export const createPassthroughBroker = (
  clients: ScopedCapabilityHandle,
): CapabilityBroker => ({
  mintFor: (_inv, _requires) => Promise.resolve(ok(clients)),
});
```

This reproduces the static behavior exactly: it mints nothing and makes zero
token requests (SC-008 satisfied trivially), handing back byte-identical client
references (SC-005). As wired today, though, the production zero-regression path
is **no broker at all**: the host passes `extractClients`' output straight to
`makeNodeContext` as the boot-scoped base context, and when no broker is wired
into `runDag` (no `REALM_JWT_ISSUER`), minting is skipped entirely — the host
never constructs a pass-through broker. `createPassthroughBroker` is retained as
an embedder convenience (a drop-in `CapabilityBroker` over a fixed client set),
not production wiring; every DAG/embedder compiling today keeps working with no
migration step because the unbrokered path is unchanged (FR-202/203, US3).

### The live broker (host only — FR-206)

packages/host/src/adapters/keycloak-broker.ts implements the same
`CapabilityBroker` port against Keycloak + Entra WIF. It dispatches on
`inv.origin.kind` (agent → `client_credentials`; user → Token Exchange
V2), runs a local fail-closed policy gate that refuses unassigned scopes
**before any Entra call**, mints/exchanges tokens through injected endpoints with
a pure `(identity, audience, scope)`-keyed cache, and returns operation-narrowed
handles that expose only the named operation (no raw client/token reachable). All
of this — every Keycloak and Entra type — lives under `packages/host` and never
crosses into the framework.

### Rule of Three

The live broker stays in the host. An optional `@fuguejs/keycloak-broker` adapter
package is extracted **only if a second Keycloak-using embedder appears** — not
preemptively. One consumer is not a pattern; a shared package now would be
speculative generality maintained on faith.

## Consequences

**Positive:**

- The flagship security feature is available to every framework consumer, not
  just the host: any embedder supplies its own `CapabilityBroker` over the same
  port (US3, FR-206).
- Zero-regression is guaranteed *by construction*, not by test diligence — with
  no broker wired, `runDag` skips minting and the unchanged path is literally
  unchanged; the pass-through default offers the same byte-identical guarantee
  to embedders that do wire the broker seam (FR-202/203, SC-005).
- The framework stays substrate-agnostic: no Keycloak/Entra coupling crosses the
  boundary (FR-204), so non-Keycloak embedders are first-class.
- Lifecycle and authority are cleanly separated — pools stay boot-scoped and
  untouched while authority becomes per-invocation (FR-205).
- The painful "lift host code into the framework later" extraction is avoided:
  the seam is defined correctly the first time.

**Negative:**

- Two framework artifacts (port + default) plus a host implementation must be
  kept in lockstep with the port's contract; a change to `mintFor`'s signature
  touches all three.
- The provider-agnostic boundary is enforced by convention and a grep, not by the
  type system — a future contributor could import a provider type into the
  framework broker files. Mitigated by the explicit FR-204 markers in both
  files and this ADR's stated invariant.
- A framework-only embedder that wants live identity-scoped capabilities must
  supply its own broker; the framework ships only the pass-through default. This
  is the deliberate trade for substrate-agnosticism, and the Rule-of-Three note
  records when (and only when) a reusable adapter gets extracted.

## Amendment — residual vendor-literal leak removed (2026-06-12)

**Status:** Accepted. Refines the provider-agnostic-boundary invariant
(FR-204) above.

One residual vendor-literal leak remained in the framework: the
`infra-unreachable.operation` union in the framework error taxonomy named
vendor hops (`"client-credentials" | "token-exchange" | "entra-wif" |
"graph"`). Per the ADR-0059 amendment of the same date, it has been removed:
the union is now the role categories
`"mint" | "exchange" | "federation" | "downstream"`, and vendor hop names
travel in the free-form `hop: string` field for diagnostics. The framework now
carries only role categories — no vendor literal crosses the boundary.

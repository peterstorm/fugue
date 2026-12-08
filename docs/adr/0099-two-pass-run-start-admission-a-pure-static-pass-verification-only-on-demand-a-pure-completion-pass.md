# ADR-0099: Two-pass run-start admission: a pure static pass, verification only on demand, a pure completion pass

## Status
Accepted (2026-12-02). Amended by [ADR-0114](0114-the-identity-contracts-hold-their-brands-vocabularies-and-inputs-by-type-and-lint.md) (2026-12-08, #73): `AdmittedRun` is distributive over its plan and has one minter, held by lint.

## Context

Under run-bound authority
([ADR 0097](0097-run-bound-authority-replaces-the-process-global-subject-token-side-channel.md))
a run's authority is decided once, at
start, and the run carries it for its whole life. That decision has to come
before anything a refused run must not cause: the HITL fork, a concurrency
slot, a circuit probe, a node context, any token egress.

Some refusals need only static facts: a requirement the catalog does not
define, a DAG with no agent client, an admin or team token on a DAG with a
`delegated` capability, a delegated header on a run that delegates nothing, a
dark delegation leg, a missing or malformed header. Others need the Entra user
token: its RS256 signature against the tenant's signing keys (network I/O),
its claims
([ADR 0100](0100-inbound-delegated-token-contract-and-identity-binding.md)) and the binding of its `oid`/`tid` to the realm token's.
The refusals form one total precedence order, which the HTTP contract and the
docs publish.

If verification ran before the static checks, any caller could make the host
fetch Entra's signing keys with a request that would be refused anyway, and a
team token sent to a delegated DAG with a junk header would be answered
`delegated-token-invalid` instead of the refusal that outranks it. Admission
also had to be testable without faking the planner, and the token checked
against an audience from exactly one source (INV-5).

## Options Considered

1. **One planner over an already-verified presentation**: verify the header
   first, then decide every refusal in one function over the result
   - Pros: one function, one call site.
   - Cons: JWKS egress happens before static refusals that outrank it, so
     refusable requests probe Entra. It needs a "present but unverified" hedge for a
     host whose Entra leg is unwired.

2. **A domain port for user-token verification** between the passes
   - Pros: looks like the conventional hexagonal seam.
   - Cons: one adapter and no second implementation, so it fails the deletion
     test. The seam tests need is the JWKS transport underneath.

3. **The token returned inside `signature-verified`**
   - Cons: pass 2 would have two token sources, the step's and the
     presentation's, which can disagree.

4. **Validation in `createNodeContextForDag` or in framework preflight**
   - Cons: the context factory runs after concurrency acquisition. A
     framework preflight hook that checks authority before the DAG runs puts
     vendor identity (Entra tokens, the capability catalog) in the framework.

5. **Two pure passes around one on-demand I/O step** (chosen)
   - Pros: no egress on a statically refusable request. The precedence is a
     type fact. Both passes are total over closed unions and property-testable
     with no fakes.
   - Cons: three functions plus a composition instead of one, and a branded
     step type to thread between them.

## Decision

**Run-start admission is pass 1 (pure, static), then the signature check only
for a `verify-delegated` step, then pass 2 (pure, claims and binding), composed
once into a branded `AdmittedRun` before the HITL fork and `acquire`.**

*Amended 2026-12-08 (#73):* `AdmittedRun` is distributive over its plan, so a
ts-pattern match on `plan.kind` narrows the branded run itself, with no cast:
`bindAdmission` hands a pending run on as an `AdmittedRun<PendingPlan>` and
binds a decided one with `boundFromAdmission`. The
contract-brand-single-minter-admitted-run rule
(`.claude/linter/rules/contract-brand-single-minter-admitted-run.json`) refuses
`as AdmittedRun` outside `run-authority-admission.ts` and the tests;
ADR-0114's [rule table](0114-the-identity-contracts-hold-their-brands-vocabularies-and-inputs-by-type-and-lint.md#what-moved-from-convention-into-type-or-lint)
lists the rest of the family.

- **Pass 1:** `planRunAuthority` in
  `packages/host/src/domain/run-authority.ts`. It reads the requirements from
  `requirementsOf`, built on the `runtimeNodeInventory` that
  `@fuguejs/framework` exports. It classifies them against the
  catalog first, then decides every refusal that needs no signature or claim
  check, in this order:
  1. `capability-unknown`
  2. `agent-client-unmapped` (the DAG has no `AGENT_CLIENT_MAP` entry)
  3. `delegated-capability-requires-user`
  4. `delegated-token-unexpected`
  5. `delegation-unconfigured`
  6. `agent-client-unmapped` (the mapped agent is not in the Entra directory;
     `delegatedAudienceFor` has no audience for it)
  7. `delegated-token-required`
  8. `delegated-token-invalid{malformed}`

  The plan's published order lists `agent-client-unmapped` once, second. The
  sixth position, for a mapped agent absent from the Entra directory, refines
  that order: the directory belongs to the delegation leg, so the check can
  only follow `delegation-unconfigured`. The property test "FR-006, FR-007:
  pass 1 is total and its outcome is exactly the first applicable refusal in
  the precedence" in
  `packages/host/src/domain/__tests__/run-authority.property.test.ts` pins
  both positions, and the test "a mapped agent absent from the directory
  refuses agent-client-unmapped, never an audience" in the same file pins the
  second.

  The result is either `decided{plan}` (an unbrokered, `agent` or `user-app`
  run) or `verify-delegated{token, expect, pending}`. Only pass 1 and
  `planReauthorization` build the branded `DelegatedTokenExpectation`, both
  through one `expectationFor`. So a verify step exists only when the Entra leg
  is wired, the agent is mapped, no capability is unknown and the audience
  exists. `describeRunAuthority` is pass 1's caller-independent half. The
  manifest publishes it, so the manifest and admission cannot disagree.
- **I/O on demand:** `verifyEntraUserToken(step, jwks, signal)` in
  `packages/host/src/adapters/entra-user-token-verifier.ts`. It is a plain
  adapter function with no port, and it takes the step itself, so only a
  pass-1 step can reach it. It returns `DelegatedPresentation`, which is
  `signature-verified{claims}` (never the token) or
  `signature-rejected{malformed | signature}`.
- **Pass 2:** `admitDelegatedPresentation` checks the signature outcome, then
  `validateEntraUserTokenClaims` (the order of
  [ADR 0100](0100-inbound-delegated-token-contract-and-identity-binding.md)), then
  `bindDelegatedPrincipal`. It builds the `VerifiedDelegationGrant` from
  `step.token`, the token's only source.
- **Types:** each producer returns only its own refusal subset. Pass 1 returns
  `PlanRefusal`; pass 2 returns `PresentationRefusal`. Every pass-1 refusal
  outranks every pass-2 refusal, so splitting the work keeps the one order.
- **Composition:** `createRunAuthorityAdmission` in
  `packages/host/src/adapters/run-authority-admission.ts` is the only builder
  of `AdmittedRun`, which carries the run id, DAG, owner team and plan (held
  by lint since 2026-12-08, #73: see the amendment above). A
  signing-key outage (transport failure, timeout, a key set that is not 200)
  rejects as an outage and is never a refusal of the user's token.
- **Call site:** `packages/host/src/http/handlers/run-dag.ts` calls
  `admitRunAuthority` after lookup, DAG access and input-schema parsing, and
  before `hitl.startRun`, `acquire`, the circuit and any context. A refusal
  answers `run-authority-refused{refusal}` at its status.
- **Not admission:** establishment
  ([ADR 0095](0095-delegated-continuation-run-bound-custody.md)) and its
  `delegation-not-established` refusal
  ([ADR 0101](0101-extend-the-capability-failure-taxonomy-with-authority-unavailable.md)).
  The sync bracket runs after `acquire`; the HITL bracket
  runs inside `startRun`.
- **Re-authorization:** `createReauthorizationVerifier` reuses the verifier
  and pass 2 unchanged after `planReauthorization`'s own static refusals
  ([ADR 0096](0096-durable-park-on-caller-classified-node-failure.md)).

## Consequences

**Positive:**
- A request with any static refusal makes zero JWKS requests, so it cannot be
  used to probe Entra's key endpoint. The admission adapter tests and CT-1
  count requests at the transport to check this.
- The precedence order is enforced by the types and asserted by a property
  test over the pure composition with no fakes
  (`packages/host/src/domain/__tests__/run-authority.property.test.ts`).
- The token has one source and the audience has one builder (INV-5), shared
  with re-authorization, so the two paths cannot drift apart.
- An unmapped DAG is a typed refusal before any slot. It is no longer a throw
  inside the node context factory.

**Negative:**
- Admission is three steps plus a composition, and the step and plan types are
  branded. Every new refusal has to be placed in the order and in the subset of
  exactly one pass.
- `agent-client-unmapped` appears at two points in the order. The second
  occurrence is reachable only for an agent the directory dropped after boot
  validation.
- A signing-key outage fails the submission as an outage. Admission does not
  retry or serve a cached verdict.

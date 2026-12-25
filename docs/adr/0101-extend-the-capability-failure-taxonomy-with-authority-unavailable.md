# ADR-0101: Extend the capability failure taxonomy with `authority-unavailable`

## Status
Accepted (2026-12-02). Amends [ADR-0059](0059-capability-failure-taxonomy.md): Entra token-endpoint refusals and dark identity legs are no longer `downstream-denied` or `infra-unreachable`. Amended by [ADR-0111](0111-a-conditional-access-claims-challenge-reaches-the-client-parsed-and-bounded.md): `reauthorization-required{refused}` carries Entra's parsed claims challenge, one bounded exception to INV-3's codes-only rule. Amended by [ADR-0114](0114-the-identity-contracts-hold-their-brands-vocabularies-and-inputs-by-type-and-lint.md) (2026-12-08, #73): `reauthorization-required` gains `custody-unopenable`, and `federation-rejected` carries the AADSTS code for the operator.

## Context

ADR-0059 gave capability failures four kinds: a settled "no" is never retried, and an outage may be. The identity redesign ([ADR 0093](0093-per-agent-entra-identity.md), [0094](0094-per-capability-authority-mode-no-user-exchange.md), [0095](0095-delegated-continuation-run-bound-custody.md), [0098](0098-every-realm-mint-requests-entra-exchange-capability-and-the-assertion-is-inspected-before-entra-egress.md)) adds acquisition failures those kinds cannot tell apart. The realm can withhold `entra-exchange` or the capability. A leg can be dark, or Entra can reject the agent's configuration or the assertion's issuer, subject or audience. Delegated custody can be refused, expired or absent. A DAG can require a brokered capability the run was not admitted with ([ADR 0099](0099-two-pass-run-start-admission-a-pure-static-pass-verification-only-on-demand-a-pure-completion-pass.md)). A HITL run can resume after the catalog changed a capability's mode ([ADR 0105](0105-a-resume-slice-fails-closed-when-the-admitted-authority-drifted-from-the-boot-catalog.md)).

FR-015 requires policy refusal, missing configuration, federation mismatch and transient failure to be distinct kinds. Under ADR-0059 a dark leg was the retriable `infra-unreachable`, so retries amplified a configuration error, and Entra refusals collapsed into `downstream-denied`. The HITL executor must recognize re-authorization to park the run ([ADR 0096](0096-durable-park-on-caller-classified-node-failure.md)). The framework stays vendor-neutral (ADR-0054), and error values must not carry response text or credentials (FR-022).

On the host, each acquisition adapter had its own fault type, mapped where used, so a path could represent faults it cannot reach and each HTTP adapter read token-endpoint errors its own way.

## Options Considered

1. **Keep ADR-0059's kinds** (`policy-refusal` for missing grants, `downstream-denied` for Entra refusals, `infra-unreachable` for dark legs).
   - Pros: no framework change, and no new matcher arms.
   - Cons: `downstream-denied` is the resource's refusal, not missing authority; FR-015's causes stay merged; a dark leg stays retriable; the park predicate must parse a `reason` string.

2. **One new kind, `authority-unavailable{scope, agentClientId, cause}`, with a closed cause union (chosen).**
   - Pros: one non-retriable arm in every framework matcher. The cause gives clients and the park predicate a typed discriminant. The kind names authority states, not Entra mechanisms.
   - Cons: a second, nested exhaustive match (by cause) in every consumer that cares. The cause union is persisted, so changing it is a persisted-schema change.

3. **Six top-level framework kinds**, one per cause.
   - Pros: matching stays flat.
   - Cons: every `.exhaustive()` matcher gets six arms that agree on retriability and breaker counting.

4. **Host side: keep one fault type per adapter, each projected where it is used.**
   - Pros: each adapter stays self-contained.
   - Cons: the same Entra code could map differently on two paths, and an app path could represent a re-authorization fault.

## Decision

**Add the non-retriable framework kind `authority-unavailable{scope, agentClientId, cause}`. All host acquisition faults are one per-path-typed vocabulary, translated by two total projections and read by one token-endpoint classifier.**

**Framework** (`packages/framework/src/types/authority-unavailable.ts`). `AuthorityUnavailableCause` is closed:

- `federation-grant-missing{grants}`
- `authority-unconfigured{missing}`
- `federation-rejected{reason: issuer | subject | audience | unknown, aadsts?}` (`aadsts` amended 2026-12-08, #73: the AADSTS code, for the operator)
- `reauthorization-required{reason}`, `reason` a `ReauthorizationReason` (CT-2, `packages/host/src/domain/capability-authority-contract.ts`, derived from this cause; the set is written out in [CONTEXT.md](../../CONTEXT.md)'s Re-authorization entry, and the framework lists it at run time as `REAUTHORIZATION_REASONS`) (`custody-unopenable` added 2026-12-08, #73)
- `capability-not-admitted`
- `authority-changed{changes}`: a `NonEmptyArray` of `{capability, change}`, `change` being `mode-changed`, `removed`, `newly-brokered` or `resource-changed{from, to}`; `scope` is the first change's capability (built by `authorityChangedError`)

Name lists are non-empty. The kind is added together with `FRAMEWORK_ERROR_KINDS`, the persisted zod schema, `formatFrameworkError` and `retriabilityOf` (non-retriable). The persisted schema strips unknown keys from a cause, so a smuggled field never survives recovery, and refuses an `authority-changed` record whose `scope` is not its first change's capability.

**Host HTTP** (`packages/host/src/domain/framework-error-http.ts`). `AUTHORITY_UNAVAILABLE_CLASS` (a status table until ADR-0112 gave each class its disclosure) maps `federation-grant-missing` and `capability-not-admitted` to 403, `authority-unconfigured` 503, `federation-rejected` 502, `reauthorization-required` 401, `authority-changed` 409. None counts as a circuit failure or sends `Retry-After`. Wrapped in `retry-exhausted`, the cause is read back from `lastError` (the framework's JSON of the whole error) and classifies the same; an unreadable `lastError` falls back to 403. Transient failures (429, 5xx, timeout, network) stay the retriable, breaker-counted `infra-unreachable`, never retried internally (NFR-021).

**Park.** The HITL executor's predicate `isReauthorizationRequired` (`packages/host/src/hitl/adapters/run-executor.ts`) is passed as `parkOn`. In `packages/framework/src/dag-runtime/wave-execution.ts`, a wave parks only when every failed node is non-retriable and matches that predicate. Otherwise the run fails with the first non-parkable error in wave order. Once the deadline passes, reconciliation settles the parked run `failed` with that error. A synchronous run cannot wait, so it fails with 401.

**One fault vocabulary** (`packages/host/src/domain/capability-authority-contract.ts`). `AcquisitionFaultOf<H, R>` is parameterized by the hops a path reaches and the re-authorization reasons it produces. Its variants are `grant-missing`, `unconfigured{keys, why: absent | rejected}`, `federation-rejected`, `reauthorization-required{reason: R}` and `unreachable{hop, cause}`. `UnreachableCause` is closed (status digits, timeout or network) and holds no free text. Each path is typed with its own subset:

- `AppAcquisitionFault`: no re-authorization variant.
- `DelegatedGrantFault`: adds `refused`.
- `EstablishmentFault`: adds the custody-store hop, plus `window-closed` (the run window closed before custody could be written) and `custody-defect`.
- `AcquisitionFault`: the full set, produced only by the custody cell.

The unwired realm mint and Entra authority (`packages/host/src/adapters/unwired-mint-path.ts`) are built together by one `createUnwiredMintPath` from one `mintLegsOf` decision. They return `unconfigured{why: absent}`, so a dark leg is `authority-unconfigured` with zero egress, and a dark Entra leg also means zero realm egress.

**Two projections** (`packages/host/src/domain/acquisition-fault.ts`), each `.exhaustive()` and each applied in one module:

- `frameworkErrorOf` turns a mint-path fault into `authority-unavailable` or `infra-unreachable`, its message built only from the hop, status digits and fixed words. It is applied only in `packages/host/src/adapters/capability-authority.ts`.
- `runAuthorityRefusalOf` turns an establishment fault into `delegation-not-established{reason}`, where `window-closed` is its own reason and never `unreachable`. It is applied only in `packages/host/src/adapters/run-authority-lifecycle.ts`.

**One classifier** (`packages/host/src/domain/token-endpoint-error.ts`). `classifyTokenEndpointError` is the only code that reads a realm or Entra token-endpoint error. It is pure and overloaded by grant (`client_credentials` gives `AppAcquisitionFault`; `on-behalf-of` and `refresh` give `DelegatedGrantFault`), so the app path cannot receive a re-authorization fault. Rows match top to bottom, code rows before error-string rows, and only codes are copied:

| Response | Fault |
|---|---|
| 429, 5xx, timeout or network (any hop, any grant) | `unreachable` |
| Realm `invalid_scope` | `grant-missing` |
| Any other realm 4xx (every 4xx except 429) | `unconfigured{rejected}` |
| AADSTS 700211, 700212, 700213, 70021 | `federation-rejected` (issuer, audience, subject, unknown), carrying the code (amended 2026-12-08, #73) |
| AADSTS 65001, 82014 on on-behalf-of | `unconfigured{rejected}` |
| `invalid_grant`, `interaction_required`, `consent_required` (on-behalf-of or refresh) | `reauthorization-required{refused}` |
| `invalid_client`, `unauthorized_client`, `unsupported_grant_type`, `invalid_resource` (on-behalf-of or refresh) | `federation-rejected{unknown}`, as `client_credentials` answers it: the request's client, grant type or resource is the host's configuration, which no re-authorization changes |

Every hop and grant has an explicit default row (IN-2). The Entra adapter, not the classifier, reads a 2xx on-behalf-of response: one without a `refresh_token` is `unconfigured{keys: [offline_access], why: rejected}`, so establishment fails with zero custody writes.

`policy-refusal` (the local gate) and `downstream-denied` (the resource's own refusal, `packages/host/src/adapters/graph-capability.ts`) keep their ADR-0059 meaning.

## Consequences

**Positive:**
- Clients get a distinct, typed status for each identity failure. A configuration fault or a refusal no longer looks retriable or trips the per-DAG breaker.
- Parking on re-authorization is a type guard on a discriminant, not a string match.
- The types rule out unreachable states: the app path cannot produce re-authorization, establishment cannot report custody it never held, and no fault value can carry response text or a credential (INV-3).
- Each Entra or realm code is read by one property-tested table, so the two HTTP adapters cannot disagree.

**Negative:**
- Two exhaustive levels (kind, then cause) must stay in step across the framework and the host. A new cause is a persisted-schema change and touches every cause match.
- The AADSTS mapping is a judgement about Entra's error semantics. Unlisted codes fall to conservative defaults (`federation-rejected{unknown}`, `refused`, `unconfigured`) that may tell an operator less than the real cause.
- `federation-rejected{unknown}` and `authority-unconfigured` both need operator action, but return different statuses (502 and 503). Clients must not treat 502 as transient.

## Amendment (2026-12-08): the cause says what happened, and the operator reads the AADSTS code

A contract revision of CT-2 and the framework cause ([ADR-0114](0114-the-identity-contracts-hold-their-brands-vocabularies-and-inputs-by-type-and-lint.md), [#73](https://github.com/peterstorm/fugue/issues/73)). It changes behaviour.

- **`custody-unopenable`.** `reauthorization-required` gains a reason:
  a custody record that is present but cannot be opened. It answered
  `custody-absent` before (ADR-0095's amendment). It is a 401 like the
  others, never carries a claims challenge, and parks a HITL run like them.
  Adding it breaks an exhaustive match on the reason (framework CHANGELOG).
- **`federation-rejected{aadsts?}`.** `AadstsCode` is now the framework's brand
  (`packages/framework/src/types/aadsts-code.ts`), a positive safe integer
  built only by `parseAadstsCode`. The classifier reads codes through it, and
  `frameworkErrorOf` copies a fault's code onto the cause. The persisted schema
  parses the code again and refuses anything else. `formatFrameworkError`
  names it, so a run's persisted failure tells the operator which federation
  check Entra failed. This is a second identity-provider value on a cause,
  but it is a code, not text, so INV-3's codes-only rule holds.
- **The caller never reads the code.** `discloseFrameworkError` answers the
  cause without it, in `details.cause` and in the line (ADR-0112: a
  federation rejection is the operator's to fix). The status stays 502.

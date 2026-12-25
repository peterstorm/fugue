# ADR-0094: Authority mode is part of the capability definition, in one catalog with no default

## Status
Accepted (2026-12-02). Partially supersedes [ADR-0056](0056-fic-variant-a-per-agent-client.md) and [ADR-0058](0058-two-path-inbound-host-auth.md). Amended by [ADR-0108](0108-a-deployment-sets-a-capabilitys-authority-mode-by-configuration-never-its-existence.md): a deployment can mark a built-in capability `delegated` with `CAPABILITY_AUTHORITY`, without a data catalog. Amended by [ADR-0114](0114-the-identity-contracts-hold-their-brands-vocabularies-and-inputs-by-type-and-lint.md) (2026-12-08, #73): the catalog brands have one minter each, held by lint.

## Context

ADR-0058 threaded a human initiator's realm subject into the capability broker, and its 2026-06-12 amendment planned to carry the verified user bearer token host-side so that an RFC 8693 token exchange at the realm could present it as `subject_token`. The intent was resource-level authorization "as the user". The chain could never deliver that. ADR-0056 pins every federated identity credential to an agent's service-account subject, so a user-subject assertion cannot match it, and the chain's best case (spike #4, H4) was an app-only token: the Entra principal was always the agent. The exchange added a hop to secure, a process-global side channel and a 5-minute lifetime that resumed HITL runs outlived, and no user authority.

Whose authority reaches a resource is a property of the capability, not of the run's origin. Sending mail as a service mailbox needs the agent. Reading a user's own files needs the user. Both can occur in one run. Two forces follow:

- **Fail closed (NFR-010).** A gap in the definition must never widen authority. If the mode is missing, unknown or unreadable, the host must refuse, not assume `app`.
- **One source (FR-005, SC-013).** Admission, the mint path, the resume-time drift check and the manifest all need the mode; a second table, or a reader that can answer "undefined", lets them disagree. A capability set can arrive as data (`HostDeps.capabilityCatalog`), so the compiler alone cannot guarantee a mode.

## Options Considered

1. **Keep the user token exchange (ADR-0058 amendment).**
   - Pros: no new mode concept; the inbound user path already existed.
   - Cons: a user-subject assertion never matches an agent-pinned credential, so the exchange yields no user authority at Entra; it needs a side channel that binds and releases user tokens; it violates FR-003.

2. **Derive the mode from the run's origin** (user-origin means user authority, agent-origin means app).
   - Pros: no per-capability declaration.
   - Cons: origin is not authority. A mixed run cannot be expressed, and every user-origin run would need a delegated token even when its capabilities do not.

3. **Declare the mode on the DAG node's `requires`.**
   - Pros: the DAG author can see it at the point of use.
   - Cons: a DAG would choose its own authority, though the mode belongs to the capability, not to each use; and it would leak into the vendor-neutral framework (ADR-0054).

4. **A mode table beside the scope list, or a catalog field that defaults to `app`.**
   - Pros: smallest change to the existing `capability-scope.ts`.
   - Cons: two tables drift. A silent default is how authority widens. A reader shaped `authorityOf(catalog, name): AuthorityMode | undefined` leaves every caller to decide what `undefined` means.

5. **A required mode in one parsed catalog, with no default and a single total reader (chosen).**
   - Pros: an omitted mode is unrepresentable in code and refused at boot as data; every consumer agrees by construction; no user token ever travels downstream.
   - Cons: every deployment declares every brokered capability explicitly; a run with any delegated capability carries the on-behalf-of machinery (ADR 0095).

Refusing unknown requirements when the DAG loads was also considered and rejected. Run-start admission gives the refusal a defined place in the refusal precedence and keeps every run-start refusal in one total function (ADR 0099).

## Decision

**Every brokered capability declares `authority: "app" | "delegated"` and `resource: "graph" | "dynamics"` in one catalog with no default, read through one total function, and no user token is exchanged anywhere.**

- **No user exchange (FR-003, INV-1).** The realm is asked only for the agent's own `client_credentials` assertion (scope and inspection: ADR 0098). The RFC 8693 exchange (exchangeV2, buildExchangeV2Body, TOKEN_EXCHANGE_GRANT_TYPE), the SubjectTokenRegistry and the subject-token side channel are deleted with no shims (ADR 0097). The rule `.claude/linter/rules/inv-1-no-rfc8693-token-exchange.json` keeps the token-exchange grant out of production source. The ADR-0058 inbound realm JWT path stands. The verified user is recorded on the run as its initiator (realm subject, `entra_oid`, `entra_tid`), and the user's bearer token is not kept.
- **The modes.** Under `app`, the downstream principal is the agent identity and the human is recorded for attribution only. Under `delegated`, Entra authorizes the user through the agent identity by an on-behalf-of exchange (ADR 0095, ADR 0100). There is no fallback from `delegated` to `app`.
- **The catalog.** `packages/host/src/domain/capability-catalog.ts` holds `CAPABILITY_CATALOG` (`as const satisfies Record<string, CapabilityDefinitionInput>`, with both fields required). All three built-in capabilities (`msgraph:mail.send`, `msgraph:sites.read`, `dynamics:read`) declare `app`. The built-in catalog declares no `delegated` capability: a deployment adds one through a data catalog, and so do the delegated test capabilities (OOS-004).
- **Parsed once, at boot.** `parseCapabilityCatalog` is the only builder of `CapabilityCatalog`. It returns every `CatalogFault` (`scope-malformed`, `authority-missing`, `authority-unknown`, `resource-missing`, `resource-unknown`, `catalog-not-a-record`), and each entry fault names the capability. In `packages/host/src/host.ts`, `bootCapabilityCatalog` calls `loadCapabilityCatalog` on `HostDeps.capabilityCatalog`, or on `CAPABILITY_CATALOG` when that is undefined. An `Err` refuses boot with `capability-catalog-invalid` before any capability connects. Nothing is parsed at module load. The parsed value goes to `composeRunAuthorityWiring` and the manifest handler.
- **One reader (INV-2).** The catalog module mints a `CapabilityScope` only from a key of a parsed catalog. `authorityOf(scope)` is therefore total and is the only reader of a mode. Its siblings:
  - `packages/host/src/domain/run-access.ts`: `accessOf` resolves each brokered requirement's mode into the run's name-keyed `access` at admission.
  - `packages/host/src/domain/run-authority-drift.ts`: `checkAdmittedAuthority` compares that `access` with the boot catalog at each HITL slice (ADR 0105).
  - `packages/host/src/adapters/capability-authority.ts`: routes by `routeRequirement` over `access` and never reads a mode.
  - `packages/host/src/http/handlers/manifest.ts`: publishes each requirement's mode.

  `packages/host/src/__tests__/authority-mode.matrix.test.ts` proves that the siblings agree with the owner.
- **Classification and namespaces.** In admission pass 1, `classifyCapabilities` parses each requirement string into one of three classes:
  - `brokered{scope}`: a catalog key.
  - `not-brokered`: a namespace this host does not broker, such as `http` or an ADR-0051 custom name.
  - `unknown`: a brokered namespace without the exact key.

  `brokeredNamespacesOf(catalog)` gives the brokered namespaces: `BUILT_IN_BROKERED_NAMESPACES` (`msgraph`, `dynamics`), whether the catalog has a key there or not, plus every catalog key's prefix. Matching is done after NFKC normalisation, lowercasing and removal of invisible characters. Any `unknown` is refused `capability-unknown` (503), first in the refusal precedence, so an undeclared capability never defaults to `app` and never reaches the mint path. The mint path's only catalog fact is the same namespace set, so a brokered name missing from `access` fails closed.
- **Handle types.** `packages/host/src/domain/capability-scope.ts` keeps no list of its own. Its narrowed-handle types and `parseScope` are keyed by the catalog's `CatalogScope`, and so is the registry augmentation in `capability-registry.ts`.

## Consequences

**Positive:**
- A capability without a mode cannot be compiled or booted, and no undeclared capability defaults to `app` (FR-005, NFR-010).
- No code path reaches a user token on an `app` run, and none exchanges one at all (FR-003, FR-004).
- Admission, mint routing, the drift check and the manifest cannot disagree about a mode, because the matrix test proves it against a mutant owner.
- One run can mix `app` and `delegated` capabilities, and each one's authority is stated in the catalog and published in the manifest.

**Negative:**
- On a user-origin run, an `app` capability acts as the agent. The resource cannot scope by user, and the human appears only in the host's records. User-scoped access costs the full delegated machinery: a second header, an on-behalf-of exchange and Redis custody.
- The single minter of `CapabilityScope` is held by convention, not by the compiler. The `CapabilityCatalog` and `CapabilityScope` brands are declared in `run-authority-contract.ts`, so a cast elsewhere would compile. The matrix test and review hold the line until the scope's brand moves into the catalog module.
  - *Amended 2026-12-08 (#73):* the line is now held by lint, not convention. `packages/host/src/domain/capability-catalog.ts` mints each catalog brand through one module-private cast: `scopeOf` every `CapabilityScope`, `catalogOf` every `CapabilityCatalog` (`parseCapabilityCatalog` and `overrideAuthority` both end there), `admittedCapabilityFrom` every `AdmittedCapability` (admission and the run store's access parse both call it). The contract-brand-single-minter-catalog rule (`.claude/linter/rules/contract-brand-single-minter-catalog.json`) refuses `as CapabilityScope`, `as CapabilityCatalog`, `as AdmittedCapability`, `as DelegatedPermissions` and `as BrokeredNamespaces` outside that file and the tests; ADR-0114's [rule table](0114-the-identity-contracts-hold-their-brands-vocabularies-and-inputs-by-type-and-lint.md#what-moved-from-convention-into-type-or-lint) lists the rest of the family. The brands stay declared in the contract, so the type alone still cannot refuse the cast. `CapabilityScope.name` is now a `CapabilityName`, so `admittedCapabilityFrom` takes only a parsed name.
- Changing a capability's mode fails in-flight HITL runs admitted under the old mode at their next slice (ADR 0105), and a data catalog that omits a mode stops the host from booting.
- A custom capability provider cannot claim the `msgraph:` or `dynamics:` namespaces, even where the catalog has no key there.

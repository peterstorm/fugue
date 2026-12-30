# ADR-0059: Capability Failure Taxonomy — Distinct Typed `FrameworkError` Variants, Fail-Closed Before Entra

## Status

Accepted. Amended by [ADR 0101 — extend the capability failure taxonomy with `authority-unavailable`](0101-extend-the-capability-failure-taxonomy-with-authority-unavailable.md) (2026-12-02), and by [ADR 0112](0112-a-runs-failure-tells-its-caller-only-what-its-class-allows.md) (2026-12-07): a Graph refusal's `reason`.

> **Successor pointer.** The decision below is the historical record. Its wording is unchanged, with two edits only: identifiers which no longer exist in the code (deleted files and functions) lost their code formatting, so they no longer read as live references, and the 2026-06-12 amendment's hop mapping writes every historical hop name as a quoted value literal, as the hop field held it. ADR 0101 amends it:
>
> - **A fifth kind.** `authority-unavailable{scope, agentClientId, cause}` is non-retriable. Its causes are `federation-grant-missing`, `authority-unconfigured`, `federation-rejected`, `reauthorization-required`, `capability-not-admitted` and `authority-changed`.
> - **Entra token-endpoint refusals are no longer `downstream-denied`.** `classifyTokenEndpointError` in `packages/host/src/domain/token-endpoint-error.ts` reads every realm and Entra token-endpoint error. A federation code (AADSTS 700211, 700212, 700213, 70021) is `federation-rejected`, missing consent is `authority-unconfigured`, and a refused delegated grant is `reauthorization-required`. `downstream-denied` remains the resource's own refusal.
> - **A dark identity leg is no longer the retriable `infra-unreachable`.** It is `authority-unavailable{authority-unconfigured}`, with zero egress. A 429 or 5xx, a timeout or a network failure is still `infra-unreachable`, and the host never retries internally.
> - **The realm's own refusal of a grant** (`invalid_scope` on the assertion mint) is `authority-unavailable{federation-grant-missing}`. The gate's refusal of an unassigned scope before any egress is still `policy-refusal`.

## Context

Identity-scoped capabilities (ADR-0051's registry, the `CapabilityBroker` port,
the Keycloak service-account mint, and the Entra Workload Identity Federation
exchange) introduced a new class of runtime failures along the path from a node
declaring `requires: ["msgraph:mail.send"]` to a usable downstream token. A single scoped
resolution can fail for four operationally distinct reasons:

- the run hit its per-run LLM token budget before the call (a deliberate stop),
- the identity provider or token endpoint could not be reached (a transient
  outage — Keycloak down, DNS/socket error, a 5xx or 429 from a mint endpoint),
- the agent client was never assigned the requested scope (a settled
  authorization "no" that the broker can decide locally, before any egress),
- a downstream identity authority (Entra) rejected the exchange — a FIC
  subject/issuer mismatch, a WIF rejection, or a resource-scoping denial.

Each demands a *different* caller response. A transient reach failure is
retry-worthy; an authorization refusal must never be retried (retrying hammers a
provider that has already said no, and a fail-closed gate exists precisely so
the system does not behave as if access might appear on a second attempt); a
budget stop is neither — it is a settled accounting decision. SC-013 requires
that the framework's typed error channel preserve the **retry vs. authorization
vs. budget** distinction so the DAG runtime and downstream consumers can branch
on the failure *kind* alone, without parsing message strings.

There is a further forcing constraint (FR-503): a token-cache miss is **not** a
failure at all. It is the normal trigger for a mint/exchange. The taxonomy must
not represent a cache miss as an error, or every cold path would surface a
spurious failure.

The problem is the shape of the error channel: how many variants, where the
authorization/reachability boundary is drawn, and at which point in the broker
pipeline each is raised — not whether scoped capabilities should exist (that is
settled upstream by ADR-0051 and the broker-port ADRs).

## Options Considered

1. **Single generic `capability-error` variant.**
   - Pros: one case to add to `formatFrameworkError`; trivial to emit at every
     failure site; no decisions about where boundaries fall.
   - Cons: collapses retry, authorization, and budget into one undiscriminable
     blob. Consumers must reconstruct intent by string-matching a `message`
     field — exactly the representable-but-illegal-state pattern the codebase
     forbids. Violates SC-013: a retry loop cannot tell a transient blip from a
     settled denial, so it either retries refusals (hammering Entra) or
     fail-closes on outages (denying access a retry would have cleared). The
     fail-closed-before-Entra ordering becomes invisible in the type.

2. **Distinct, discriminable typed variants — one per operational response
   class (chosen).**
   - Pros: each failure class is a `ts-pattern`-matchable `kind`; retry policy,
     audit, and the metering shell branch on the discriminant with no string
     parsing. The authorization/reachability boundary is encoded in the type, so
     "never retry a denial" and "may retry an outage" are enforceable. Adding a
     variant without handling it is a compile error via `.exhaustive()`.
   - Cons: more variants to define and to keep mapped consistently across the two
     host egress hops (Keycloak mint, Entra WIF) and the Graph capability; the
     authorization-vs-reachability boundary must be drawn deliberately and held
     by every HTTP-status mapper.

3. **Per-mechanism downstream variants (separate `fic-mismatch`,
   `wif-rejected`, `resource-denied`).**
   - Pros: maximally precise about *which* Entra mechanism refused.
   - Cons: the node's response to all three is identical — fail-closed, no retry,
     audit the denial. The extra discriminants buy no behavioural difference for
     v1 and force every consumer to enumerate three cases that are handled the
     same way. FR-502 explicitly permits collapsing them into one
     authorization category; the provider's stated cause is preserved in a
     `reason` string for the audit record without a type-level explosion.

## Decision

**Model capability failures as four distinct, `ts-pattern`-matchable
`FrameworkError` variants — `llm-budget-exceeded`, `infra-unreachable`,
`policy-refusal`, `downstream-denied` — each added to `formatFrameworkError`'s
`.exhaustive()` switch; a token-cache miss is never an error.**

The variants are defined in
`packages/framework/src/types/errors.ts` on the `FrameworkError` union:

- **`llm-budget-exceeded`** `{ runId, nodeId, cumulative, budget }` (FR-103).
  Emitted by the host's metered LLM decorator when a per-run token budget is
  reached. The check runs *before* the call against the cumulative-so-far
  counter plus a concurrency reservation (`metered-llm.ts` reserves a learned
  per-call estimate, the largest single call observed so far, for every
  admitted-but-unsettled call). Overshoot is bounded accordingly: the very
  first parallel burst — while the estimate is still 0, before any call has
  settled — can overshoot by N concurrent calls; thereafter the learned
  reservation bounds overshoot to ~one call (the FR-104 "at most one call"
  allowance, generalised for concurrency). The error refuses the *next* call
  once `cumulative` plus the in-flight reservation has reached `budget`.

- **`infra-unreachable`** *(shape superseded — see the 2026-06-12 Amendment
  below; current shape is `{ operation, hop, message }` with role-category
  `operation`)* `{ operation, message }` (FR-501). The broker could
  not reach the IdP / token endpoint — a **transient** infrastructure failure
  (Keycloak down, DNS/socket error, 5xx or 429 from the mint endpoint), *not* an
  authorization decision. Callers may retry. `operation` names the failing hop
  (`"client-credentials"`, `"token-exchange"`, `"entra-wif"`, `"graph"`);
  `message` carries the diagnostic (status line, socket error).

- **`policy-refusal`** `{ scope, agentClientId? }` (FR-501). A required scope is
  not assigned to the agent's client in the IdP policy — an **authorization**
  refusal raised **fail-closed by the broker's local policy gate BEFORE any
  downstream (Entra) call, and before any cache read**. Because it precedes every
  network call it is never transient and must never be retried. An unrecognised
  `requires` name is *not* policy-refused: the broker skips it as a static
  (non-downstream) capability, and if no static capability of that name exists
  it surfaces at run-start validation as `missing-capability` — so every
  `policy-refusal` the broker actually emits is an assignment-time refusal (a
  known client whose policy lacks the scope) and carries `agentClientId`. The
  field stays optional in the type for brokers without a resolved client id;
  absence is an absent field, not an empty string.

- **`downstream-denied`** `{ resource, reason }` (FR-502). A downstream identity
  decision rejected the invocation: an Entra FIC subject/issuer mismatch, a WIF
  rejection, or a resource-scoping denial — **collapsed into one authorization
  category**. From the node's perspective these are all "the downstream said no",
  handled identically (fail-closed, no retry) regardless of mechanism. Kept
  **distinct from `infra-unreachable`**: a denial is a settled answer, an outage
  is the absence of one, so retry policy branches on the kind alone. `resource`
  is the refused audience/resource id; `reason` carries the provider's stated
  cause for the audit trail.

### Where the boundary is drawn (host mapping)

The authorization/reachability boundary is enforced at every HTTP-outcome
mapper. The invariant is: **transport rejection or an unhandled status →
`infra-unreachable`; a settled 4xx authorization status → `downstream-denied`;
429/503 throttling → `infra-unreachable` (named as a throttle).**

- **`packages/host/src/domain/capability-gate.ts`** owns the ordering decision.
  The pure decideGate runs first for every declared capability: an unassigned
  scope is refused (surfaced as `policy-refusal`) with **zero egress and
  without reading any cache** (SC-006 / FR-303). Only a gated (assigned)
  scope proceeds to the app-only cache check, the SA mint (first egress), and
  the WIF exchange (second egress).
  **packages/host/src/adapters/keycloak-broker.ts** is the shell around that
  decision: it audits a refusal and performs the egress for a gated scope;
  mint/exchange failures are surfaced verbatim on the `Result` channel and
  audited as `mint-failed:<kind>`. *(Wording amended when the gate was
  extracted from the broker's `mintFor` into the pure decideGate; the
  decision itself — gate first, fail closed, zero egress — is unchanged.)*

- **packages/host/src/adapters/entra-wif.ts** maps the WIF token response:
  `400`/`401`/`403` → `downstream-denied` (FIC mismatch / WIF rejection /
  resource denial collapsed, FR-502); `429`/`503` → `infra-unreachable` (named
  as a throttle); any other status (other 5xx, surprising) and any transport-level
  rejection → `infra-unreachable`.

- **`packages/host/src/adapters/graph-capability.ts`** maps the Graph response the
  same way, with one deliberate divergence: a `404` is also `downstream-denied`,
  because on a resource-scoped Graph path (e.g. `Sites.Selected`) Graph returns
  404 rather than 403 to avoid leaking existence — an authorization-shaped "no".

### Invariants

- Every variant is reachable from `match(e)` and is a case in
  `formatFrameworkError`'s `.exhaustive()` (`errors.ts`). Adding a kind
  without a case is a compile error.
- A **token-cache miss is not an error** (FR-503): in the broker it is the
  normal path that triggers a mint/exchange (the miss/acquire path of the
  token cell's `obtain`, `token-cell.ts`), never a `FrameworkError`.
- `policy-refusal` is raised strictly before any egress; `infra-unreachable` and
  `downstream-denied` only after a real reach attempt.
- The four variants serialize cleanly through `FrameworkAugmentedError`
  (`frameworkErrorKind` / `frameworkErrorJson`) so queue workers see the
  discriminant after a JSON round-trip.

This taxonomy satisfies US6 (operators and the runtime can tell *why* a scoped
capability failed) and SC-013 (the retry/authorization/budget distinction is
preserved in the type, not the message).

## Consequences

**Positive:**

- Retry policy, audit, and metering branch on the discriminant with no string
  parsing; "retry an outage, never retry a denial" is enforceable from the kind
  alone (SC-013).
- The fail-closed-before-Entra ordering is encoded: `policy-refusal` is, by
  construction, raised before any egress or cache read — visible in both the type
  and the broker pipeline (SC-006 / FR-303).
- `.exhaustive()` makes a future variant impossible to add silently — every
  consumer is forced to handle it.
- Collapsing the three Entra denial mechanisms into `downstream-denied` keeps the
  type honest about behaviour (one response) while preserving the precise cause
  in `reason` for audit.
- A cache miss stays off the error channel, so cold paths do not surface spurious
  failures (FR-503).

**Negative:**

- The authorization/reachability boundary must be held identically by three
  separate HTTP-status mappers (Keycloak broker, Entra WIF, Graph). A mapper that
  miscategorises a status (e.g. a 403 as `infra-unreachable`) would make a denial
  look retriable; this is guarded by per-mapper unit tests but is not enforced by
  the type system.
- `downstream-denied` is deliberately coarse: the three Entra mechanisms are
  indistinguishable at the type level. If a future requirement needs
  mechanism-specific handling, the variant must be split — an accepted v1
  tradeoff under FR-502.
- The Graph 404→`downstream-denied` rule diverges from the WIF mapper (which
  treats other statuses as `infra-unreachable`). The divergence is intentional
  and documented, but it is a per-resource judgement that must be revisited for
  any new resource-scoped downstream.
- Four new variants widen the union every exhaustive consumer must cover; the
  cost of `.exhaustive()` is that adding the next variant touches every switch —
  accepted as the price of compile-time completeness.

## Rejected Alternatives

- **Single generic `capability-error` variant.** Rejected: it collapses the
  retry / authorization / budget distinction that SC-013 requires into one
  undiscriminable error, forcing consumers to string-match `message` to recover
  intent and erasing the fail-closed-before-Entra ordering from the type. A retry
  loop built on it would either hammer Entra on settled denials or fail-close on
  transient blips a retry would clear.
- **Per-mechanism downstream variants** (`fic-mismatch` / `wif-rejected` /
  `resource-denied`). Rejected for v1: all three drive identical node behaviour
  (fail-closed, no retry), so the extra discriminants add no branching value
  while forcing every consumer to enumerate three equivalent cases. FR-502
  permits the collapse; the provider's stated cause is retained in `reason`.

## Amendment — `infra-unreachable.operation` generalised to role categories (2026-06-12)

**Status:** Accepted. Refines the `infra-unreachable` variant above.

`infra-unreachable.operation` is being generalised from vendor hop names
(`"client-credentials" | "token-exchange" | "entra-wif" | "graph"`) to role
categories (`"mint" | "exchange" | "federation" | "downstream"`), with a new
free-form `hop: string` field carrying the host-specific hop name for
diagnostics. The mapping, from the historical hop-name values to role
categories, is: `"client-credentials"` → `"mint"`, `"token-exchange"` →
`"exchange"`, `"entra-wif"` → `"federation"`, `"graph"` → `"downstream"`. This reconciles
this ADR with ADR-0054's provider-agnostic boundary (FR-204 — no vendor
literal crosses into the framework): the framework union carries only role
categories, and vendor hop names travel in the free-form `hop` field.

## Amendment — a Graph refusal's `reason` carries the status and code, never the upstream message (2026-12-07)

**Status:** Accepted (#59). Refines `downstream-denied.reason` for the Graph and Dataverse handles.

The host returns `downstream-denied` to the caller at 403, `reason` included. Graph's and Dataverse's `error.message` can name a tenant, a mailbox, a resource or a policy, so it no longer becomes the reason. `readGraphError` in `packages/host/src/adapters/graph-capability.ts` builds the reason `Graph denied (HTTP <status>, <code>)` from the status and the upstream `error.code`, and only when that code is a bounded token (`^[A-Za-z0-9_.-]{1,64}$`); otherwise the reason is `Graph denied (HTTP <status>)`. Since 0.25.0 the reason starts with the service that refused, so `dynamics:read` answers `Dataverse denied (…)`. The provider's own words go to the audit trail by another route: the Graph transport (`packages/host/src/adapters/fetch-graph-http.ts`) logs each non-2xx answer on an operator line with the method, the URL path, the status, and the upstream code and message, each cut to 500 characters. The decision above, one coarse authorization category with the precise cause preserved for operators, is unchanged; the cause now lives in the operator log rather than in the caller's body.

# ADR-0100: Inbound delegated-token contract and identity binding

## Status
Accepted (2026-12-02)

## Context

A `delegated` capability acts on behalf of the user who started the run, through
the agent identity, with no user token exchange. The host therefore needs the user's own Entra token
at run start, once, so it can establish run-bound custody (ADR-0095). That token
arrives at a host that already authenticates the caller with a realm JWT in
`Authorization`. Two bearer tokens now travel on one request. The host must decide
where the second one goes, what makes it acceptable, and how it is tied to the
realm caller.

The forces:

- **Two people, one request.** The realm token and the Entra token must name
  the same person. Otherwise a caller could start a run as themselves and
  attach another user's delegated authority.
- **Audience alone is too weak.** Any client in the tenant that can obtain a
  token for the blueprint's (or agent app's) scope gets a token with the right
  `aud`. The token also has to come from an intended client application and
  carry the intended permission.
- **Fail closed, no silent defaults (NFR-010).** A missing allowlist or scope
  must not widen authority, and a realm user without an Entra principal must not
  form a second, unbound kind of user run.
- **Refusals must not leak.** A refusal names the failed check, never a claim
  value (AS-040).
- Users outside the resource tenant are out of scope (OOS-005), and Entra v1
  tokens have a different issuer and claim shape.

## Options Considered

1. **A dedicated `X-Fugue-Delegated-Authorization` header, strict v2 claim policy,
   `azp` allowlist plus scope containment, required realm Entra principal**
   - Pros: the realm `Authorization` stays untouched; every acceptance rule is a
     pure, ordered function; the token is bound to the realm caller by `oid` and
     `tid`; there are no defaults to widen authority.
   - Cons: two more required configuration keys; callers must send a second
     header and must request a v2 token for the exact scope.

2. **The same contract with an optional `entra` on `AuthenticatedUser`**
   - Pros: realm tokens without `entra_oid`/`entra_tid` keep working.
   - Cons: an optional field gives user runs a second, unbound state, and
     attribution is skipped silently instead of failing closed.

3. **Ignore an unexpected delegated header on runs that need no delegation**
   - Pros: callers can send the header unconditionally.
   - Cons: it tolerates over-sending bearer tokens to endpoints that have no use
     for them.

4. **Default client allowlist or default scope, or exact equality on `scp`**
   - Pros: less configuration.
   - Cons: a silent default is how authority widens. Exact `scp` equality
     refuses legitimate tokens that also carry other delegated scopes, and
     containment is the actual requirement.

5. **Accept v1 tokens too**
   - Pros: tolerates app registrations left at the default token version.
   - Cons: a second issuer and claim shape to validate. v2 is pinned instead, and
     the runbook sets `requestedAccessTokenVersion: 2`.

## Decision

**Option 1: the user's Entra token travels in `X-Fugue-Delegated-Authorization`.
A pure validator checks it against a fixed v2 policy, and it is bound to the realm
caller's required Entra principal.**

**Header.** `X-Fugue-Delegated-Authorization: Bearer <compact JWT>` (the `X-Fugue-*`
convention), beside the realm `Authorization`. `parseDelegatedTokenHeader`
(`packages/host/src/http/delegated-token-header.ts`) reads it into `absent`,
`present` (held only as a `RedactedSecret`) or `malformed`, checking shape only. It
is read by `POST /dags/:id/run` (`packages/host/src/http/handlers/run-dag.ts`) and by re-authorization,
`POST /runs/:runId/delegation` (`packages/host/src/http/handlers/runs.ts`). On a run that delegates
nothing it is refused 400 `delegated-token-unexpected`. `GET /dags/:id/manifest`
(`packages/host/src/http/handlers/manifest.ts`) publishes per DAG whether the header is required,
together with the tenant, the scope and the audience. It never publishes the client
allowlist.

**Signature.** `verifyEntraUserToken`
(`packages/host/src/adapters/entra-user-token-verifier.ts`) is a plain adapter
function with no port. It runs jose `compactVerify`, RS256 only, against the keys at
`jwksUriFor(tenant)` = `https://login.microsoftonline.com/{tenant}/discovery/v2.0/keys`.
The key set is built through `lazyJwks` and fetched only through the injected JWKS
transport. It answers with the claims, never the token. It is reachable only from
pass 1's verify-delegated step (ADR-0099). A key-fetch fault is an outage, not a
verdict on the token.

**Claims.** `validateEntraUserTokenClaims`
(`packages/host/src/domain/entra-user-token.ts`, pure) checks the claims against a
`DelegatedTokenExpectation { tenant, audience, clients, scope }`:

- `ver = "2.0"`;
- `iss = issuerFor(tenant)` = `https://login.microsoftonline.com/{tenant}/v2.0`
  (`issuerFor` is the one derivation, shared with the verifier);
- `tid` equals the deployment tenant;
- `aud` equals the audience from `delegatedAudienceFor` (`packages/host/src/domain/authority-legs.ts`,
  INV-5): the blueprint client id under agent-id, the agent's app id under
  app-registration;
- `azp` is in `clients` (`DELEGATED_CLIENT_APPS`);
- `exp` and `nbf` are within 60 s of skew;
- `oid` is present;
- `scp` is present, which makes it a delegated token rather than app-only, and its
  space-separated scopes contain `scope` (`DELEGATED_SCOPE`).

The first failure wins, in the order malformed, version, issuer, tenant, audience,
client, expired, not-yet-valid, not-delegated, scope. `malformed` covers non-object
claims, a missing or non-GUID `oid`/`tid`, and a missing or non-numeric `exp`/`nbf`.
Each failure is `delegated-token-invalid{reason}` (401), and `reason` is a
`DelegatedTokenInvalidReason` (`packages/host/src/domain/run-authority-contract.ts`). Success mints
the `VerifiedEntraClaims` brand. Admission and re-authorization build the
expectation through one shared builder (`expectationFor` in
`packages/host/src/domain/run-authority.ts`).

**Binding.** `bindDelegatedPrincipal` (`packages/host/src/domain/run-authority.ts`) requires that the
verified `oid` and `tid` equal the realm caller's Entra principal. Otherwise it
refuses 403 `identity-binding-mismatch{field}`. Pass 2 decides in this order: the
signature, then the claims, then the binding.

**Realm principal.** `AuthenticatedUser` carries a required `entra: EntraPrincipal`,
parsed from the realm token's `entra_oid` and `entra_tid` by `validateRealmJwtClaims`
(`packages/host/src/domain/jwt-validation.ts`). A realm user JWT without valid GUIDs in both claims is
a 401 `unauthorized` (`entra-principal-invalid`) that names the failing claims.

**Configuration (D4).** `DELEGATED_CLIENT_APPS` (comma-separated Entra GUIDs, at least
one) and `DELEGATED_SCOPE` (one OAuth scope token) are delegation-leg presence keys
alongside `DELEGATED_CUSTODY_KEYS`. Neither has a default. If any of the three is
unset, the leg stays dark, and delegated runs are refused 503
`delegation-unconfigured` naming every missing key. A malformed value is the boot
fault `identity-config-invalid`. Both values live only on the wired `DelegationLeg`
that `planAuthorityLegs` builds.

**Not an invariant.** The allowlist and the scope are parsed configuration with no
derivation, read at one site through the one shared expectation builder. INV-5
exists because the audience is derived from the identity model. These two values
have no rule to drift from. The AS-040 acceptance covers them.

**Runbook.** On the exposed delegated scope, pre-authorize only the allowlisted
clients and disable user consent (`docs/runbooks/entra-fugue-agents-provisioning.md`
§11). Then no other client can obtain a token for the scope without an
administrator.

## Consequences

**Positive:**
- The delegated token is bound to the intended client, permission and person,
  not only to an audience.
- Every user run carries an Entra principal. Attribution cannot be skipped, and
  the binding check always has a principal to compare against.
- The claim policy is one pure, ordered function with a closed refusal vocabulary
  that never echoes claim values.
- Callers learn the header requirement, audience, tenant and scope from the
  manifest instead of by trial.

**Negative:**
- Realm deployments must emit `entra_oid` and `entra_tid` for every user. A realm
  user without them can no longer authenticate at all, including on runs that
  need no delegation.
- Delegated mode needs two more required keys, plus matching Entra configuration
  (pre-authorized clients, no user consent, v2 tokens). A mismatch shows up as
  `client`, `scope` or `version` refusals rather than at boot.
- Sending the header unconditionally is a 400. Clients must read the manifest or
  know the DAG.
- Guest and cross-tenant users cannot delegate (OOS-005), and v1 tokens are
  refused even where Entra would issue them by default.

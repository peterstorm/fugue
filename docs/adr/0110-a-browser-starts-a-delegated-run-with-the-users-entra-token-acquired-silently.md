# ADR-0110: A browser starts a delegated run with the user's Entra token, acquired silently

## Status
Accepted (2026-12-07). Closes issue #80 item 1. Builds on [ADR-0100](0100-inbound-delegated-token-contract-and-identity-binding.md) (the user's Entra token travels in `X-Fugue-Delegated-Authorization`, bound to the realm token's `entra_oid`) and [ADR-0109](0109-a-delegating-agent-is-onboarded-by-one-command-that-makes-entra-match-the-host-configuration.md) (onboarding pre-authorizes the clients in `DELEGATED_CLIENT_APPS`). Amended 2027-01-02 (#236): the client keeps the host's subpath, bounds every request at 30 s by default and pins the reauthorization endpoint to the run id.

## Context

A delegating run needs two tokens: the realm token in `Authorization`, and an Entra user token for the run's agent in `X-Fugue-Delegated-Authorization`. That second token must be from the deployment's tenant, carry the agent's audience as `aud`, the delegated scope, and the object id the realm token names in `entra_oid`. Each delegating agent has its own audience, so a user who starts runs of three agents needs three tokens.

Until now the only client was the live e2e kit's `sign-in-user.sh`, a device-code sign-in. An employee in a browser cannot be asked for a device code per run, and should not be asked to sign in to Microsoft at all when they already signed in to the frontend through Keycloak brokering Entra.

The host already publishes what a client needs before a run: the DAG manifest's `delegatedHeader` names the header, tenant, audience and scope (or why the host refuses every run). After a run parks awaiting re-authorization, `GET /runs/:runId` named the audience, header and endpoint, but not the tenant or scope, so a client could not request the token from that block alone.

Three questions were open: where the token logic lives, how the browser gets the token without a prompt, and what the host must add.

## Options Considered

**Where the logic lives:**
1. **Documentation only.** Every frontend re-derives the scope string, the account match and the fault handling. The parsing of the manifest is the part most likely to drift.
2. **A package with a pure core and an MSAL adapter.** The manifest and run-status parsing, the realm-identity read and the account match are pure and property-tested; the MSAL adapter is optional, behind a one-function port.

**How the browser gets the token:**
1. **Keycloak stores the brokered Entra token** (`storeToken=true`) and the frontend reads it from Keycloak's broker endpoint. That token's audience is the broker's own Entra app, not the agent's; Keycloak cannot request a token for a different audience, so the frontend would still need MSAL. It also keeps every user's Entra refresh token in Keycloak.
2. **MSAL.js in the frontend, riding the Entra session the brokered login left.** The brokered login signs the user in to Entra in the same browser, so Entra holds a session cookie. MSAL asks for the agent's token without a prompt: silently from its cache when it already holds the user's account, else through `ssoSilent` (a hidden iframe with `prompt=none`).
3. **The host performs the exchange** from the realm token. Entra cannot exchange a Keycloak token for a user token, so this needs Keycloak to hold an Entra token for every user (option 1's problem), plus a token endpoint in the host.

**What the host adds:**
1. **Nothing; the client derives tenant and scope from the manifest** before re-authorizing. A parked run's DAG may have been redeployed since, and the client must then know which DAG a run came from.
2. **The awaiting block names the tenant and scope beside the audience**, from the same delegating leg, so the block is everything a re-authorizing client needs.

## Decision

Logic option 2, token option 2, host option 2.

**The package.** `@fuguejs/delegation-client` (`packages/delegation-client`):

- **Pure core.**
  - `runDelegationOf` reads a manifest into `none` (the header must not be sent), the Delegated Presentation (tenant, audience, scope as `api://<audience>/<scope>`), or the host's refusal.
  - `reauthorizationOf` reads a run status into not-awaiting, window-closed, refused, or open with its presentation and endpoint. An endpoint that is not the host's own `/runs/<id>/delegation` path, with `<id>` one plain path segment (no dot segment, plain or percent-encoded, and no backslash, which a URL would resolve elsewhere), is unreadable, so no token is ever sent elsewhere. The client puts a DAG or run id into a path under the same rule (`path-segment.ts`).
  - `realmIdentityOf` reads `entra_oid` and `entra_tid` from the realm token.
  - `accountFor` picks the MSAL account with that object id in that tenant. GUIDs are compared case-blind.
  - Every wire body is parsed with zod, never cast; a body that is not the published shape is `unreadable`, naming fields and never values.
- **The shell.** `createFugueDelegationClient` sequences the core.
  - `startRun`: read the manifest, ask the `EntraUserTokens` port for one token when the DAG delegates, and post the run with both headers.
  - `reauthorize`: read the run, present at its endpoint only while the window is open.

  Requests omit cookies (`credentials: "omit"`) and refuse redirects. Faults never carry a token.
- **The MSAL adapter** (`@fuguejs/delegation-client/msal`, an optional peer dependency). `msalUserTokens(msal, { fallback })` implements the port, each step taken only when the one before needs the user:
  1. the realm user's cached account, `acquireTokenSilent`;
  2. `ssoSilent`;
  3. the app's fallback: `redirect`, `popup` or `none`.

  A token issued to any other account is refused (`account-mismatch`), because the host would refuse it. MSAL error codes classify as "needs the user" or a failure reported by code; nothing else falls through to an interaction.
- **Freshness.** Each request to the port says how recent its token must be (`TokenFreshness`). `startRun` asks for `cached`: any unexpired token for the presentation will do. `reauthorize` asks for `fresh`. The host refused what the earlier token led to, and a token issued before a revocation or a policy change would only be refused again. The MSAL adapter maps `fresh` to `forceRefresh`, so Entra decides whether the session still stands, and a revoked one falls through to the fallback.

**Silent acquisition.** Under a Keycloak realm that brokers Entra (`azuread` identity provider, `storeToken` off, importer mappers writing `oid` to `entra_oid` and `tid` to `entra_tid`), the employee signs in once, through Keycloak, at Entra. MSAL's `ssoSilent` then gets the first agent's token from the Entra session. That also puts the account and its refresh token in MSAL's cache, so every later agent's token comes from `acquireTokenSilent` with no Entra page at all. The frontend's Entra application is a single-page application client listed in `DELEGATED_CLIENT_APPS`, which onboarding pre-authorizes on each audience's `access_agent` scope, so no consent page appears either.

**Third-party cookies.** `ssoSilent` loads Entra in a hidden iframe. A browser that blocks third-party cookies (Safari, Firefox's strict mode, Chrome with the setting on) sends the iframe no session cookie, and `ssoSilent` answers `login_required`. The `redirect` fallback then makes one top-level round trip to Entra, where the session cookie is first-party: Entra answers at once without a prompt, and MSAL's cache serves every later agent. So the cost of blocked third-party cookies is one visible redirect per browser session, never a sign-in.

**Without brokering.** When the realm does not broker Entra (users sign in to Keycloak with a password or another identity provider), the browser has no Entra session. The first delegated run costs one interactive Microsoft sign-in, by redirect or popup; after it, MSAL's refresh token serves every agent silently until it expires. The realm must still carry the right `entra_oid` and `entra_tid` for each user, set by an administrator or a directory sync, and the account match refuses a Microsoft sign-in as anyone else.

**The host.** `DelegatedAudienceAnswer`'s audience variant carries the delegating leg's `tenant` and `scope` with the audience, and `GET /runs/:runId` publishes them in the open awaiting block. A gap answer (`agent-unmapped`, `delegation-unconfigured`) names neither.

**CORS.** The host sends no CORS headers. A browser client is served from the host's origin, or the app's own server or gateway proxies `/dags` and `/runs` to the host.

## Verification

Run live on 2026-12-07 against the e2e tenant: a Keycloak realm brokering Entra; agent identities under per-agent blueprints; delegated `msgraph:sites.read` and `msgraph:mail.send`; Chrome driven by Playwright. The tools were the kit's `provision-frontend.sh` and `run-frontend.sh`, and `examples/delegated-frontend/verify-frontend.ts`.

- **Third-party cookies allowed.** The employee signed in once (account, password, "stay signed in"). Runs of two agents followed, each with its own audience. The first agent's token came from `ssoSilent`, the second's from MSAL's cache. No Entra page was shown and no top-level request reached Entra after sign-in. Both runs completed with delegated authority.
- **Third-party cookies blocked** (Chrome's phase-out setting). `ssoSilent` answered `login_required`. The redirect fallback cost one top-level round trip, which Entra answered with a redirect and no page. The second agent's token came from the cache. Both runs completed.
- **Re-authorization** (`REAUTHORIZE=1`):
  1. The employee started a run that parks at a review gate.
  2. Their Entra sessions were revoked (`revokeSignInSessions`).
  3. The run was approved over HTTP, and redeeming custody was refused.
  4. The run parked awaiting re-authorization. Its block named the audience, tenant, scope, header and endpoint.
  5. The employee clicked Re-authorize. MSAL's forced refresh was refused (`interaction_required`), and so was `ssoSilent`. The redirect showed Entra's sign-in again, which is right after a revocation.
  6. The run completed.

  Before the freshness rule, the cached access token was presented and the host refused it again.

Provisioning a second time changed nothing: no new broker secret and no password reset. The e2e tenant enforces security defaults, so the employee registered an authenticator app once, the first time it signed in.

## Consequences

**Positive:**
- An employee signed in through a brokered realm starts delegated runs with no Microsoft prompt, whatever the number of agents.
- The parsing a frontend would otherwise copy is in one package, tested against the shape the host publishes.
- A re-authorizing client needs only the run id.
- Device-code sign-in remains only for scripts (the live e2e kit), never for employees.
- A reference app (`examples/delegated-frontend`) and its live check show the whole path working. The check is repeatable without anyone at the keyboard, MFA included.

**Negative:**
- The frontend depends on MSAL.js and must initialize it and call `handleRedirectPromise` on every page load.
- Under blocked third-party cookies, the first delegated run of a browser session costs a visible redirect.
- The brokered realm needs an Entra application for Keycloak's broker, and the frontend needs its own Entra single-page application client in `DELEGATED_CLIENT_APPS`.
- Re-authorizing after Entra revoked the user's sessions costs an interactive sign-in. That is the point of the revocation, but a frontend that chose the `none` fallback must offer the user a sign-in itself.

## Amendment — client request boundaries (2027-01-02, #236)

**Status:** Accepted. Refines the shell's request handling.

`createFugueDelegationClient` resolves every manifest/run path under the
host's own subpath (never above its origin) and bounds each request with
`AbortSignal.timeout(timeoutMs)` (default 30,000 ms). A reauthorization response
whose `endpoint` is not exactly `/runs/<runId>/delegation` for the requested
run id is `answer-unreadable` before any token is asked for or posted. Requests
continue to omit credentials and refuse redirects. Verified by
`packages/delegation-client/src/__tests__/security-236.test.ts` and the client
suite.

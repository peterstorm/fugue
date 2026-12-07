# ADR-0110: A browser starts a delegated run with the user's Entra token, acquired silently

## Status
Accepted (2026-12-07). Closes issue #80 item 1. Builds on [ADR-0100](0100-inbound-delegated-token-contract-and-identity-binding.md) (the user's Entra token travels in `X-Fugue-Delegated-Authorization`, bound to the realm token's `entra_oid`) and [ADR-0109](0109-a-delegating-agent-is-onboarded-by-one-command-that-makes-entra-match-the-host-configuration.md) (onboarding pre-authorizes the clients in `DELEGATED_CLIENT_APPS`).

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
  - `reauthorizationOf` reads a run status into not-awaiting, window-closed, refused, or open with its presentation and endpoint. An endpoint that is not the host's own `/runs/<id>/delegation` path is unreadable, so no token is ever sent elsewhere.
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

**Silent acquisition.** Under a Keycloak realm that brokers Entra (`azuread` identity provider, `storeToken` off, importer mappers writing `oid` to `entra_oid` and `tid` to `entra_tid`), the employee signs in once, through Keycloak, at Entra. MSAL's `ssoSilent` then gets the first agent's token from the Entra session. That also puts the account and its refresh token in MSAL's cache, so every later agent's token comes from `acquireTokenSilent` with no Entra page at all. The frontend's Entra application is a single-page application client listed in `DELEGATED_CLIENT_APPS`, which onboarding pre-authorizes on each audience's `access_agent` scope, so no consent page appears either.

**Third-party cookies.** `ssoSilent` loads Entra in a hidden iframe. A browser that blocks third-party cookies (Safari, Firefox's strict mode, Chrome with the setting on) sends the iframe no session cookie, and `ssoSilent` answers `login_required`. The `redirect` fallback then makes one top-level round trip to Entra, where the session cookie is first-party: Entra answers at once without a prompt, and MSAL's cache serves every later agent. So the cost of blocked third-party cookies is one visible redirect per browser session, never a sign-in.

**Without brokering.** When the realm does not broker Entra (users sign in to Keycloak with a password or another identity provider), the browser has no Entra session. The first delegated run costs one interactive Microsoft sign-in, by redirect or popup; after it, MSAL's refresh token serves every agent silently until it expires. The realm must still carry the right `entra_oid` and `entra_tid` for each user, set by an administrator or a directory sync, and the account match refuses a Microsoft sign-in as anyone else.

**The host.** `DelegatedAudienceAnswer`'s audience variant carries the delegating leg's `tenant` and `scope` with the audience, and `GET /runs/:runId` publishes them in the open awaiting block. A gap answer (`agent-unmapped`, `delegation-unconfigured`) names neither.

**CORS.** The host sends no CORS headers. A browser client is served from the host's origin, or the app's own server or gateway proxies `/dags` and `/runs` to the host.

## Consequences

**Positive:**
- An employee signed in through a brokered realm starts delegated runs with no Microsoft prompt, whatever the number of agents.
- The parsing a frontend would otherwise copy is in one package, tested against the shape the host publishes.
- A re-authorizing client needs only the run id.
- Device-code sign-in remains only for scripts (the live e2e kit), never for employees.

**Negative:**
- The frontend depends on MSAL.js and must initialize it and call `handleRedirectPromise` on every page load.
- Under blocked third-party cookies, the first delegated run of a browser session costs a visible redirect.
- The brokered realm needs an Entra application for Keycloak's broker, and the frontend needs its own Entra single-page application client in `DELEGATED_CLIENT_APPS`.

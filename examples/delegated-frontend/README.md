# Delegated frontend (reference app)

A browser app that starts delegated Fugue runs and re-authorizes parked ones, built on `@fuguejs/delegation-client` (ADR-0110). The employee signs in once, through a Keycloak realm that brokers Entra. After that, each agent's Entra user token comes from MSAL with no Microsoft prompt.

| File | What it is |
|---|---|
| `src/app.ts`, `src/load.ts` | The page, in this order (`loadPage`, tested):<br>1. keycloak-js sign-in, with the Entra identity provider hint.<br>2. The pending action taken from storage, once.<br>3. MSAL `initialize` and `handleRedirectPromise`, and the delegation client with `msalUserTokens`.<br>4. An action the redirect fallback interrupted resumes with no click. `#token-path` shows each MSAL step and how it ended (`cache:ok`, `sso-iframe:login_required`, …). |
| `src/actions.ts`, `src/pending.ts` | Running an action and the page states it passes through (`PageView`: only `done` carries an answer, only `failed` a fault). The action is saved in `sessionStorage` while the client runs and cleared when it answers (except `redirecting`) or throws. So it survives only the redirect fallback, or a page that unloads mid-call, and the next load reads it once: the fallback's return finishes it with no click, and a failed load never replays it. A Conditional Access step-up (ADR-0111) needs nothing more: when the client's one step-up has to leave for Entra (an MFA prompt), the resumed action starts again, and Entra, whose session now satisfies the policy, answers the step-up without a page. |
| `src/token-path.ts`, `src/traced.ts` | The token path: each MSAL step and how it ended, recorded by wrapping MSAL (`traced`), which hands every answer and throw back unchanged, even when recording fails. |
| `src/message.ts` | A thrown value's message, written once. |
| `src/redirect.ts`, `redirect.html` | MSAL's redirect URI: the redirect bridge, which hands the answer back to the app and boots nothing. |
| `src/config.ts` | The app's configuration, parsed from the environment and served as `/config.json`. Nothing in it is secret: the browser is a public client. |
| `src/proxy.ts`, `server.ts` | `Bun.serve` (`server.ts`): the pages (bundled on start), and a same-origin proxy for `/dags/*` and `/runs/*` (`forwardToHost`), since the host sends no CORS headers. The proxy forwards only the auth, content-type and accept headers, passes a host redirect back without following it, answers 400 `request-unreadable` when the browser's body cannot be read, and 502 `host-unreachable` when the host does not answer. |
| `verify-frontend.ts`, `src/verdict.ts`, `src/observer.ts`, `totp.ts` | The live check, below. `verdict.ts` is its pass criteria, pure and property-tested; a parked run must read as open by the client's own `reauthorizationOf` (`parkedOf` keeps what it read, never a value). `observer.ts` collects what the browser did, tagged by phase. |

## Run it

The live e2e kit provisions everything it needs (`examples/live-e2e`, `provision-frontend.sh`) and serves it:

```sh
cd examples/live-e2e
export E2E_STATE=… REALM_ISSUER=…            # as for the rest of the kit; host up with run-host.sh
KC_ADMIN_PASSWORD=… ./provision-frontend.sh  # once; idempotent
./run-frontend.sh                            # http://localhost:5173
```

Elsewhere, set the variables `server.ts` names:

- `KEYCLOAK_URL`, `KEYCLOAK_REALM`, `KEYCLOAK_CLIENT_ID` (a public PKCE client whose tokens carry the host audience, `entra_oid` and `entra_tid`), and `KEYCLOAK_IDP_HINT` (the Entra identity provider's alias);
- `ENTRA_TENANT_ID`, and `ENTRA_SPA_CLIENT_ID` (a single-page application client with redirect URI `<origin>/redirect.html`, listed in the host's `DELEGATED_CLIENT_APPS`);
- `FUGUE_HOST`, and `MSAL_FALLBACK` (`redirect`, `popup` or `none`).

## The live check

`verify-frontend.ts` drives the system's Chrome with Playwright as the kit's employee. It signs in, then runs two agents with different audiences: `e2e-sites`, then `e2e-mail`. It fails if Entra asks anything after sign-in. It answers Entra's MFA itself: the first sign-in registers an authenticator app and keeps its secret in `$E2E_STATE/frontend.json` (mode 600), and later sign-ins compute the code. It prints a JSON summary with no token, password or address; a failed check lists each criterion it failed (`failed`: a run not done, a prompt after sign-in, an Entra page or a round trip over the allowance, re-authorization not completed).

```sh
E2E_STATE=… CHROME=google-chrome bun verify-frontend.ts                         # third-party cookies allowed
E2E_STATE=… THIRD_PARTY_COOKIES=blocked bun verify-frontend.ts                  # Chrome's third-party cookie phase-out
E2E_STATE=… REAUTHORIZE=1 AZ=az bun verify-frontend.ts                          # plus re-authorization (az as a tenant admin)
```

With `REAUTHORIZE=1`:

1. The employee starts `e2e-sites-review`, which parks at its review gate.
2. The employee's Entra sessions are revoked.
3. The kit's realm user approves over HTTP.
4. The run parks awaiting re-authorization, and the check confirms the client's own parser reads its block as open.
5. The employee clicks Re-authorize and signs in again, which is right after a revocation.
6. The run completes.

What the 2026-12-07 run showed (the e2e tenant; this is the kit's functional test, not deployment evidence):

| Case | Token path | Entra after sign-in | Runs |
|---|---|---|---|
| Cookies allowed | sites `sso-iframe:ok`, then mail `cache:ok` | no page, no round trip | both completed, delegated |
| Cookies blocked | sites `sso-iframe:login_required`, then the redirect, then `cache:ok`; mail `cache:ok` | one round trip, answered with a redirect and no page | both completed |
| Re-authorization after revoking sessions | `cache:interaction_required`, `sso-iframe:login_required`, then the redirect: pick account, password | the sign-in, as expected | parked `refused`, re-authorized, completed |

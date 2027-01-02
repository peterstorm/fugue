# @fuguejs/delegation-client

Starts delegated Fugue runs from a browser and re-authorizes parked ones. It reads what the host requires and presents the signed-in user's Entra token for the run's agent in `X-Fugue-Delegated-Authorization` (ADR-0110).

A delegating run needs two tokens: the realm token in `Authorization`, and an Entra user token whose audience is the run's agent. Each agent has its own audience, so a user who runs three agents needs three tokens. This package asks for exactly the one each run needs:

- **Starting a run.** It reads the DAG manifest's `delegatedHeader`. `refused` means the host takes no delegated header, so none is sent. `required` names the presentation (tenant, audience, scope). `delegation-unconfigured`, or `required` with an unmapped agent, fails as `refused-before-run`, with no token asked for.
- **Re-authorizing.** It reads `GET /runs/:runId`. While the awaiting block's window is open and names the agent's audience, it presents a token at that block's endpoint; an endpoint that is not exactly `/runs/<runId>/delegation` for the requested run makes the block unreadable before a token is asked for. It sends a token only to the host's own `/runs/<id>/delegation` path. The `<id>` must be one plain path segment (`src/path-segment.ts`): a dot segment (`..`, `%2e%2e`) or a backslash, either of which a URL would resolve elsewhere, makes the block unreadable. When the window is open but the host names a gap in the audience's place (`agent-unmapped`, `delegation-unconfigured`), no token is asked for.
- **Step-up (ADR-0111).** When Conditional Access refused what an earlier token led to (an MFA or authentication-context policy), the host names the claims the next token must carry: in the open awaiting block's `claims`, or in a 403 `delegation-not-established{refused}` refusal's `details.refusal.claims`. The client reads them with the host's bounds (`claimsChallengeOf`) and asks for the token with them (`presentation.claims`). A `claims` value outside those bounds is read as no challenge, so the block still re-authorizes, without one. The two parsers are held together by a shared corpus (`src/__tests__/fixtures/claims-agreement.json`) that the host's tests write from the framework's reading and this package's tests read back. Whether a refusal asks for a step-up is one pure decision, `nextPresentation(presentation, status, body)`: the presentation stepped up to the claims a 403 refusal names, or `undefined` for any other answer, a refusal naming none, or one naming the claims the presentation already carried. A run start or re-authorization it answers with a presentation gets one more fresh token for it and one more post; whatever the host answers then, a second refusal included, is reported as the host answered it.

The core is pure and property-tested: manifest and run-status parsing, reading `entra_oid`/`entra_tid` from the realm token, and matching that identity to an MSAL account. The shell sequences it over `fetch` and returns a `Result`. Its faults never carry a token or a claim value. A `realmToken` that rejects (a session that can no longer refresh) answers `realm-token-unavailable`: sign the user in again. An empty, dot-segment or lone-surrogate DAG or run id answers `id-invalid` before anything is asked or sent.

The wire it reads is pinned to the host's: `src/__tests__/fixtures/host-wire.json` holds manifest and run-status bodies the host serves through its real handlers, a host contract test (`packages/host/src/__tests__/delegation-client-wire.contract.test.ts`) keeps them equal to what it serves, and this package's tests parse them.

Every request resolves under the `host` URL's subpath (never above its origin),
calls `fetch` with `credentials: "omit"`, `redirect: "error"` and an
`AbortSignal.timeout(timeoutMs)` (default 30,000 ms).

## Use with MSAL.js

```ts
import { PublicClientApplication } from "@azure/msal-browser";
import { createFugueDelegationClient } from "@fuguejs/delegation-client";
import { msalUserTokens } from "@fuguejs/delegation-client/msal";

const msal = new PublicClientApplication({
  auth: { clientId: SPA_CLIENT_ID, authority: `https://login.microsoftonline.com/${TENANT_ID}`, redirectUri: `${location.origin}/redirect.html` },
});
await msal.initialize();
await msal.handleRedirectPromise(); // on every page load: a redirect fallback's token lands in the cache here

const client = createFugueDelegationClient({
  host: new URL(location.origin), // the host, or a same-origin proxy to it (the host sends no CORS headers)
  realmToken: async () => {
    await keycloak.updateToken(30);
    return keycloak.token!;
  },
  userTokens: msalUserTokens(msal, { fallback: "redirect" }),
});

const started = await client.startRun("mail-triage", { mailbox: "inbox" });
// started.ok: { kind: "completed", output } or { kind: "queued", runId }
// !started.ok: started.error names why (the manifest refused, the user token, the host's answer)

const resumed = await client.reauthorize(runId); // a run parked awaiting re-authorization
```

`redirect.html` should only hand the answer back to the app, so a silent iframe never boots the app:

```ts
import { broadcastResponseToMainFrame } from "@azure/msal-browser/redirect-bridge";
void broadcastResponseToMainFrame();
```

`msalUserTokens` takes each step only when the one before it needs the user:

1. **`acquireTokenSilent`**, for the cached account whose object id and tenant are the realm token's. It uses MSAL's cache or its refresh token. Re-authorization always redeems the refresh token, so Entra decides whether the session still stands. A token held from before a revocation would only be refused again.
2. **`ssoSilent`**, a hidden iframe with `prompt=none`. It rides the Entra session a Keycloak realm that brokers Entra left at sign-in. Blocked third-party cookies stop it.
3. **The fallback**:
   - `redirect`: a top-level round trip, which Entra answers without a page while the session stands. The call answers `{ kind: "redirecting" }`, so keep the pending action (in `sessionStorage`, for instance) and run it again after `handleRedirectPromise`.
   - `popup`: call it from a click.
   - `none`: answers `interaction-required`, and the app decides.

A token issued to any other account is never returned (`account-mismatch`), because the host refuses it.

A presentation with `claims` sends them with every step. MSAL then skips its cache, and Entra asks only for the missing step, silently when the session already satisfies it.

## Without MSAL

`userTokens` is a single function, `({ presentation, identity, freshness }) => Promise<Result<EntraUserToken, UserTokenFault>>`, so any token source fits; read the token your library returns with `entraUserToken`, which answers a `Result` and refuses a blank one (`acquisition-failed`, `blank-token`). `presentation.scope` is the scope to request (`api://<audience>/<scope>`), and `identity` is the realm user's Entra object id and tenant. `freshness` is `"fresh"` when a token held from before must not be used. `presentation.claims`, when present, is the claims request (JSON text) to send to Entra's authorize or token endpoint as `claims`.

## Requirements

- The frontend's Entra application is a single-page application client listed in the host's `DELEGATED_CLIENT_APPS`. `fugue-onboard-agent` pre-authorizes it on each delegating agent's scope, so users see no consent page.
- The realm token carries `entra_oid` and `entra_tid`. Under a realm that brokers Entra, map them from the identity provider's `oid` and `tid`.
- Without brokering, the first delegated run of a browser session costs one interactive Microsoft sign-in.

The reference app, `examples/delegated-frontend` in the monorepo, puts it together with keycloak-js and has a live Playwright check.

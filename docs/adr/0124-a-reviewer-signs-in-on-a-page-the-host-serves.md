# ADR-0124: A reviewer signs in on a page the host serves

## Status
Accepted (2026-12-23). Amended by [0139](0139-every-decision-names-the-review-it-was-made-on.md). Amended 2027-01-02 (#228): the page shows the DAG's stored review text and keeps the whole output reachable. Amended 2027-01-02 (#239): a multi-tenant host serves the page and routes signed-in users by run target, client id or unique team.

## Context

ADR-0123 lets whoever may decide a human gate read the whole output first, at `GET /runs/:runId/review`. The route needs a bearer credential, and a browser that follows a card's link has none. A reviewer who only has Teams therefore still saw the first 4,000 characters, and a DAG had to keep its output that short.

The host already accepts the realm's user tokens (ADR-0097) and already decides with them who may read and decide. What was missing is a place where a reviewer can get such a token and use it.

## Options Considered

1. **A static page that signs in as a public realm client.** The browser gets the token and calls the existing routes. The host serves one document and learns nothing new.
2. **A session on the host.** The host signs the reviewer in and keeps the tokens behind a cookie. The browser never holds a token, but the host gains a client secret, a session store, a cookie, protection against cross-site requests, and a second way to authenticate every `/runs` route.
3. **A signed link in the card.** Nothing to sign in to, but whoever holds the link is the reviewer, and cards are forwarded.
4. **A separate frontend.** Keeps the host as it is, but every deployment must build, host and secure one to read a long output.

## Decision

Option 1. `GET /review?run=<id>` answers one static page. It is there only when `REVIEW_PAGE_CLIENT_ID` names the realm's client for it; the settings it depends on, `REALM_JWT_ISSUER` and `HITL_APPROVAL_BASE_URL`, are then required, and both must be https or loopback, or the host refuses to boot.

- **The page is the same for everyone, so it is served before authentication.** It holds the realm's address and the client id, both public.
- **Only a single-tenant host has the page.** The supervisor of a multi-tenant one finds a request's tenant from its team token. A signed-in user may belong to several teams and resolves to no tenant, so every request of the page would be refused. A multi-tenant host therefore refuses to boot with `REVIEW_PAGE_CLIENT_ID`. Routing users there is a decision of its own, because it opens every route to them, not only these two.
- **Sign-in is the authorization code flow with PKCE.** The answer comes back in the fragment, which no server logs. It is used once, and only by the tab that asked for it.
- **Tokens stay in the page's memory.** No cookie and no storage, so there is no session to forge a request into. The realm's own session makes the next sign-in silent. Reading takes longer than an access token lives, so the page renews it.
- **The page gives no new authority.** It calls `GET /runs/:runId/review` and `POST /runs/:runId/approve` with the reviewer's token, and those decide and audit as before.
- **A decision names the gate that was read.** The approve body takes an optional `nodeId`. When the run has moved to another gate, the answer is 409 and nothing is decided. Without `nodeId` a decision goes to the current gate, as before.
- **The page approves or rejects.** An edited output and a reroute stay on the API.
- **Output is only ever shown as text.** The content policy allows exactly the page's own script and style, calls only to the host and the realm, and no framing.
- **Cards link to the page.** With the page, the webhook card's Review link opens it and the bot's card gains a Review button. Without it, cards are unchanged.

## Consequences

- A DAG whose reviewers use Teams no longer has to fit its output in a card, once the page is set up.
- In a multi-tenant deployment a reviewer who only has Teams still sees 4,000 characters.
- The page needs a public client in the realm, with the exact redirect address `<base>/review`, the host's audience, and the `entra_oid`, `entra_tid` and `teams` claims. `packages/host/docs/hitl-teams.md` lists it.
- **Who may review on the page is decided by the `teams` claim**, while a button in Teams is decided by `HITL_APPROVER_TEAMS` or, since [0128](0128-entra-groups-decide-who-approves-in-teams.md), Entra groups. The two must agree, or a reviewer can use one and not the other.
- A script that ran in the page could use the reviewer's token. That is the cost against option 2, and the reason the page is small, loads nothing from elsewhere and runs under a strict policy.
- A reason that was typed is lost when the realm refuses to renew the sign-in, because the page must leave to sign in again. When the realm only fails to answer, the page keeps the reason and says that nothing was sent.
- A run that is rerouted back to the *same* gate has new output under the same `nodeId`. A decision made on the older output was then accepted for the newer one, as with a card in Teams. Since [0139](0139-every-decision-names-the-review-it-was-made-on.md) it is refused.
- The host bundles the page from its source at boot, which takes about 10 ms.

## Amendment — The page shows the DAG's review text (2027-01-02, #228)

When the review route answers a `text` made by the DAG's `show` at park, the
page shows that text as the review, says it is the DAG's review text, and keeps
the whole output in a disclosure below it. Without `text` the page shows the
output as before. The page still only ever sets text as `textContent`; the text
is no more trusted than the output. See
[ADR-0148](0148-a-dag-says-what-the-reviewer-reads.md).

## Amendment — Multi-tenant review pages and signed-in user routing (2027-01-02, #239)

The supervisor now accepts `REVIEW_PAGE_CLIENT_ID` and serves the one static
page before authentication. It routes a signed-in user to a tenant by the
`/runs/:runId…` target's owning tenant when the run lookup finds one, else by a
unique tenant `keycloakClientMapping.clientId` matching `azp`, else by a unique
matching team in the `teams` claim; ambiguity fails closed as
`tenant-unknown`. Non-run routes such as `/dags` and `/reviews` need that unique
client id or team. See [ADR-0150](0150-runtime-parity-admission-transactions-standalone-packages-and-multi-tenant-users.md).

## Related

[ADR-0060](0060-hitl-suspend-resume-primitive.md) (durable human review), [ADR-0102](0102-approval-is-recorded-with-its-decision-in-one-write-and-lends-no-authority.md) (one decision per gate), [ADR-0123](0123-a-reviewer-can-read-the-whole-output-they-approve.md) (the route the page reads).

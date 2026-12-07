# ADR-0111: A Conditional Access claims challenge reaches the client, parsed and bounded

## Status
Accepted (2026-12-07). Closes issue #80 item 5. Builds on [ADR-0110](0110-a-browser-starts-a-delegated-run-with-the-users-entra-token-acquired-silently.md) (the browser client and its re-authorization) and [ADR-0106](0106-a-delegated-capability-requests-exactly-the-permissions-its-catalog-entry-names.md) (on-behalf-of and refresh request a capability's exact permissions). Makes one bounded exception to INV-3: no value from an identity provider's error leaves the host, except this one.

## Context

The host exchanges the user's token on behalf of the user (on-behalf-of), and later refreshes the delegated credential from custody. Entra evaluates Conditional Access at both. When a policy on the downstream resource needs something the user's token does not carry (multi-factor authentication, a compliant device, an authentication context), or a continuous-access-evaluation event revoked the session, Entra refuses with `interaction_required` or `invalid_grant` and a `claims` value: a JSON claims request naming what the next token must carry. Microsoft's documented answer for a middle tier is to hand that value back to the client, which asks for a new token with it, so the user is prompted for exactly the missing step.

The host classified these refusals as `reauthorization-required{refused}` and copied only codes (FR-022, INV-3). The `claims` value was dropped. A client could only re-authorize with a plain sign-in, which satisfies an MFA policy only when Entra happens to prompt for MFA anyway, and never satisfies an authentication-context policy. Under such a policy, a parked run could not be re-authorized at all, and a run could not start.

Two questions were open: whether to carry the challenge to the client, and the re-authorization experience for a parked run.

## Options Considered

1. **Keep dropping it.** The client falls back to a full interactive sign-in. Simple, but a step-up policy can never be satisfied, and the user is prompted for everything instead of the one missing step.
2. **Copy Entra's `claims` text through.** The text is IdP-controlled and unbounded. It would be the first raw identity-provider text the host stores and publishes.
3. **Parse it into the claims-request shape, bound it, and write it out again.** Only the shape MSAL needs survives: token names, claim names and short values from a closed character set, within a size limit. A value outside the bounds is no challenge, which degrades to option 1 rather than failing.

## Decision

Option 3.

**The value object.** `parseClaimsChallenge` (`packages/framework/src/types/claims-challenge.ts`) parses Entra's text into OpenID Connect's claims-request shape and writes it out again as `ClaimsChallenge`:

- top-level keys `access_token` and `id_token` only, at least one;
- per token, 1 to 8 claims, each name a letter then up to 63 letters, digits or underscores;
- per claim, `null` or `{essential?, value?, values?}`, nothing else; each value 1 to 128 characters of letters, digits and `._:-`; at most 16 values;
- at most `CLAIMS_CHALLENGE_MAX_LENGTH` (2048) characters of text.

It is pure, never throws, and idempotent: a challenge parses to itself. Policy ids, `c1`-style authentication contexts and `nbf` instants all fit. The bounds are what keep anything else out. A value is at most 128 characters and the whole text at most 2048, which leaves no room for a realistic token. The shape is a claims request (claim names and short values), not free text. An error's description is never read.

**Where it travels.** Only on `reauthorization-required{refused}`, the one reason a client can answer. Custody expiry or absence never carries one, by type.

- The token-endpoint adapter reads `claims` from Entra's error body through the parser. A value the parser refuses is logged as `entra-token-claims-refused` with its grant, status and length, never its text, so an operator can tell a challenge the bounds lost from a refusal without one. The classifier copies it onto `reauthorization-required{refused}` for on-behalf-of and refresh; a client-credentials refusal has no such row.
- **Run start and re-authorization.** The establishment refusal `delegation-not-established{reason: refused}` carries `claims`. The 403 body names it in `details.refusal.claims`.
- **A parked run.** The framework cause `authority-unavailable{reauthorization-required{refused, claims}}` carries it to the park. The awaiting status persists it, re-parsed on every read. `GET /runs/:runId` names it as `claims` in the awaiting block while the window is open, beside the audience, tenant and scope it applies to.
- **A sync run** cannot park. Its 401 `authority-unavailable{reauthorization-required{refused}}` carries the challenge in `details.cause.claims`, so the caller starts the new run with a token that carries it.
- The owner team's notice does not carry it. The notice links the run, and the run's block is the one place a client reads what to present.

**The re-authorization experience.**

1. A parked run's owner team gets the notice, which links the run.
2. The initiator opens the frontend, which reads the block.
3. With `claims` in the block, the client asks for a fresh token with those claims. MSAL skips its cache for a request with claims. Entra prompts only for the missing step (an MFA approval, an authentication-context policy), through the app's interactive fallback.
4. The client presents the token at the block's endpoint.

**A run start refused with a challenge.** The client acquires one fresh token with the challenge and starts again, once. A second refusal is reported as the host's refusal, so a policy the user cannot satisfy never loops. Re-authorization does the same when its presentation is refused with a new challenge.

## Verification

- **The value object.** Property tests (`packages/framework/src/__tests__/claims-challenge.property.test.ts`) cover every request within the shape and bounds, which is accepted as itself. Every accepted challenge parses to itself and stays within the bounds. Entra's documented challenges are accepted: a policy id, an authentication context, a continuous-access-evaluation `nbf`. Everything outside the shape or bounds is refused without a throw. The persisted framework cause re-parses the challenge and strips it from a custody reason (`authority-unavailable-error.test.ts`).
- **The host.** The classifier copies `claims` onto exactly the on-behalf-of and refresh refusal rows. The adapter drops a value that is not a challenge. The acceptance tests (`run-reauthorization.acceptance.test.ts`) drive a fake Entra token endpoint that answers `interaction_required`, AADSTS 50076, with a policy-id challenge:
  - the run start answers 403 with the challenge and stores no run;
  - a refused mid-run refresh parks the run with the challenge in the open block, and in neither notice;
  - a refused re-authorization answers 403 with it and keeps the run parked.
- **The wire.** The golden file the host's contract test serves through its real handlers (`delegation-client-wire.contract.test.ts`) holds a parked run with the challenge, open and closed, and the step-up refusal. The client's tests parse those bodies (`host-wire.test.ts`), and the client's reading equals the framework's written form.
- **The two parsers agree.** The browser package has no framework runtime, so it holds its own copy of the bounds. A corpus of 410 texts (`packages/delegation-client/src/__tests__/fixtures/claims-agreement.json`) holds each bound at its edge and one past it, and samples of challenges, non-challenges, strings and JSON. The host's test writes it from the framework's reading (`claims-challenge-agreement.property.test.ts`), and the client's test requires the same reading. Widening one bound in either copy fails the suite.
- **The client.** Whether a refusal asks for a step-up is one pure decision, `nextPresentation`, property-tested: a 403 refusal naming new claims steps the presentation up to them, and the claims already carried, another status or no claims ask for nothing (`requirement.property.test.ts`). Neither does a 403 whose error, refusal kind or reason is not the step-up's. A run start refused with claims asks once for a fresh token carrying them and starts again. A second refusal, a refusal naming the claims already carried, or one naming none is reported as the host answered. A parked block's claims are asked for at once; a block whose `claims` is outside the bounds re-authorizes without them rather than not at all. The MSAL adapter sends `claims` with every step (`client.test.ts`, `msal.test.ts`).
- **Not live-verified.** The e2e tenant (Microsoft 365 Business Basic) has no Entra ID P1, so no Conditional Access policy can be set there, and no real claims challenge was produced. The live checks of ADR-0110 (third-party cookies allowed and blocked, and re-authorization after a revocation) were re-run on this change. A tenant with P1 can verify the step-up: require MFA, or an authentication context, for the delegated resource for the test user, then start a run with a token issued without it.

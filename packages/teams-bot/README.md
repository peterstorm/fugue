# @fuguejs/teams-bot

Bot Framework token verification, bot sign-in, trusted service-URL checks
and proactive Teams messaging for Fugue hosts and external consumers.

The package owns the security-critical Teams bot modules that used to live in
`@fuguejs/host`: verifying Microsoft's inbound Bot Framework JWT, authenticating
the bot to its token endpoint with a certificate or client secret, checking the
captured `serviceUrl` allowlist, posting proactive messages and editing review
cards. `jose` is an optional peer, imported dynamically on first token
verification, so bots that only send messages never load it.

## Install

```bash
bun add @fuguejs/teams-bot jose
```

Install `jose` when you verify inbound Bot Framework tokens
(`createBotTokenVerifier` or `createVerifiedBotOf`). It is optional for
outbound-only use.

## Entry points

- `@fuguejs/teams-bot` — the runtime functions and types below.
- `@fuguejs/teams-bot/contract` — type-only re-exports for consumers that need
  the interfaces without the runtime code.

## Verify an inbound Bot Framework token

```ts
import { createBotTokenVerifier } from "@fuguejs/teams-bot";

const verify = createBotTokenVerifier({
  appId: process.env.BOT_APP_ID!,
});

const result = await verify(request.headers.get("Authorization") ?? undefined);
if (!result.ok) {
  // result.error.kind is "invalid" (401) or "unavailable" (503)
}
```

`createVerifiedBotOf()` decodes the token's `aud` (unverified, only to choose
the audience) and then verifies it, returning the lowercased bot app id on
success. Verification checks the Bot Framework issuer, the audience, an RS256
algorithm allowlist and a 60-second clock tolerance; the key set comes from the
Bot Framework OpenID metadata. Neither function logs or returns the token.

## Outbound sign-in and messages

```ts
import {
  botCredentialOf,
  createBotConnector,
  createBotTokenSource,
  isTrustedBotServiceUrl,
} from "@fuguejs/teams-bot";

const credential = botCredentialOf({
  BOT_APP_CERTIFICATE_PATH: process.env.BOT_APP_CERTIFICATE_PATH,
  BOT_APP_PASSWORD: process.env.BOT_APP_PASSWORD,
});
if (!credential.ok) throw new Error(credential.error); // exactly one credential is required

const connector = createBotConnector({
  appId: process.env.BOT_APP_ID!,
  credential: credential.value,
});

if (isTrustedBotServiceUrl(conversation.serviceUrl)) {
  await connector.sendToConversation(conversation, activity);
}
```

The connector refuses a `serviceUrl` outside the Microsoft Bot Framework /
Teams allowlist before attaching the bot's bearer token. The default allowlist
is the `<host>.botframework.com`, `<host>.skype.com` and
`<host>.smba.trafficmanager.net` suffixes plus the exact host
`smba.trafficmanager.net`; pass `allowedHosts` to add an explicit allowlist
when a sovereign cloud needs one.

## Capabilities

| Export | Purpose |
|--------|---------|
| `createBotTokenVerifier`, `createVerifiedBotOf`, `bearer` | Inbound Bot Framework JWT verification |
| `createBotTokenSource` | Cached outbound bot token, signed with a certificate (PS256) or client secret |
| `botCredentialOf`, `checkBotCredential`, `describeUnusableCertificate` | Parse and validate the bot's credential before boot |
| `isTrustedBotServiceUrl`, `parseBotServiceUrlAllowlist` | Service-URL allowlist |
| `createBotConnector` | Proactive send and card edit over the Bot Framework connector |
| `parseTeamsMessageId` | Parse the Bot Framework activity and conversation ids |
| `safeErrorMessage`, `logSafely` | Total diagnostics helpers |

All fallible operations return a `Result`-style value from
`packages/teams-bot/src/result.ts`; no method throws for a token, credential,
allowlist or connector fault. `safeErrorMessage` is total even for a throw
whose `message` getter or string coercion throws.

## Testing

Inject `fetch` and `clock` through the verifier's options to test without the
network or wall clock. `packages/teams-bot/src/__tests__/teams-bot.test.ts`
covers verification, credential validation, allowlist checks, token sign-in
and connector edits.

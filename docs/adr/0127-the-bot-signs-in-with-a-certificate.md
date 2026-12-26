# ADR-0127: The bot signs in with a certificate

## Status
Accepted (2026-12-26). Extends [0060](0060-hitl-suspend-resume-primitive.md).

## Context

The Teams bot asks Microsoft's token endpoint for a token before it posts or edits a card. Until now it proved who it was with a client secret, `BOT_APP_PASSWORD`. The secret itself is sent on every sign-in, sits in the host's environment, and works for anyone who copies it. The agents' own identities already sign in at Microsoft without a secret.

A federated credential, which the agents use, does not fit here: it needs an issuer that Microsoft can reach, and the Teams transport works on hosts that have no realm.

It was not certain that a bot may use a certificate, because Microsoft's bot documentation describes the secret. On 2026-12-26 a single-tenant bot in a trial tenant signed in with one, and Teams accepted two messages under those tokens.

## Decision

- **`BOT_APP_CERTIFICATE_PATH` names one PEM file** with the certificate and its unencrypted private key. It replaces `BOT_APP_PASSWORD`; setting both refuses the boot. The password keeps working for hosts that have no certificate.
- **The key never leaves the host.** For each sign-in the host signs a statement (`PS256`, named by the certificate's SHA-256 thumbprint) that is good for one endpoint and five minutes.
- **The file is read at every sign-in.** A certificate is replaced by replacing the file. A restart is not needed.
- **An unusable certificate refuses the boot**, before `createHost` asks Redis anything or loads a DAG: a file that cannot be read, a key that is encrypted or is not RSA of at least 2048 bits, no certificate that belongs to the key, or none that is valid now. Of several valid ones, the longest-lasting is used. From 30 days before it expires, each sign-in logs a warning. If the file becomes unusable later, cards fail with the same reason as `notification-failed` from the next sign-in, which may be a day away, and the host keeps running.
- **Only Entra knows whether it accepts the certificate**, so that shows at the first sign-in. The failure names Entra's error codes, never its text.
- No refusal or log line holds any of the file's content.

## Consequences

- The file must be readable by the host alone. Who can read it can act as the bot until its certificate is removed in Entra.
- Moving to a certificate gains nothing while the old secret is still valid. The runbook ends with deleting it.
- A certificate expires, as a secret does. The warning is in the host's log only.
- `createBotConnector` takes a credential in place of a password. It is not exported from the package.
- Only the RSA key types that Entra accepts are supported. A key in a vault that only signs would need a third kind of credential.

# ADR 0138: Reviews in Telegram, received by long polling

## Status
Accepted (2026-12-30). Amends [0060](0060-hitl-suspend-resume-primitive.md) and [0102](0102-approval-is-recorded-with-its-decision-in-one-write-and-lends-no-authority.md).

## Context

A review could be asked for only in Microsoft Teams. Its bot needs a Microsoft 365 tenant, an Azure Bot resource, an app package and a public https address. For somebody who runs one host for themselves that is more work than the DAG. Telegram gives anyone a bot in a minute, and its bots can fetch their updates instead of receiving them.

## Decision

- **Telegram is a third transport beside the two for Teams**, chosen by three settings that are only accepted together: the bot's token, a chat per team, and who may approve. A host asks for its reviews in one place, so it refuses to start with a Teams transport configured too.
- **The host polls for button presses.** It needs no public address and no webhook secret. Telegram keeps an update until a later one is asked for, for at most 24 hours. The host asks for a later one only after every press before it was handled. So a host that stops, or loses Redis, loses no press.
- **One host polls at a time**, held by a lease in Redis, because Telegram refuses a second open poll. A stopping host gives the lease up; a killed one's expires after 90 seconds. The position in the stream is not stored: Telegram knows it.
- **The user who pressed is authorized, never the chat.** The user id comes from Telegram over the bot's own connection. It is looked up in a list kept in the configuration and then judged by `canAccessDag`, as every approver is. An unlisted user is refused and audited.
- **A decision made in Telegram is its own channel**, `telegram`, with the user's id as its approver and Telegram's id for the press. The press id makes a redelivered press the same decision, as the activity id does for Teams.
- **A button carries a random token, not the run and node.** Telegram allows 64 bytes, too few for both ids. Redis keeps, beside each token, the run, the node and which opening of the gate it was made for.
- **A button decides one opening of its gate, and no later one.** A run can be sent back to the same node, which opens the gate again under a new random id: the one its pending marker already held. The decision is written only while the marker still holds the button's own id, in the same transaction. So a button that is left standing decides nothing, whether its message was closed or not. Revoking the token when the review ended was tried first. It missed every message the host did not know of: one whose send timed out but arrived, or one it failed to keep.
- **Text is sent plain, with its styling as positions beside it.** Output under review is written by a model and may hold anything. Without markup there is nothing to escape and nothing to inject.
- **What a review says is one list of blocks for all transports.** Each renders the list and adds its own envelope, so a transport cannot leave out whom the step acts as or how long the review is open. The record of posted messages, and closing them when the review is over, is shared in the same way.
- **Only an unreachable Redis makes the host ask for a press again.** Any other fault would meet the same press again and hold up every one behind it. Such a press is answered with an error, and the person can press once more.

A multi-tenant host is refused. Each worker would need its tenant's own bot and lease, and nobody has asked for it.

Reading a review's reason from a reply was left out. It needs a conversation state per user, and `POST /runs/:runId/approve` already takes one.

## Consequences

- The output under review is stored at Telegram, without end-to-end encryption. The guide says so before anything else.
- The approver list is kept by hand and read at start. There is no directory to ask, as there is in Entra (ADR-0128).
- **After a rollback, an older host cannot read a decision or approval made in Telegram.** A run with one is reported as corrupt until it expires. Let such runs finish first.
- A bot can serve one Redis only. Two hosts with separate ones would take each other's presses.
- A rejection in Telegram has no reason.
- Code that matches every `ApprovalChannel` or approver kind has a new case.

## Verified by

- `packages/host/src/hitl/adapters/telegram/__tests__/review-flow.test.ts`: from message to decision over the production service and stores; refused users, a redelivered press, buttons left over from an earlier opening, a host stopped half way, Redis away.
- `packages/host/src/hitl/adapters/telegram/__tests__/poller.test.ts`: nothing is acknowledged before it is handled, whatever fails and how often; two hosts, one lease.
- `packages/host/src/hitl/adapters/telegram/__tests__/message.property.test.ts`: every message fits, says what it cut, and styles only what it holds.
- `packages/host/src/hitl/adapters/telegram/__tests__/api.test.ts`: the token is in no failure.
- `packages/host/src/__tests__/telegram-boot.test.ts`: the real boot and shutdown.
- `examples/hitl-smoke/verify-telegram.ts`: two host processes on one Redis, with a local Telegram; the first host is stopped or killed while a review waits. With a real bot's settings it asks for one review in the real Telegram.

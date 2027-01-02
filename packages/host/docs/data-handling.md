# Fugue Host — Identity Data Handling

What the host records about the people who start and approve runs, where it keeps those records and for how long, and how it handles the one long-lived user credential it ever holds: the delegated refresh credential. The authentication model itself is in [`auth.md`](./auth.md).

**Decisions.** ADR 0093 per-agent Entra identity (supersedes ADR 0055) and ADR 0094 per-capability authority mode with no user token exchange (partially supersedes ADR 0056 and ADR 0058) decide whose identity reaches a resource. ADR 0095 delegated continuation through run-bound custody decides how the refresh credential is held. ADR 0097 run-bound authority decides that the initiator is fixed on the run. ADR 0102 the approval record decides how an approver is recorded. The ADRs live in the monorepo's `docs/adr/` directory, which is not shipped with this package.

## Status Matrix

As in [`auth.md`](./auth.md#status-matrix): **Implemented** means merged in this package with the named tests. **Configured** names the settings that switch it on. **Deployed** and **Live-verified** need an operator's evidence, which this document does not record. An operator records it in a filled copy of the evidence template, `docs/runbooks/identity-live-verification-evidence.md` in the monorepo. That template is its own file, a companion of the provisioning runbook `docs/runbooks/entra-fugue-agents-provisioning.md`.

| Behaviour | Implemented | Configured | Deployed | Live-verified |
|---|---|---|---|---|
| Initiator attribution (realm subject, Entra object id, tenant) on user-origin runs and audit records | Yes (`packages/host/src/domain/run-authority.ts`, `packages/host/src/adapters/broker-audit.ts`; `packages/host/src/__tests__/acceptance/user-run-attribution.acceptance.test.ts`) | On with the realm user JWT path (`REALM_JWT_ISSUER`) | No evidence recorded | No evidence recorded |
| Approver recorded with the decision; every attempt audited | Yes (`packages/host/src/hitl/decision.ts`, `packages/host/src/hitl/adapters/decision-store.ts`; `packages/host/src/__tests__/acceptance/hitl-decision-record.acceptance.test.ts`) | On with HITL | No evidence recorded | No evidence recorded |
| Delegated refresh credential custody (hold, bind, cap, delete) | Yes (`packages/host/src/adapters/custody-cipher.ts`, `packages/host/src/adapters/delegated-custody-store-redis.ts`, `packages/host/src/adapters/run-authority-lifecycle.ts`; `packages/host/src/__tests__/custody-release.matrix.test.ts`, `packages/host/src/__tests__/acceptance/delegated-continuation.acceptance.test.ts`) | `DELEGATED_CUSTODY_KEYS`, `DELEGATED_CLIENT_APPS`, `DELEGATED_SCOPE` on a wired Entra leg; cap `DELEGATED_CUSTODY_MAX_SEC` | No evidence recorded | No evidence recorded |

---

## Who a Run Is Attributed To

A run started with a realm user JWT is **user-origin**. Its **initiator** is recorded from the verified realm token: the realm subject (`sub`) and the user's Entra principal, the object id and tenant taken from the realm's `entra_oid` and `entra_tid` claims. A realm token without both claims, or with values that are not GUIDs, is refused with 401 before any run starts. A run started with an admin or team token has no initiator; it is attributed to the agent client its DAG maps to.

What the initiator record means depends on the capability's authority mode (see [`auth.md`](./auth.md#agent-identity-and-authority-modes)):

- **`app` capabilities:** the downstream principal is the agent identity; the human is recorded for attribution only. The record grants the run nothing, and the inbound user token is never retained, registered or bound to the run.
- **`delegated` capabilities:** Entra authorizes the user through the agent identity. The run also holds a delegated refresh credential, sealed in custody (see [below](#delegated-refresh-credential-custody)). The initiator's object id and tenant are bound into that custody record's encryption.

The initiator is attribution, never authority. An approver's decision never changes whose authority a step runs under either.

### Where the initiator and approver identity is recorded

Initiator attribution and the audit records carry the user's **realm subject** (`sub`), **Entra object id** (`oid`) and **tenant** (`tid`). Approver records carry what the approval channel verified. Each record that holds identity, where it is kept and how long:

| Record | Where | Identity fields | Retention |
|---|---|---|---|
| HITL run record | Redis, `fugue:<tenant>:hitl:run:<runId>` | The run's authority: agent client and, for a user-origin run, the initiator (realm subject, `oid`, `tid`) | `HITL_RUN_TTL_SEC` plus one day, refreshed on every write (default 691200 s, eight days) |
| HITL checkpoint envelope | Redis, `fugue:<tenant>:hitl:ckpt:<runId>` | The run's approvals: channel, approver, gate, action, time, and the optional `actedBy` attribution on an HTTP channel | As the run record |
| HITL decision | Redis, `fugue:<tenant>:hitl:decision:<runId>␟<nodeId>` | The whole decision with its approver and its optional `actedBy` attribution, written once (first writer wins) | As the run record, from when it was made; cleared once the run has consumed it |
| HITL review text | Redis, `fugue:<tenant>:hitl:reviewtext:<runId>␟<nodeId>` | The text a gate's `show` made from its output for this opening, stored as `{ opening, text }`; it can hold whatever the output holds, and the host adds no person. Absent when the gate declares no `show` or `show` threw | As the run record, from the park until the gate is cleared or closes |
| Posted review cards | Redis, `fugue:<tenant>:hitl:bot:cards:<runId>␟<nodeId>` | None: the Teams conversation and message ids of the gate's cards | As the run record, from the last card posted; removed once the gate is decided or its review closes |
| Posted Telegram reviews | Redis, `fugue:<tenant>:hitl:telegram:messages:<runId>␟<nodeId>` and `fugue:<tenant>:hitl:telegram:press:<token>` | None: the chat and message ids, and the review each button token stands for | As the run record; the message ids are removed once the gate is decided or its review closes |
| Capability audit record (`capability broker minted authority` / `refused authority`) | Structured log and a trace span | Run, node, capability, agent client, the agent's Entra identity (tenant, identity id, blueprint under `agent-id`), authority mode and, for a user-origin run, the initiator (realm subject, `oid`, `tid`) | The deployment's log and trace retention |
| Approval audit record (`hitl-decision`) | Structured log (the audit channel) | Run, outcome, channel, approver, optional `actedBy`, initiator and, for an accepted decision, the principal the step acts as | The deployment's log retention |
| Cancellation audit record (`hitl-cancel`) | Structured log (the audit channel) | Run, outcome (`accepted`, `duplicate`, `already-ended`, `unauthorized` or `run-unknown`), channel, approver, optional `actedBy` and the time | The deployment's log retention |
| Review read audit record (`hitl-review-read`) | Structured log (the audit channel) | Run, outcome (`shown` with the gate's node, or `unauthorized`) and who read or was refused; never the output or the review text | The deployment's log retention |
| Re-authorization audit record (`delegation-reauthorization`) | Structured log (the audit channel) | Run and outcome (`accepted`, `refused` with the refusal kind, `expired`); no claim values | The deployment's log retention |
| Review card, re-authorization notice and failure notice | The owner team's Teams channel (webhook or bot) | The review card states what the reviewer reads (the DAG's `show` text, else the output's JSON) and the acting principal: for a delegating run, the initiator's realm subject and Entra object id. Once decided, a bot's card names the approver instead: a clicker's display name (their Entra object id if the host stopped before showing it), a realm user's realm subject, or an HTTP approver's `actedBy` when sent (else the approver as the audit record does). A webhook's card, or one the host could not edit, keeps the acting principal. A cancelled review's card is edited to "Review withdrawn" and drops the output where the transport can edit it. The re-authorization notice names the run, node, capability and the audience to present, not the initiator. The failure notice (ADR-0131) names the run, the DAG and the error as the status poll shows it. The host adds no person, but a message a DAG author wrote (`request-rejected`) or a downstream refusal is sent as written, and may hold personal data | The Teams tenant's message retention |
| Review and notices in Telegram (ADR-0138) | The owner team's Telegram chat, stored by Telegram without end-to-end encryption | As on the Teams card, the output under review included. Once decided, the message names the approver by the name in their Telegram profile (their user id if the host stopped before showing it), or an HTTP approver as the audit record does, or its `actedBy` when sent, and no longer holds the output. A cancelled review's message is edited to "Review withdrawn" and drops the output. A message the host could not change keeps the output | Telegram's own, until somebody deletes the message or chat |
| `GET /runs/:runId` | HTTP response to a caller with access to the run's owning team | The review block's acting principal, as on the review card; for a rejected run, the reviewer's reason; `endedAtMs` for a completed, failed or cancelled run | Not stored |
| Review page (`/review`, ADR-0124) | The reviewer's browser | The review text (when the DAG's `show` made one) and the whole output under review, plus the reviewer's realm tokens, in the page's memory; the sign-in under way (a one-time state and verifier, and the run id) in the tab's session storage | Until the page is closed or left; the sign-in under way until it is answered or the tab is closed |

Approvers are recorded per channel, each with only what that channel verified: a **realm user** (realm subject, `oid`, `tid`), a **team** (team name), the **admin** (nothing further), a **Teams user** (Entra object id, with the Teams activity id of the click), or a **Telegram user** (Telegram user id, with Telegram's id of the button press). No decision can carry another channel's approver, and one made by a button always carries its click's id. A stored decision without an approver is rejected as corrupt. An HTTP approval or cancellation may carry an optional `actedBy` (trimmed, non-empty, at most 256 printable characters) beside the verified approver: it is caller-supplied attribution used for display and audit, never authentication, authorization or duplicate comparison.

### Retention

Initiator attribution and audit records follow the run and audit retention policy; identity adds no retention rule of its own. **The Entra object id is a pseudonymous identifier of the same class as the realm subject the same records hold, so no separate retention period applies.** The tenant id identifies the organisation, not a person. In practice:

- HITL run records, checkpoint envelopes and decisions expire `HITL_RUN_TTL_SEC` plus one day after the last write: a review can be decided for `HITL_RUN_TTL_SEC`, and the day lets a host that was down still end the run (ADR-0137). Tenant deprovisioning purges the whole `fugue:<tenant>:*` keyspace.
- A synchronous run persists no run record. Its attribution exists only in the audit records and traces it emits.
- Audit records go to the host's log and trace spine. They are kept for as long as the deployment's log and trace backends keep them; the host sets no retention of its own there.
- No record holds a credential. Audit payloads are built field by field from identifiers, refusals name the failed check and never a claim value, and the host's error values carry no free text from a token endpoint.

---

## Delegated Refresh Credential Custody

A `delegated` capability needs a credential that outlives the inbound request, because a HITL run can be suspended for days. At establishment the host performs one on-behalf-of exchange with `offline_access`, as the agent identity. It keeps the refresh credential Entra returns in **custody** for that one run. This section covers how the credential is held, bound, capped and deleted. Nothing else the host stores is a user credential: the inbound realm and Entra user tokens are never stored, and resource access credentials live only in memory.

### How it is held

- **Encrypted at rest, Redis only.** The credential is sealed with **AES-256-GCM** (WebCrypto, a fresh 96-bit IV per seal, 128-bit tag) under the active key of the custody keyring `DELEGATED_CUSTODY_KEYS`. It is stored at `fugue:<tenant>:authority:custody:<runId>` in the tenant's Redis keyspace. The stored value holds only the key id, IV and ciphertext. A refused credential is replaced by a revoked marker that holds no ciphertext. Production custody is always the Redis store, for synchronous and HITL runs alike.
- **Plaintext only in memory, for one call.** The credential is revealed only to seal it and to open it for a redeem. It never appears in a run record, checkpoint, approval, audit record, log line, error value, HTTP response or capability handle.
- **Written once.** Establishment writes custody with a conditional create (`SET NX`); a second write for the same run fails. A redeem only reads custody. When Entra returns a new refresh credential with a redeem's access credential, the host drops it unread and the stored bytes never change. The only write a redeem can cause is the revoked marker after Entra refuses it. Re-authorization (see [`auth.md`](./auth.md#re-authorization-hitl-runs)) is a fresh on-behalf-of exchange that replaces custody and the run record together in one guarded write; it is not a redeem.
- **Keyring.** `DELEGATED_CUSTODY_KEYS` is `{ "active": "<kid>", "keys": { "<kid>": "<base64 of 32 bytes>" } }`. It is sensitive and never logged. The boot parse (`parseCustodyKeyring`) refuses an active kid that is not one of the keys. The parsed keyring holds the active key as `{kid, key}` and every other kid as `retired`, never the active one, so the active key is held once and the cipher seals under it with no lookup that could miss. Each kid it holds is a `CustodyKid`, which only the boot parse mints. The active key is a non-enumerable accessor that answers a fresh copy, and the retired keys are a copying view, so a copy or JSON of the keyring carries its kids and never key bytes. `keyOf` (`packages/host/src/domain/custody-keyring.ts`) is the one lookup of a kid's key, active or retired, and the cipher opens every record through it; a record's stored kid stays a plain string until `keyOf` finds it. To change the encryption key, add a new kid and make it `active`, and keep the old kids until `DELEGATED_CUSTODY_MAX_SEC` has elapsed so that every live record still opens. A record whose kid has left the keyring cannot be opened. The run then needs re-authorization and answers `custody-unopenable`, and the host logs the run id and kid at warn.

### How it is bound

Each custody record is bound to **(run, agent identity, user Entra object id, tenant)** and to its expiry. The binding is never stored. The host derives it from the run's own authority each time, and it is the cipher's additional authenticated data, encoded canonically as `["fugue-custody-aad-v1", runId, agentClientId, oid, tid, expiresAtMs]`. A record replayed under another run, agent, user, tenant or expiry fails to open. Any tampered IV, ciphertext or key id fails the same way. Every run's credential is sealed under the same active keyring key; what is per run is the custody record itself (`fugue:<tenant>:authority:custody:<runId>`) and its binding, so no run can open another run's custody.

The credential reaches resources only through the agent identity it was issued to. A delegated mint redeems it through that identity for the capability's resource and never falls back to `app` authority.

### How it is capped

- **The cap.** `DELEGATED_CUSTODY_MAX_SEC` bounds how long one custody may last, in whole positive seconds. Unset, it is min(604800 s, `HITL_RUN_TTL_SEC`): seven days with the default run TTL. A value above `HITL_RUN_TTL_SEC` refuses boot (`custody-max-exceeds-run-ttl`). Custody is therefore never unbounded and never outlives the run records it serves.
- **The run deadline.** Establishment fixes the run's deadline once: the establishment time plus the run's window, which is the DAG timeout for a synchronous run and `HITL_RUN_TTL_SEC` for a HITL run. Custody expires at min(now + cap, run deadline). Re-authorization gives custody a fresh expiry under the same rule and never moves the deadline, so no re-authorization extends a run. Under one second of the deadline left, re-authorization is refused (410).
- **Enforced twice.** The custody state machine refuses to write custody whose expiry is already past or beyond now + cap. Redis expires the record at its expiry, in whole seconds, so a record nobody deletes still disappears on time.

### How it stops working

The credential stops working in two different ways.

**Entra refuses it.** Entra evaluates the credential at **every redeem**. A disabled account, a Conditional Access decision (sign-in frequency included) or an explicit revocation of the user's sign-in sessions (Microsoft Graph revokeSignInSessions) makes the next delegated mint fail. The host then replaces the ciphertext with the revoked marker at once. A HITL run parks `awaiting-reauthorization{refused}` and a synchronous run fails with 401. To cut a user off this way, disable the user or revoke their sign-in sessions.

**The run ends.** When the run is rejected at its approval gate or reaches its deadline, it ends and custody is deleted (see [How it is deleted](#how-it-is-deleted)). Custody's expiry never passes the run deadline either (see [How it is capped](#how-it-is-capped)). No credential is left to redeem. This touches only that one run.

In neither case does the run continue under `app` authority: a delegated capability never falls back to `app`.

**A password change or reset makes Entra refuse nothing:** Entra keeps honouring a confidential client's refresh credential after either, so the run keeps its delegated authority until one of the events above, the end of the run, or the custody expiry.

### How it is deleted

One owner, the run-authority lifecycle, deletes custody at **every terminal state**. Callers report only how the run ended; they never decide whether custody exists. The delete is unconditional and idempotent:

| Run ending | Custody |
|---|---|
| Synchronous run completed, failed, aborted (timeout or client cancel) or its body threw | Deleted when the run's bracket ends |
| HITL run completed, failed or cancelled (a rejected gate, a withdrawal, a resume-time `authority-changed` and a closed re-authorization window included) | Deleted when the run settles or is withdrawn |
| HITL run whose checkpoint is corrupt, or whose record a wake finds evicted | Deleted |
| Establishment failed, or the HITL run record could not be persisted after establishment | Deleted before the refusal is returned |
| HITL run parked `awaiting-reauthorization` with its window still open | **Kept**, so the initiator can re-authorize |
| HITL run parked past its run deadline | Settled `failed`, audited `expired`, then deleted |

Backstops: a delete that fails is logged at error with the run id, cause and error kind only, and the ciphertext still expires at its TTL. A run record evicted while awaiting re-authorization leaves custody that expires on its own TTL, which is never later than the record's. Tenant deprovisioning purges the tenant's whole keyspace, custody included.

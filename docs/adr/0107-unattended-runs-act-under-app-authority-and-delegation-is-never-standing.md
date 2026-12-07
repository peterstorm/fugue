# ADR-0107: Unattended runs act under app authority; delegation is never standing

## Status
Accepted (2026-12-06). Closes issue #80 item 7. Keeps [ADR-0095](0095-delegated-continuation-run-bound-custody.md)'s run-bound custody as the only delegated lifecycle, and [ADR-0094](0094-per-capability-authority-mode-no-user-exchange.md)'s refusal of a delegated capability on a run without a human initiator.

## Context

A `delegated` capability acts with the rights of the user who started the run
(ADR 0094). The host exchanges that user's token on-behalf-of once, at run
start, and seals the refresh credential in the run's custody (ADR 0095). The
custody never outlives the run: its window is capped by
`DELEGATED_CUSTODY_MAX_SEC`, which may not exceed `HITL_RUN_TTL_SEC`, and by
the run deadline fixed at establishment (INV-8, `DelegationWindow`). A run
whose caller is not a user (an admin or team identity, which is how a
scheduler or an event bridge starts runs) and whose DAG needs a delegated
capability is refused `delegated-capability-requires-user` at run start.

So an unattended run cannot act as a user. Issue #80 item 7 asked whether it
should: "act for me every morning", a scheduled or event-triggered run that
reads a user's mail, files or records with that user's own rights.

Doing so needs **standing delegation**: a user grants an agent a delegated
credential once, and the host keeps it beyond any run and spends it with no
user present.

## Options Considered

1. **Standing delegation.** Per user, per agent: a user-initiated grant, a
   refresh credential held in a store of its own, renewed by use, revocable,
   time-boxed, with Conditional Access failures parked until the user
   re-authorizes.
   - It concentrates the strongest credential the host can hold: one per
     opted-in employee, each acting as that employee, usable with nobody
     present. Whoever holds the store and its key acts for all of them.
     Exact scopes (ADR 0106) narrow each credential, but the count grows with
     users rather than with agents.
   - Attribution stops being true. Entra's sign-in log would show the user
     acting through the agent at a time the user did nothing. The value of
     delegated mode is that a person stands behind the action; without one,
     the honest principal is the agent.
   - It is a second lifecycle beside run-bound custody: grant, renewal, expiry,
     revocation UI, notices for each unattended action, re-authorization with
     nobody to re-authorize, and approvals (ADR 0102) for a run its subject is
     not watching. None of it is shared with INV-8, which today is the whole
     delegated lifecycle.
2. **Unattended runs use app authority.** The agent acts as its own Entra
   identity, with grants narrowed per resource: Exchange RBAC for Applications
   on named mailboxes, `Sites.Selected` on named sites, a Dataverse application
   user with its own role (runbook §10). Attribution names the agent. A user
   who loses access does not revoke the agent's grant; an admin does.
3. **An agent user account.** Entra Agent ID (preview) describes giving an
   agent a user-like identity of its own. That serves "a digital worker with
   its own mailbox and seat", not "act as me", and is not evaluated here.

## Decision

Option 2.

- Delegation is run-bound. It is established only at run start, from a live
  user token, and its custody never outlives the run (ADR 0095, INV-8). There
  is no standing delegation, and no stored delegated credential that is not
  some live run's custody.
- A run without a human initiator never acts with a user's rights. Its
  delegated requirements stay refused `delegated-capability-requires-user`.
  Scheduled and event-triggered work runs under app authority with per-resource
  grants.
- A user-started run that parks keeps its delegation only within its own
  window. When its custody expires, the run waits for the same user to
  re-authorize before the run deadline, or it fails. Re-authorization never
  extends the run deadline.

Revisit this only for a named use case where the user's own view of a resource
is the point and no app grant can express it (for example, Dataverse rows
visible under that user's security roles). A design that reopens it must
include at least: an explicit grant by the user, naming the DAG and the exact
permissions; an expiry the user renews; revocation the user can perform; a
notice to the user for each unattended action; custody keys of its own,
separate from run custody; and read-only permissions until write is justified
on its own.

## Consequences

**Positive:**
- The host never holds a user's delegated credential longer than a run that
  user started, so a compromise of the custody store reaches only live runs.
- A delegated action always has its user behind it, so Entra's sign-in log and
  the host's audit tell the truth about who acted.
- The delegated lifecycle stays one machine (run-bound custody); no second
  grant store, renewal path or revocation UI is built or reviewed.

**Negative:**
- "Act for me every morning" is not offered. Unattended work needs app grants,
  which an admin makes per resource (per mailbox, per site), and which do not
  follow the user's own access as it changes.
- A long HITL run whose approval waits past its custody window needs its user
  to re-authorize, and one that waits past its deadline fails, even when the
  user would have been content to let it finish.

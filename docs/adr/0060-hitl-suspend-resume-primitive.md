# ADR-0060: Durable Human-in-the-Loop — A First-Class Suspend/Resume Primitive

## Status

Accepted. Amended 2027-01-02 (#237): LC-2 gains the terminal `cancelled` status and `POST /runs/:runId/cancel` withdraws a run. Amended 2027-01-02 (#228): a gate may declare a pure `show` whose text is made once at park and stored with that review opening.

## Context

Human-in-the-loop (HITL) is already modelled in the DAG runtime: a node may
declare `humanReview`, and when it completes the machine transitions to
`awaiting-human` and dispatches the caller-supplied `onHumanReview` hook
(ADR-0013, ADR-0025). The hook returns a `HumanAction`
(`approve` / `approve-with-edit` / `reject` / `reroute`) and the run continues.

The state-machine kernel (`runStateMachine`) drives a machine to a **terminal**
state (`succeeded` / `failed`), checkpointing after every transition. The loop
condition is `while (!isTerminal(state))`. Crucially:

- `awaiting-human` is **not** terminal, so the kernel stays in the loop and
  **awaits the hook to completion** before the next transition.
- A hook that throws does **not** release the loop — it transitions to
  `retrying-hook`, an *in-process* retry with backoff (ADR-0013), and after the
  retry budget is spent the node fails.

This is correct for crash recovery: `awaiting-human` is persisted durably via
the `JobLike`, so a re-run with the same job resumes there and re-dispatches the
hook. But it means there is **no way for a paused run to release its worker and
resume later**. The only way to satisfy a hook is to block until a decision
exists — holding the worker (and, in the host, the HTTP connection and a
concurrency permit) for the entire human delay, which may be hours or days, and
losing the in-flight run on process restart unless something external keeps the
job alive.

The host needs the opposite: when a run reaches a human gate and no decision is
available yet, **park the run durably, free the worker, and let an out-of-band
approval (e.g. a Microsoft Teams card action) re-enqueue the job to resume from
the parked point.** This is the durable-requeue model: it survives restarts,
holds no connections, and scales to arbitrary human latency.

Nothing in the kernel expresses "paused but not finished". A run is either
running (loop active) or terminal. We must add that third outcome.

## Decision

Introduce a first-class **suspend** state to the DAG runtime and a **halt**
concept to the kernel, so a run can durably pause at a human gate without
holding a worker.

### 1. The hook may decline to decide

`onHumanReview` now returns `HumanReviewOutcome = HumanAction | { kind: "pending" }`.

- A `HumanAction` resolves the gate exactly as before.
- `{ kind: "pending" }` means *"no decision yet — suspend this run."* The hook
  is expected to have recorded the pending review and emitted whatever
  notification it owns (e.g. posted a Teams card) **before** returning `pending`.

`pending` is deliberately **not** a `HumanAction`: the exhaustive
`handleHumanResponse` (approve/edit/reject/reroute) stays closed over genuine
decisions, and the suspend path is a separate, earlier branch. Illegal states
(a "decision" that is really an absence of one) remain unrepresentable in the
resolution layer.

### 2. A `suspended` DAG phase

A new `DagPhase` variant `suspended` carries the **identical payload** to
`awaiting-human` (`nodeId`, `output`, `prompt`, `pendingReviews`, `wave`). It is
the durable parking spot. On resume, the executor treats `suspended` exactly
like `awaiting-human` — it re-dispatches the hook — so a resumed run either
proceeds (decision now present) or re-parks (still `pending`). The transition
`awaiting-human → suspended` is driven by a new `human-suspend` event the
executor emits when the hook returns `pending`.

`suspended` is **not** terminal and **not** failed, so the kernel checkpoints it
(durability) and never reports it as an error.

**Re-suspend dedup (2026-12-03 amendment).** A resume that still finds no
decision takes `suspended → suspended` with the same payload, so the prior
state key is identical on every re-suspend. The kernel used to derive each
event's dedup key from that prior state key plus an attempt counter that every
run call restarted, so a resumed run re-derived the previous slice's key and the
in-memory and BullMQ jobs dropped the second consecutive re-suspend's
`human-suspend` event. The dedup key now includes the kernel's **transition
ordinal**, the count of committed transitions that every checkpoint persists
beside `state` and `context` (ADR 0014), so each re-suspend is a new transition
with a new key. The phase carries no counter of its own: `suspended` keeps
exactly the `awaiting-human` payload, and its state key is
`suspended:<nodeId>:<wave>`. `parked` re-parks the same way (ADR 0096).

### 3. The kernel can *halt* (not just terminate)

`Machine` gains an optional `isHalted(state)` predicate. After each transition,
`runStateMachine` checkpoints as usual and then breaks the loop when
`isHalted(state)` is true — returning the (non-terminal) state to the caller.

The halt check is **post-transition only**. A loop that *starts* in `suspended`
(a resumed job) sees `!isTerminal` and re-enters, dispatching the hook; the halt
break fires only when a transition *produces* `suspended` during this run. This
is what makes "start suspended → re-evaluate; transition into suspended → park"
work with one predicate and no extra bookkeeping.

### 4. A resumable run outcome distinct from the synchronous `Result<O>`

`runDagStatefulOutcome` returns `Result<StatefulOutcome<O>, FrameworkError>` where
`StatefulOutcome<O> = { kind: "completed"; output: O } | { kind: "suspended"; nodeId; prompt; output }`.
(`runDagStateful` is the back-compat flat-`Result<O>` entry — it unwraps
`completed` and maps `suspended` to an invariant `err`; see below.)

- `runDag` (the synchronous public entry, ADR-0021) is **unchanged** for callers:
  it unwraps `completed → ok(output)`. A `suspended` outcome under plain `runDag`
  is a misuse (the caller supplied a `pending`-returning hook to a synchronous
  run) and surfaces as an invariant `err` — the synchronous contract never
  silently swallows a paused run. Since the 2026-12-03 amendment the kernel
  fails that run closed (`runDagStatefulUnpaused`): the run's telemetry is
  closed as a failed run's, a balanced run-start and run-end with error status.
- A new worker entry, `runResumableDagJob`, returns
  `WorkerJobOutcome<O> = { kind: "completed"; output } | { kind: "suspended"; nodeId; prompt }`.
  It **throws on a genuine `err`** (so the queue retries real failures, like
  `runDagAsWorkerJob`) but **returns `suspended` without throwing** — so the
  queue acks the job and the run stays parked in its durable `JobLike` until an
  approval re-enqueues it.
- **No durable job, no pause (2026-12-03 amendment).** `runResumableDagJob`
  returns `suspended` only over a durable `opts.jobLike`. Without one the
  kernel's in-memory fallback would hold the only copy of the paused state, so
  acking it would lose the pause on process exit. Such a run fails closed
  exactly as the synchronous `runDag` does: it rethrows a non-retriable
  `node-crash` whose message ends "cannot pause; use runResumableDagJob with a
  durable jobLike for HITL runs.", carried as the thrown error's `cause`, and
  the run's telemetry is closed as a failed run's. The kernel entry
  `runDagStatefulOutcome` requires a `jobLike` in its type, so it cannot pause
  into a job nobody holds
  ([ADR 0130](0130-the-framework-api-says-what-it-relies-on.md), 2026-12-26). A park behaves the same way (ADR 0096);
  both pauses go through one kernel resolution policy (`PauseResolution`:
  `pauseOnPause` or `failOnPause`).

### Resume mechanics (host, informative)

1. Worker runs `runResumableDagJob` with a durable (BullMQ-backed) `JobLike`.
2. Gate reached, no decision → host hook records the pending review, sends the
   Teams card, returns `pending` → run parks as `suspended` (persisted) → worker
   acks. No connection or permit is held.
3. The human acts in Teams → the approval endpoint records the decision and
   re-enqueues the job (same `JobLike` key).
4. Worker resumes at `suspended` → hook finds the decision → returns the
   `HumanAction` → run proceeds (or re-parks if more gates remain).

### Durable intervention witness context (2026-08-24 amendment)

The latest captured read witness per resource and the set of nodes whose
post-wave freshness bookkeeping completed are part of
`DagMachineContextPersisted`, not executor-local state. Every successful or
post-wave-failed freshness pass carries both updated projections through the DAG
event into the pure transition, and the checkpoint persists them before a run
can park. A newly constructed executor therefore emits intervention context from
the complete pre-suspension run history and cannot re-emit already-completed
freshness bookkeeping merely because worker-local memory was replaced.

### Ownership-fenced execution slices (2026-08-22 amendment)

Every queue acquisition now produces an opaque, run-bound `RunLease` carrying
an abort signal while its random Redis owner token remains sealed. One
composition-owned authority exposes separately narrowed issuer and verifier
capabilities backed by a private WeakMap: the queue receives only issuance,
stores receive only verification, and a fresh authority cannot recognize or
reissue another authority's lease. The lease is threaded through `processRun`,
the run-store-backed `JobLike`, and the executor. Status writes atomically compare the live lock token before committing. Each
execution slice additionally starts an opaque **Run Execution Fence**: Redis
stores an unguessable generation token under a millisecond-TTL key, and every
checkpoint transaction atomically compares both that token and the live Run
Lease token before writing. A checkpoint call that began before the deadline
but reaches its commit seam afterward therefore fails closed; a replacement
slice publishes a fresh generation, so a stale in-flight write cannot overwrite
its checkpoint. The in-memory adapter applies the same commit-time deadline
verdict against its injected clock.

Lease renewal returning false, returning a typed error, or throwing aborts the
active node-context signal immediately and makes the queue job retry. The
`running` status write is no longer best-effort: it is the entry fence proving
both metadata writability and ownership, and the service refuses to invoke the
executor when it fails. The executor also checks the aborted lease before any
outcome fold. This combines cooperative cancellation at effectful node
boundaries with hard persistence fencing at every durable transition.

A checkpoint write failure after a transition is a terminal safety outcome.
The transition may follow node side effects or consumption of a human decision,
so replaying from the prior durable checkpoint can duplicate work. The
run-store-backed `JobLike` must throw to abort the kernel because that interface
has no `Result` channel, but it retains the typed `HostError` alongside the
handle. The host executor converts that captured failure into a non-retriable
`failed` outcome carrying the original diagnostic; `processRun` persists the
terminal status and the queue acknowledges the slice instead of replaying it.
The terminal write remains lease-fenced: a worker that has lost ownership cannot
overwrite a successor. A DAG that disappears from the registry after durable
acceptance follows the same non-retriable outcome path, so reconciliation cannot
keep retrying a permanently unrunnable record.

### Durable notification-delivery state (2026-08-22 amendment)

A pending review marker now has two persisted states: `notification-required`
(with a random marker token) and `notified`. The hook retries the notifier while
delivery is required and atomically changes the matching marker to `notified`
only after delivery succeeds. A failed delivery or delivery-state commit throws
into the existing durable hook-retry path; it never returns `pending` and never
leaves a permanently deduplicated but unnotified gate. Decision lookup failures
likewise retry the hook instead of suspending without an actionable marker.

### A decision changes the review card, whichever channel made it (2026-12-26 amendment)

The bot keeps which Teams messages show a gate's open review, for as long as the run is
kept. When a resumed slice reads the recorded decision, the hook asks the notifier to show
it, and the bot replaces those cards. The hook does this rather than the approval route: it
sees every channel's decisions, and it runs under the run's lease, after the slice that
posted the card. A decision made in Teams is shown at the click instead, by the clicker's
display name, which the stored decision does not hold. If the host stops before that, the
resumed slice finds the cards still kept and shows the clicker's object id on them.

Showing a decision is best effort. The run does not wait for it, and a failure is logged. A
gate's messages are forgotten when they are taken to be edited, not after, because a
rerouted run posts its next card for the same gate while the edits are still under way. A
webhook cannot change what it posted, so its cards stay as they are.

### Immutable run ownership and fail-closed team routing (2026-08-22 amendment)

Durable acceptance captures the registered DAG's owning `Team` on `RunRecord`.
That resource attribute is immutable for the life of the run. HTTP status and
approval authorization, Bot click authorization, and review-notification routing
all use the persisted owner; none re-resolves ownership from the mutable live DAG
registry. Reassigning or removing a DAG therefore cannot grant a replacement team
access to historical output or controls, nor revoke the original owner's access.

A Bot review notification carries the same owner and may be delivered only to
that team's stored conversation reference. If the reference is absent, delivery
returns `notification-failed` and the durable hook retry path remains active. It
never falls back to the default conversation, because that channel may belong to
a different team. The HTTP decision body's display fields are not identity: the
recorded `HumanAction.actor` is derived from the authenticated principal after
resource authorization.

**Which conversation is the team's (2026-12-25 amendment).** The first channel the
bot is added to, until the bot is removed from that channel or from the whole team.
Every membership event used to overwrite the reference, so adding the bot to a second
channel moved the team's reviews and removing it there broke them. Taking the latest
channel instead was rejected: anyone who may add an app to a channel could redirect a
team's reviews unnoticed. Moving them takes two deliberate steps, and a run that needs
a review in between fails with `notification-failed`.

Creation is typed separately as `QueuedRunRecord`; the run-store create operation
cannot accept a terminal or already-running lifecycle state into the active index.
Its result also distinguishes confirmed creation from publication uncertainty.
Before publishing metadata, Redis stores a losslessly serialized creation
preparation containing both initial metadata and checkpoint. Preparations are not
runnable and are omitted from reconciliation while publication is in flight. If
metadata acknowledgement is ambiguous and exact removal/absence cannot be proved,
the adapter must first atomically promote that preparation to a recoverable
creation intent (or observe the published metadata) before acknowledging the run.
The active index can enumerate a recoverable intent and execution/lifecycle reads
can reconstruct the complete queued record from it, so an accepted result cannot
become an undiscoverable checkpoint-only remnant. Ordinary lease-fenced execution
publishes metadata before replacing the intent envelope with later checkpoints.

Lifecycle/status reads are also separated from execution reads. `getMetadata`
returns the durable lifecycle/auth projection without requiring checkpoint bytes,
so a terminal status remains pollable when its older checkpoint key has expired.
Worker, decision, and reconciliation paths continue to use the checkpoint-required
execution read and therefore fail closed on a torn active record.

## Consequences

**Positive**

- Durable, connection-free, restart-surviving HITL with arbitrary human latency
  — the model the host needs for Teams approvals.
- The synchronous `runDag` contract is untouched; zero regression for every
  existing non-HITL and block-until-decided caller.
- One small, orthogonal kernel concept (`isHalted`) — reusable by any future
  "pause and wait for the outside world" state, not HITL-specific.
- The decision/absence distinction is preserved in types: `pending` cannot enter
  `handleHumanResponse`; `suspended` cannot be mistaken for terminal.

**Negative / trade-offs**

- A new `DagPhase` variant and `DagEvent` type ripple through every exhaustive
  match (transition, executor, `stateKey`, `stateProgress`, persistence). This is
  intentional: `.exhaustive()` forces each site to handle the new state.
- `HumanInterventionEvent.elapsedMsSinceAwait` measures only the final
  (decision-present) hook dispatch, not the wall-clock park duration across
  re-enqueues. Durable wait-time telemetry is left to the host's pending-review
  store, which has the enqueue/approve timestamps.
- The **in-Teams (Bot Framework) approval path does not yet authorize the
  clicking user against the run's owning team** — v1 keeps a single default
  conversation reference and has no AAD→identity→team mapping, so any member of
  the channel the bot was added to can approve/reject any run. (The HTTP approval
  path *does* enforce team access.) Until per-team conversation routing +
  click-time authorization land, the bot must only be installed in a channel
  whose members are authorised approvers for every team whose runs gate through
  it. Tracked as a follow-up; documented in `../runbooks/azure-bot-hitl-provisioning.md`.
  - **UPDATE (2026-06-17, commit `86f82db` / Phase 4):** this follow-up has
    LANDED. `messages-handler.ts` now resolves the clicker's `from.aadObjectId`
    via `HITL_APPROVER_TEAMS` (fail-closed on unknown id) and gates on the same
    `canAccessDag` check as the HTTP path; per-team routing keys on
    `HITL_TEAM_CHANNELS`. Cross-team approval is prevented by the authz gate, so
    single-team-per-channel is no longer a security requirement. See
    `team-security-and-capabilities.md` AD-7 (IMPLEMENTED).
  - **UPDATE (2026-08-22):** authorization and routing now use the immutable
    `RunRecord.ownerTeam` captured at durable acceptance. A missing owner-team
    conversation fails closed and never falls back to the default channel; DAG
    reassignment/removal cannot transfer historical-run access.
- The host's run-store-backed `JobLike.appendEvent` is a **no-op**: the durable
  run record carries the latest `{state, context, transitions}` checkpoint (sufficient for
  suspend/resume correctness) but **not** the kernel's per-transition event
  journal. So HITL runs have no at-most-once event audit trail the way a
  Redis-Streams-backed durable job would. Acceptable for v1 (the status record +
  the host's decision/pending store cover the operational questions), but wiring
  the event journal for HITL runs is a tracked follow-up.

### Effectively-once decision consumption (the read/consume split)

A consumed decision is cleared only AFTER the post-gate state is durably
checkpointed, not the moment the hook reads it. This closes a lost-approval
window: if the hook cleared on read, a worker crash between the clear and the
kernel's `updateData` would leave the durable checkpoint at `suspended` with the
decision gone — the resumed run would re-park and a human would have to decide
again. The mechanism:

- The host `onHumanReview` hook is **read-only**: it returns a recorded decision
  without consuming it.
- A new kernel hook, `KernelRunOpts.onCommitted`, fires after each transition's
  post-state is persisted (`updateData` resolved). The DAG layer exposes it as
  `onDecisionConsumed(nodeId)`, called only for the `human-responded` event that
  consumed the decision.
- The host wires `onDecisionConsumed` to clear the decision + pending marker.

So a crash before the durable checkpoint re-reads the same decision on resume
(safe direction); the clear runs strictly after durability. The decision store
removes the pending marker and decision with one atomic multi-key Redis `DEL`,
so a clear can never expose the torn state “gate closed, old decision retained.”
This is also safe under ordinary `reroute` re-gating: the atomic clear runs in
the same kernel iteration as the post-reroute checkpoint, many iterations before
the node can gate again. A whole-command clear failure now fails the run closed:
the committed callback rejects, the host executor terminalizes the run, and the
stale decision can never reach a later re-gate. **Residual:** a process crash in
the tiny window between `updateData` and `onCommitted` can still retain the old
decision after the checkpoint advances; a later reroute to that exact node could
reuse it. Fully closing that crash-only cross-store window requires generation-
bound decisions or a transaction spanning checkpoint persistence and decision
consumption. Clear failures no longer add another path into that residual.

### Known timing window (accepted for v1)

One narrow, recoverable race is accepted rather than fixed; recorded here so it
is a conscious decision, not an oversight.

> **Successor ([ADR-0102](0102-approval-is-recorded-with-its-decision-in-one-write-and-lends-no-authority.md)).**
> The v1 decision path these bullets name, recordDecision, no longer exists.
> `HitlRunService.recordApproval` (`packages/host/src/hitl/approve-run.ts`) replaced
> it for both channels, and a decision is now written by one first-writer-wins
> conditional create: `resolvePending`
> (`packages/host/src/hitl/adapters/decision-store.ts`) publishes it with one
> `setNxIfPresent`, a `SET NX` guarded on the gate's pending marker. The
> duplicate-approval bullet below is therefore historical; each bullet says what
> still holds.

- **Transient `running`-window 409 at the approve pre-checks.** In v1,
  recordDecision was the authority and gated on the decision-store *pending
  marker* (present for the whole window a reviewer can respond), so the engine
  never dropped an approval that landed after `notify` but before `processRun`
  folded `suspended` back into the store. The HTTP (`runs.ts`) and bot
  (`messages-handler.ts`) handlers, however, pre-checked the *lagging* run status
  to derive the gate node id and render distinct UX before delegating — so a
  decision that arrived in that sub-second window was rejected at the boundary (HTTP 409 / "already running")
  even though the engine would have accepted it. **Recoverable:** no decision is
  recorded, so a retry once the status settles succeeds; the run is not stranded.
  The clean fix is a redesign (the HTTP body carries no node id, so accepting in
  the window needs either a body `nodeId` — a breaking API change — or a
  "list pending markers for run" store/port operation), disproportionate to a
  sub-second recoverable window. Deferred to a dedicated design cycle.
  **Still holds over HTTP:** `resolvePending` still gates on the pending marker,
  but `recordApproval` derives an HTTP decision's gate node from the lagging run
  status (`gateNodeOf`), so an HTTP decision in the window is `not-pending` and
  answered 409 `run-not-suspended`. A Teams card names its gate node, so a click
  in the window is written; only a click that finds no pending marker is asked to
  retry ("still being prepared").

- **Duplicate approval → redundant resume slice (historical).** v1's
  recordDecision was a read-check-write (isPending → putDecision → `enqueue`)
  that is not a single atomic compare-and-set. Two valid approvals racing the *same* open gate (e.g. an
  HTTP call and a Teams click landing together) can both pass isPending and both
  `enqueue`. This does **not** double-execute the gated node nor emit a duplicate
  card for the resolved gate: the worker's single-flight Redis lock
  (`run-queue.ts`) serializes execution, and the second job hits the
  terminal/already-advanced guards in `processRun` (the first job consumed the
  decision and advanced past the gate before releasing the lock). The only cost is
  one redundant worker slice. putDecision is last-writer-wins on the decision
  *value*, so two *different* actions (approve then reject) within the window
  resolve to whichever wrote last — acceptable for v1; a true CAS (`SET` with a
  pending-marker guard, or making the enqueue idempotent per `(runId, nodeId)`)
  would tighten it if approve/reject contention ever becomes a concern.
  **Closed by ADR-0102:** `resolvePending` is that guarded `SET NX`. The first
  write wins; a racing second approval reads `already-resolved` and is
  classified `duplicate` (the same click) or `not-pending`, so approve-then-reject
  can no longer overwrite, and only an accepted or duplicate attempt requests a
  wakeup. A duplicate's wakeup can still cost one redundant slice, absorbed by
  the same lock and `processRun` guards.

- **Creation publication uncertainty is acknowledged only with a recovery source.**
  Metadata is the normal executable publication point. The checkpoint key first
  holds a complete but non-runnable creation preparation. If metadata's `SET NX`
  response is lost, cleanup returns evidence: exact metadata absence/removal may
  safely return a creation error; otherwise the preparation must be atomically
  promoted to a recoverable creation intent (or metadata must be observed) before
  `create` returns `publication-uncertain`. Direct and reconciliation wakeups can
  read that intent as the complete queued record even when metadata never
  committed. An in-flight preparation is omitted, preventing a concurrent sweep
  from executing a run whose create call has not yet been acknowledged.

- **Superseded: best-effort `running` status write.** The earlier v1 trade-off
  allowed execution after `setStatus(running)` failed. The 2026-08-22 ownership-
  fencing amendment rejects that trade-off: the write is now a mandatory,
  lease-guarded entry fence, and failure returns to the queue before any node
  slice executes. This deliberately prefers fail-closed durability over running
  against a checkpoint store whose lifecycle metadata just proved unwritable.

## Amendment — A run can be withdrawn (2027-01-02, #237)

LC-2 gains `cancelled`, a terminal status entered from every non-terminal state (`queued`, `running`, `suspended`, `awaiting-reauthorization`, `reauthorized`) and never left; a terminal row still accepts only a byte-equal rewrite. `RunStorePort.cancel` compares the stored metadata bytes, marks the run `cancelled` with the current `updatedAtMs`, removes it from the active index, and answers `cancelled`, `already-cancelled` or `already-ended`; a concurrent worker status write comparing pre-cancel bytes is refused. `HitlRunEnding` gains `cancelled` so custody is released through the run-authority lifecycle. `POST /runs/:runId/cancel` is authorized against the owning team, accepts an empty body or optional `actedBy`, audits one `hitl-cancel` record per attempt, and closes a suspended review card with `ReviewOutcome` `cancelled`. See [ADR 0147](0147-a-run-can-be-withdrawn-and-a-decision-says-who-acted.md).

## Amendment — A reviewer reads the DAG's text, made once at park (2027-01-02, #228)

A `humanReview` gate may declare `show: (output) => string` through `withHumanReview`
(or `createHumanReviewNode`). The framework passes it on the `onHumanReview` hook
request. On the first park that opens a gate, the host computes the text once
and stores it with that review under its opening, before the notification is
sent; the notification, every transport, the review page and
`GET /runs/:runId/review` read that same text. A reroute opens a new opening and
produces a new text; a later deploy changing `show` leaves an open review's words
unchanged. The whole output stays reachable beside it. A `show` that throws or
returns a non-string falls back to the JSON output and never fails the park. The
text lives beside the pending marker and decision in the decision store and is
deleted with them on clear or close. See
[ADR 0148](0148-a-dag-says-what-the-reviewer-reads.md).

## References

- ADR-0013 — `onHumanReview` hook crash retry (`retrying-hook`)
- ADR-0025 — `HumanInterventionEvent` telemetry
- ADR-0021 — `runDag` as the single runtime entry point
- ADR-0005 — two-layer retry rationale (kernel throw → queue retry)

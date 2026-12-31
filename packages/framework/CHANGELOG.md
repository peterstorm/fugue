# Changelog

All notable changes to `@fuguejs/framework` are documented here. The framework
and its lockstep packages (`@fuguejs/host`, `@fuguejs/fs`, `@fuguejs/ms-graph`,
`@fuguejs/pg`, `@fuguejs/oracle`, `@fuguejs/http-auth`,
`@fuguejs/document-source`, `@fuguejs/xlsx`) are versioned together. Format
follows [Keep a Changelog](https://keepachangelog.com/); this project is
pre-1.0, so a minor bump may carry breaking changes.

## [Unreleased]

## [0.30.0] — 2026-12-31

### Added

- A human-review gate can have its own deadline: `decideWithinMs` on `createHumanReviewNode` and `withHumanReview`.
  When nobody decides in time the run ends as `review-expired`. The host's `HITL_RUN_TTL_SEC` stays the longest a
  review can be open ([guide](docs/llm-dag-authoring.md#a-deadline-for-the-review),
  [ADR-0144](../../docs/adr/0144-a-review-gate-can-have-its-own-deadline.md)).
- `GET /runs/:runId` and `GET /runs/:runId/review` say until when a waiting review can be decided (`openUntil`),
  and the review page shows it.

## [0.29.0] — 2026-12-31

### Changed

- A parked run continues across a changed `inputSchema` or `outputSchema` when nothing it still has to run reads
  what the schema describes, so an open review survives more deploys. The change is recorded on the run.
  `fugue diff --runs` tells which runs that holds for
  ([guide](docs/llm-dag-authoring.md#schemas-a-run-is-past),
  [ADR-0143](../../docs/adr/0143-a-run-may-continue-past-a-schema-it-no-longer-reads.md)).
- After such a change, a reroute that would have the old output read again fails the run and names the node.

## [0.28.0] — 2026-12-31

### Added

- `BIND_ADDRESS` opens the port of a host or a supervisor on one IP address instead of every interface, for a
  host that runs without a container or a firewall ([guide](../host/docs/deployment.md#outside-a-container)). Without
  `HITL_APPROVAL_BASE_URL`, the links in review messages point at that address too.

## [0.27.0] — 2026-12-30

### Added

- `GET /reviews` answers the reviews that wait for a decision the caller may make, so an app can show them
  without having started the runs ([guide](../host/docs/hitl-own-app.md),
  [ADR-0142](../../docs/adr/0142-another-app-can-show-the-reviews.md)).
- `HITL_REVIEWS_VIA_API=true` lets a host run DAGs with a review without Teams or Telegram: it sends nothing,
  and your own app reads the reviews and sends the decisions.

## [0.26.0] — 2026-12-30

### Changed

- `AnthropicLlmClient.sendStructured` asks for its answer with the API's output format instead of a forced
  tool, so Claude is held to the schema while it writes. A schema that the format cannot express, such as one
  with a `z.record` or a `z.date`, goes into the prompt as a whole; Zod checks every answer as before
  ([guide](docs/llm-dag-authoring.md#createllmnode--structured-llm-call-with-prompt-template),
  [ADR-0141](../../docs/adr/0141-claude-is-held-to-the-schema-by-the-output-format.md)). A test double for the
  Anthropic SDK now has to answer with a text block, and `rawText` is the text the model wrote.
- The span of an Anthropic `sendStructured` call has the token cap, the temperature and the finish reason, as
  the spans of a tool loop have.
- **Breaking:** the rates of a model have their own `cacheReadPer1M`. The exported constant with one cached-read
  discount for every model is gone.

### Fixed

- The price table had no Claude model that is served today, so a dollar budget refused them and traces showed
  no cost. It has all of them now, with their own price for cached tokens and the higher price of
  `claude-haiku-5-5` for a long prompt.
- A cached OpenAI token was priced at a tenth of the input price for every model. For `gpt-4o` it is half, so
  a run could spend more than its dollar budget. The output of `gpt-5-mini` was priced too low as well.
- No LLM node, LLM judge or `fugue compose` could use a current Claude model (Opus 5.5 and 5.6, Sonnet 5.5
  and 5.6, Fable 5.1 and 5.2): they refuse a forced tool with a 400. `fugue compose` also no longer sends a
  temperature, which they refuse too.
- With `AnthropicLlmClient`, an output schema or tool input that converts, such as a string-to-boolean codec or
  a transform, asked the model for the converted type, which Zod then refused. It now asks for what the schema
  takes in. So does `OpenAILlmClient`.
- `OpenAILlmClient.sendStructured` keeps the token usage of an answer when the schema's own code throws, and
  reads the last message of a response, with or without a code fence, as its tool loop does. A note before the
  answer failed the call.
- A tool loop whose provider reports no usage no longer puts a usage of zero on a final answer that it cannot
  read. A budget treats that call as unknown, not as free.
- A response that Claude could not finish within its schema (`schema_enforcement_failed`) is a retriable
  failure, and none of its tool calls run. One that filled the context window is not retried.
- An output schema whose own code throws, such as a transform, fails a tool-loop node with its token usage
  instead of escaping as an exception.

## [0.25.0] — 2026-12-30

### Changed

- **Breaking:** every tool a model can call declares `sideEffects`, as a node does. Add
  `sideEffects: { kind: "none" }`, or `{ kind: "reads", resource }`, to a tool without an effect. One that
  writes or makes an external call also needs `idempotencyKey` or `safeToRepeat`. A declared key reaches the
  tool as `ctx.idempotencyKey`, the same on a retry or resume when the model asks for the same command
  ([guide](docs/llm-dag-authoring.md#tools-with-an-effect),
  [ADR-0140](../../docs/adr/0140-a-tool-says-what-happens-when-it-runs-twice.md)).
- A list of tools takes tools of different types without a cast (`AnyToolDef`).
- **Breaking:** a node or tool of kind `none` or `reads` with an `idempotencyKey` or `safeToRepeat` is refused
  at run time too, as its type already did.
- `dispatchToolCallsWithSpans` is exported, for an `LlmClient` of your own to run its tools with. The context a
  node receives has its `nodeId`.

### Fixed

- A tool-loop node with a Response Cache could answer that something was done without doing it: the second
  identical request got the stored answer, and the tool did not run. A node with a tool that writes or makes
  an external call no longer uses that cache, and refuses `computeCacheKey`.
- `tool()` given an instance of a class lost its `run` method, so every call of that tool failed while the run
  could still succeed. It now keeps inherited members and calls `run` on the object itself.
- **Host:** a `dynamics:read` call that Dataverse refused, throttled or did not answer said "Graph denied",
  "Graph throttled" or "Graph unreachable", so people looked for the problem in the wrong service. It now
  names Dataverse, and `hop` is `dataverse`. The `kind`, status and code are unchanged.

## [0.24.0] — 2026-12-30

### Added

- **Reviews in Telegram:** a host can ask for its human reviews in a Telegram chat, with Approve and Reject
  buttons. It fetches the presses itself, so it needs no public address. Set `HITL_TELEGRAM_BOT_TOKEN`,
  `HITL_TELEGRAM_CHATS` and `HITL_TELEGRAM_APPROVERS`; single-tenant hosts only
  ([guide](../host/docs/hitl-telegram.md), [ADR-0138](../../docs/adr/0138-reviews-in-telegram-by-long-polling.md)).
  An older host cannot read a decision made in Telegram: let such runs finish before a rollback.
- **`opening` in the review routes:** `GET /runs/:runId/review` answers which review it shows, and
  `POST /runs/:runId/approve` takes it with `nodeId`, so a script can decide exactly what it read.

### Fixed

- A reviewer could approve an output they had not read. When a run was sent back and came to the same gate
  again, an old Teams card or an open review page still decided it. Both now name the review they show, and
  an old one decides nothing
  ([ADR-0139](../../docs/adr/0139-every-decision-names-the-review-it-was-made-on.md)). A card posted before
  the upgrade keeps the old behaviour until its review is over.
- A run waiting for a review could refuse an approval that named no gate with a 409, about a second after it
  parked. A late wakeup, for example after a host was stopped, ran the gate again for a moment. A wakeup that
  brings no decision now leaves the run alone, and no longer restarts the time its review is open.

## [0.23.0] — 2026-12-30

### Fixed

- A run whose review nobody decided disappeared after `HITL_RUN_TTL_SEC` (seven days by default): the status
  poll answered 404, the card kept its buttons, and nobody was told. It now fails with the new kind
  `review-expired`, its owner team gets the failure notice, and a bot's card says that nobody decided in time
  ([ADR-0137](../../docs/adr/0137-a-review-nobody-decides-ends-its-run.md)). A run already waiting on an older
  host can still disappear, but losing it is logged.

### Changed

- **A durable run's data is kept one day longer:** `HITL_RUN_TTL_SEC` plus a day, so that a host that was down
  can still end the run. Lower the setting by a day if you have a retention limit. The
  new setting also applies to runs already waiting, so their reviews close earlier than their cards say.
- **Breaking for code that matches every `FrameworkError` kind:** `review-expired` is new. `ReviewNotification`
  has a new field, `openFor`.
- After a rollback, an older host cannot read a run that ended `review-expired`, and answers a poll for it with
  an error.

### Added

- The review card says how long it can be decided.
- `hitl: an unfinished run's record is gone` in the host log, for a run that expired or was evicted before it
  ended.

## [0.22.0] — 2026-12-29

### Security

- `TRACE_CONTENT=redacted`, the default, sent content to the trace backends all the same: the arguments
  and results of every tool call an LLM made, error messages and stacks, guardrail warnings, and
  eval-judge reasoning. `pii-scrubbed` sent them unscrubbed. Only prompts and node input and output were
  held back. One gate in front of every exporter now applies the setting to all of it
  ([ADR-0136](../../docs/adr/0136-one-gate-decides-what-text-a-trace-may-carry.md)). Traces already sent
  to MLflow or Application Insights keep what they have. The
  host still logs the message of a run that ends in a server fault. The text of a guardrail warning or a
  judge's reason is not kept with `redacted`; `ai.error.kind` says which it was.
- `piiScrubber` scrubs until nothing is left to find. One replacement could hide the next: of a phone
  number with an IP address right after it, the address stayed. It no longer takes a long fraction such as
  a score of 0.8571428571428571 for a card number.

### Changed

- **Breaking for applications that call `initTracing`:** `TracingConfig.contentFilter` is required. Pass the
  filter your runs' `NodeContext` has: `null` withholds, `piiScrubber` scrubs, `IDENTITY_FILTER` lets
  everything through. Nothing to do on a host.
- With content withheld, a tool call's `gen_ai.tool.call.arguments` and `.result` become
  `…_redacted: "true"`, an exception's message and stack become `[redacted]`, and a failed span has a
  status without a message.

### Added

- `ai.error.kind` on a failed node or run span: the error's kind, `guardrail-failed`,
  `eval-judge-failed` or `finalize-failed`. `ai.eval_judge.outcome` and `ai.eval_judge.score` on a judge's span. They say what
  failed when the message is withheld.
- `TracingHandle.contentFilter`, to build the runs' `NodeContext` with, and `withContentGate`, for a trace
  pipeline built without `initTracing`.

## [0.21.0] — 2026-12-29

### Changed

- `eagerPin` starts a tenant's worker with the pod, as the deployment guide said. Until now it only
  kept a running worker from being stopped.
- A change of `eagerPin` applies to a worker that is already running. It used to wait for the next one.
- An idle worker is drained: it gets `DRAIN_TIMEOUT_MS` to stop. It was killed at once.

### Fixed

- On a multi-tenant host a durable run could stand still until the tenant's next request
  ([ADR-0135](../../docs/adr/0135-a-tenants-worker-lives-as-long-as-its-runs-need-it.md)). The worker
  was killed in the middle of a run once the tenant had sent no request for `WORKER_IDLE_EVICT_MS`
  (15 minutes), without a log line. And a new pod started no worker for the runs the old one left. The
  supervisor now keeps a worker while a run of its tenant has something to do, and starts one at boot
  and every `HITL_RECONCILE_INTERVAL_MS` where one is missing. A run that waits for a person does not
  count. A single-tenant host was not affected.

## [0.20.0] — 2026-12-29

### Changed

- A stopping host hands a run that is still going after `DRAIN_TIMEOUT_MS` to the next host, which
  resumes it from its last checkpoint at once
  ([ADR-0134](../../docs/adr/0134-a-stopping-host-hands-its-running-runs-over.md)). The host waited
  for the step to finish, however long that took. If it was killed first, the run stood still for up
  to `HITL_LOCK_TTL_SEC` (5 minutes). The step that is cut off runs again from its start.
  A step that ignores `ctx.signal` still holds the host until it is done, and its result is saved.
- A stopping host takes no more wakeups from the start of its shutdown, not only once its open
  requests are done.

### Fixed

- A run that worked for longer than 30 seconds collected one more retrying wakeup at every
  reconciliation sweep. Each logged `run already in flight` once a second until the run paused or
  ended.
- The example Deployment gives a pod 60 seconds to stop, not 45. Its own settings need 50.

## [0.19.0] — 2026-12-29

### Changed

- A host starts when `CAPABILITY_AUTHORITY` marks a capability delegated but delegation is turned
  off or not configured ([ADR-0133](../../docs/adr/0133-turning-delegation-off-never-stops-the-host-from-starting.md)).
  It refused to start, so unsetting `ENTRA_AGENT_IDENTITIES` or `DELEGATED_SCOPE` to stop access
  left the old workers running. It now logs a warning, and answers a user's new run that needs the
  capability with 503 `delegation-unconfigured`. A run already waiting for review fails for good if
  it is approved while delegation is off. The host never uses the agent's own rights instead. The
  boot fault for this case is gone.
- The host logs Entra's error codes when Entra refuses a stored credential (`entra-refresh-refused`).

### Fixed

- A run waiting for review when its agent's Entra identity, or the identity model, changes now
  parks for re-authorization when it is approved. It failed for good.

## [0.18.1] — 2026-12-29

### Fixed

- A realm token signed with a key the realm does not publish, such as another realm's token, is
  answered 401. It was answered 503 and logged as an outage of the realm's keys. A token signed
  with a brand new key can get a 401 for up to 30 seconds after the host last fetched the keys.
- A token can no longer make the realm or the Teams verifier report an outage by naming one in its
  header, such as an extension called `network`. It was refused with 503; now it is 401.
- The bot's endpoint answers 503, not 401, when it cannot connect to Microsoft's key server.

## [0.18.0] — 2026-12-28

### Added

- A tenant can be registered with `teamsBotAppId`, the application id of its own Teams bot
  ([ADR-0132](../../docs/adr/0132-a-teams-click-finds-its-tenant-by-the-bot.md)). Two active tenants
  cannot have the same bot.

### Changed

- `BOT_APP_ID` must be an application id (a GUID). The host refuses to start with anything else.

### Fixed

- A host whose `BOT_APP_ID` is written in capitals accepts clicks from Teams. It refused them with 401.
- The bot's endpoint answers 503, not 401, when Microsoft's key server answers with an error.
- Approve and Reject in Teams work on a multi-tenant host. It answered every click with 401, and the
  reviewer saw "Unable to reach app. Please try again." **Set `teamsBotAppId` on each tenant that
  reviews in Teams**: without it the clicks are still refused, and the tenant's worker logs an error
  that says so when it starts.

## [0.17.0] — 2026-12-28

### Changed

- The host image runs on Bun 1.5.0.

### Fixed

- `@fuguejs/pg` retries when the database's network or host cannot be reached. Bun 1.5 reports this as
  `ENETUNREACH` or `EHOSTUNREACH`, where Bun 1.4 said `ECONNREFUSED`; without the fix a short network
  failure ended the run.
- A tenant recovers after its worker is killed outright, for example for using too much memory. The
  killed worker left its socket file behind, so no new worker could start and every request for that
  tenant got a 503 until the file was removed. A worker now removes that file when it starts, and only
  if no process listens on it (ADR-0066).

## [0.16.0] — 2026-12-28

### Added

- **The owner team is told when a run fails after review** ([ADR-0131](../../docs/adr/0131-the-owner-team-hears-of-a-run-that-failed-after-review.md)).
  A run could be approved in Teams and then fail, and only the log and the status poll said so.
  The channel that got the review card now gets a message with the run, the DAG and the error the
  poll shows. It is sent once, best effort. Code that matches on a `RunNotification` in its own
  notifier has to handle the new kind `run-failed`.
- `isGatePhase` in `@fuguejs/framework/advanced` says whether a run phase stands at a human gate.

### Changed

- **A rejected run shows the reviewer's reason.** `GET /runs/:runId` answers
  `A reviewer rejected this run: <reason>` where it said `An unexpected error occurred`. The kind
  stays `rejected`. Whoever may poll the run can read the reason, on runs rejected before the
  upgrade too. A rejection is no longer logged as `hitl: run failed`.

## [0.15.0] — 2026-12-27

### Changed

- The host moves to Hono 5 and to oracledb 26. `@fuguejs/oracle` accepts oracledb 7 or 26 as
  its peer.
- A value thrown in a request handler that is not an `Error` is answered as JSON like any other
  failure. Before, it passed the host's error handler by. The log names the kind of a framework
  error thrown that way.

### Fixed

- On pod shutdown the thin-init waits, within its grace, for the supervisor's exit, so that a
  failed stop is logged. Before, it could exit first, and the line was missing from the log. When
  the grace ends first, its warning says so in `supervisionEnded`.

## [0.14.0] — 2026-12-27

### Changed

- The host moves to ioredis 6. It speaks RESP3 to Redis, or RESP2 where the server knows no
  RESP3. Replies keep their shape. After a lost connection the pause between attempts grows to
  about 5 seconds, where it stopped at 2.
- The host refuses to start when `REDIS_URL` sets `replyMapping` to anything but `legacy`:
  ioredis 6 reads that parameter, and it would change the replies the host reads.
- `@fuguejs/framework` accepts ioredis 6 beside 5 as its optional peer.

## [0.13.0] — 2026-12-26

### Added

- **A lost audit record is counted and can raise an alert** ([ADR-0129](../../docs/adr/0129-a-refused-audit-write-is-counted.md)).
  When the log refuses an audit write, `/health` answers `degraded` (still `200`) with the
  number in the new field `failedAuditWrites`, until the process restarts. Each refusal also
  prints one JSON line to stderr with `"event":"audit-write-failed"`. The supervisor's tenant
  audit prints the same line, but its `/health` does not show the count. The host programs now
  write audit records with a log that notices a full disk or a broken pipe; code that calls
  `createHost` can pass its own as `auditLogger`.

### Changed

- **Breaking (source): the framework API states rules it used to leave to the caller** ([ADR-0130](../../docs/adr/0130-the-framework-api-says-what-it-relies-on.md)).
  - resumeRun is removed. Write `runDag(dag, input, ctx, { resume: { runId, checkpoint } })`.
  - `resume.runId` must equal `ctx.runId`. Another run's id is refused before any node runs,
    because a map looks up its finished items under the run id and would run them again.
  - `parseTransitionOrdinal` and `parseCheckpointTransitions` return `{ kind, message }` as their
    error, not a string. Read `error.message`.
  - A `parked` phase and a `node-parked` event carry a `NonRetriableError`. Narrow an error with
    `isNonRetriable`. A stored `parked` checkpoint with a retriable error is refused.
  - The changes of an `authority-changed` failure are sorted and without repeats. Build the
    failure with `authorityChangedError`; a cause written by hand no longer compiles.

### Fixed

- `runStateMachine` works over `createFileJob` without a `computeDedupKey`. Its own key is now a
  digest; it used to hold a `|`, which the file journal refuses. If you drive the kernel yourself
  over a durable job, a run that crashed just before the upgrade can log one event twice. DAG
  runs are not affected.
- The stderr line written when the host's log fails now shows nested values as JSON. The
  approver of a lost approval record was printed as `[object Object]`.

## [0.12.0] — 2026-12-26

### Added

- **The Teams bot can sign in with a certificate** ([ADR-0127](../../docs/adr/0127-the-bot-signs-in-with-a-certificate.md)).
  Set `BOT_APP_CERTIFICATE_PATH` to a PEM file with the certificate and its private key, in
  place of `BOT_APP_PASSWORD`. The key is never sent. A replaced file is used at the next
  sign-in, and the host warns from 30 days before the certificate expires. The host refuses
  to start with an unusable certificate, or with both settings. The password still works.
- **Entra groups can decide who approves in Teams** ([ADR-0128](../../docs/adr/0128-entra-groups-decide-who-approves-in-teams.md)).
  Set `HITL_APPROVER_GROUPS` to a map from Entra group to teams, in place of
  `HITL_APPROVER_TEAMS`. Every click asks Microsoft Graph, so a person taken out of the group
  loses the right within seconds, without a restart. The bot's app needs the application permissions
  `GroupMember.Read.All` and `User.ReadBasic.All`, and `BOT_TOKEN_URL` must be the tenant's.
  When Graph cannot answer, nothing is decided and the clicker is asked to try again. The
  list still works, but not together with groups.

### Changed

- The refusal of a `BOT_APP_ID` without a credential now names both settings.
- When Microsoft refuses the bot's sign-in, the failure names its error codes, not only the
  HTTP status.
- The exported `HostConfig` type has a new required field, `approvers`. `parseHostConfig` fills
  it in; code that builds a `HostConfig` by hand must add it.
- In `HITL_APPROVER_TEAMS`, a person mapped to no team is logged as unmapped. They were
  refused before too.

### Fixed

- A `REALM_JWT_ISSUER` or `HITL_APPROVAL_BASE_URL` that is not a URL is refused by name when
  the review page is on. It made the host crash at start with "Invalid URL".

## [0.11.0] — 2026-12-26

### Fixed

- **A team's Teams reviews stay in one channel.** The host stored the channel of every
  membership event, so adding the bot to a second channel moved the team's reviews there,
  and removing it again made every later review fail. The first channel now keeps them until
  the bot is removed from it. To move them, remove the bot there, then add it elsewhere.
  **After upgrading,** a team keeps the channel the old version stored last. If that is the
  wrong one, remove the app from the team and add it again.
- **Every approver sees that a review was decided.** Only the person who clicked saw the
  card change; everyone else kept an open card with working buttons. The bot now edits the
  message for the whole channel, also when the review was decided over HTTP or on the review
  page. A late click no longer replaces the clicker's card, so it keeps saying who decided.
  A card posted before the upgrade keeps its buttons when it is decided outside Teams.
  Cards sent through a webhook do not change.
- **A review is one message in Teams.** The line about the acting principal was posted as a
  separate message; it is on the card. The notification now names the run and the node.

### Added

- Fugue is licensed under Apache 2.0. Each package says so and contains the licence.
- Every log line in which PID 1 reports how the supervisor exited carries an `event` field:
  `supervisor-restarting`, `supervisor-crash-loop`, `supervisor-shutdown-failed`,
  `supervisor-exit-reaped`, `supervisor-wait-failed` or `supervisor-exit-unaccounted`.
  Alert on it instead of on the message.

## [0.10.0] — 2026-12-25

### Changed

- **The host no longer stores every node's output in Redis.** It wrote each output on
  every run and kept it for 24 hours by default, and nothing read it. A synchronous run
  without a map now leaves no output in Redis, and an output that JSON cannot represent
  no longer fails it. Human-review runs and maps still store what they resume from, and
  still refuse an output that would come back changed (ADR-0126).
- **Breaking for a custom `RedisPort`:** the combined checkpoint and spend write is
  replaced by `retainSpend`. Without it, a run's LLM spend is kept in process memory,
  and the host logs an error.
- A human-review run whose node output JSON would change now fails as a `node-crash` that
  is not retried, when the run saves it. It failed as `checkpoint-write-failed` at the node.
- If you go back to 0.9 while a map is paused, 0.9 reads the `Date`, `Map`, `Set` and
  `undefined` values its children stored under 0.10 in a tagged form. Let maps finish first.

### Fixed

- A map on the host that resumes gets its finished children's `Date`, `Map`, `Set` and
  `undefined` values back as they were. A `Date` came back as a string and a `Map` or
  `Set` as an empty object, which failed the map or, under a loose schema, lost the data.

## [0.9.4] — 2026-12-25

### Fixed

- On BullMQ, a job enqueued without its own `attempts` now gets the queue's
  `defaultAttempts`. The default was erased, so such a job ran once and was not
  retried. The host's human-review runs were affected: after a passing Redis error
  they waited for the next sweep (30 seconds by default) instead of being retried.

### Added

- The host logs an error when a human-review wakeup has used its last attempt.

### Changed

- Fugue's source now compiles under TypeScript's `exactOptionalPropertyTypes`, so a
  project that sets it no longer gets errors from Fugue. Options that Fugue itself
  passes on as `undefined` say so in their type (`signal?: AbortSignal | undefined`).
  Without the setting, your code compiles as before.
- `isFrameworkError` refuses a `reauthorization-required` cause that holds an own
  `claims: undefined`, as it already did for `aadsts`. Leave the key out, as Fugue
  does. `asFrameworkError` still recovers such an error, without the key.

## [0.9.3] — 2026-12-25

### Fixed

- The host image stops as soon as its processes have exited. It always took 10
  seconds, even when idle, and killed workers whose drain needed longer than that.
- A normal stop no longer logs "supervisor exited; restarting".
- In the multi-tenant host, a caller waiting for a run gets its answer when the pod
  stops. The run finished, but the supervisor exited at once and cut the
  connection. It now waits up to `DRAIN_TIMEOUT_MS` for open requests, and starts
  no worker meanwhile.

### Changed

- `THIN_INIT_SHUTDOWN_GRACE_MS` is now the longest wait and defaults to
  `DRAIN_TIMEOUT_MS` plus 15 seconds (45 seconds). If your manifest sets it to
  `10000`, as the example did, remove it. Set `terminationGracePeriodSeconds` above
  `DRAIN_TIMEOUT_MS` plus 15 seconds (50 with the default drain), as Kubernetes
  otherwise ends the pod first. The host warns at boot when the value is shorter
  than the drain plus those 15 seconds.
- `DRAIN_TIMEOUT_MS` has an upper limit of about 24 days, the longest a timer can
  wait. A larger value made the timers fire at once; the host now refuses it.

## [0.9.2] — 2026-12-24

### Fixed

- A project that uses BullMQ 6 with ioredis 5.11 type-checks again. Fugue ships its
  source, and its BullMQ adapter did not compile there. Running code was not affected.
- The boot warning about a Redis without a password now asks the driver what it
  will dial. It missed `//host:port` and some repeated `password` parameters.

### Changed

- The host image uses ioredis 5.11, which accepts fewer spellings of `REDIS_URL`:
  `redis://`, `rediss://`, `host:port` and a socket path. It takes any other
  scheme, such as `tcp://host:6379`, for a socket path and fails to connect.

## [0.9.1] — 2026-12-24

### Fixed

- Closing the BullMQ backend no longer waits forever when Redis is gone, which kept
  a host with approvals enabled from shutting down. While
  Redis is there, running jobs still finish first. When it does not come back
  within a second, the worker closes without them, and BullMQ's stalled-job check
  delivers them again, or fails a job that had already stalled once. A
  close that still cannot finish rejects after about five seconds with nothing
  left to wait for, and drops its connections.
- The host waits at most five seconds for Redis to answer a command on its own
  connection; enqueues use the BullMQ connections below. When Redis
  went silent but kept its connections open, as in a network failure, requests
  hung until TCP gave up, and so did shutdown. Such a request now fails, and
  shutdown finishes and exits 1. Traces no longer wait for the queue and Redis
  to close.
- A host recovers by itself when Redis fails over and leaves the old connections
  open but dead. The host and the supervisor replace a connection whose liveness
  ping goes unanswered, and the BullMQ queue one that has not answered for
  15 to 20 seconds. Before, they stayed on the dead connection until TCP gave up.
- The host and supervisor no longer send a Redis command after reporting it as
  failed. Commands used to wait inside the driver while it reconnected; now
  they wait up to one second for the connection and are otherwise never sent.
- Losing Redis during a guarded write no longer disables guarded writes, which
  approvals need, until the host restarts. The connection is replaced instead.

## [0.9.0] — 2026-12-24

### Changed

- `cron-parser` 5.10.7, which fixes GHSA-r9w7-75q6-r884. These
  schedules change (ADR-0125): a weekday with a step (2/7) no longer also fires
  on Sunday; an expression that names a value twice (`1,1`, `1-5,3`, or Sunday
  as both 0 and 7) is refused and logged; a day-of-month list that is complete
  in only some of the chosen months counts as a restriction in all of them; a
  task due in an hour the clock skips over midnight runs that day instead of
  not at all; and `H` is accepted, as a time chosen from the task's id.
- `@fuguejs/framework` accepts BullMQ 6 as well as 5, and the host image uses 6,
  which fixes GHSA-rfgr-cjwv-66j6. Both read the same jobs in Redis, so a rollout
  or a rollback keeps them.

### Fixed

- `createCronScheduler` fired a task at once, and again without pause, when its
  next time was more than about 25 days away, which is longer than one timer can
  wait. A monthly task was enqueued hundreds of times a second.
- A timer that woke just before the due time enqueued the task twice.
- `stop()` left a timer armed when a fire was under way.
- The error for a schedule that yields no next time names the task.

## [0.8.2] — 2026-12-23

### Fixed

- The host needs `hono` 4.13.26 or later, which fixes 32 advisories. One reached
  the host (GHSA-h7mg-cq63-vhpq): a request without a token for an unknown path
  with an encoded line break was answered 404 instead of 401, without
  `Cache-Control: no-store`. No route could be reached that way.
- OpenTelemetry moves to 0.221 and 2.10, and the Azure Monitor exporter to
  `1.0.0-beta.47`. The 2.x ranges are `~2.10.0`, the version `sdk-node` 0.221 pins,
  so Fugue builds spans with the same copy the SDK runs. This fixes advisories in
  protobuf.js, `@opentelemetry/exporter-prometheus` and
  `@opentelemetry/propagator-jaeger`; the OTLP exporter for MLflow no longer
  needs protobuf.js. An application with its own lockfile should also refresh
  protobuf.js (7.6.6) and `@grpc/grpc-js` (1.14.7).
- `@azure/identity` needs 4.14.1 or later, whose MSAL Node 7 fixes
  GHSA-xcx6-jx8p-x3h5. That advisory concerns sign-in with an authorization code,
  which Fugue does not use through this package.
- `ws` moves to 8.23.3 in the lockfile, which fixes GHSA-37g9-w4hg-h9qr, a peer
  that exhausts memory with pings. Fugue does not import it. An application whose
  lockfile has `ws`, an optional peer of `openai`, should refresh it too.

## [0.8.1] — 2026-12-23

### Added

- **Read the whole output before approving it (ADR-0123).** `GET
  /runs/:runId/review` answers what a run waiting at a human gate has under
  review, for a caller who may decide it, and leaves a `hitl-review-read` audit
  record. A Teams card still shows the first 4,000 characters; when it cuts the
  output it now says how much is missing and where to read it.
- **A page where a reviewer signs in, reads and decides (ADR-0124).** Set
  `REVIEW_PAGE_CLIENT_ID` to a public client of your realm, and `GET
  /review?run=<id>` lets a reviewer who only has Teams read the whole output and
  approve or reject it. Cards then link to the page; the bot's card gets a
  Review button. Needs `REALM_JWT_ISSUER` and `HITL_APPROVAL_BASE_URL`, both
  https; the host refuses to boot otherwise. Off by default, and for
  single-tenant hosts only: the multi-tenant supervisor refuses the setting.
- `POST /runs/:runId/approve` takes an optional `nodeId`, the gate the decision
  is meant for. When the run waits at another gate, the answer is 409 and
  nothing is decided.

### Changed

- A Teams card shows the entries of a `Map` or `Set` under review, which it
  used to show as `{}`, and tags a `Date`. Plain JSON looks the same.
- The webhook card's Review link opens `/runs/<id>/review`, no longer
  `/runs/<id>`.
- **Every package needs `zod` 4.6.6 or later, `@fuguejs/ms-graph` included, which
  asked for zod 3.** Older versions can exhaust memory on a large array of invalid
  elements (GHSA-mrhx-c7xc-m3w5). 4.6.6 stops early only where the array schema
  has a limit, so give an array in a DAG's input schema a `.max()`.
- Newer zod versions require a key even when its schema accepts `undefined`, as
  `z.unknown()` and `z.string().or(z.undefined())` do. Add `.optional()` where
  the key can be left out. `defineDag` reports an edge that never delivers one.
- The behaviour manifest is version 2, because newer zod versions hash
  `z.email()` and `z.iso.datetime()` differently. A run waiting during the upgrade
  resumes, checked by its topology only, with a warning. Save `fugue snapshot`
  files again. If you stamp runs with `resumeContractHash` yourself, let those
  whose schemas use either format finish first: they are refused afterwards.

### Fixed

- With a newer zod, which 0.8.0 allows, the host refused every Entra credential
  as `grant-missing` and lost Entra's error code when a reply had no `claims`.
  An OpenAI reply without a token count failed the call, and the delegation
  client could not read a finished run that returned nothing.
- `defineDag` could refuse a valid edge from a union, over an option that an
  earlier one always beats and that transforms one of its keys or items.
- `asFrameworkError` reads a `checkpoint-version-mismatch` that has no `actual`,
  as plain JSON leaves it out.

## [0.8.0] — 2026-12-22

### Upgrading from 0.7.x

- Give each `writes` or `external-call` node an `idempotencyKey` or a
  `safeToRepeat` reason; `defineDag` throws without one.
- Remove `ENTRA_CLIENT_ID` from the host's settings; the host refuses to boot
  with it.
- Pass the DAG input to resumeRun.
- Clients must not parse the message of a 500 or 503: it is generic now, and the
  detail is in the host's log.
- **Let every human-review run on the host finish, or be decided, before you
  upgrade it.** 0.8.0 cannot read a run record written by 0.7.x: it reports the
  record as corrupt, does not migrate it, and still counts it as active until it
  expires (ADR-0102). Checkpoints of the file runtime do resume.
- Cached LLM answers miss once.

### Added

- **Replay recorded runs (ADR-0121).** `replayRun` on
  `@fuguejs/framework/testing` runs a changed DAG on a completed run's
  checkpoint. It asks a model again only where its settings, prompt or input
  changed, answers reads, writes and other external calls from the recording,
  and returns the old and the new output. `parseRunRecording` reads the
  checkpoint of the file runtime or the host.
- **Compare a DAG with the deployed version (ADR-0120).** `fugue diff <before>
  <after>` says whether a run parked under the old version is refused, which
  changes it would record, and which LLM nodes lose their cached answers.
  `--runs <dir>` checks saved checkpoints one by one, from the file runtime or
  the host's Redis, and `--check` exits 1 when a parked run would be refused.
  `fugue snapshot` saves a version to compare with later.
- **`parseDagCheckpoint` (`@fuguejs/framework/advanced`).** Parses a whole
  stored DAG checkpoint, for a store that keeps its own bytes. The host's run
  store and `fugue diff` both use it.
- **Crash matrix for tests (ADR-0119).** `crashMatrix` on
  `@fuguejs/framework/testing` runs a DAG, then kills it before and after each of
  its durable writes, resumes it, and reports every crash after which the run
  fails, returns something else, uses another idempotency key or fails the
  author's own check. A declared key that no node reads is reported too.
- **A node receives its idempotency key (#108, ADR-0118).** A node that declares
  `sideEffects.idempotencyKey` reads the key as `ctx.idempotencyKey`, the same on
  every retry and resume. It is a digest of the declared string with the tenant,
  DAG id, node id and, inside a map, the map node and item index. The
  `ai.node.idempotency_key` span attribute now holds this digest instead of the
  declared string. New context field `idempotencyNamespace`; the host sets it to
  the tenant. A key function that throws or returns no non-empty string now also
  emits `node-error`.
  **Breaking:** a `writes` or `external-call` node must declare `idempotencyKey`
  or `safeToRepeat: "<why>"`; `defineDag` throws without. An LLM node's
  `external-call` is exempt, and the nodes the LLM factories build no longer
  accept a key. `NodeDef<I, O, E, R>` now means a node without a key: annotate one
  with a key as `NodeDef<I, O, E, R, KeyedSideEffects<I, O>>`, an LLM node as
  `LlmNodeDef` or `LlmWithToolsNodeDef`, and any node as `DagNodeDef`. A node
  written inline in `defineDag` now sees its capabilities as nullable, whatever
  it requires; build it with a factory, or annotate it, to have them non-null.
- **Edge schema check (#107, ADR-0117).** Each edge's output schema is compared
  with the input schema it arrives at. `fugue lint` reports a value the consumer
  can be sent but refuses as the new `edge-schema-mismatch` error, with node ids
  and path, and counts decided and undecided edges in the new `edgeSchemas`.
  **Breaking:** `defineDag` throws when an edge's consumer refuses every value
  its producer returns; such an edge always failed at run time.
- **Behaviour manifest (#106, ADR-0116).** A durable checkpoint now stores what
  it assumes about each node, and a resume compares it with the deployed DAG. A
  changed schema, human-review gate, read or written resource, confidence mode,
  or a map's `widthFrom` or `childOutputSchema` refuses the run with `checkpoint-version-mismatch`, whose new optional
  `changes` name each node and field. A changed model, prompt, thinking budget
  or tool continues; the change is kept in the checkpoint and emitted as the new
  `behaviour-changed` observer event, and logged once per resume. A changed reviewer prompt is shown at
  gates the run has not reached yet; before, it kept the old one. Checkpoints already in flight are held to
  their topology, as before, with a logged warning, and stamped at their next
  write.
- **Breaking (source):** on `@fuguejs/framework/advanced`, `persistDagContext`
  takes the run's prompts as a third argument (`null` when unknown), and
  `wrapDagJobLike` takes them as a fourth and returns a `Result`. The checkpoint
  is checked while wrapping, so the separate verify method is gone: use
  `wrapped.value.job` once `wrapped.ok`. `wrapped.value.checked` says what the
  checkpoint was held to and which changes the run continues across.
- **`resumeContractHash(dag)`** from the checkpoint module, for callers that
  drive a `Checkpointer` themselves. Switching from `dagFingerprint` refuses runs
  stamped with the old value; let them finish first.
- **`request-rejected` error kind.** A DAG author returns
  `frameworkError.requestRejected(nodeId, field, message)` to say the caller's
  request is wrong: it passed the DAG's `inputSchema`, but the DAG's logic
  refuses it (a CVR that does not exist). `field` names the request field at
  fault and is a `NonEmptyString` (the factory throws on a blank one, empty or
  all whitespace, and the persisted schema refuses it); `message` reaches the
  caller, so it must carry no internal state. Non-retriable, persisted and
  recovered like every other kind (#59). Use it instead of `validation` for a
  caller fault: `validation`
  is a fault in the DAG's own data flow (bad upstream data, a schema mismatch
  between nodes), which the framework also raises for its own server-side
  faults, so it cannot be read as the caller's fault.
- **AADSTS code on a federation rejection.** The `authority-unavailable` cause
  `federation-rejected` may carry the identity provider's error code
  (`AadstsCode`, digits only, never its description), so a run's persisted
  failure tells the operator which federation check Entra failed. A consumer
  that reads the cause compiles and behaves as before. `AadstsCode` is a
  positive safe integer built only by `parseAadstsCode`; the persisted schema
  reads it through the same rule and refuses a fractional, non-positive,
  unsafe or textual code. `formatFrameworkError` names it
  (`… rejected the federation (audience, AADSTS700212)`). The host keeps it
  out of the HTTP answer (#73, ADR-0114).
- **`FederationRejectedCause` and `federationRejectedCause`.** The
  federation-rejected cause is a branded type with two variants, with a code
  or with no `aadsts` key at all, built only by
  `federationRejectedCause(reason, aadsts?)`, which writes the key exactly
  when there is a code. An own `aadsts: undefined`, which `isFrameworkError`'s
  exact own-data comparison refuses, cannot be written; the persisted schema
  rebuilds the cause through the builder, so `asFrameworkError` recovers such
  a record without the key (#73, ADR-0114).
- **The caller-safe view of an identity failure.** `CallerSafeAuthorityUnavailable`
  is `AuthorityUnavailableError` with `aadsts` omitted from its cause
  (`CallerSafeAuthorityUnavailableCause`), derived by omission, so a field
  added to a cause later reaches a caller unless it is omitted too. Its cause is branded, so the view is a proof:
  `callerSafeAuthorityUnavailable` is its one builder, idempotent, and a full
  error or its cause is not assignable to it. The builder omits the code from
  every cause, whatever its kind, so a code smuggled onto a cause that never
  carries one is dropped too, and every other field is kept. The omission
  and the code's wire schema stay internal: read a code through
  `parseAadstsCode` and a caller's view through
  `callerSafeAuthorityUnavailable`. A caller-safe failure is still
  an `AuthorityUnavailableError`. A host renders what a caller reads from this
  view; the persisted failure keeps the code (#73, ADR-0114).
- **`REAUTHORIZATION_REASONS`.** The one runtime list of every reason a
  `reauthorization-required` cause can carry, checked complete against the
  cause at compile time, so a reason added to the cause does not compile
  until it is listed. Enumerate the reasons from it rather than writing them
  out (#73, ADR-0114).
- **`CUSTODY_REAUTHORIZATION_REASONS` and `FEDERATION_REJECTION_REASONS`.**
  The one runtime list of the custody reasons a `reauthorization-required`
  cause can carry (every reason but Entra's `refused`, the one that may carry
  a claims challenge) and of every reason a `federation-rejected` cause can
  carry. Each is complete by construction: the cause reads its reason type
  off the list, and the persisted schema parses against it. Enumerate the
  custody reasons from the first rather than filtering `refused` out of
  `REAUTHORIZATION_REASONS` (#73, ADR-0114).
- **Host: each agent has its own Entra identity (#71, ADR-0093 to ADR-0109).**
  A capability declares whether it acts as the agent (`app`) or as the signed-in
  user (`delegated`), and `CAPABILITY_AUTHORITY` overrides that per host. A run's
  authority is decided once, at its start. A durable delegated run whose user
  authority ends parks, and continues after `POST /runs/:runId/reauthorize`.
  `fugue-onboard-agent` creates an agent's Entra side from the host's
  configuration. New settings: `ENTRA_IDENTITY_MODEL`, `ENTRA_AGENT_IDENTITIES`,
  `ENTRA_AGENT_BLUEPRINTS`, `DELEGATED_CLIENT_APPS`, `DELEGATED_SCOPE`,
  `DELEGATED_CUSTODY_KEYS` and `DELEGATED_CUSTODY_MAX_SEC`.
- **Host: what a browser client needs to start and re-authorize a delegated run
  (ADR-0110, ADR-0111).** A run awaiting re-authorization names the tenant, scope
  and audience to ask for, and a refusal by Conditional Access carries Entra's
  claims challenge, parsed and bounded. The reference client,
  `@fuguejs/delegation-client`, is not published to npm yet.
- **Host: traces, domain events and metrics to MLflow, Azure AI Foundry, or both
  (ADR-0115).** Name the backends in `OBSERVABILITY_TRACE_BACKENDS`; unset, the
  host sends nothing, as before. `TRACE_CONTENT` is `redacted` by default. Also
  new: `TRACE_SAMPLE_RATIO`, `APPLICATIONINSIGHTS_CONNECTION_STRING` and
  `AZURE_AUTH_MODE`.
- **Host: team tokens can be stored under a keyed digest (#92, ADR-0113).** Set
  `FUGUE_TOKEN_STORE_KEYS`; existing tokens keep working and move on their next
  use. `FUGUE_TOKEN_STORE_LEGACY_READ=false` ends the move.
- **Host: a Postgres capability (ADR-0122).** `POSTGRES_URL` wires `@fuguejs/pg`
  as `db`, so a DAG can declare `requires: ["db"]` and read and write. The role
  in that URL is shared by every DAG on the host.
- **Host:** a boot warning when `REDIS_URL` sends no password to a Redis that is
  not on this machine (#69).

### Changed

- **Breaking (source):** `reauthorization-required` has a fourth reason,
  `custody-unopenable`: the run's custody record is present but cannot be
  opened (sealed under a key the keyring no longer holds, or bytes that fail
  authentication under the run's binding). It was reported as
  `custody-absent` before. A consumer that matches the reason exhaustively
  (a `ts-pattern` `.exhaustive()`, a `satisfies` table, a `switch` with a
  `never` default) no longer compiles until it handles it; it never carries a
  claims challenge, and it is re-authorized exactly as `custody-absent` is.
  A record persisted with it does not parse under an older framework (#73,
  ADR-0114).
- **Breaking (source):** a `federation-rejected` cause is a
  `FederationRejectedCause`, so an object literal of one no longer compiles:
  build it with `federationRejectedCause(reason, aadsts?)`. Nothing changes on
  the wire (#73, ADR-0114).
- **Host:** a run that ends in `request-rejected` answers HTTP 422 with the DAG
  author's message alone (no node name) and `details: {field}`. It never counts
  against the circuit breaker and carries no `Retry-After`. `validation` still
  answers 500 (#59, ADR-0112).
- **Breaking (source):** resumeRun takes the run's DAG input:
  resumeRun(runId, dag, input, ctx, checkpoint), in `runDag`'s order. A
  checkpoint holds node outputs only, so the input is the caller's to keep and
  pass (#57). A four-argument call no longer compiles.
- **Breaking (configuration), host:** `ENTRA_CLIENT_ID` is removed, and a host
  that sets it refuses to boot and names the replacement keys. A user's token is
  never exchanged at the realm any more (ADR-0093).
- **Breaking (source):** `@fuguejs/framework/file` no longer exports the type of a
  file checkpoint's data (FileCheckpointData).
- **Host:** a key-server outage answers 503 `auth-service-unavailable` instead of
  `redis-unavailable`.

### Security

- **Host:** every HTTP response, from the host and from the multi-tenant supervisor (proxied worker answers, errors and 404s included), carries `Cache-Control: no-store`, so no shared cache or proxy keeps run results, status polls, manifests, listings or error bodies (#59).
- **Host:** a Graph or Dataverse refusal's `downstream-denied.reason`, which the caller reads at 403, is now `Graph denied (HTTP <status>, <code>)` with a bounded upstream code, never the upstream `error.message`; the message, cut to 500 characters, goes to an operator log line instead (#59).
- **Framework:** `downstream-denied.reason` is documented as caller-facing: a producer writes no upstream or internal text into it, and upstream detail goes to the operator log (#59, ADR-0059 amendment, ADR-0112).
- **Breaking (wire), host:** a run that fails at 500 (an execution failure,
  `validation` included) or 503 (`infra-unreachable`) answers the generic
  message `An unexpected error occurred` with the error kind, `dagId` and
  `runId` and no `details`, instead of `formatFrameworkError`'s line, which
  names internal nodes and can carry internal and downstream text. The detail
  is logged at `error` with the run id: `host: DAG run failed` for a sync run,
  `hitl: run failed` once when an execution slice settles a durable run
  failed. Settled answers
  keep their line; a fan answers through its primary child, and a retry wrapper
  answers `the run gave up after N attempts (<rootKind>)`, without its node or
  `lastError` (#59, ADR-0112).
- **Host:** a failed run's `GET /runs/:runId` view reads the same disclosure:
  its `error` block is `{kind, message, details?}`, with the generic message for
  a 500 or 503 class (#59).
- **Host:** the multi-tenant supervisor renders its own error bodies through
  `discloseHostError`, as the worker does: a 500 or 503 (a worker it cannot
  reach, the token store down) answers the generic message and logs
  `[supervisor] request refused with a server fault` with the kind and detail;
  a throw while answering is logged and answered as a generic 500 (#59).

### Fixed

- **`@fuguejs/pg`: a lost idle connection no longer ends the process.** A database
  restart was enough to trigger it, in every earlier version, and Bun printed the
  database password with the error. The loss is now logged without credentials, and
  the next query opens a new connection. If an earlier version ran under Bun
  against a real database, check its logs for the password.
- **`@fuguejs/pg`:** a refused, reset or timed-out connection is `transient`, so it
  is retried. It failed the run at once before.
- **The LLM response cache no longer answers for another model.** The cache key
  now always includes the model, for `createLlmNode` and
  `createLlmWithToolsNode`, with the default key and with a custom
  `computeCacheKey`. Before, a changed `model` could keep returning the
  previous model's cached output until the entry expired (`createLlmNode`, and
  `createLlmWithToolsNode` with a custom `computeCacheKey`). It also includes the prompt,
  thinking budget, output schema and, for `createLlmWithToolsNode`, the tools,
  tool choice and iteration limit (#106). Existing entries miss once after the
  upgrade.
- resumeRun resumed every run with an `undefined` DAG input, so any node that
  ran again and read `$input` (the root of a run that failed at its root, or a
  sibling of a checkpointed node) failed its input validation (#57).
- **A collect map runs on the host.** `createCollectMapNode` returned an object
  without a prototype. The host refuses to store an output it cannot restore
  exactly, so every run of a DAG with a collect map failed there with
  `checkpoint-write-failed`. The map now returns a plain frozen object.
  **Breaking (source):** `CollectedMapOutput` no longer types `toString` and the
  other names of `Object.prototype` as `undefined`.
- **Host:** a mapped child that needs re-authorization parks the run at the map
  node instead of failing it, and a resume runs only the unfinished items (#77).
- The OpenAI client's timeout now covers reading the response body; a stalled
  body could hang forever.
- A trace sample ratio below 1 now keeps or drops a run's spans and events
  together.

[0.8.2]: https://github.com/peterstorm/fugue/releases/tag/v0.8.2
[0.8.1]: https://github.com/peterstorm/fugue/releases/tag/v0.8.1
[0.8.0]: https://github.com/peterstorm/fugue/releases/tag/v0.8.0

## [0.7.1] — 2026-11-17

### Fixed

- Releasing a file lock moves it away in one rename. Two processes could hold the
  same lock at once (ADR-0092).

[0.7.1]: https://github.com/peterstorm/fugue/releases/tag/v0.7.1

## [0.7.0] — 2026-11-16

### Added

- **Concurrent maps (ADR-0090).** `createMapNode` takes `childConcurrency`
  (default 1) and an `estimator`. The whole map is admitted against the run
  budget, and a map that would exceed it ends with `fan-budget-refused`. The host
  caps the width with `FAN_CHILD_CONCURRENCY_MAX` (default 8).

### Changed

- The host proves a node checkpoint exact in one pass, which cuts the memory a
  large output needs (ADR-0091).

[0.7.0]: https://github.com/peterstorm/fugue/releases/tag/v0.7.0

## [0.6.0] — 2026-11-10

### Added

- **Budget capability.** `budget` is the seventh built-in capability. Its
  read-only `spent()` and `remaining()` views expose settled spend and
  admission-safe projected headroom. `fixedBudgetCapability` is available from
  `@fuguejs/framework/testing`.
- **File spend store.** `@fuguejs/framework/file` exports
  `createFileSpendStore`, a digest-addressed, locked, atomic whole-snapshot
  persistence surface for host spend-ledger adapters.

### Changed

- **Breaking (source):** `BaseNodeContext` / explicit `NodeContext` literals now
  require `budget: null` when no budget capability is wired. Prefer
  `makeNodeContext`, whose `NodeContextInit.budget` remains optional.
- **Breaking (source):** a `CapabilityHandle<K>` whose registered client extends
  `LlmClient` must declare `clientKind: "llm"` and a `pricingModel` policy.
  Fixed policies require a smart-constructed, non-empty `LlmModelId`.
  Non-LLM handles cannot declare these fields, and mixed LLM/non-LLM registry
  unions are rejected. An augmented LLM subtype must additionally provide a
  declarative string-keyed `runScopedOperations` alias map. The host interprets
  that map into a frozen run-scoped facade, so adapter code cannot retain a boot
  client and bypass the shared Run Spend Authority.
- **Breaking (source/wire):** `Spend` now carries `usage: "known" | "unknown"`.
  Unknown usage is durable and absorbing; token/USD admission fails closed,
  while call-only ceilings remain evaluable.
- **Breaking (source):** `Spend`, `MicroUsd`, and `UnpricedModels` are opaque
  smart-constructed values. Spend arithmetic saturates at
  `Number.MAX_SAFE_INTEGER` so overflow fails closed instead of poisoning or
  creating budget headroom.
- **Breaking (source):** every broker capability value is a tagged `llm` or
  `non-llm` binding. Scoped LLM bindings always carry `runScopedOperations`;
  augmented clients cannot omit their aliases, narrow a standard operation's
  contract, or promise a narrower alias result. `MintingAuthority` requires its
  host-owned LLM meter, making broker-without-meter wiring unrepresentable.
  Untagged and over-delivered runtime values are rejected before merge.
- **Breaking (source):** directly annotated `NodeDef` values now default their
  capability generic to `readonly []`; only capabilities named by an explicit
  requirement tuple are non-null in `run`.
- **Breaking (configuration):** Azure hosts must set `AZURE_OPENAI_MODEL` to the
  underlying pricing SKU separately from the arbitrary
  `AZURE_OPENAI_DEPLOYMENT` routing alias.
- **Breaking (source):** `withRetryLimits` now returns a typed `Result` and is
  exported from the executor surface. Every retry override re-enters
  `validateDagShape`; the unchecked `DagDef` brand constructor is no longer
  exported, and validated DAGs snapshot caller-owned node data before branding.

### Fixed

- Malformed provider cache parts can no longer exceed inclusive `tokensIn` and
  bypass token budgets; violations settle as durable unknown usage.
- Metered LLM requests now parse required runtime fields and hostile tool arrays
  before admission, so malformed model values cannot reach provider egress or
  throw during post-provider settlement.
- Redis spend appends atomically saturate cumulative axes at
  `Number.MAX_SAFE_INTEGER`; resumed runs remain readable after overflow and
  match memory/file ledger semantics. Every transaction on the shared command
  connection now serializes behind active WATCH state, so checkpoint commits
  cannot clear an append's conflict guard and cause durable undercounting.
- HTTP hard deadlines include context construction, and late successful effects
  are diagnosed after a terminal 408.
- Redis spend retention now outlives shorter checkpoint TTLs for resumable HITL
  runs, with real-Redis transaction coverage.
- Successful provider results are parsed as complete own-data `LlmResponse`
  envelopes before settlement. Their already schema-parsed output is preserved
  exactly, so transforming schemas are never applied twice by spend authority.
- Listener-stop and hostile Keycloak diagnostic failures can no longer abort
  later teardown or escape typed Result boundaries.
- Run-start authority snapshotting now fences its `node.requires` iteration, so
  a hand-assembled `DagDef` carrying a hostile `requires` is refused on
  `runDag`'s Result channel instead of escaping as an uncaught exception. The
  broker is never consulted for such a run.
- Tool schema rejections report the offending path and the actual reason
  (`request.tools[i].inputSchema …`) instead of a fixed
  `must expose safeParse` message.
- A non-terminal `retrying` or `awaiting-human` phase reaching the terminal
  handler now attributes its invariant-violation error to the node it parked
  on rather than to the executor.
- `emitHumanIntervention`'s missing-`nodeDef` branch now fences its log and
  node-error emission the way the sibling confidence-extract branch does. The
  timestamp is produced by calling `nowFn()` as an argument, so a hostile clock
  threw *before* the observer dispatch's own guard could see it and escaped the
  module's fail-closed contract; the typed `Err` is now always authoritative.
- **Host:** an open circuit breaker now answers with its own `circuit-open`
  HostError instead of reusing `dag-disabled`. The two are both 503 but mean
  different things — disabled is administrative and cannot be waited out, an
  open circuit clears after its cooldown — and clients previously could not
  tell them apart. `Retry-After` is now derived from the DAG's effective
  `resetTimeoutMs` / `CIRCUIT_BREAKER_COOLDOWN_MS` (rounded up, 1s floor)
  instead of a hardcoded 30s that was simply wrong whenever the cooldown was
  configured otherwise.
- Every positive priced call consumes at least one micro-USD; positive overflow
  saturates, so sub-micro calls and infinity cannot create budget headroom.
- Metered LLM requests, fixed pricing policies, node requirements, broker
  claims, and invocation origins are parsed into immutable snapshots before
  crossing authority seams. Caller aliases, malformed discriminants, and
  stateful accessors cannot make provider egress differ from pricing or identity
  authorization.
- Host shutdown and every post-acquisition boot abort attempt all teardown
  steps and preserve primary plus cleanup failures instead of reporting
  incomplete cleanup as success.
- Unknown errors must satisfy the complete `FrameworkError` variant parser;
  known discriminants with missing payload can no longer select retry or
  authorization handling.
- Hostile request-body, confidence-extractor, checkpoint-inspection, logger, and
  wrapped-cause values preserve their original typed failure boundaries.

[0.6.0]: https://github.com/peterstorm/fugue/releases/tag/v0.6.0

## [0.5.1] — 2026-08-24

### Fixed

- Release CI now installs the Redis binary required by the BullMQ integration
  test before running the publish gate. The v0.5.0 workflow stopped before
  publication, so `0.5.1` is the first npm release containing the changes
  described below.

[0.5.1]: https://github.com/peterstorm/fugue/releases/tag/v0.5.1

## [0.5.0] — 2026-08-24

### Added

- **File-backed durable runtime.** The dependency-free
  `@fuguejs/framework/file` subpath now provides an append-only event journal,
  checkpoint projection, durable `JobLike`, freshness index, atomic file
  operations, and crash-safe resume with checkpoint/log agreement proofs.
- **Durable HITL execution fencing.** Run leases, execution generations,
  notification delivery, creation intents, and freshness completion state are
  persisted so retries, reroutes, replacement workers, and expired slices fail
  closed without losing progress or duplicating acknowledged writes.
- **Production adapter capabilities.** The host can wire Microsoft Graph
  document access with optional path resolution, Oracle thin-mode access, and
  reusable HTTP authentication through the lockstep adapter packages.

### Changed

- Checkpoint, witness, freshness, and execution identifiers use stricter branded
  and correlated types across persistence boundaries.
- Multi-tenant host registration, purge, worker lifecycle, diagnostics, and
  timeout cleanup now enforce tenant ownership and preserve typed failure
  outcomes under hostile infrastructure behavior.

[0.5.0]: https://github.com/peterstorm/fugue/releases/tag/v0.5.0

## [0.2.0] — 2026-06-14

### Breaking

- **No node implicitly receives the DAG input (C0).** A node with zero incoming
  edges is now rejected by `defineDag` unless it is a *source node*. Previously
  the first/root/classifier node silently received the DAG request; that implicit
  wiring is gone — the request flows only along explicit edges.

  **Migration** — for a root node that consumes the request (a fetch/transform/
  LLM node), add an explicit edge from the `DAG_INPUT` sentinel:

  ```ts
  import { DAG_INPUT } from "@fuguejs/framework";

  defineDag({
    nodes: { "fetch-crm": fetchCustomer, /* … */ },
    edges: [
      { from: DAG_INPUT, to: "fetch-crm" }, // ← feed the request explicitly
      { from: "fetch-crm", to: "extract-features" },
      // …
    ],
  });
  ```

  For a root that consumes *nothing* (a pure data source), build it with
  `createSourceNode` (or declare `"$input"` via `defineSources`) instead. The
  validator's error message names the offending node and both remedies.

### Added

- **Source nodes & `$input` edges (C0).** `createSourceNode` for roots that need
  no DAG input, the `DAG_INPUT` (`"$input"`) edge sentinel, and the `defineSources`
  shape helper.
- **`Clock` capability (C2).** A first-class injected clock (`systemClock` /
  `fixedClock`) so nodes read time through a capability instead of ambient `Date`.
- **`fugue new` scaffold (C3).** Generates a lint-clean DAG (`dag.ts`, `fugue.yaml`,
  `README.md`, optional prompts/) for each shape, with `--llm` and `--review`
  variants. Plus `fugue lint` / `describe` / `capabilities`.
- **First-class human-review gates (ADR-0060).** `createHumanReviewNode` and
  `withHumanReview` declare an HITL gate that suspends the run for an approve /
  reject / approve-with-edit / reroute decision, resolved by the host's durable
  HITL engine (async HTTP API + in-Teams Bot Framework approval transport). The
  gate prompt is a branded `NonEmptyString` — a blank prompt is unrepresentable.
- **Identity-scoped capabilities.** Per-identity capability scoping via Keycloak
  token exchange, JWT validation, and LLM metering across host and framework.
- **Lint checks & golden examples.** Fan-in-key-mismatch and shape-helper
  advisories; golden example DAGs `08`/`09`/`10`.

### Fixed

- **BullMQ event-log dedup now matches ADR 0014 (last-seen-only).** The BullMQ
  adapter's `appendEvent` scanned the last 8 stream entries for a matching
  `dedupKey`; ADR 0014 specifies dedup against the *most recent* entry only
  (`XREVRANGE +/- COUNT 1`). The deeper scan wrongly dropped a legitimately
  recurring transition key and diverged from the in-memory backend. Now depth-1,
  consistent across both backends.

[0.2.0]: https://github.com/peterstorm/fugue/releases/tag/v0.2.0

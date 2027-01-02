# @fuguejs/framework

DAG-shaped, durable runtime for LLM-bearing workflows. See [`docs/adr/`](../../docs/adr/) for the decision record; this file is a reference for the public surface exported from `src/index.ts`.

## Docs

Authoring guidance ships in this package, version-locked to the code — read it
straight from node_modules/@fuguejs/framework/docs/:

- [`docs/llm-dag-authoring.md`](./docs/llm-dag-authoring.md) — the primary authoring reference (node factories, constructors, `Result`, the `fugue` CLI). Start here.
- [`docs/examples/`](./docs/examples/) — runnable, lint-tested golden DAGs, one per shape. The canonical copy-paste source.
- [`docs/dag-type-system.md`](./docs/dag-type-system.md) — the type-system guarantees behind `defineDag`.
- [`docs/adapter-authoring.md`](./docs/adapter-authoring.md) — writing a capability adapter.

The `fugue` CLI (`bin/fugue.ts`) runs `lint <file>`, `check [dir]` (the lint over every `dag.ts` under a directory, one JSON report, exit 1 when any fails), `describe`, `capabilities`, `snapshot`, `diff`, `visualize` and `compose`. `fugue check` skips `node_modules` and version-control directories (ADR-0149).

The barrel is deliberately narrow. Anything not listed below is an internal detail — import from the concrete file path if you have a documented need (tests do this routinely), but treat that as a private contract subject to change without a major bump.

## Adding to the public surface

Before re-exporting a new symbol from `src/index.ts`:

1. Does an external consumer need it, or can it stay private? Default to private.
2. Is it durable across the next refactor, or is it the current shape of an internal? Internals churn.
3. Does it widen the framework's API contract — i.e., would a rename break a downstream consumer? If yes, name it deliberately.
4. Cite an ADR or plan section in the inline comment near the export.

The framework has no external consumers as of 2026-05-11; the surface is at its narrowest. Resist growing it.

## Authoring surface

Types and entry points that workflow authors touch.

### `src/types/`

- `DagDef`, `DagDefInput`, `EdgeDef`, `EdgeDefInput`, `EdgeDefRawInput`, `Predicate` — the validated DAG shape and edge-predicate vocabulary (ADR 0015, ADR 0016).
- `NodeDef`, `NodeKind`, `NodeRetryConfig`, `NodeHumanReviewConfig` — ordinary callable node authoring contract; `NodeDef.kind` excludes `map`.
- `MapNodeDef`, `DagNodeDef` — a map has a visible immutable `mapping` descriptor and no `run`; `DagNodeDef` is the ordinary-or-map union used by DAG constructors/runtime dispatch.
- `WidthFrom`, `MaxWidth`, `MapIndex`, `MappedItems`; `widthFrom` / `asWidthFrom`, `maxWidth` / `asMaxWidth`, `mapIndex` / `asMapIndex`, `resolveMappedItems` — bounded fan field/index parsing.
- `CheckpointWriter`, `MappedChildScope` — write-only output port: `write(runId, nodeId, value, scope?)`. Mapped child calls carry frozen `{ mapNodeId, index, executionEpoch }`; ordinary root calls omit scope. This is separate from readable fan completions in `Checkpointer`. The host wires none; see [host addresses](../host/docs/writing-dags.md#mapped-execution-and-durable-addresses).
- `Capability`, `BaseNodeContext`, `NodeContext`, `TypedNodeContext`, `NodeContextInit` — capability-typed `NodeContext`. Declare `requires` on a `NodeDef` and the `ctx` parameter is typed accordingly — `requires: ["llm"]` yields `ctx.llm: LlmClient` (non-null).
- `ClockCapability` plus the `systemClock` / `fixedClock` constructors — the `clock` capability (`requires: ["clock"]`); `fixedClock` pins time for deterministic tests, `systemClock` is the production default.
- `RunId`, `NodeId`, `DagId` plus the `runId`, `nodeId`, `dagId` smart constructors — branded identifiers; raw strings cross the boundary at the entry points (`defineDag`, `makeNodeContext`, `runDag`) and become branded once.
- `ContextCacheAdapter`, `CacheLookup`, `PromptAccess`, `Logger`, `Tracer` — pluggable seams.
- `ObserverEvent` (and the per-event types `RunStartEvent`, `NodeStartEvent`, `NodeEndEvent`, `NodeSkippedEvent`, `NodeErrorEvent`, `SubSpanEvent`, `RunEndEvent`, `RouteDecidedEvent`, `NodePrunedEvent`, `WitnessCapturedEvent`, `WriteAttemptedEvent`, `FreshnessViolationEvent`, `HumanInterventionEvent`), `SpanKind` — the typed event envelope flowing through the `Observer` interface (which lives under `src/observer/`).
- `Result`, `Ok`, `Err`, `ok`, `err`, `isOk`, `isErr`, `andThen`, `andThenAsync`, `map`, `mapAsync`, `mapErr`, `unwrapOr`, `fold`, `orElse`, `tryCatch`, `tryCatchAsync`, `sequenceFirst`, `sequenceAll`, `tap`, `tapErr` — the Either shape used everywhere errors are returned (no exceptions across module boundaries). (`unwrap` is available via direct path import for tests but intentionally excluded from the barrel.)
- `FrameworkError` (re-exported from `src/types/errors.ts`) — discriminated error union.

Internal inference helpers (`ConsistentNodes`, `OutputOf`, `OutputsByNodeId`, `NodesRecord`) live with the mutually dependent DAG/map types in `src/types/dag.ts` and are intentionally absent from the main barrel. The former types/dag-internals.ts module was removed, not aliased.

### `src/executor/`

- `defineDag`, `defineDagFromArray`, `DagDefinitionError` — type-driven DAG constructor(s) with `outputNodeId` enforcement.
- `defineSources`, `SourcesDagConfig` — constructor for source-rooted DAGs; validates fan-in keys against source-node ids at definition time.
- `validateDagShape`, `recordFromNodeArray`, `withRetryLimits` — pure validation utilities. `withRetryLimits` returns `Result<DagDef, FrameworkError>` and re-enters the same parser, so unknown node IDs and invalid counts cannot launder the validation brand.
- `runDag`, `RunOptions` — execution entry points. To resume from a checkpoint, pass `resume: { runId, checkpoint }` with the run's original input (a checkpoint holds node outputs only) and `ctx.runId` as the `runId`; another id is refused. Always route through the durable state machine (ADR 0021). `RunOptions` includes `jobLike`, `onHumanReview`, `onBackground`, `retryLimits`, and the ADR 0019 routing advisory toggle `suppressRoutingWarnings`. (`onTrace` is available on `RunOptions`.)

### `src/nodes/`

Built-in node factories (each declares its capability `requires`):

- `createFetchNode`, `FetchNodeConfig`
- `createSourceNode`, `SourceNodeConfig` — a root node that takes no DAG input (`z.void()`), for DAGs that begin from sources rather than `$input`
- `createTransformNode`, `TransformNodeConfig`
- `createMapNode`, `MapNodeConfig` — one outer node applying a prepared child DAG over a bounded array, up to `childConcurrency` children at once (default 1, capped by the host), then gathering through a typed reducer in index order. Requires `checkpointer`; use it through a DAG, never `.run`. See [mapped execution](./docs/llm-dag-authoring.md#createmapnode--runtime-width-fan-out).
- `createHumanReviewNode`, `HumanReviewNodeConfig`, `HumanReviewConfig`, `withHumanReview`, `HUMAN_REVIEW_TEXT_LIMIT` — human-in-the-loop gates (ADR 0060). `createHumanReviewNode` is a typed passthrough that pauses for a decision; `withHumanReview(node, { prompt, decideWithinMs?, show? })` gates any existing node. `show(output)` is an optional pure output-to-text function: the host makes the text once when the gate parks and stores it with the review's opening, so every transport, page and `GET /runs/:runId/review` show the same text (cut at `HUMAN_REVIEW_TEXT_LIMIT`, 4,000 characters, for a card) while the whole output stays reachable; a throw or non-string falls back to JSON (ADR 0148). A gated node routes the run to the durable state machine (host supplies `RunOptions.onHumanReview`, which receives `show` when declared).
- `createLlmNode`, `LlmNodeConfig`
- `createLlmWithToolsNode`, `LlmWithToolsNodeConfig`
- `createGuardrailNode`, `GuardrailNodeConfig`, plus the `GuardrailResult` / `GuardrailSkipped` / `GuardrailValidated` / `GuardrailCheck` shapes
- `createEvalJudgeNode`, `EvalJudgeNodeConfig`, `EvalJudgeNodeDef`, `EvalJudgeResult`, `EvalJudgeResponse`, `EvalJudgeResponseSchema`, `toEvalJudgeResult`
- `JUDGE_SYSTEM_FRAME`, `generateDefaultRubric`, `resolveRubric`, `assembleJudgeUserMessage` — prompt-assembly helpers for custom judge nodes.

### `src/llm/`

- `LlmClient`, `LlmRequest`, `LlmResponse`, `SendWithToolsRequest` — client contracts.
- `AnthropicLlmClient`, `OpenAILlmClient` — production clients. Both map provider-specific rate-limit errors to `Err({ kind: "transient" })`.
- `FakeLlmClient` plus `FakeResponseProvider`, `FakeToolUseTurn`, `FakeFinalTurn`, `FakeWithToolsScript` — deterministic test client.
- `ToolDef`, `AnyToolDef`, `tool`, `assertValidToolName`, `ensureToolNames`, `ensureToolEffects`, `dispatchToolCallsWithSpans` — typed tool-call surface (ADR 0012, ADR 0140).
- `withLlmSpan`, `withToolSpan`, `setLlmUsageAttributes`, `setToolIoAttributes`, `LlmSpanMeta`, `ToolSpanMeta` — span helpers for custom LLM integrations.
- `computeCostUsd`, `PRICE_TABLE` — cost-attribution utilities.

### `src/prompts/`, `src/cache/`

- `FilePromptRegistry`, `PromptRegistry`, `PromptEntry`, `computePromptHash` — filesystem-backed prompt registry.
- `Cache` interface plus `InMemoryCache`, `RedisCache` — node-output cache backends.
- `stableHash` — deterministic structural hash used by the cache layer.

### `src/observer/`

Domain event bus (typed). Tracing-specific concerns (OTel exporters, span helpers) live in `src/tracing/`:

- `Observer` interface plus `NoopObserver`, `RecordingObserver`.
- `BufferedObserver`, `computeRunSummary`, `dispatchEvent`, `RunSummary`, `AggregateCounters` — durable summary + dispatch helpers.
- `PersistencePolicy` plus the policy combinators `alwaysOn`, `errorOnly`, `ratio`, `hadRetry`, `anyOf`, `allOf`, `custom`.
- `TailSamplingProcessor` — span tail-sampling (forwards to `src/tracing/`).
- The `OBSERVER_STRICT` env toggle rethrows synchronous observer throws in tests; async (Promise-returning) observer rejections are only logged, in strict mode too.

### `src/tracing/`

- `TracingConfig`, `TracingHandle`, `initTracing` — OpenTelemetry SDK wiring; `contentFilter` decides what text the exporters may see.
- `MlflowOtlpExporter`, `createMlflowExporter`, `MlflowOtlpExporterConfig` — MLflow-shaped OTLP exporter.
- `enrichLlmSpan`, `EnrichLlmSpanOpts` — span-enrichment helper.
- Re-exports from `semantic-conventions.js` — GenAI/MLflow attribute keys.

### `src/checkpoint/`

- `Checkpointer` interface plus `RunMeta`, `NodeState`, `RunState`, `InMemoryCheckpointer`, `RedisCheckpointer`. Both backends enforce framework-version stamping on resume — see the §"Versioning" section — and the `checkpoint-expired` / `checkpoint-corrupt` / `checkpoint-version-mismatch` error kinds.
- Mapped fans reject every nonempty loaded `corruptNodeAddresses`, including unrelated/old-epoch keys, opaque digest filenames and zero width, before fan work. Adapters still warn/drop; public `runDag` preserves the original cause in `retry-exhausted` with `rootErrorKind: checkpoint-corrupt`. No automatic destructive cleanup: inspect/repair storage and rerun, rather than treating corrupt work as a healthy miss. See [mapped recovery](./docs/llm-dag-authoring.md#createmapnode--runtime-width-fan-out).
- `dagFingerprint`, `FRAMEWORK_VERSION` — byte-stable DAG hash and the version constant stamped into checkpoint meta. It covers topology only.
- `resumeContractHash(dag)` — hash of everything whose change refuses a resume (topology, schemas, gates, resources, mapped children). Stamp it as `RunMeta.dagFingerprint` when you drive a `Checkpointer` yourself; switching to it refuses runs stamped with another hash, so let those finish first. Durable runs through `runDag` compare field by field instead and name what changed ([ADR-0116](../../docs/adr/0116-one-behaviour-manifest-decides-what-a-changed-dag-may-resume.md)); a pure enum widening (at the top level or nested) is recorded with `widening: "enum"` and does not refuse or mark stored outputs outdated ([ADR-0149](../../docs/adr/0149-host-dx-wire-contract-ceremony-free-boot-and-widened-enums.md)). `fugue diff` makes the same comparison before a deploy ([ADR-0120](../../docs/adr/0120-a-dag-version-is-compared-with-the-deployed-one-before-the-deploy.md)).
- `compositeNodeKey`, `parseCompositeNodeKey`, `DEFAULT_NODE_NAMESPACE`, `CompositeNodeKeyOpts`, `ParsedCompositeNodeKey` — unchanged named exports. The pure implementation now lives in `src/shared/composite-node-key.ts`; `src/checkpoint/index.ts` re-exports it. No forwarding implementation remains at the former checkpoint source path.

## State-machine kernel (durability core)

NFR-021. The kernel is the foundation of the runtime; most callers reach it via `runDag`.

- `Machine<S, E, C>`, `Executor<S, E, C>`, `JobLike<S, E, C>`, `RecordedEvent`, `recordedEvent`, `RunOptions`, `TraceEvent`.
- `runStateMachine` — the kernel loop. Append, transition, persist, repeat. Idempotent under crash + resume via deterministic dedup keys (ADR 0014).
- `RecordedEvent` envelopes are branded: `recordedEvent(recordedAtMs, event, opts?)` mints one, and only minted envelopes are unwrapped by `replayEvents`; a raw event whose payload looks like an envelope reaches the machine unchanged (ADR 0153).
- `createInMemoryJob`, `InMemoryJob`, `InMemoryJobOptions` — non-durable `JobLike` for in-process runs.
- `replayEvents`, `replayEventsUntil`, `replayEventSlice` — pure folds for testing and forensic replay. `replayEvents` accepts raw events or `RecordedEvent` envelopes; `replayEventsUntil` and `replayEventSlice` take envelopes.
- `toJson`, `fromJson` — documented serialization helpers for custom `JobLike` backends.

The transition primitives (`handleWaveDone`, `handleNodeFailed`, `advanceToNextWave`, `computeBackoffMs`, ...) and `serializeValue`/`deserializeValue` are intentionally not re-exported — they are internal to the kernel.

## DAG runtime

The compilation layer between `DagDef` and the kernel.

- `DagPhase`, `DagEvent`, `DagMachineContext`, `HumanAction` — the kernel's `S`, `E`, `C` for a DAG plus the human-action shape (`approve` / `reject` / `approve-with-edit`).
- `dagTransition` — pure transition function for the DAG machine.
- `compileDagToMachine` — `DagDef` → `Machine<DagPhase, DagEvent, DagMachineContext>`.
- `buildDagExecutor` — the `Executor` side: takes a `DagPhase`, runs the wave, returns a `DagEvent`.
- `topoSort` — wave decomposition utility (re-exported from `src/shared/`).
- `runDagStateful`, `runDagAsWorkerJob`, `DagRunOpts` — direct kernel-mode entry points. `runDag` is the recommended entry; these exist for callers that want kernel control.

## Queue layer

Transport-agnostic durable-queue contract.

- `QueueBackend`, `QueueHandle`, `WorkerHandle`, `MarkerStore`, `DeadLetterNotifier`, `DeadLetterOpts`, `EnqueueOpts`, `QueueOpts`, `WorkerOpts`, `EventLogOpts` — backend contract.
- `attachDeadLetterHandler` — DLQ wiring; rethrows on notifier failure.
- `createInMemoryBackend`, `adaptInMemoryJob`, `createInMemoryMarkerStore`, `InMemoryBackend` — in-process backend.

## Queue-BullMQ adapter

- `createBullMQBackend` — production backend. `close()` resolves on clean shutdown and throws an `AggregateError` whose `errors` array carries the individual close failures on partial shutdown.
- `defaultStreamKey`, `adaptBullMQJob`, `AdaptBullMQJobOpts` — `JobLike` adapter; uses Lua-script atomic dedup.
- `createRedisMarkerStore`, `createRedisStreamReader`, `EventLogReader` — Redis-backed marker + event-log readers.

## Scheduler

NFR-021. Transport-agnostic cron scheduler (the BullMQ-or-other binding is the caller's concern; `scheduler/**` is forbidden from importing `queue-bullmq/**` by `src/scripts/check-imports.ts`).

- `TaskConfig`, `TaskRegistry`, `RegistryDiff`, `CatchUpDecision` — scheduler types.
- `decideCatchUp` — pure decision helper for missed cron fires.
- `CronScheduler`, `CronSchedulerOpts`, `createCronScheduler` — scheduler factory. Exponential backoff on consecutive failures.
- A cron expression is read in the process's time zone. `H` stands for a time chosen from the task's id, the same in every process (ADR-0125).

Internals (`hasCycle`, `diffRegistry`) are not re-exported.

**Single-process constraint.** `resolveDependents` reads the process-local `activeRegistry` to look up downstream task configs when a parent fires. Multi-process deployments must either co-locate the scheduler with workers (so every node sees the same registry) or provide a shared `TaskRegistryStore` port — not yet implemented. See `docs/plans/2026-05-12-pass-4-followups.md` for the deferred work.

## NodeContext helpers

- `makeNodeContext` — capability-validated `NodeContext` constructor; declares which fields are present and which are typed-out.
- `consoleLogger`, `noopTracer`, `noopObserver` — always-present-default implementations of the non-capability seams.

## Boundary rules

Enforced by `src/scripts/check-imports.ts` and `src/__tests__/boundary-imports.test.ts`:

- `state-machine/**`, `dag-runtime/**`, and `scheduler/**` must not import `bullmq` / `ioredis` / `queue-bullmq/**`. Transport adapters live in `src/queue-bullmq/`; the kernel and scheduler stay transport-agnostic.
- `dag-runtime/**` must not import from `executor/**`. The reverse direction (`src/executor/` → `src/dag-runtime/`) is allowed: `src/executor/` is the public-API wrapper around the runtime.
- Pure-core modules (`state-machine/**`, `src/dag-runtime/transition.ts`, `src/dag-runtime/retry-policy.ts`, `src/dag-runtime/wave-resolution.ts`, `src/dag-runtime/human-resolution.ts`, `src/dag-runtime/machine.ts`) must not import `@opentelemetry/*`. Tracing belongs to the imperative shell.
- `shared/**` must not import `@opentelemetry/*`, `observer/**`, or `tracing/**`. Telemetry-aware helpers (`run-node.ts`, `node-span.ts`) moved into `src/dag-runtime/` during pass 3 — the only legitimate consumer. The two NodeContext-stub constructors (`src/shared/defaults.ts`, `src/shared/make-node-context.ts`) are exempted by `scopeExcludes`.

Adding a new layer? Add a rule. Adding a cross-layer import? It will fail CI.

## Public surface

- `@fuguejs/framework` — the recommended consumer barrel: `runDag`, observer/tracing init, node-authoring types.
- `@fuguejs/framework/advanced` — kernel-mode entry points (`runDagAsWorkerJob`, `runResumableDagJob`, `compileDagToMachine`, `buildDagExecutor`, `dagTransition`, `topoSort`, and the DAG persistence helpers) for callers building custom machines on top of the framework. Reaching for these is a deliberate choice; the main barrel keeps them off the surface. `runDagStateful` is deliberately on neither barrel — import it directly from `src/dag-runtime/run-dag-stateful.ts`, or prefer `runDagStatefulOutcome` / `runResumableDagJob` for suspendable runs.
- `@fuguejs/framework/bullmq` — the BullMQ transport adapter (`createBullMQBackend`, `adaptBullMQJob`, `createRedisMarkerStore`, `createRedisStreamReader`). Pulls in the optional `bullmq` / `ioredis` peer deps; isolated off the main barrel so transport-agnostic consumers stay clean.
- `@fuguejs/framework/redis` — Redis-backed durable adapters (`RedisCache`, `RedisCheckpointer`, `RedisFreshnessIndex`). Requires the optional `ioredis` peer dep.
- `@fuguejs/framework/testing` — stable import path for test tooling (`FakeLlmClient`, `createFakeHttpCapability`, and `crashMatrix`, which kills a run at every durable write, resumes it and reports what the DAG does not survive, and `replayRun`, which tries a changed prompt or model on a recorded run).
- `setFrameworkLogger(...)` / `setFrameworkTracer(...)` — host-injectable logger + OTel tracer seams. Defaults are `console.*` and `trace.getTracer("fugue-framework")` respectively, matching prior behaviour; tests typically pass recording stubs.

## State-Transition Observability

Fugue implements Level 3 observability: for any production failure, a single event-log query answers *why the system believed the next step was safe*. Five primitives close the gap between "what happened" and "why it was believed safe":

1. **Side-effects taxonomy** — every node declares `none`, `reads`, `writes`, or `external-call` with a resource identifier. Required field on `NodeDef`. An effect also declares an `idempotencyKey`, which the node reads as `ctx.idempotencyKey`, or why it is `safeToRepeat`.
2. **Bucketed confidence** — routing decisions carry colocated evidence: upstream output, confidence bucket (`high`/`medium`/`low`/`unknown`) with declared source, and per-predicate evaluation results.
3. **Freshness witness contract** — `reads` nodes emit version witnesses; `writes` nodes declare which witness they're conditioned on; framework detects stale-read→write skew and emits `FreshnessViolationEvent`.
4. **Human intervention telemetry** — `HumanInterventionEvent` captures what the human saw (confidence, side-effects, freshness state) alongside what they decided.
5. **MLflow tag promotion** — all signals promoted to filterable MLflow tags (`mlflow.route.*`, `mlflow.freshness.*`, `mlflow.human.*`, `mlflow.side_effects`).

See [`docs/observability/state-transitions.md`](../../docs/observability/state-transitions.md) for worked examples, dashboard queries, and node-author patterns.

## Contributor verification

From the repository root, `bun run verify` is the canonical contributor gate. It invokes this package's own `typecheck` script, which checks both `src` and the published `bin/fugue.ts` CLI through `tsconfig.bin.json`, then invokes this package's test script as one of all 12 workspace test scripts. The root gate also checks repository-owned verification scripts and shipped documentation.

For focused iteration only:

```bash
(cd packages/framework && bun run typecheck)
(cd packages/framework && bun run test)
```

These package-only commands are narrower than the repository gate. Redis suites can skip when `REDIS_URL` is absent. Full verification requires an authorized, ACL-capable disposable test server plus a local `redis-server` executable; server authentication is optional policy, while the canonical guide and CI deliberately prove password authentication. See [`../../CONTRIBUTING.md`](../../CONTRIBUTING.md). The gate never owns or stops the server supplied by the contributor.

## Test conventions

- Redis-gated tests use `process.env.REDIS_URL` to skip cleanly during focused runs; the root verification preflight fails closed instead of accepting that skip.
- Property tests use `fast-check`.
- Boundary lints (`check-imports`) run in `bun run check`.

## Versioning

`FRAMEWORK_VERSION` (in `src/checkpoint/fingerprint.ts`) is stamped into every checkpoint meta row by `Checkpointer.write` and verified by `Checkpointer.read`. A mismatched value on resume returns `Err({ kind: "checkpoint-version-mismatch" })` rather than corrupting state silently. Bump it whenever validation, retry, or output-coercion semantics change. A changed DAG is a separate check: see "Changing a DAG while runs are parked" in the [authoring guide](./docs/llm-dag-authoring.md). ADR 0017 records the `"1"` → `"2"` bump and ADR 0153 records the `"2"` → `"3"` bump for branded `RecordedEvent` envelopes; the enforcement mechanism itself lives in `src/checkpoint/checkpointer.ts`.

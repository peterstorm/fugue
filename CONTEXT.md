# Fugue — Context & Ubiquitous Language

## Project Identity

**Fugue** is a DAG-shaped, durable runtime for LLM-bearing workflows. It provides
typed orchestration of multi-step AI pipelines with crash-resume, human-in-the-loop
gates, freshness-aware state management, and production observability.

## Ubiquitous Language

### Core Execution

| Term | Definition |
|------|-----------|
| **DAG** | A directed acyclic graph of nodes connected by edges. The unit of orchestration. |
| **Node** | A single computation step with typed input/output schemas, a declared side-effect profile, and a capability set. Ordinary callable steps are `NodeDef`; `DagNodeDef` is the ordinary-or-map dispatch union. |
| **Map Node** | One node in the immutable outer topology, with one gathered output. `MapNodeDef` has a visible immutable `mapping` descriptor and no `run`; its type fixes non-source/checkpointer/write/no-confidence policy, while DAG parsing rechecks forged values against the exact captured policy. Typed constructors restrict literal `widthFrom` values to array-valued input keys; dynamic strings and parsed proofs retain runtime checks. The root runtime dispatches its prepared child DAG over a bounded array (ADR-0086), running up to its **Effective Concurrency** of children at once under whole-fan **Projection** (ADR-0090; see *Map Fan Scheduling & Budget Admission*). The default **Child Concurrency** of 1 keeps it sequential. In `AuthoredDag`, `map` is a node kind embedded in an existing static structure—not a `DAG_SHAPES` member—and carries a direct array `widthFrom`, positive `maxWidth`, inline static child, and collect-only gather. `createCollectMapNode` atomically issues that gather's output schema, reducer and truthful describe metadata; the token is identity-bound to that exact schema/reducer set, so transplanted provenance fails DAG validation. A fan completion retains the child DAG result before map-level adaptation, so fresh and replayed values each cross `childOutputSchema` exactly once; `collectedItemSchema` separately validates already-parsed `ChildOut` in final/root-checkpoint output. Its reducer, output-schema parser, and final runtime result all return the same frozen null-prototype dictionary with a frozen result array. Ordinary prototype-name members are typed as gathered-array-or-undefined and never inherited as callables. Arbitrary reducers use `createMapNode` without claiming authored collect provenance. |
| **Mapped Child Execution** | A child invocation through the root-owned execution seam, not a new root Run. It shares the root RunId, authority and resources while exposing the child's structural DagId; it owns a private local job, never the root durable JobLike or root lifecycle hooks. |
| **Mapped Child Scope** | Frozen `MappedChildScope { mapNodeId, index, executionEpoch }` supplied to actual child `CheckpointWriter.write` calls. The host encodes the real child NodeId with namespace=mapNodeId, index, attempt=executionEpoch under the root tenant/DAG/Run prefix. Root writes have no scope. |
| **Fan Completion** | A successful child output acknowledged through the readable `checkpointer` capability at `dag@<mapNodeId>@<index>@<executionEpoch>`. Lookup and save use the current persisted parent epoch. Same-generation retry/replacement reuses acknowledged indices; reroute cannot reuse the previous generation. Separate from the host's write-only child output records, and from the fan's **Refusal Seed** (`fan-seed` namespace). |
| **Edge** | A connection between nodes. Three kinds: `unconditional`, `conditional` (with a predicate), `default` (fallback when no conditional matches). |
| **Wave** | A set of nodes at the same topological depth that can execute concurrently. The DAG is compiled into an ordered sequence of waves. |
| **Run** | A single execution of a DAG with a specific input. Identified by a `RunId`. |
| **Phase** | The current state of a run: `pending`, `running`, `retrying`, `awaiting-human`, `suspended`, `retrying-hook`, `parked`, `succeeded`, `failed`. `parked` is a durable, non-terminal halt on a caller-classified node failure (`DagRunOpts.parkOn`, ADR 0096): a resume re-runs the wave without spending the retry budget. A resume that halts again in the same phase repeats the prior state key; the **Transition Ordinal** (not the phase) keeps each re-halt its own transition with its own event dedup key. Only a resumable entry over a durable job surfaces either halt as a pause; every other entry fails the run closed. |

### State Machine Kernel

| Term | Definition |
|------|-----------|
| **Machine** | A generic state machine: `transition(state, event, context) → (state, context)`. |
| **Executor** | An async function that observes the current phase and produces the next event. Lives in the imperative shell. |
| **Transition** | A pure function that computes the next (phase, context) from (phase, event, context). No I/O. |
| **JobLike** | Durable job handle: `data` and `updateData` over a `KernelCheckpoint`, `updateProgress`, `appendEvent`. Backed by in-memory, BullMQ+Redis, or the file backend (`@fuguejs/framework/file` subpath). |
| **KernelCheckpoint** | What every `JobLike` persists after a transition: `{ state, context, transitions }` (`packages/framework/src/state-machine/types.ts`). |
| **Transition Ordinal** | `TransitionOrdinal`: how many transitions a run has committed, persisted with every checkpoint (`packages/framework/src/state-machine/transition-ordinal.ts`, ADR 0014). A parsed brand, a non-negative safe integer. On read, one parser (`parseCheckpointTransitions`) serves every adapter: an absent field (a checkpoint written before ordinals) reads as 0, and a present invalid one is refused. On write it is required: no checkpoint writer accepts a checkpoint without it. Each event's dedup key is derived from the prior checkpoint's ordinal, the prior state key and the event type (`transitionDedupPreimage`, digested by `sha256DedupKey` in `packages/framework/src/dag-runtime/dedup-key.ts`), so a crash between append and checkpoint re-derives the same key while no two transitions of a run, in any slice, share one. The file backend resumes at the log's length, not the checkpoint's ordinal (ADR 0077). |
| **Job Seed** | `JobSeed` (`packages/framework/src/state-machine/job-seed.ts`): what a `JobLike` adapter (`createFileJob`, `createInMemoryJob`) starts from. Either a fresh `{ state, context }`, which starts at the genesis ordinal and may not carry one, or `{ resumed: checkpoint }`, whose ordinal is required. A resumed run therefore cannot silently restart at genesis. |
| **Checkpoint** | A persisted snapshot of node outputs for crash-resume. |
| **Node State Record** | A persisted checkpoint node record whose `nodeId` and `completedAt` grammar `parseNodeStateRecord` has proven, with `output` still in its stored form; JSON backends use it as the node state, the file codec decodes the output first (`packages/framework/src/checkpoint/checkpointer.ts`). |
| **Fingerprint** | A content-hash of DAG topology + predicate versions. Detects shape drift between checkpoint write and resume. |
| **FrameworkVersion** | Content-hash of the framework's runtime semantics (validation, retry, coercion). Resume rejects checkpoints from a different version to prevent silent behavioral drift. |

### Type Safety

| Term | Definition |
|------|-----------|
| **Branded ID** | `RunId`, `NodeId`, `DagId` — string newtypes with compile-time brands. Only smart constructors or `__brand` escapes produce them. |
| **Checkpoint identifier ownership** | The `Checkpointer` port is typed with branded identifiers end-to-end (`saveNode(runId: RunId, state: NodeState)`, `NodeState.nodeId: NodeId`, `RunMeta.dagId: DagId`) — `state.nodeId` is the ONE node address source, so a mismatched key/state pair is unrepresentable. Adapters KEEP runtime re-validation: a brand bypass is possible, and the file backend re-validates for path safety (NFR-010). `DagId` is the stricter domain (no `:` — Redis key-namespace escape). `DagDefInput.id` is `string` at the authoring surface; the parser issues branded `DagDef.id: DagId`. |
| **Corrupt Checkpoint Address** | A dropped per-node checkpoint entry’s discriminated address: `{ kind: "node-key", nodeKey }` when a stored node key is recoverable, or `{ kind: "digest-filename", fileName }` when only the file address is known. `RunState.corruptNodeAddresses` never erases this distinction. |
| **Required Corruption Observability** | Persisted Checkpointer adapters must emit a warning before reporting a corrupt-entry drop as successful. `reportCorruptCheckpointEntry` owns the policy: a logger failure becomes typed `cache-error(load)` for both Redis and file; it never rejects raw or disappears. |
| **Result\<T, E\>** | Either-style type: `Ok<T>` or `Err<E>`. No exceptions cross module boundaries. |
| **FrameworkError** | Discriminated union of 32 error kinds (`FRAMEWORK_ERROR_KINDS` is the runtime-enumerable authority; this count is descriptive), exhaustively formatted via `formatFrameworkError`. The framework owns `PersistedFrameworkErrorSchema`, the loose exhaustive wire parser composed by persistence adapters; unknown exception boundaries admit an error only when that parser accepts the complete selected variant, never from `kind` alone. |
| **Capability** | A resource a node requires. Derived from `keyof CapabilityRegistry`. Built-ins: `"llm"`, `"cache"`, `"prompts"`, `"judgeLlm"`, `"http"`, `"clock"`, `"budget"`. Extensible via module augmentation (ADR-0051). Validated at run start before any node executes. |
| **CapabilityRegistry** | Extensible interface mapping capability names to client types. Adapter packages augment it via `declare module "@fuguejs/framework"`. |
| **CapabilityHandle\<K\>** | Runtime lifecycle wrapper: `{ name, client, connect?, close?, healthCheck? }`. A handle whose registered client extends `LlmClient` also requires `clientKind: "llm"` and a `pricingModel` policy (`request` or composition-owned `fixed` with a branded non-empty `LlmModelId`); an augmented LLM subtype additionally requires a declarative, string-keyed `runScopedOperations` alias map whose operations are bidirectionally contract-compatible with the standard surface. Mixed LLM/non-LLM registry unions, narrowed operation promises, and symbol aliases are unrepresentable in both boot and scoped broker bindings. The host interprets that data into a frozen run-scoped facade whose provider operations all delegate through the metered standard surface. |
| **AdapterFactory\<K, C\>** | `(config: C) => CapabilityHandle<K>`. Standard factory shape for adapter packages. |
| **HttpCapability** | Built-in capability for HTTP API calls. Returns `Result`, validates responses against Zod schemas. |
| **ClockCapability** | Built-in `"clock"` capability. Nodes read time through `ctx.clock` instead of ambient `Date`; `systemClock` is the production default, `fixedClock` pins time for deterministic tests. |
| **ValidatedNodeContext** | Phantom-branded `NodeContext` proving capability validation passed. Only `validateCapabilities` can produce it. |
| **AuthoredDag** | Closed authoring-direction DAG value issued only by `parseAuthoredDag` / `parseAuthoredDagJson`. Successful parsing owns and recursively freezes the complete data graph before branding it, so the validation proof cannot be invalidated by later type-correct mutation. Deterministic scaffolds remain importable and lintable, but untouched fetch/source/transform body regions return a typed unimplemented error rather than fabricated successful data. Their `$fugue` namespace is used by machine-owned factories and exposes `ok`/`err`/`frameworkError` inside editable bodies, so completing every body needs no integrity-hashed import edit and creates no dead failure import. Every authored DAG name, child DAG id, node id, and structural reference shares the runtime identifier maximum, so the parser-issued proof cannot later fail module construction on identifier length. Derived prompt identities remain literal while `<name>.txt` fits one portable filesystem component; overlong ordinary and mapped-child logical names retain a readable prefix plus the full SHA-256 of the unabridged identity, making every accepted scaffold materializable without sacrificing deterministic collision resistance. Compose collaborator rejections are rendered through total diagnostics, so arbitrary thrown JavaScript values settle in the typed draft-preserving outcome rather than replacing the primary failure. |
| **DagDef** | Immutable branded DAG issued only by `validateDagShape`, with a branded DagId and `DagNodeDef` nodes. The trust boundary captures the raw DAG envelope and each nested node policy once; validation and final freezing consume that exact parser-owned capture, so stateful accessors cannot substitute retry or confidence policy after proof. It snapshots requirement/retry arrays, edges, predicate metadata, judge arrays (including owned frozen evaluator entries/configs, criteria arrays and rubric records), and retry limits before branding; retry overrides re-enter the same parser. Caller retry-override accessors/proxy traps and opaque source-schema probes are exception-contained and become node-attributed validation `Err` values. Map descriptors capture child/schema/reducer/width configuration; child eligibility is checked against the exact owned execution snapshot as well as bounded early observations. Opaque schemas/functions remain captured references, not recursively cloned or fingerprinted implementations. |

### Routing & Confidence

| Term | Definition |
|------|-----------|
| **Predicate** | A function-based routing condition on a node's output, with a label, version, and optional `minConfidence` gate. |
| **Confidence** | A branded value: `{ bucket, source, raw? }`. Never a bare number. Framework routes on bucket ordering, never compares raw values. |
| **ConfidenceBucket** | Semantic level: `"high"`, `"medium"`, `"low"`, `"unknown"`. Ordered for predicate gating. |
| **ConfidenceSource** | Provenance: `"self-reported-bucket"`, `"self-reported-numeric"`, `"logprob"`, `"classifier-probability"`, `"ensemble-agreement"`, `"heuristic"`. |
| **Decision** | The result of evaluating all outgoing predicates from a node: chosen targets, pruned targets, default-taken flag, and evidence. |
| **Evidence** | Colocated with every routing decision: upstream output, confidence, per-predicate results, timestamp. |

### Freshness & Witnesses

| Term | Definition |
|------|-----------|
| **Side-Effect Profile** | Declared on every node: `"none"`, `"reads"`, `"writes"`, `"external-call"`. Determines freshness tracking behavior. |
| **Witness** | A token asserting the version of a resource at a point in time: `{ kind, resource, value }`. |
| **Freshness Violation** | Detected when a write's `conditionedOn` witness has been superseded by a later write to the same resource. Its event derives the resource solely from `conditionedOnWitness.resource`; no duplicate resource field can drift. |
| **FreshnessIndex** | Port interface for witness tracking. Conflict lookup and durable logical-write acknowledgement are separate questions: `findConflict` selects the latest write, while `hasRecordedWrite` addresses `(runId, nodeId, executionEpoch, newWitness)` even after supersession. Three adapters: `InMemoryFreshnessIndex` (single-process), Redis-backed (distributed), file-backed (digest-addressed singletons, `@fuguejs/framework/file` subpath). |
| **Freshness Completion Proof** | Durable set of node IDs whose post-wave freshness bookkeeping completed. It is distinct from node outputs because output persistence can precede witness emission; retries and replacement workers use this proof to emit only genuinely outstanding bookkeeping. |
| **Freshness Execution Epoch** | Durable non-negative generation stamped onto every write witness. Bookkeeping retries preserve the epoch; each valid HITL reroute increments it before replacement work executes, so a same-valued re-execution is distinct from an ambiguously acknowledged retry. The parent's persisted `freshnessExecutionEpoch` also supplies fan-completion `attempt` and mapped child write scope; it is not a retry counter or input hash. |
| **`checkFreshness` (batch)** | The same stale-read rule in BATCH form over an event log. Off the runtime path — used for post-hoc forensics and as the differential oracle a property test checks `InMemoryFreshnessIndex` against, so the rule cannot drift between the two implementations. Not exported from the package barrel. |

### Human-in-the-Loop (HITL)

| Term | Definition |
|------|-----------|
| **Human Review Gate** | A node declares `humanReview: { prompt }`. The prompt is parsed once as a `NonEmptyString` and remains non-blank through compiled context, durable gate phases, resume parsing, and worker outcomes. After execution, the run pauses in `awaiting-human`. |
| **HumanAction** | The reviewer's response: `"approve"`, `"approve-with-edit"`, `"reject"`, `"reroute"`. |
| **HumanInterventionEvent** | Phase 4 capstone: first-class telemetry capturing the full decision context (confidence, side-effects, prior witnesses). |
| **Run Owner Team** | Immutable resource owner captured from the registered DAG when a durable HITL run is accepted. Historical status, approval authorization, and review routing use this persisted team; later DAG reassignment/removal cannot transfer access. |
| **Run Lease** | Runtime-authenticated, run-bound worker ownership capability. One composition-owned authority exposes separate issuer and verifier capabilities backed by a private WeakMap: the queue receives only issuance, stores receive only verification, and another authority cannot recognize or reissue the lease. The Redis owner token is absent from the value; every HITL checkpoint/status write proves issuance and atomically verifies the hidden token, while renewal failure aborts the active slice. |
| **Run Execution Fence** | Opaque, run-bound generation capability for one deadline-bounded HITL slice. Redis stores its unguessable token under a millisecond-TTL key; checkpoint commit atomically requires both the live Run Lease token and the live execution token. A write admitted before timeout but reaching commit afterward therefore fails closed, and a replacement slice invalidates stale in-flight writes by publishing a new generation. |
| **Pending Review Delivery** | Durable gate-notification state: `notification-required` until delivery succeeds, then atomically `notified`. Failed delivery remains retriable and cannot produce a suspended but unnotified run. Team-routed delivery fails closed when the Run Owner Team has no stored conversation; it never falls back to another/default channel. |
| **Run Publication Uncertainty** | A conservative accepted creation outcome used when Redis metadata acknowledgement is lost and exact removal/absence cannot be proved. Acceptance requires either published metadata or a confirmed **Run Creation Intent** in the active index, so wakeup/reconciliation can always reconstruct the queued run. |
| **Queued-Run Admission** | The per-tenant HITL queue-depth policy, resolved once when the run service is constructed: `unlimited` (no ceiling; active runs are never counted) or `bounded` (ceiling, tenant, parsed Retry-After) (`packages/host/src/hitl/service.ts`). |
| **Run Lock Claim** | Outcome of a wakeup's single-flight lock attempt: `acquired` (holds the lease token) or `deferred` (another worker holds it and the wakeup was re-enqueued) (`packages/host/src/hitl/adapters/run-queue.ts`). |
| **Run Creation Intent** | A losslessly serialized Redis checkpoint envelope containing the initial lifecycle metadata and framework checkpoint. It starts as a non-runnable preparation; only an explicitly promoted recovery intent may substitute for missing metadata after an ambiguous publication acknowledgement. |

### Multi-Tenant Lifecycle

| Term | Definition |
|------|------------|
| **Tenant Purge Lease** | Runtime-proven reservation of one exact deregistration tombstone. The registry refuses revival/reconfiguration while the lease is active; only its holder may hard-delete after all idempotent footprint steps succeed. Partial failure releases the lease but retains the tombstone for retry. |
| **Tenant-Owned Root** | A canonical filesystem path rooted at the tenant-id namespace: `fsRoot` is `/srv/<tenantId>` or a descendant; `dagsRoot` is `/dags/<tenantId>` or a descendant. Registration rejects host paths, aliases, and sibling-tenant roots before either recursive purge or DAG discovery can receive them. |
| **Worker Table** | The supervisor's per-tenant worker bookkeeping (`packages/host/src/supervisor/lifecycle/worker-table.ts`): worker states, the sticky watched-tenant set and restart budgets, changed only through named operations and keyed by each state's own tenant. `reserve` accepts only a `spawning` state, claims its tenant's slot synchronously before any await, and refuses while the tenant's entry still holds a process; `release` drops it before a worker is signalled; a watched tenant is never unwatched. |
| **Worker Lifecycle Decisions** | The pure core of the worker lifecycle (`packages/host/src/supervisor/lifecycle/worker-lifecycle-decisions.ts`): spawn clearance (a tenant whose worker still holds its socket — live or draining — cannot get a replacement until it exits), when a drain is overdue for a hard stop, the spawn env, the crash-restart budget, the registry record a worker state persists as, how a re-adopted record resumes and the pure state it lands as, and the signal plan (and orphan risk) for each stop reason. |
| **Spawn Env** | The per-tenant env overrides a worker spawn carries: the tenant's `extraEnv` with the Redis ACL credential, `FUGUE_MAX_QUEUED_RUNS` and `DAGS_LOCAL_PATH` laid over it (`composeSpawnEnv` in `packages/host/src/supervisor/lifecycle/worker-lifecycle-decisions.ts`). |
| **Tenant Config Fault** | The typed invariant a tenant config body violates (empty team, empty or non-tenant-owned fsRoot/dagsRoot, empty Keycloak client, empty agent client id, invalid admission limits), produced by `parseTenantConfig` (`packages/host/src/supervisor/registry/tenant-registry.ts`) and rendered by `describeTenantConfigFault`: as `tenant-config-invalid` (a client error) at the config-body boundary (`parseTenantConfigBody`), and as `config-invalid` at the `tenantConfig` boundary. |

### Observability

| Term | Definition |
|------|-----------|
| **Observer** | Single-method interface: `observe(event: ObserverEvent): void`. 16 event types via discriminated union. |
| **ObserverEvent** | Union of: `run-start`, `node-start`, `node-end`, `node-skipped`, `node-error`, `sub-span`, `run-end`, `route-decided`, `node-pruned`, `witness-captured`, `write-attempted`, `freshness-violation`, `human-intervention`, `fan-start`, `fan-projection`, `fan-refused`. The three fan events are additive and outside the C=1 equivalence trace (ADR-0090). |
| **BufferedObserver** | Accumulates per-run events, applies tail-sampling persistence policy, emits `RunSummary`. |
| **PersistencePolicy** | Combinable predicates (`alwaysOn`, `errorOnly`, `ratio`, `hadRetry`, `anyOf`, `allOf`, `custom`) that decide whether a run's events are flushed to the exporter. |
| **Tracer** | OTel trace interface. Carries infrastructure telemetry (latency, token costs) — separate from Observer domain events. |

### LLM Token Usage & Prompt Caching

**Two different caches, and the distinction is load-bearing.** The `cache` capability is fugue's own **Response Cache** — it stores a node's parsed *output* keyed by cache key + prompt fingerprint, and a hit means no LLM call happens at all. The **Prompt Cache** below is the *provider's*, stores a request *prefix*, and a hit still makes the call — it just bills most of the prompt at a tenth of the rate. They are independent: a run can hit both, either, or neither.

| Term | Definition |
|------|-----------|
| **Token Usage** | The four figures every LLM call reports: `tokensIn`, `tokensOut`, `cacheWriteTokens`, `cacheReadTokens`. One value type (`packages/framework/src/types/token-usage.ts`) shared by `LlmResponse`, the error `usage` field, the tool loop's cross-turn accumulator, span enrichment, cost and the host meter. Combined with `addUsage` (a monoid over `NO_TOKENS`). |
| **`tokensIn`** | ALL prompt tokens — uncached + cache-write + cache-read — normalised across providers. Anthropic reports its `input_tokens` as the UNCACHED REMAINDER and is summed; OpenAI's is already inclusive and passes through. The uncached remainder is DERIVED (`uncachedInputTokens`), never stored, so `total !== sum(parts)` is unrepresentable. |
| **Prompt Cache** | The provider-side cache of a request prefix. A prefix match over the rendered `tools → system → messages` order: any byte change in the prefix invalidates everything after it. Distinct from the Response Cache (see above). |
| **Prompt Cache Policy** | What the caller declares is stable: `none` \| `static-prefix` \| `conversation`. `conversation` is available only on a tool-loop request — a single-shot call has no second turn to read what the first wrote, so asking for it is a compile error. Opt-in everywhere; omitted ≡ `none` ≡ byte-identical to a pre-caching request. |
| **Cache Breakpoint** | A `cache_control` marker ending a cacheable prefix. The framework derives placement from the policy (ADR-0081); callers never place one. `static-prefix` emits one (end of system, which caches the tool specs with it); `conversation` adds a ROLLING one on the latest turn, applied to a copy on the way to the wire so the stored history never carries it. Provider cap: 4 per request; fugue emits at most 2. |
| **Cache TTL** | `"5m"` (the provider default, expressed by omitting `ttl`) or `"1h"`. Sets the write premium: 1.25x and 2.0x of the base input rate. Reads are ~0.1x either way, so `5m` breaks even at two requests and `1h` at three. |
| **Inert Cache Policy** | A call that DECLARED a policy and came back reporting neither a write nor a read. The provider caches nothing and raises nothing when the prefix is below the model's minimum cacheable size (512–4096 tokens, model-dependent) or when a volatile byte breaks the prefix match, so the pipeline warns once per node and stamps `ai.prompt_cache.effective=false` on the span. "Caching is on" and "caching is working" are different claims. |

### LLM Spend & Budgets

**A budget is denominated in what a run COSTS, not in how many tokens it moved.** Prompt caching severed the link between the two: a cache read bills at 0.1x and a write at 1.25–2.0x, so runs with identical `tokensIn` can differ by better than an order of magnitude in money (ADR-0082).

| Term | Definition |
|------|-----------|
| **Spend** | What a run has consumed, on every axis a ceiling can limit: `tokens` (all trustworthy reported wire traffic, both directions), `calls` (delegated LLM attempts settled by the Run Spend Authority — success, typed failure, malformed return, or throw; a `sendWithTools` loop is ONE), `usd`, and monotone usage knowledge (`known` \| `unknown`). A settled attempt with no trustworthy usage records one call and explicit unknown usage; known figures remain lower bounds. Call ceilings remain evaluable, while token/USD admission fails closed. Combined with `addSpend`, a commutative monoid over `NO_SPEND`; unknown usage absorbs. `packages/framework/src/types/spend.ts`. |
| **MicroUsd** | Non-negative safe-integer 1e-6 USD, branded. What ceilings compare against; raw USD floats stay display-only. Every positive call rounds upward to at least one micro-USD; positive infinity/overflow and addition/projection saturate at `Number.MAX_SAFE_INTEGER`. Positive billable cost therefore cannot disappear or create budget headroom. |
| **PricedSpend** | `priced` \| `unpriced`. The framework's deeply frozen, readonly `PRICE_TABLE` is the single pricing authority shared by pre-call admission and `spendOfCall`; tenant/DAG code cannot mutate it. It is hand-maintained, so cost is not always knowable, and zero cannot mean "unknown". `unpriced` ABSORBS under `addSpend` and carries offending model names plus `knownMicros` as a lower bound. |
| **Ceiling** | One limit, on one axis: `tokens` \| `calls` \| `usd`. |
| **Ceilings** | A run's declared limits: non-empty, at most one per kind, canonically ordered (`usd` first). Produced only by `ceilings()`, which collapses duplicate kinds to their MINIMUM — so composing a DAG's limits with a caller-supplied set is the same operation as construction, and relaxing a limit is not expressible. "No budget" is spelled `undefined`, never an empty list. |
| **Breach** | Why a run may not make another call: `reached` (a ceiling was met), `unpriced` (a USD ceiling cannot be evaluated because a model has no price), or `unknown-usage` (token/USD usage cannot be trusted). Variants correlate their observation unit with the ceiling: USD observations are `MicroUsd`; token/call observations are counts. |
| **Basis** | `settled` (spend the provider has reported) or `projected` (settled plus the reservation for admitted-but-unsettled concurrent calls). Carried on every `Breach`, so the figure in a refusal and the reason for it can never disagree. |
| **Reservation** | The in-flight accounting that bounds concurrent overshoot: `inFlight` (count of admitted, unsettled calls) x `maxObservedCall` (the per-axis learned estimate). Counted rather than summed, because `Spend` cannot be subtracted honestly once an `unpriced` call is in it. |
| **Run Spend Authority** | The one mutable accounting cell for an execution slice. Main `llm`, `judgeLlm`, every boot-scoped `clientKind: "llm"` capability, and every broker-delivered tagged LLM share its meter, reservations, ledger, logs, and Budget Capability. The metered boundary parses one frozen own-data request snapshot for both pricing and provider egress. Broker values form a closed `llm | non-llm` binding ADT; node requirements, broker claims, invocation origins, and each binding's pricing policy are parsed into composition/run-owned immutable snapshots before use. Every delivered key must be present in both requirement snapshots. Every scoped LLM carries a required declarative alias map, so stateful requests, caller aliases, malformed origins, broker mutation, over-delivery, untagged clients, and missing augmented aliases fail before provider/context authority can drift. Fixed bindings reject a conflicting request before egress and settlement prices the effective model. Azure routing deployment names remain separate from these underlying pricing-model SKUs. |
| **Budget Capability** | Seventh built-in capability. Read-only `spent()` returns settled spend; `remaining()` returns fresh, deeply frozen admission-safe projected headroom (`settled + inFlight × maxObservedCall`). Available headroom carries a `unit` discriminant: token/call amounts are numbers; USD headroom is branded `MicroUsd`. An unpriced USD projection is explicit domain data, never zero. |
| **Spend Ledger** | Per-run spend persistence seam keyed by `runId`. The Run Spend Authority is authoritative WITHIN an execution slice; the ledger carries spend BETWEEN slices. Restart durability is an adapter fact (`metadata.durability`): memory is process-local, authoritative file/Redis adapters survive restart. Additive appends are never retried or automatically replayed after ambiguous acknowledgement; production ioredis disables `autoResendUnfulfilledCommands` (ADR-0083). |
| **Spend Record** | The Redis ledger's ONE-hash encoding: `micros`/`tokens`/`calls` numeric fields plus reserved `$usage:unknown` and `$unpriced:<encoded-model>` marker fields. One optimistic `WATCH`/`MULTI` transaction reads and saturates numeric axes at `Number.MAX_SAFE_INTEGER`, then queues markers first, numeric replacements cost-first, and one hash expiry; only proven `EXEC null` conflicts retry. Every `MULTI`/`EXEC` sharing the command connection, including checkpoint/retention commits, enters the same local serializer so no unrelated transaction can consume connection-scoped WATCH state; cross-process writes remain conflict-detected by Redis. One strict `HGETALL` rejects unknown/malformed fields and preserves canonical model sorting. A checkpoint transaction writes the checkpoint with its DAG TTL and refreshes spend to the longer of checkpoint and authoritative resumable-run retention, so HITL state cannot outlive accounting. |
| **Execution slice** | One `createNodeContextForDag` → run → settle cycle. A resumable run has several: it parks for a human decision and resumes into a FRESH NodeContext. Every per-context thing (the meter, the decorator) restarts; only what the ledger holds carries over. |
| **Fail closed** | A `usd` ceiling against unpriced spend ALWAYS breaches; a malformed limit clamps to zero (granting nothing); a non-finite figure on either side of a comparison refuses. In every case the alternative reads as "unlimited". |

### Queue & Scheduling

| Term | Definition |
|------|-----------|
| **QueueBackend** | Port: `createQueue`, `createWorker`, `close`. Two adapters: in-memory, BullMQ. |
| **WorkerHandle** | `onFailed`, `onExhausted`, `onError`, `close`. Queue-level retry is distinct from DAG-level retry. |
| **Worker Registration** | One `createWorker` call on the in-memory backend: the processor plus the handlers registered on that handle. The handlers leave with it on `backend.close()`, `worker.close()` or a replacing `createWorker` (`packages/framework/src/queue/in-memory.ts`). |
| **Checked** | An accumulating CLI parse result: the parsed value, or a non-empty list of every problem found. Independent checks combine with `all`, which keeps argument order (`packages/framework/src/cli/arg-parsing.ts`). |
| **CronScheduler** | Drives periodic DAG runs via a registry of `TaskConfig` entries with cron expressions. |
| **DeadLetterNotifier** | Called when a job exhausts all queue-level attempts. |

### File-Backed Durable Runtime (`@fuguejs/framework/file` subpath)

The F6 feature (ADRs 0075–0080) adds a self-contained durable filesystem backend behind the dedicated `@fuguejs/framework/file` subpath: node built-ins only, no optional peer deps (FR-041).

| Term | Definition |
|------|-----------|
| **Event Log (file)** | The durable append-only journal: `events/NNNNNN-<digest>.json` records with contiguous 6-digit sequences and keyed/keyless digest addressing. The authoritative history (ADR-0076). |
| **Checkpoint Projection (file)** | The lagging `checkpoint.json` + per-node files under `<runId>/nodes/`. May lag the log inside the benign lag window; the log always wins on resume (ADR-0077). |
| **Append Lock** | The per-directory events/append.lock — a rename-born lock serializing the whole append transaction (list → dedup → sequence → commit) across processes (ADR-0078). |
| **Benign Lag Window** | The window in which the log holds records not yet folded into the checkpoint. Proved harmless by the resume agreement proof — never a corruption (ADR-0077). |
| **Resume Agreement Proof** | The pure `proveResumeAgreement`: full-replay vs checkpoint state-key comparison plus a single-pass strict-prefix scan (genesis included). Closed verdicts: agreement / benign lag / `checkpoint-missing` / `checkpoint-corrupt` (ADR-0077). |
| **Digest Addressing** | Record and node filenames are sha256 hex digests: keyed `sha256(dedupKey)` vs keyless `sha256(sequence ‖ eventJson)` — structurally disjoint by the `|` exclusion; 6-digit lexicographic sequence ceiling (ADR-0076). |
| **Composite Node Address** | `namespace@nodeId@index@attempt` checkpoint addressing with canonical folding; canonical IDs and composite keys are disjoint because `@` is outside the ID charset (ADR-0075). |
| **Freshness Singleton (file)** | Exactly one resource file, `<sha256(resource)>.json`: score-monotonic latest-conflict candidate (max `succeededAtMs`, Redis reverse-binary tie order) plus a TTL-bounded logical-write acknowledgement key set committed in the same atomic replacement. It uses a 24h lazy TTL and refresh-on-every-success (ADR-0079). |
| **File Spend Store** | High-level `@fuguejs/framework/file` store: one strict V1 whole-spend snapshot at `<sha256(runId)>.json`, serialized per run by the F6 lock and committed by atomic rename. The host's file Spend Ledger is a thin typed-error adapter over it. |
| **FileOperation** | The closed `cache-error` operation vocabulary of the file backend; every file failure is a typed `FrameworkError` whose operation comes from this set (ADR-0080). |

**Deepening-round decisions (2026-08-18).** The interface advisories deferred across review rounds 10–16 were adjudicated once, in a `packages/framework/src/file/` + `Checkpointer`-port deepening round (plan: `.claude/plans/2026-08-18-file-port-deepening-round.md`):

- **Identifier ownership (D1)** — the port re-typed to branded `RunId`/`NodeId`/`DagId` (see *Checkpoint identifier ownership* under Type Safety).
- **One truthful-branding path (D2)** — `checkpoint-write-failed` is constructed by ONE builder (`buildCheckpointWriteFailed`, `packages/framework/src/types/error-factories.ts`); the codec re-exports it. The per-backend error-KIND divergence documented in the port's mapping table is a deliberate ADR-0080 surface, not a mirror.
- **Composite-key error channels (D3)** — `parseCompositeNodeKey → … | null` is the read-side classifier over untrusted stored bytes; `CompositeNodeKeyOpts` makes namespace-only input unrepresentable for typed callers while `compositeNodeKey` retains a runtime invariant throw for forged input; the file boundary converts that to the port-level typed `Result`. The contract is pinned in the module header and ADR-0075.
- **Test-owned store (D4)** — `InMemoryCheckpointer` exposes no accessor to its internals; tests adopt a `Map` at construction (`testStore`) and seed stored records directly — the Redis-raw-set analog. Alias-ing the adapter's live internals is unrepresentable.
- **Depth ceiling is a grammar knob (D5)** — `MAX_SAFE_RECORD_DEPTH` (512) lives in the serializer grammar module (`packages/framework/src/state-machine/serialize.ts`), with the grammar it bounds. The two write-side FR-009 losslessness pre-scans (journal events, node outputs) keep their per-module pinned message corpora, but their accept/reject VERDICTS are pinned to agree on a shared hostile + safe corpus (`losslessness-parity.test.ts`) — drift fails the build.
- **Two clock domains (D6)** — the raw-ms guards (journal `recordedAtMs`, freshness `writtenAtMs`/`sinceMs`) are finiteness-only: the value is STORED as a raw number and consumed by arithmetic, so `Date` representability is out of domain. The ms→Date guards (both checkpointers' `readClock`, the codec serializers' timestamp checks) share ONE encoding, `isRepresentableTimestampMs` (`packages/framework/src/types/clock.ts`). `±1e300` is the discriminator row (raw-ms accepts, ms→Date rejects), pinned in `clock-parity.test.ts`.

**Plan decision codes.** The F6 plan's `AD-1`…`AD-6` codes — cited in `file/*` and `checkpoint/*` comments — map to the ADRs one-to-one:

| Plan code | ADR |
|-----------|-----|
| AD-1 | ADR-0075 — composite checkpoint node-key encoding |
| AD-2 | ADR-0076 — on-disk layout, digest-filename adaptation |
| AD-3 | ADR-0077 — resume agreement proof (carries the numbered proof steps) |
| AD-4 | ADR-0078 — journal single-writer contract and append serialization |
| AD-5 | ADR-0079 — file FreshnessIndex |
| AD-6 | ADR-0080 — failure surface |

(Other features' AD codes — e.g. the queue-bullmq/state-machine AD-3/AD-4 references — belong to their own spec's plan and are not part of this mapping.)

(FR/SC/NFR numbers in host-pod comments (`packages/host/src/supervisor/`) and app comments (`apps/customer-summary/src/`) cite their owning spec and are qualified in the code as `<spec> FR-xxx` — `multi-tenant spec FR-xxx` (2026-06-18 single-host), `observability spec FR-xxx` (2026-05-30 Foundry), `F6 spec FR-xxx`, `host spec FR-xxx` (2026-05-20), `ai-summary spec FR-xxx` (2026-04-28), `keycloak-entra spec NFR-xxx` (2026-06-16). The specs assign the same numbers to different requirements (e.g. multi-tenant FR-028 = audit records, F6 FR-028 = corrupt-node drop, observability FR-028 = off-critical-path export), so an unqualified number grep returns several meanings — the qualification in the comment is the disambiguation. A grouped citation takes one qualifier for the group: `(multi-tenant spec FR-032, SC-011)`.)

### Architecture Layers

| Layer | Imports From | Responsibility |
|-------|-------------|---------------|
| `packages/framework/src/types/` | Nothing | Domain types, branded IDs, discriminated unions |
| `packages/framework/src/shared/` | `packages/framework/src/types/` | Pure utilities (topo sort, validation, input assembly, composite node-address codec) |
| `packages/framework/src/dag-runtime/` | `packages/framework/src/types/`, `packages/framework/src/shared/` | Pure transitions + imperative execution shell; `park-verdict.ts` decides whether a failed wave parks (every failure non-retriable and held by the run's `parkOn` guard) or fails with its first hard failure (ADR 0096) |
| `packages/framework/src/state-machine/` | `packages/framework/src/types/` | Generic state machine kernel |
| `packages/framework/src/executor/` | `packages/framework/src/types/`, `packages/framework/src/shared/`, `packages/framework/src/dag-runtime/`, `packages/framework/src/state-machine/` | Public API (`defineDag`, `runDag`) |
| `packages/framework/src/llm/` | `packages/framework/src/types/` | LLM client implementations |
| `packages/framework/src/observer/` | `packages/framework/src/types/` | Observer implementations |
| `packages/framework/src/checkpoint/` | `packages/framework/src/types/`, `packages/framework/src/shared/` | Checkpoint persistence — in-memory + Redis adapter; named codec exports delegate to `packages/framework/src/shared/composite-node-key.ts` |
| `packages/framework/src/file/` | `packages/framework/src/types/`, `packages/framework/src/shared/`, `packages/framework/src/checkpoint/`, `packages/framework/src/state-machine/` | Durable file backend: event journal, checkpointer, freshness index, spend store, job, resume (subpath `@fuguejs/framework/file`) |
| `packages/framework/src/cache/` | `packages/framework/src/types/` | Response caching — in-memory + Redis adapter |
| `packages/framework/src/queue/` | `packages/framework/src/types/`, `packages/framework/src/state-machine/` | Queue abstractions |
| `packages/framework/src/queue-bullmq/` | `packages/framework/src/queue/`, `packages/framework/src/state-machine/` | BullMQ adapter |
| `packages/framework/src/tracing/` | `packages/framework/src/types/` | OpenTelemetry integration |

**Subpath exports.** The main barrel (`@fuguejs/framework`) is dependency-light. Adapters that pull heavy optional peer deps live behind dedicated subpaths so consumers who do not need them never load them:

| Subpath | Exports | Optional peer dep |
|---------|---------|-------------------|
| `@fuguejs/framework/redis` | `RedisCache`, `RedisCheckpointer`, `RedisFreshnessIndex` | `ioredis` |
| `@fuguejs/framework/bullmq` | BullMQ queue/worker adapters | `bullmq`, `ioredis` |
| `@fuguejs/framework/file` | File backend: journal, checkpointer, freshness index, job, resume | none (node built-ins only — FR-041) |

`check-imports.ts` enforces that `ioredis` is reachable only from `packages/framework/src/cache/redis-cache.ts`, `packages/framework/src/checkpoint/redis-*.ts`, and `packages/framework/src/queue-bullmq/`.

### Key Invariants

1. **No exceptions across module boundaries** — all errors are `Result<T, FrameworkError>`.
2. **Pure transition, impure execution** — `dagTransition` has no I/O; the executor owns all effects.
3. **Edges are the single source of truth** for topology (no `deps` field on nodes — ADR 0017).
4. **Predicates are never evaluated in the pure transition layer** — the executor pre-computes routing decisions and carries them on events (ADR 0029).
5. **Branded types prevent argument-swap bugs** — `RunId`, `NodeId`, `DagId` are incompatible at compile time.
6. **Capability validation happens once at root run start** — the bounded inventory includes outer nodes and each map's direct child nodes, even at zero width. Broker claims are snapshotted once per distinct capability. Child dispatch uses original base authority/origin/host meter and each child's own requirements, never hoisted map requirements or an inherited parent-scoped grant. Describe capabilities use the same bounded runtime inventory's sorted, deduplicated union; map `requires` remains checkpointer-only.
7. **Freshness is fail-closed** — extractor failures abort the wave; proceeding without witness data would allow stale writes.
8. **Pre-release: no backward-compat shims** — internal renames are first-class refactors, not aliased. No `@deprecated` re-exports for code that has not shipped. The agent identity redesign applied this rule to the identity path: the RFC 8693 user-token exchange, the SubjectTokenRegistry, the subject-token side channel, the legacy Keycloak broker and token endpoint, and the Entra WIF hop were deleted outright, not deprecated (ADR 0094). The INV-1 lint rule (`.claude/linter/rules/inv-1-no-rfc8693-token-exchange.json`) keeps the token-exchange grant out of production source.
9. **Clock guards follow the storage domain** — raw-ms values are finiteness-guarded only; ms→Date values are guarded for finiteness AND representability (`isRepresentableTimestampMs`). The two-domain split is a pinned invariant (`clock-parity.test.ts`), not a convention.

### Mapped execution limits (ADR-0086)

Nested maps, child `humanReview`, and child read/write freshness extractors are refused at construction and DAG snapshot parsing; ordinary reads/writes without extractors remain supported. Gather, then review at root level. Root preparation retains one clock/RNG/FreshnessIndex plus the original signal, clients, host prompt/cache closures and spend authority. Children emit node/domain events and spans but no observer root run-start/run-end; child judges finish in the foreground before fan completion acknowledgement. Root-only replay, retry overrides, human/commit/trace/classification hooks and background ownership do not flow into children.

Every nonempty loaded `corruptNodeAddresses` refuses mapped-fan replay/gather, metadata seeding, child execution, saves and reduction, even at zero width or for apparently unrelated/old-epoch keys and opaque digest filenames. File/Redis adapters still warn/drop; the stricter consumer preserves the address ADT and returns attributable `checkpoint-corrupt`. Public `runDag` preserves the original serialized cause in `retry-exhausted.lastError` with `rootErrorKind: checkpoint-corrupt` (default zero retries: one attempt). There is no automatic destructive cleanup: operators inspect/repair storage, then rerun, rather than treating corrupt acknowledged work as healthy missing work. Healthy prefixes are reused; genuinely missing indices execute.

The host `CheckpointWriter.write` rejects a requested runId differing from its bound run before scope/value observation, encoding, serialization, diagnostics or checkpoint/spend effects. Matching root/mapped writes retain their keys and retention policy; scope remains address data, not an unforgeable capability.

Cancellation prevents further child dispatch and reduction, including empty/final-index success; an already-completed child can still have its completion saved. Unacknowledged external effects may repeat after interruption. This contract adds neither recursive child fingerprints, indexed broker audit dimensions, nor root aggregation of child judge/guardrail metadata. Under ADR-0090, cancellation is one cause of a **Drain** (below).

### Map Fan Scheduling & Budget Admission (ADR-0090)

A map fan runs up to *C* children at once and is admitted against the run's budget as a **whole fan**, not one call at a time.

Concurrency here is **child-level**: children of one fan inside one run. It is a different thing from the **run-level** limits `MAX_GLOBAL_CONCURRENCY`, `DEFAULT_DAG_CONCURRENCY` and `fugue.yaml` `maxConcurrent`, which bound concurrent *runs*. Never call either one plain "concurrency" or `maxConcurrency`.

The decisions are made by one pure typed reducer, `fanStep` (LC-1, `packages/framework/src/dag-runtime/fan/fan-machine.ts`, phases `fan-dispatching | fan-draining | fan-done`). `run-mapped-fan.ts` interprets it.

| Term | Definition |
|------|-----------|
| **Child Concurrency** | The author-declared maximum number of one map fan's children in flight at once. Branded `ChildConcurrency` (positive safe integer), authored as `childConcurrency` on `createMapNode` / `createCollectMapNode` / AuthoredDag `map`, default `1`. Frozen on `mapping.scheduling` with the fan's estimator, and excluded from the DAG fingerprint. Invalid values are rejected at definition/load, naming the node and value. |
| **Fan Concurrency Cap** | The host operator's host-wide ceiling on every fan's Child Concurrency. Branded `FanConcurrencyCap`, configured as `FAN_CHILD_CONCURRENCY_MAX` (default `8`, `DEFAULT_FAN_CONCURRENCY_CAP`), and passed to the framework as `DagRunOpts.fanConcurrencyCap`. An invalid value fails host startup, naming the setting. It is not per-tenant and has no per-run override. `1` forces every fan sequential; it does not turn **Projection** off. |
| **Effective Concurrency** | *C* = `min(Child Concurrency, Fan Concurrency Cap)`: the fan's in-flight bound, never exceeded. When the authored value exceeds the cap, the fan is **clamped**: one `logger.warn` and one `fan-start{clamped: true}` event per fan start. For an unbudgeted fan at C=1, dispatch order, checkpoint calls, reducer input and errors are byte-identical to the pre-ADR-0090 sequential fan. A budgeted fan still applies **Projection** at C=1, so it may refuse earlier than the per-call meter alone would, and it then writes a **Refusal Seed** (ADR-0090 §10). |
| **Probe Batch** | The first `min(C, unreplayed)` dispatches of a fan that has no Refusal Seed. They are dispatched **without Projection**, because no Per-Child Estimate exists yet. Bounded by C × M plus the host per-call meter (the *probe carve-out*). Absent when a Refusal Seed exists for the epoch: then every dispatch is projected. |
| **Projection** | The admission check before every post-probe dispatch: `settled + remainingChildren × perChildEstimate` on each budgeted axis, read only from the existing `BudgetCapability.remaining()` headroom ADT. `remainingChildren` = width − successfully completed, so it includes in-flight slots and the slot about to start. Each headroom kind is handled differently: `available` axes are checked in their own unit; `unpriced` and `unknown-usage` are checked against the known lower bound (`lowerBound: true`); `unbudgeted` is never projected. The first breached axis in ceiling order is reported. Pure `project` in `packages/framework/src/dag-runtime/fan/projection.ts`. |
| **Per-Child Estimate** | The predicted spend of one more child, per axis, from the fan's **estimator**: `largest-seen` (default), `p50`, `p90` or `p95`. Percentiles use nearest-rank and fall back to largest-seen below 5 samples; seeded samples count. Its inputs are **spend samples**: the run-wide `spent()` delta between a child's dispatch and its settle (the *lifetime window*). That window never under-counts the child's true cost, but it over-counts under overlap (accepted cost: up to about (2C−1)×). **M** is the largest such sample in the fan. Every refusal and projection records `estimatorApplied`. |
| **Fan Budget Refusal** | The typed, distinct, non-retriable outcome `fan-budget-refused { nodeId; refusal: FanRefusal }`: Projection found that the remaining children cannot fit a ceiling. The `FanRefusal` record carries the axis and ceiling, per-child estimate, estimator applied, Effective Concurrency, completed (including drain completions) and remaining counts, `lowerBound`, the redeploy hint, and `scopePath` (`[]` until nested fans). It is constructed only by `frameworkError.fanBudgetRefused` (INV-2). When a Drain also observes child failures, the refusal is **attached** to `fan-child-failed { primary: lowest index, causes }`, never dropped. HTTP 429, same class as `llm-budget-exceeded`. Under largest-seen, post-refusal spend ≤ (C−1) × M. |
| **Refusal Seed** | The `FanRefusalSeed` (version 1: estimator, samples, estimate, ceilings in force, refusal) persisted per execution epoch on any refusal, at `fan-seed@<mapNodeId>@0@<executionEpoch>`. It is written through the fan's existing `checkpointer`, in a namespace disjoint from `dag`, with no grammar change. On resume it is evaluated **before any dispatch**: unless a ceiling was raised (only a DAG redeploy can do that), the refusal is **sticky**, with the same kind and 0 dispatches. After a raise the fan projects every dispatch with no Probe Batch. A reroute (new epoch) ignores it; a failed seed save fails closed. |
| **Cost Spike** | A child whose measured spend exceeds the Per-Child Estimate in force at its admission. Projection cannot foresee it; it is bounded **only by the host per-call meter** (FR-018 d). Without spikes, under largest-seen, post-probe dispatches never push spend past a ceiling (FR-018 b). Under a percentile estimator that property is best effort only. |
| **Drain** | What a fan does after a terminal child failure, a Fan Budget Refusal or an abort: no new dispatch, while every in-flight child finishes and its successful output is validated and saved (never cancelled; reused on resume). Precedence is child failure > refusal > abort. One failure alone returns the bare primary error, as at C=1. No partial result is reduced after a refusal or abort, and the interpreter never returns with a slot pending. |

### Host Layer (`@fuguejs/host`)

The host is the **imperative shell** that wires the framework into a production HTTP service.

| Component | Responsibility |
|-----------|---------------|
| `packages/host/src/domain/host-state.ts` | Pure state machine: booting → ready → syncing → degraded → draining → stopped |
| `packages/host/src/domain/registry.ts` | Immutable snapshot of loaded DAGs (frozen Map) |
| `packages/host/src/domain/concurrency.ts` | Pure acquire/release with branded tokens |
| `packages/host/src/domain/circuit-breaker.ts` | Pure closed/open/half-open state machine |
| `packages/host/src/domain/circuit-guard.ts` | Protocol-enforcing permit token (check→execute→mark) |
| `packages/host/src/domain/config.ts` | Zod-validated environment config with sensible defaults |
| `packages/host/src/domain/host-error.ts` | Discriminated union of host errors, exhaustively mapped to HTTP status via `httpStatusFor` |
| `packages/host/src/adapters/git-sync.ts` | Bun.spawn → git clone/pull/rev-parse with timeout |
| `packages/host/src/adapters/module-loader.ts` | Dynamic import + validation + prompt loading |
| `packages/host/src/adapters/node-context-factory.ts` | Constructs per-request NodeContext with DAG-namespaced keys |
| `packages/host/src/adapters/token-store.ts` | Redis-backed team token persistence |
| `packages/host/src/http/router.ts` | Hono app with route-level auth guards |
| `packages/host/src/http/route-step.ts` | `RouteStep<T>`, the HTTP layer's one short-circuit shape: a step's value, or the `Response` that already answers the request; a handler returns the first step's response that is not ok |
| `packages/host/src/http/run-authority-refused-response.ts` | The one rendering of `run-authority-refused{refusal}` on every HTTP surface (run start, `POST /runs/:runId/delegation`, the error handler): its status from CT-1's refusal table, its `{refusal}` details, and one server-side line, never a claim or token, for a refusal at 500 or above (IN-28) |
| `packages/host/src/sync/sync-loop.ts` | Timer-driven git poll + registry rebuild |
| `packages/host/src/lifecycle/startup.ts` | Boot sequence: Redis ping → clone → load |
| `packages/host/src/lifecycle/signals.ts` | SIGTERM/SIGINT → drain → exit, over an injected `ProcessSignalPort`; only a binary entrypoint registers it with the real process (`realProcessSignalPort`), so `createHost` and tests never install a process-wide listener or exit |
| `packages/host/src/lifecycle/redis-probe.ts` | Post-boot Redis liveness probe → degraded/recovered transitions |
| `packages/host/src/lifecycle/owned.ts` | `Owned<T>` one-shot ownership cell: a resource is released only by `take()`, so teardown cannot stop it twice; `set` refuses a cell that still holds one, so no resource is dropped unreleased |
| `packages/host/src/host.ts` | Top-level imperative shell wiring all subsystems; shutdown attempts every owned teardown step, rejects with an `AggregateError` when any step fails, and memoizes that terminal outcome for idempotent callers |
| `packages/host/src/main.ts` | Binary entry point (process signal handlers, process.exit, real Redis, real git) |

| Term | Definition |
|------|------------|
| **Host Runtime** | The live state a booted host shares with its router, sync loop, Redis probe and drain: the `HostState`, the concurrency state and the circuit-breaker table. Read and replaced while the host serves; never released. |
| **Host Resources** | Everything boot acquires (HTTP server, sync loop, Redis probe, signal handle, connected capabilities, the running HITL engine), one `Owned` cell each. Teardown and shutdown reach a resource only by taking it, so each is released at most once. |

**HITL subsystem (`packages/host/src/hitl/`).** Durable human-review suspend/resume (ADR-0060).

| Component | Responsibility |
|-----------|---------------|
| `packages/host/src/hitl/service.ts` | Suspend/resume orchestration: park a run, resolve a decision, resume execution |
| `packages/host/src/hitl/human-review-hook.ts` | Bridges the framework's `onHumanReview` hook to the durable run store |
| `packages/host/src/hitl/run-store-job.ts` / `packages/host/src/hitl/adapters/{run-queue,run-store,run-executor}.ts` | BullMQ-over-Redis durable run queue, store, and resume worker |
| `packages/host/src/hitl/identity.ts` | Resolves a Teams card clicker to the `TeamsApprover` it authorizes against; a run's own authority is the persisted Run Authority, never an identity projection |
| `packages/host/src/hitl/decision.ts` | Pure approval decisions (AD-9): authorization, the one whole decision value (approver included) written by one conditional create, the attempt's outcome and its `hitl-decision` audit |
| `packages/host/src/hitl/approval-display.ts` | Pure presentation of an approval's principals (FR-028): `approverDisplayOf` (an approver as the framework's `actor` shows it) and `describeActingPrincipal` (the principal a gated step acts as, on the review card). Kept apart from `decision.ts`, so wording and authorization policy change independently |
| `packages/host/src/hitl/run-status.ts` | LC-2 run-status reducer: `queued`, `running`, `suspended`, `awaiting-reauthorization`, `reauthorized`, `completed`, `failed`; terminal states accept only a byte-equal rewrite |
| `packages/host/src/hitl/adapters/webhook-notifier.ts` / `packages/host/src/hitl/adapters/bot/` | Teams approval transports — deep-link webhook and in-Teams Bot Framework cards |

**Identity-scoped capabilities (`packages/host/src/domain/`, `packages/host/src/adapters/`).** Per-agent Entra identity and per-capability authority mode (ADR 0093 per-agent Entra identity, superseding ADR-0055; ADR 0094 authority mode with no user exchange, partially superseding ADR-0056 and ADR-0058; ADR 0095 delegated continuation and run-bound custody; ADR 0096 the framework park seam). Every brokered credential is issued to the agent's own Entra identity. No user token is exchanged anywhere: the realm is asked only for the agent's own client_credentials assertion. Under the `app` mode the downstream principal is the agent identity and the human is recorded for attribution only. Under the `delegated` mode Entra authorizes the user through the agent identity (on-behalf-of).

| Component | Responsibility |
|-----------|---------------|
| `packages/host/src/domain/capability-catalog.ts` | The **Capability Catalog** (`CAPABILITY_CATALOG`, parsed once at boot by `loadCapabilityCatalog`): each brokered capability's authority mode and resource; the brokered-namespace rule; `authorityOf`, the INV-2 owner |
| `packages/host/src/domain/run-authority.ts` | Pure two-pass run-start planner (pass 1: every refusal that needs no signature check; pass 2: the delegated presentation's signature, claims and identity binding), the run's access and `routeRequirement`, the resume-slice drift check `checkAdmittedAuthority` (AD-12), and `planReauthorization` (AD-13) |
| `packages/host/src/domain/bound-authority.ts` | `boundAuthorityOf`, the one constructor of the `BoundAuthority` brand (IN-6): admission, establishment, re-establishment and every run-record reader bind an authority to its own run id through it. A leaf below `run-authority.ts` and `delegated-custody.ts`, so neither import cycles |
| `packages/host/src/domain/authority-legs.ts` | The identity topology: which legs are wired from their own keys (`planAuthorityLegs`, `mintLegsOf`, `delegationOf`, `brokeringOf`), and the delegated audience (`delegatedAudienceFor`, INV-5 owner) |
| `packages/host/src/domain/delegated-scope.ts` | `parseDelegatedScope`, the only `DelegatedScope` builder: the grammar of `DELEGATED_SCOPE`, the one OAuth scope a delegated user token must carry (`scp`) |
| `packages/host/src/domain/dynamics-org-host.ts` | `parseDynamicsOrgHost`, the only `DynamicsOrgHost` builder: `DYNAMICS_ORG_HOST` as a bare RFC 1123 host name, from which a `dynamics` capability's audience and Web API base (`https://<host>`) are built. Any other value is refused, never trimmed or repaired |
| `packages/host/src/domain/delegated-custody.ts` | Pure custody rules: the LC-1 custody machine (`absent`, `held`, `revoked{refused}`), the delegation window (INV-8: the run deadline is fixed at establishment), the custody binding and its AAD, and the redeem protocol |
| `packages/host/src/adapters/run-authority-wiring.ts` | `composeRunAuthorityWiring`: the one production composition of the identity subsystem, selecting HTTP or unwired adapters from one `mintLegsOf` and one `delegationOf` decision |
| `packages/host/src/adapters/fetch-identity-transports.ts` | `fetchIdentityTransports`: the production identity transports composed when `HostDeps.identityTransports` is unset (the form-POST token endpoints, the Graph transport, Entra's signing keys). Each resolves on a settled HTTP response and rejects on a transport fault, which the adapters above map to `unreachable` |
| `packages/host/src/adapters/run-authority-admission.ts` | `admitRunAuthority`: the HTTP boundary's admission (pass 1, the Entra signing-key check, pass 2), and the re-authorization verifier |
| `packages/host/src/adapters/run-authority-lifecycle.ts` | The one owner of a run's authority from establishment to release: releases custody at every run ending (INV-4), calls `capabilityAuthority.forRun` once per brokered bracket (INV-6), and re-establishes delegation on re-authorization (INV-7) |
| `packages/host/src/adapters/capability-authority.ts` | The mint path: the per-run broker `forRun` builds, routing by the run's access (`app` access cell, or the run's custody cell when `delegated`), the gate, and one audit record per decision |
| `packages/host/src/adapters/realm-assertion-mint-http.ts` | The agent's federation assertion: client_credentials as the agent's own realm client, `scope="entra-exchange <capability>"`, checked by `inspectFederatedAssertion` before any Entra egress |
| `packages/host/src/adapters/entra-agent-id-authority.ts` / `entra-app-registration-authority.ts` | The two **Entra Directory** models behind one `EntraAgentAuthority` port: the agent's own blueprint exchange (`fmi_path` → T1, the blueprint read from the identity ref) then the agent identity's grant, or the agent's own app registration authenticating with its realm assertion. Never a client secret or a certificate |
| `packages/host/src/adapters/entra-user-token-verifier.ts` | The delegated Entra user token's RS256 signature check against the tenant's signing keys; claims and binding are pass 2's |
| `packages/host/src/adapters/delegation-establishment.ts` | The one on-behalf-of exchange (with `offline_access`) that establishes, or on re-authorization re-establishes, delegated custody |
| `packages/host/src/adapters/run-custody-cell.ts` / `custody-cipher.ts` / `delegated-custody-store-redis.ts` | The run's redeem sequencer; AES-256-GCM sealing under `DELEGATED_CUSTODY_KEYS`; the Redis custody store (`put` is SET NX) and the fenced re-authorization commit |
| `packages/host/src/adapters/graph-capability.ts` | The operation-narrowed MS Graph and Dynamics handles over the acquired credential; no token field is reachable |
| `packages/host/src/adapters/run-spend-authority.ts` / `metered-llm.ts` | One run-scoped spend authority shared by every marked LLM client; thin client decorators delegate to it |
| `packages/host/src/adapters/broker-audit.ts` | One audit record per mint, reuse and refusal: run, node, agent client, Entra identity, scope, authority mode and, for a user-origin run, the initiator. A failed acquisition's refusal names the fault's kind and, for an Entra rejection, the AADSTS code behind it (digits only). No credential material |

| Term | Definition |
|------|------------|
| **Authority Mode** | A capability's declaration of which principal the downstream resource authorizes: `app` (the agent's own Entra identity; for a user-origin run the human is recorded for attribution only) or `delegated` (the verified user, through on-behalf-of by the agent identity, limited to that user's permissions). Declared on every catalog entry with no default (AD-2, FR-005) and read only through `authorityOf` (INV-2). The mint path never re-reads it: it routes by the run's admitted access. |
| **Capability Catalog** | The single definition of every brokered capability, its authority mode and its downstream resource (`graph`, `dynamics`). A requirement in a brokered namespace (`msgraph`, `dynamics`, or a catalog key's prefix) that the catalog does not declare is refused `capability-unknown` at admission, never passed through. An invalid catalog refuses boot (`capability-catalog-invalid`). |
| **Run Authority** | The one authority a run acts under (`RunAuthority`, `packages/host/src/domain/run-authority-contract.ts`), decided at run start before any HITL fork, concurrency slot or token egress: `unbrokered` (the host brokers nothing), `agent` (agent-origin: schedule, event, admin, team), `user-app` (a user run whose capabilities are all `app`: carries the initiator), or `user-delegated` (a user run needing a `delegated` capability: carries the initiator and its delegation window). No variant holds a token, a run id or an audience. A HITL run persists it on `RunRecord.authority`; each resume slice re-checks it against the boot catalog and fails closed `authority-changed` on drift (AD-12, FR-026). |
| **Initiator Attribution** | The recorded identity of the human who started a user-origin run: `Initiator { realmSub, entra: { oid, tid } }`, taken from the verified realm token's `sub`, `entra_oid` and `entra_tid`. It is recorded on the run record and on every mint audit record, and survives HITL suspension. Attribution only, never authority: no bearer token is kept (FR-020). |
| **Entra Directory** | The deployment's declared Entra identity model (`EntraDirectory`, from `ENTRA_IDENTITY_MODEL`, no default): `agent-id` (the tenant and, per agent client, its own blueprint from `ENTRA_AGENT_BLUEPRINTS` and one agent identity under it; a blueprint is never shared, because Entra issues a blueprint's T1 for any agent identity under it) or `app-registration` (the tenant, one ordinary app registration per agent client). `ENTRA_AGENT_IDENTITIES` maps each agent client to its Entra identity. A configured but incomplete or inconsistent directory refuses boot (`identity-config-invalid`, naming every offender). It also answers the delegated audience: the agent's own blueprint under `agent-id`, the agent's own app otherwise (`delegatedAudienceFor`). |
| **Delegated Custody** | Run-bound custody of the refresh credential the run's one on-behalf-of exchange returned at establishment. Sealed with AES-256-GCM under `DELEGATED_CUSTODY_KEYS`, with the binding (run, agent identity, `oid`, `tid`, custody expiry) as additional authenticated data, so a record replayed under another run, agent, user, tenant or expiry fails to open. Written to Redis once (SET NX) and never replaced by a redeem (D1). Expires at the earlier of the custody cap (`DELEGATED_CUSTODY_MAX_SEC`, default min(604800 s, `HITL_RUN_TTL_SEC`)) and the run deadline. Released by the lifecycle owner at every run ending (INV-4). A refused refresh moves it to `revoked{refused}`; there is never an `app` fallback. |
| **Re-authorization** | How a `user-delegated` HITL run continues after Entra refuses its refresh, or after its custody is absent or expired: the node parks (the framework `parked` phase, ADR 0096), the run waits in `awaiting-reauthorization` with one notice to the owner team, and the original initiator presents fresh realm and Entra tokens at `POST /runs/:runId/delegation`. A fresh on-behalf-of re-establishes custody in one fenced commit with the run record, under a fresh custody expiry that never passes the run deadline (AD-13, FR-027). A sync run has no suspension: it fails `reauthorization-required`. |
| **Token Cell** | Single-flight, freshness-cached cell of minted tokens for one egress (`packages/host/src/adapters/token-cell.ts`). The capability authority keys one per (Entra identity, mode, capability), and for `delegated` per user too, so no credential crosses an agent, a mode or a user (FR-014). `obtain` reuses a fresh token, joins an in-flight acquisition, or leads one; its only write happens after the await against the live cache, so a lost update is unrepresentable, and it never rejects. |
| **Capability Gate** | The mint path's pure fail-closed policy decision for an admitted capability (`gateAdmitted`, `packages/host/src/domain/capability-gate.ts`): refused (`scope-not-assigned`, then `dynamics-org-host-unset`) with zero egress, or gated with the audience derived from the capability's own resource. The capability authority writes the audit record. |
| **Authority Legs** | The pure identity topology (`packages/host/src/domain/authority-legs.ts`). Each leg is wired only from its own keys, with no global flag and no default: the Keycloak leg (`KEYCLOAK_AGENT_CLIENT_CREDENTIALS`), the Entra leg (`ENTRA_TENANT_ID`, `ENTRA_AGENT_IDENTITIES`, then a complete Entra Directory), and inside it the delegation leg (`DELEGATED_CUSTODY_KEYS`, `DELEGATED_CLIENT_APPS`, `DELEGATED_SCOPE`). Minting is wired iff both the Keycloak and Entra legs are (`mintLegsOf`). A dark leg is live on configuration, not unwired in code: setting its keys selects the HTTP adapters. Until then every acquisition fails closed `authority-unconfigured`, naming the missing keys, with zero realm and Entra egress. The removed `ENTRA_CLIENT_ID` is refused by name. |
| **Responses Body** | A parsed OpenAI Responses 200 body: the schema-derived document plus the JSON exactly as received, kept for diagnostics (`packages/framework/src/llm/openai-types.ts`). A non-JSON body and JSON of the wrong shape are distinct failures. |

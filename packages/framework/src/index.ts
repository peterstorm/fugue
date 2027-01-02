// @fuguejs/framework — barrel export: authoring-facing types, runtime entry
// points, and the pluggable seams (Observer, Cache, LLM, JobLike, Scheduler).
// Low-level serialization, transition primitives and scheduler internals stay
// off the barrel.

export * from "./types/index.js";
export * from "./executor/index.js";
export * from "./nodes/index.js";
export * from "./observer/index.js";
export * from "./checkpoint/index.js";
export * from "./cache/index.js";
export * from "./prompts/index.js";
export * from "./llm/index.js";
export * from "./http/index.js";
export * from "./describe/index.js";
export * from "./tracing/index.js";
export { setFrameworkLogger, fwLogger } from "./logger.js";
export type { FrameworkLogger } from "./logger.js";

// ---------------------------------------------------------------------------
// State-machine kernel — public surface only
// ---------------------------------------------------------------------------
export type { Machine, Executor, JobLike, KernelCheckpoint, RecordedEvent, KernelRunOpts, TraceEvent } from "./state-machine/types.js";
export { recordedEvent } from "./state-machine/recorded-event.js";
export { runStateMachine } from "./state-machine/runner.js";
// The durable transition ordinal every checkpoint carries: custom JobLike
// backends parse it back with `parseCheckpointTransitions` (absent = genesis).
export {
  GENESIS_TRANSITIONS,
  parseCheckpointTransitions,
  parseTransitionOrdinal,
  transitionDedupPreimage,
} from "./state-machine/transition-ordinal.js";
export type { InvalidTransitionOrdinal, TransitionOrdinal } from "./state-machine/transition-ordinal.js";
export { createInMemoryJob } from "./queue/in-memory-job.js";
export type { InMemoryJob, InMemoryJobOptions } from "./queue/in-memory-job.js";
// How a JobLike adapter (createInMemoryJob, createFileJob) is seeded: a fresh
// run at genesis, or `{ resumed: checkpoint }` with its required ordinal.
export type { JobSeed, FreshJobSeed, ResumedJobSeed } from "./state-machine/job-seed.js";
export { replayEvents, replayEventsUntil, replayEventSlice } from "./state-machine/replay.js";
// Documented serialization helpers for custom JobLike backends; the lower-level
// `serializeValue` / `deserializeValue` stay internal.
export { toJson, fromJson, tryFromJson } from "./state-machine/serialize.js";

// ---------------------------------------------------------------------------
// DAG runtime — public surface only. Kernel-mode primitives live on the
// `@fuguejs/framework/advanced` subpath. `runDagStateful` (ADR-0060 §4) is on
// neither barrel.
// ---------------------------------------------------------------------------
export type { DagPhase, DagEvent, DagMachineContext, DagMachineContextPersisted, HumanAction, HumanReviewOutcome, HumanGatePayload, DagTopology, DagRetryState, DagHumanGateConfig, DagRoutingState } from "./dag-runtime/types.js";
// The synthetic node id for executor-level (non-node) crashes, for hosts mapping
// their own infra failures onto a FrameworkError.
export { EXECUTOR_NODE_ID } from "./dag-runtime/types.js";
// Runtime guard for `DagPhase`, so a deserialization boundary validates
// `state.kind` before driving an exhaustive transition.
export { DAG_PHASE_KINDS, isDagPhaseKind } from "./dag-runtime/types.js";
// The park seam (AD-13, ADR 0096): the `parkOn` option's guard type and the
// parked outcome a resumable run returns, so a host names both without
// reaching into the kernel's files.
export type { ParkOn, ParkedOutcome } from "./dag-runtime/run-dag-stateful.js";

// ---------------------------------------------------------------------------
// Queue layer
// ---------------------------------------------------------------------------
export type {
  QueueBackend,
  QueueHandle,
  WorkerHandle,
  MarkerStore,
  DeadLetterNotifier,
  DeadLetterOpts,
  EnqueueOpts,
  EventLogReader,
  JobRetention,
  QueueOpts,
  WorkerOpts,
  EventLogOpts,
} from "./queue/types.js";
export { attachDeadLetterHandler } from "./queue/dead-letter.js";
export {
  createInMemoryBackend,
  createInMemoryEventLogReader,
  adaptInMemoryJob,
  createInMemoryMarkerStore,
  type InMemoryBackend,
} from "./queue/in-memory.js";

// ---------------------------------------------------------------------------
// Scheduler — public surface only (BullMQ lives on `@fuguejs/framework/bullmq`)
// ---------------------------------------------------------------------------
export type { TaskConfig, TaskRegistry, TaskRegistryStore, RegistryDiff, CatchUpDecision } from "./scheduler/types.js";
export { decideCatchUp } from "./scheduler/catch-up.js";
export type { CronScheduler, CronSchedulerOpts } from "./scheduler/scheduler.js";
export { createCronScheduler } from "./scheduler/scheduler.js";

// ---------------------------------------------------------------------------
// Capability helpers not already supplied by the leading types barrel.
// ---------------------------------------------------------------------------
export { makeNodeContext, consoleLogger, noopTracer, noopObserver, createPassthroughBroker } from "./shared/index.js";
// The node set the runtime preflight claims capabilities over, so a host
// deciding a run's authority reads the same set.
export { runtimeNodeInventory } from "./shared/runtime-node-inventory.js";
// The authority-unavailable vocabulary (AD-8), the one construction of its
// authority-changed failure, and the one runtime list of each closed reason
// set, each checked complete against the cause (#73).
export {
  authorityChangedError,
  callerSafeAuthorityUnavailable,
  CUSTODY_REAUTHORIZATION_REASONS,
  FEDERATION_REJECTION_REASONS,
  federationRejectedCause,
  REAUTHORIZATION_REASONS,
} from "./types/authority-unavailable.js";
export type {
  AuthorityChangedCapability,
  AuthorityChangedError,
  AuthorityChanges,
  AuthorityUnavailableCause,
  AuthorityUnavailableError,
  CallerSafeAuthorityUnavailable,
  CallerSafeAuthorityUnavailableCause,
  FederationRejectedCause,
} from "./types/authority-unavailable.js";
// The claims challenge a refused delegated grant may carry (ADR-0111).
export { CLAIMS_CHALLENGE_MAX_LENGTH, claimsChallengeSchema, claimsField, parseClaimsChallenge } from "./types/claims-challenge.js";
export type { ClaimsChallenge } from "./types/claims-challenge.js";
// The AADSTS code a federation rejection may carry, for the operator (#73).
export { parseAadstsCode } from "./types/aadsts-code.js";
export type { AadstsCode } from "./types/aadsts-code.js";
// Built-in capability catalogue.
export { BUILTIN_CAPABILITY_KEYS, BUILTIN_CAPABILITY_INFO } from "./types/node.js";
export type { BuiltinCapabilityKey, CapabilityInfo } from "./types/node.js";

// ---------------------------------------------------------------------------
// DAG authoring CLI — the programmatic API behind the `fugue` binary.
// ---------------------------------------------------------------------------
export { runLint } from "./cli/lint.js";
export { runDescribe } from "./cli/describe.js";
export { runCapabilities } from "./cli/capabilities.js";
export type {
  LintResult,
  LintError,
  DescribeResult,
  CapabilitiesResult,
  CapabilityCatalogEntry,
} from "./cli/types.js";

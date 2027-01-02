// Types barrel — explicit named exports. Runtime parsers and derivations live
// on the executor surface; this barrel mirrors the README authoring types.

// ── Result (Either) ────────────────────────────────────────────────────────
export type { Result, Ok, Err } from "./result.js";
export {
  ok,
  err,
  isOk,
  isErr,
  andThen,
  andThenAsync,
  map,
  mapAsync,
  mapErr,
  unwrapOr,
  fold,
  orElse,
  tryCatch,
  tryCatchAsync,
  sequenceFirst,
  sequenceAll,
  tap,
  tapErr,
} from "./result.js";

// ── Errors ────────────────────────────────────────────────────────────────
export type { FrameworkError, FrameworkErrorKind, MissingCapability, NonRetriableError, PartialTokenUsage } from "./errors.js";
export { asFrameworkError, formatFrameworkError, isFrameworkError, isFrameworkErrorKind, PersistedFrameworkErrorSchema, FrameworkAugmentedError, isNonRetriable, usageOfError, withErrorUsage } from "./errors.js";
export { frameworkError } from "./error-factories.js";

// ── Token usage ───────────────────────────────────────────────────────────
export type { TokenUsage } from "./token-usage.js";
export {
  NO_TOKENS,
  addUsage,
  cacheHitRatio,
  isCacheInert,
  pickUsage,
  sanitizeCount,
  tokensOnly,
  totalTokens,
  uncachedInputTokens,
} from "./token-usage.js";

// ── Spend & budget ────────────────────────────────────────────────────────
export type {
  MicroUsd,
  PricedSpend,
  Spend,
  SpendInput,
  UnpricedModels,
  UsageKnowledge,
} from "./spend.js";
export {
  NO_MICROS,
  NO_SPEND,
  addSpend,
  costFloor,
  makeSpend,
  maxSpend,
  microUsd,
  microsToUsd,
  parseSpend,
  pricedCall,
  unknownUsageCall,
  unpricedCall,
  unpricedModel,
  unpricedModels,
  scaleSpend,
  usdToMicros,
} from "./spend.js";
export type {
  Basis,
  Breach,
  Ceiling,
  CeilingKind,
  Ceilings,
  CallsCeiling,
  TokensCeiling,
  UsdCeiling,
} from "./budget.js";
export { breachOf, ceilings, firstBreach, formatBreach, observedOf } from "./budget.js";
export type { BudgetCapability, CeilingHeadroom, Remaining } from "./budget-capability.js";
export { remainingFor, snapshotSpend } from "./budget-capability.js";

// ── Total error diagnostics ───────────────────────────────────────────────
export {
  safeErrorMessage,
  safeErrorStack,
  probeErrorCode,
  isMissingPathError,
} from "./safe-error.js";

// ── Own-data boundary parsing ─────────────────────────────────────────────
export type { OwnDataFailure, OptionalOwnData } from "./own-data.js";
export {
  isObjectLike,
  readOwnDataProperty,
  readOptionalOwnDataProperty,
  ownDataValue,
  ownDescriptors,
  hasExactOwnKeys,
  snapshotOwnDataObject,
  snapshotOwnDataArray,
} from "./own-data.js";

// ── Span kinds ────────────────────────────────────────────────────────────
export type { SpanKind } from "./span.js";

// ── Observer events ───────────────────────────────────────────────────────
export type {
  ObserverEvent,
  RunStartEvent,
  NodeStartEvent,
  NodeEndEvent,
  NodeSkippedEvent,
  NodeErrorEvent,
  SubSpanEvent,
  RunEndEvent,
  RouteDecidedEvent,
  RouteEvidence,
  NodePrunedEvent,
  WitnessCapturedEvent,
  WriteAttemptedEvent,
  FreshnessViolationEvent,
  HumanActionDetailed,
  HumanInterventionEvent,
  BehaviourChangedEvent,
} from "./events.js";
export type { BehaviourChange } from "./behaviour-change.js";
export type { LlmBehaviour } from "./llm-behaviour.js";

// ── Side-effects taxonomy ─────────────────────────────────────────────────
export type {
  SideEffectKind,
  SideEffectProfile,
  KeyedSideEffects,
  UnkeyedSideEffects,
  ModelCallSideEffects,
  ToolSideEffects,
  KeyedToolSideEffects,
  UnkeyedToolSideEffects,
} from "./side-effects.js";

// ── Confidence types ──────────────────────────────────────────────────────
export type {
  ConfidenceBucket,
  ConfidenceSource,
  Confidence,
} from "./confidence.js";
export { CONFIDENCE_ORDER, meetsConfidence, confidence, tryConfidence } from "./confidence.js";

// ── Freshness witness types ───────────────────────────────────────────────
export type {
  FreshnessExecutionEpoch,
  FreshnessWriteIdentity,
  ResourceName,
  Witness,
  WitnessKind,
  WitnessValue,
} from "./freshness.js";
// `stampWitness` is framework-internal; authors return a `witnessValue(...)`.
export {
  freshnessExecutionEpoch,
  freshnessWriteIdentityOf,
  resourceName,
  witness,
  witnessValue,
} from "./freshness.js";

// ── JSON Patch ────────────────────────────────────────────────────────────
export type { JsonPatchOp, JsonPatch } from "./json-patch.js";
export { computeJsonPatch } from "../shared/json-patch.js";

// ── Node authoring ────────────────────────────────────────────────────────
export type {
  NodeDef,
  NodeKind,
  NodeRetryConfig,
  NodeHumanReviewConfig,
  ConfidenceMode,
  CapabilityRegistry,
  Capability,
  BaseNodeContext,
  NodeContext,
  TypedNodeContext,
  EffectNodeContext,
  NodeContextInit,
  ContextCacheAdapter,
  CheckpointWriter,
  CacheLookup,
  PromptAccess,
  Logger,
  Tracer,
  HttpCapability,
} from "./node.js";
// `ValidatedNodeContext` and `brandAsValidatedNodeContext` are intentionally
// not re-exported — only `validateCapabilities` constructs them.

// ── Capability lifecycle ──────────────────────────────────────────────────
export type {
  CapabilityHandle,
  AdapterFactory,
  RunScopedLlmOperation,
  RunScopedLlmOperations,
} from "./capability-handle.js";

// ── Capability authority (per-invocation broker seam) ─────────────────────
export type {
  CapabilityBroker,
  Invocation,
  InvocationCorrelation,
  InvocationOrigin,
  MintingAuthority,
  ScopedCapabilityHandle,
  ScopedLlmCapability,
  ScopedNonLlmCapability,
  ScopedLlmMeter,
} from "./capability-broker.js";
export { invocationFor } from "./capability-broker.js";

// ── DAG shape ─────────────────────────────────────────────────────────────
export type {
  DagDef,
  DagDefInput,
  DagNodeDef,
  MapNodeDef,
  EdgeDef,
  EdgeDefInput,
  EdgeDefRawInput,
  Predicate,
  PredicateResult,
} from "./dag.js";
// Edge narrowing helpers remain internal to the runtime.

// ── Branded identifiers ───────────────────────────────────────────────────
export type { RunId, NodeId, DagId, GitSha, DagInputId } from "./ids.js";
export { runId, nodeId, dagId, tryRunId, tryNodeId, tryDagId, gitSha, tryGitSha, ID_PATTERN, DAG_INPUT, isDagInput } from "./ids.js";

// ── Clock capability (C2) ─────────────────────────────────────────────────
export type { ClockCapability } from "./clock.js";
export { systemClock, fixedClock, isRepresentableTimestampMs } from "./clock.js";

export type { NonEmptyString } from "./non-empty-string.js";
export { asNonEmptyString, nonEmptyString } from "./non-empty-string.js";
export type { ReviewWindowMs } from "./review-window.js";
export { asReviewWindowMs } from "./review-window.js";
export type { MappedChildScope } from "./mapped-child-scope.js";
export type { WidthFrom, MaxWidth, MapIndex, MappedItems } from "./map-width.js";
export {
  asWidthFrom,
  widthFrom,
  asMaxWidth,
  maxWidth,
  asMapIndex,
  mapIndex,
  resolveMappedItems,
} from "./map-width.js";
// ── Fan scheduling (F1 PR-D) ───────────────────────────────────────────────
// The refusal constructor and the refusal-seed persistence types stay internal.
export type {
  ChildConcurrency,
  FanConcurrencyCap,
  FanEstimator,
  FanScheduling,
  FanSchedulingField,
  FanSchedulingRejection,
  SpendSample,
  FanRefusal,
  IndexedError,
  FanFailureCauses,
} from "./fan-scheduling.js";
export {
  childConcurrency,
  parseChildConcurrency,
  fanConcurrencyCap,
  DEFAULT_FAN_CONCURRENCY_CAP,
  FAN_ESTIMATORS,
  parseFanEstimator,
  parseFanScheduling,
} from "./fan-scheduling.js";

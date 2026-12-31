/**
 * Production RunExecutor (ADR-0060): drives the resumable kernel entry
 * (`runResumableDagJob`) over a durable, run-store-backed `jobLike` so a run
 * can park and resume.
 *
 * INV-6 sibling: each slice runs inside exactly one
 * `runAuthority.withRecordedAuthority`, which first checks the recorded
 * authority against the host as it is now (AD-12): an `authority-changed`
 * answer settles the run `failed` before any context is built or node runs.
 * The slice mints only through `mintingAuthorityOf` the bracket's run.
 *
 * `run` never throws. A post-transition checkpoint failure fails the run
 * closed: retrying from the prior checkpoint could replay side effects or a
 * consumed human decision. A context-build fault settles as `failed`, not
 * `err`, so the recorded `FrameworkError` keeps the factory's message (the
 * service's `err` mapping would drop it).
 */

import { match } from "ts-pattern";
import {
  asNonEmptyString,
  authorityChangedError,
  runResumableDagJob,
  ok,
  err,
  EXECUTOR_NODE_ID,
  asFrameworkError,
  safeErrorMessage,
  GENESIS_TRANSITIONS,
  toJson,
} from "@fuguejs/framework";
import type {
  Result,
  FrameworkError,
  JobLike,
  FanConcurrencyCap,
  IndexedError,
  FanFailureCauses,
  RunOptions,
  DagPhase,
  DagMachineContextPersisted,
  AuthorityChangedCapability,
  AuthorityUnavailableCause,
  ParkOn,
  NodeId,
} from "@fuguejs/framework";
import type { SuspendedStatus } from "../run-status.js";
import { compileDagToMachine, persistDagContext } from "@fuguejs/framework/advanced";
import type { WorkerJobOutcome } from "@fuguejs/framework/advanced";
import type { HostError } from "../../domain/host-error.js";
import { formatHostError } from "../../domain/host-error.js";
import type { SharedInfra, LogPort } from "../../ports.js";
import type { RegisteredDag } from "../../domain/registry.js";
import { createNodeContextForDag, promptAccess } from "../../adapters/node-context-factory.js";
import type { AgentClientMap } from "../../domain/auth.js";
import { agentClientIdForDag } from "../../domain/auth.js";
import type { RunAuthorityLifecycle } from "../../domain/delegated-custody-contract.js";
import { reauthorizationNeedOf } from "../../domain/acquisition-fault.js";
import { requirementsOf } from "../../domain/run-authority-views.js";
import type { AuthorityChange, AuthorityChanged } from "../../domain/run-authority-contract.js";
import { mintingAuthorityOf } from "../../adapters/run-authority-lifecycle.js";
import type { TenantId } from "../../domain/tenant.js";
import type { RunExecutorPort, RunExecOutcome, RunExecutionRequest } from "../ports.js";
import { logWithoutThrowing } from "../../diagnostic-logging.js";
import { settleBeforeDeadline } from "../../domain/settle-before-deadline.js";
import type { DeadlineDiagnostics } from "../../domain/settle-before-deadline.js";

const deadlineFencedJob = <S, E, C>(
  job: JobLike<S, E, C>,
  assertAuthorized: () => void,
): JobLike<S, E, C> => ({
  get data() {
    return job.data;
  },
  updateData: async (data) => {
    assertAuthorized();
    await job.updateData(data);
  },
  updateProgress: async (progress) => {
    assertAuthorized();
    await job.updateProgress(progress);
  },
  appendEvent: async (event, dedupKey) => {
    assertAuthorized();
    await job.appendEvent(event, dedupKey);
  },
});

/**
 * Renews the run's spend with each checkpoint, so the spend record of a run
 * waiting at a gate lives as long as the checkpoint it resumes from.
 */
const spendRetainingJob = (
  job: SliceJob,
  retainSpend: () => Promise<Result<void, HostError>>,
  notRetained: (failure: HostError) => void,
): SliceJob => ({
  get data() {
    return job.data;
  },
  updateData: async (data) => {
    const retained = await retainSpend();
    if (!retained.ok) {
      // JobLike has no Result channel: hand over the typed failure, then throw to abort the kernel.
      notRetained(retained.error);
      throw new Error("run spend could not be renewed", { cause: retained.error });
    }
    await job.updateData(data);
  },
  updateProgress: (progress) => job.updateProgress(progress),
  appendEvent: (event, dedupKey) => job.appendEvent(event, dedupKey),
});

interface RunExecutorDeps {
  readonly sharedInfra: SharedInfra;
  /** The currently-registered DAG (the registry changes on git sync). */
  readonly getRegisteredDag: (dagId: string) => RegisteredDag | undefined;
  readonly runAuthority: Pick<RunAuthorityLifecycle, "withRecordedAuthority">;
  /** `AGENT_CLIENT_MAP` (FR-040), read only by `driftedAgentOf`. */
  readonly agentClientMap?: AgentClientMap;
  /**
   * The worker's routed `Tenant.id` (FR-013 / SC-001 / ADR-0067), so a resumed
   * run's keys share the synchronous path's `fugue:<tenant>:` namespace.
   * `host.ts` always passes it.
   */
  readonly tenant?: TenantId;
  /** TTL of the durable HITL run record this slice may resume from. */
  readonly runRetentionTtlSec?: number;
  /**
   * Host-wide operator ceiling on map-fan child concurrency (FR-030, AD-8),
   * branded by the config parse (FR-032). Required so a slice never runs on the
   * framework's fallback; never a per-run or per-tenant input (FR-034, OOS-009).
   */
  readonly fanConcurrencyCap: FanConcurrencyCap;
  readonly logger?: LogPort;
}

type SliceAttribution = Pick<RunExecutionRequest, "runId" | "dagId">;

/**
 * `setup` = context build (host wiring), `execution` = the kernel slice. Both
 * settle `failed`, but a setup fault is a permanent host-wiring condition, so
 * the two log as different events.
 */
type SlicePhase = "setup" | "execution";

type SliceJob = JobLike<DagPhase, unknown, DagMachineContextPersisted>;

const frameworkCauseOf = (error: unknown): FrameworkError | null => {
  if (!((typeof error === "object" && error !== null) || typeof error === "function")) return null;
  try {
    // Recover the canonical error rather than narrowing the cause: a cause
    // rehydrated from a durable record may carry a pre-prompt-caching `usage`,
    // which `isFrameworkError` declines to narrow.
    return asFrameworkError(Reflect.get(error, "cause")) ?? null;
  } catch {
    return null;
  }
};

const toFrameworkError = (error: unknown): FrameworkError =>
  frameworkCauseOf(error) ?? {
    kind: "node-crash",
    retriability: "retriable",
    nodeId: EXECUTOR_NODE_ID,
    message: safeErrorMessage(error),
  };

const checkpointWriteFailure = (failure: HostError): FrameworkError => ({
  kind: "node-crash",
  retriability: "non-retriable",
  nodeId: EXECUTOR_NODE_ID,
  message: `checkpoint persistence failed after execution advanced; run stopped to avoid replaying side effects: ${formatHostError(failure)}`,
});

const seedRunCheckpoint = (
  sharedInfra: SharedInfra,
  registered: RegisteredDag | undefined,
  dagId: RunExecutionRequest["dagId"],
  input: unknown,
): Result<string, HostError> => {
  if (!registered) return err({ kind: "dag-not-found", dagId, available: [] });
  const compiled = compileDagToMachine(registered.dag, input);
  if (!compiled.ok) {
    // A compile failure (cycle) is a registration/authoring defect.
    return err({ kind: "dag-validation-failed", dagId, reason: compiled.error.kind, message: `compile failed: ${compiled.error.kind}` });
  }
  const persisted = persistDagContext(compiled.value.initialContext, registered.dag, promptAccess(registered, sharedInfra));
  // A fresh run starts at the kernel's genesis transition ordinal.
  return ok(toJson({ state: compiled.value.initialState, context: persisted, transitions: GENESIS_TRANSITIONS }));
};

/** The DAG was removed by a registry sync after acceptance: retrying cannot help, so settle the run. */
const dagNoLongerRegistered = (dagId: string): RunExecOutcome => ({
  kind: "failed",
  error: {
    kind: "node-crash",
    retriability: "non-retriable",
    nodeId: EXECUTOR_NODE_ID,
    message: `DAG '${dagId}' is no longer registered`,
  },
});

/**
 * The cancellation and durable-write fence of one slice: the signal aborts on
 * queue lease loss, at a handover or at the deadline; once expired, every
 * durable write through the fenced job is refused.
 */
interface SliceFence {
  readonly signal: AbortSignal;
  readonly assertAuthorized: () => void;
  readonly expire: () => void;
}

const openSliceFence = (stops: Pick<RunExecutionRequest, "signal" | "handover">): SliceFence => {
  const deadline = new AbortController();
  const SLICE_TIMEOUT = Symbol("hitl-slice-timeout");
  let executionAuthorized = true;
  return {
    signal: AbortSignal.any([stops.signal, stops.handover, deadline.signal]),
    assertAuthorized: () => {
      if (!executionAuthorized) {
        throw new Error("HITL execution slice attempted durable work after its deadline");
      }
    },
    expire: () => {
      executionAuthorized = false;
      deadline.abort(SLICE_TIMEOUT);
    },
  };
};

/** The bare failure a HITL run parks on (AD-13). `scope` is the capability that needed re-authorization. */
export type ReauthorizationRequiredError = {
  readonly kind: "authority-unavailable";
  readonly agentClientId: string;
  readonly scope: string;
  readonly cause: Extract<AuthorityUnavailableCause, { readonly kind: "reauthorization-required" }>;
};

/**
 * A `fan-child-failed` summary whose every cause is a re-authorization
 * requirement (ADR-0096 amendment, #77): a resume must not re-run a cause the
 * remedy cannot clear, so the summary parks only under the all-causes rule.
 */
export type FanReauthorizationFailure = Extract<FrameworkError, { readonly kind: "fan-child-failed" }> & Readonly<{
  readonly primary: IndexedError<ReauthorizationRequiredError>;
  readonly causes: Extract<FanFailureCauses<ReauthorizationRequiredError>, { readonly kind: "secondaries" }>;
}>;

export type ParkableReauthorizationFailure = ReauthorizationRequiredError | FanReauthorizationFailure;

const isBareReauthorizationRequired = (error: FrameworkError): error is ReauthorizationRequiredError =>
  error.kind === "authority-unavailable" && error.cause.kind === "reauthorization-required";

const isEveryCauseReauthorizationRequired = (error: FrameworkError): error is FanReauthorizationFailure =>
  error.kind === "fan-child-failed" &&
  error.causes.kind === "secondaries" &&
  isBareReauthorizationRequired(error.primary.error) &&
  error.causes.secondary.every((secondary) => isBareReauthorizationRequired(secondary.error));

/**
 * The slice's park guard: a bare re-authorization failure, or a fan summary
 * under the all-causes rule. Every other failure settles the run (AS-007, AS-008).
 */
export const isReauthorizationRequired: ParkOn<ParkableReauthorizationFailure> = (
  error,
): error is ParkableReauthorizationFailure =>
  isBareReauthorizationRequired(error) || isEveryCauseReauthorizationRequired(error);

/**
 * The kernel options of one slice; human-gate hooks stay behind the fence. The
 * fan cap is required, mirroring `syncRunOptions` (adapters/run-composition.ts).
 */
export const sliceRunOptions = (
  operatorFanCap: FanConcurrencyCap,
  req: RunExecutionRequest,
  job: SliceJob,
  fence: SliceFence,
  minting: RunOptions["minting"],
): RunOptions<ParkableReauthorizationFailure> => ({
  jobLike: job,
  parkOn: isReauthorizationRequired,
  fanConcurrencyCap: operatorFanCap,
  // A step that ignored the stop is saved first, then the run stops here.
  beforeExecute: () => !req.handover.aborted,
  onHumanReview: async (review) => {
    fence.assertAuthorized();
    return req.onHumanReview(review);
  },
  onDecisionConsumed: async (nodeId) => {
    fence.assertAuthorized();
    await req.onDecisionConsumed(nodeId);
  },
  ...(minting !== undefined ? { minting } : {}),
});

/**
 * The agent client an `authority-changed` failure names when the run has none
 * (unbrokered, DAG unmapped): an explicit marker, never a blank id an operator
 * cannot tell from a lost value.
 */
export const UNMAPPED_AGENT_CLIENT = "<unmapped>";

/** The run's own agent client, or for an unbrokered run the DAG's agent client on this host. */
const driftedAgentOf = (deps: RunExecutorDeps, req: RunExecutionRequest): string => {
  const { authority } = req.authority;
  return authority.kind === "unbrokered"
    ? (agentClientIdForDag(deps.agentClientMap ?? {}, req.dagId) ?? UNMAPPED_AGENT_CLIENT)
    : authority.agentClientId;
};

/**
 * A change as the run's failure names it: the capability and the change only.
 * Resources (IN-22) and permissions (ADR-0106) stay in the log line.
 */
const failureChangeOf = ({ capability, change }: AuthorityChange): AuthorityChangedCapability => ({ capability, change });

/** A change as the operator's log line reads it. Names and permissions only, never a credential. */
const describedChangeOf = (changed: AuthorityChange): string =>
  match(changed)
    .with({ change: "resource-changed" }, ({ capability, from, to }) => `${capability} (resource-changed: ${from} -> ${to})`)
    .with({ change: "permissions-changed" }, ({ capability, from, to }) =>
      `${capability} (permissions-changed: ${from.join(" ")} -> ${to.join(" ")})`)
    .with({ change: "mode-changed" }, { change: "removed" }, { change: "newly-brokered" }, ({ capability, change }) => `${capability} (${change})`)
    .exhaustive();

/** A drifted authority (AD-12), as the run's terminal failure: no node ran and no handle was built. */
const authorityChangedOutcome = (deps: RunExecutorDeps, req: RunExecutionRequest, changed: AuthorityChanged): RunExecOutcome => {
  const [first, ...rest] = changed.changes;
  const error = authorityChangedError(driftedAgentOf(deps, req), [failureChangeOf(first), ...rest.map(failureChangeOf)]);
  logWithoutThrowing(deps.logger, "error", "hitl: run authority changed since admission — failing the run before any node", {
    runId: req.runId,
    dagId: req.dagId,
    changes: changed.changes.map(describedChangeOf),
  });
  return { kind: "failed", error };
};

type SliceSettlement =
  | { readonly kind: "ran"; readonly outcome: WorkerJobOutcome<unknown, ParkableReauthorizationFailure> }
  | { readonly kind: "authority-changed"; readonly changed: AuthorityChanged };

/** What a slice tells its failure boundary while it runs. */
interface SliceProgress {
  phase: SlicePhase;
  /** Why the run's spend could not be renewed: the save it preceded did not happen. */
  spendFailure: HostError | null;
  /** A used review decision could not be cleared: a resumed run could apply it to a new review of the same gate. */
  usedDecisionRemains: boolean;
}

/** Notes a used decision that could not be cleared, so a handover does not resume the run beside it. */
const notingRemainingDecision = (
  onDecisionConsumed: RunExecutionRequest["onDecisionConsumed"],
  progress: SliceProgress,
): RunExecutionRequest["onDecisionConsumed"] =>
  async (nodeId) => {
    try {
      await onDecisionConsumed(nodeId);
    } catch (error) {
      progress.usedDecisionRemains = true;
      throw error;
    }
  };

/** The deadline the DAG gives the review at `nodeId` (ADR-0144); nothing when it gives none. */
const deadlineAt = (dag: RegisteredDag["dag"], nodeId: NodeId): Pick<SuspendedStatus, "decideWithinMs"> => {
  const decideWithinMs = dag.nodes.find(({ id }) => id === nodeId)?.humanReview?.decideWithinMs;
  return decideWithinMs === undefined ? {} : { decideWithinMs };
};

const executeSlice = async (
  deps: RunExecutorDeps,
  registered: RegisteredDag,
  req: RunExecutionRequest,
  job: SliceJob,
  fence: SliceFence,
  progress: SliceProgress,
): Promise<SliceSettlement> => {
  const settled = await deps.runAuthority.withRecordedAuthority(req.authority, requirementsOf(registered.dag), async (run) => {
    const { ctx, meterMintedLlm, retainSpend } = await createNodeContextForDag(deps.sharedInfra, registered, req.runId, fence.signal, {
      routedTenant: deps.tenant,
      resumableRunTtlSec: deps.runRetentionTtlSec,
    });
    progress.phase = "execution";
    const retaining = spendRetainingJob(job, retainSpend, (failure) => {
      progress.spendFailure = failure;
    });
    const observed: RunExecutionRequest = {
      ...req,
      onDecisionConsumed: notingRemainingDecision(req.onDecisionConsumed, progress),
      onHumanReview: (review) => req.onHumanReview({ ...review, ...deadlineAt(registered.dag, review.nodeId) }),
    };
    return runResumableDagJob<unknown, unknown, ParkableReauthorizationFailure>(
      registered.dag,
      req.input,
      ctx,
      sliceRunOptions(deps.fanConcurrencyCap, observed, retaining, fence, mintingAuthorityOf(run, meterMintedLlm)),
    );
  });
  return settled.ok ? { kind: "ran", outcome: settled.value } : { kind: "authority-changed", changed: settled.error };
};

/** A slice that settles after its deadline is reported, never reinstated. */
const lateSliceDiagnostics = (
  logger: LogPort | undefined,
  attribution: SliceAttribution,
): DeadlineDiagnostics<SliceSettlement> => ({
  onLateFulfillment: (settlement) => logWithoutThrowing(
    logger,
    "error",
    "hitl: run slice settled after its deadline",
    { ...attribution, outcome: settlement.kind === "ran" ? settlement.outcome.kind : settlement.kind },
  ),
  onLateRejection: (error) => logWithoutThrowing(
    logger,
    "error",
    "hitl: run slice rejected after its deadline",
    { ...attribution, error: safeErrorMessage(error) },
  ),
  onTimeoutCancellationFailure: (error) => logWithoutThrowing(
    logger,
    "error",
    "hitl: run slice timeout cancellation failed",
    { ...attribution, error: safeErrorMessage(error) },
  ),
});

const sliceTimedOut = (
  timeoutMs: number,
  logger: LogPort | undefined,
  attribution: SliceAttribution,
): RunExecOutcome => {
  const error: FrameworkError = {
    kind: "aborted",
    reason: `execution slice timed out after ${timeoutMs}ms`,
  };
  logWithoutThrowing(logger, "error", "hitl: run slice timed out", { ...attribution, timeoutMs });
  return { kind: "failed", error };
};

/**
 * The service's outcome for a settled slice. Throws on an empty review prompt;
 * the caller's failure boundary settles it. A `parked` outcome (LC-3) settles
 * `awaiting-reauthorization` (AD-13, ADR-0111); a parked fan summary reads the
 * primary's capability and reason, every other cause staying in the persisted
 * summary (ADR-0096 amendment, #77).
 */
export const toSettledOutcome = (outcome: WorkerJobOutcome<unknown, ParkableReauthorizationFailure>, dag: RegisteredDag["dag"]): RunExecOutcome =>
  match(outcome)
    .returnType<RunExecOutcome>()
    .with({ kind: "completed" }, ({ output }) => ({ kind: "completed", output }))
    .with({ kind: "suspended" }, ({ nodeId, prompt: raw }) => {
      const prompt = asNonEmptyString(raw);
      if (prompt === undefined) {
        throw new Error(`run suspended at '${nodeId}' with an empty review prompt`);
      }
      return { kind: "suspended", nodeId, prompt, ...deadlineAt(dag, nodeId) };
    })
    .with({ kind: "parked" }, ({ nodeId, error }) => {
      const cause = error.kind === "authority-unavailable" ? error : error.primary.error;
      return {
        kind: "awaiting-reauthorization",
        nodeId,
        capability: cause.scope,
        ...reauthorizationNeedOf(cause.cause),
      };
    })
    .exhaustive();

/**
 * A failed slice whose durable checkpoint write or spend renewal also failed (or whose
 * checkpoint state cannot be inspected) fails closed; `null` when the
 * checkpoint channel is clean.
 */
const checkpointFailClosed = (
  sliceError: unknown,
  failureOf: () => HostError | null,
  logger: LogPort | undefined,
  attribution: SliceAttribution,
): RunExecOutcome | null => {
  let checkpointFailure: HostError | null;
  try {
    checkpointFailure = failureOf();
  } catch (inspectionError) {
    const error: FrameworkError = {
      kind: "node-crash",
      retriability: "non-retriable",
      nodeId: EXECUTOR_NODE_ID,
      message:
        `run slice failed: ${safeErrorMessage(sliceError)}; ` +
        `checkpoint failure inspection also failed: ${safeErrorMessage(inspectionError)}`,
    };
    logWithoutThrowing(
      logger,
      "error",
      "hitl: run slice and checkpoint failure inspection both failed — failing closed",
      { ...attribution, error: error.message },
    );
    return { kind: "failed", error };
  }
  if (checkpointFailure === null) return null;
  logWithoutThrowing(
    logger,
    "error",
    "hitl: checkpoint persistence failed — failing run closed to avoid replay",
    { ...attribution, error: checkpointFailure.kind },
  );
  return { kind: "failed", error: checkpointWriteFailure(checkpointFailure) };
};

/**
 * Checkpoint infrastructure failures fail closed first, and a used decision that
 * remains fails the run too. After a handover any other throw is taken for the
 * stop itself: a step reports its abort as it likes, and one that failed on its
 * own fails again on the next host. The rest become a terminal failed outcome
 * carrying the original message as the operator's durable diagnostic.
 */
const settleSliceFailure = (
  sliceError: unknown,
  req: RunExecutionRequest,
  { phase, spendFailure, usedDecisionRemains }: SliceProgress,
  logger: LogPort | undefined,
): RunExecOutcome => {
  const attribution: SliceAttribution = { runId: req.runId, dagId: req.dagId };
  const closed = checkpointFailClosed(sliceError, () => spendFailure ?? req.job.checkpointFailure(), logger, attribution);
  if (closed !== null) return closed;
  if (req.handover.aborted && !usedDecisionRemains) {
    logWithoutThrowing(logger, "info", "hitl: run slice stopped for a handover", {
      ...attribution,
      error: safeErrorMessage(sliceError),
    });
    return { kind: "handed-over" };
  }
  logWithoutThrowing(
    logger,
    "error",
    phase === "setup" ? "hitl: run slice setup failed" : "hitl: run slice failed",
    { ...attribution, error: safeErrorMessage(sliceError) },
  );
  return { kind: "failed", error: toFrameworkError(sliceError) };
};

/**
 * One slice runs from resume to the next gate or terminal, bounded by the
 * DAG's timeout; the human wait happens between slices and is not bounded.
 */
const runSlice = async (
  deps: RunExecutorDeps,
  req: RunExecutionRequest,
): Promise<Result<RunExecOutcome, HostError>> => {
  const attribution: SliceAttribution = { runId: req.runId, dagId: req.dagId };
  const registered = deps.getRegisteredDag(req.dagId);
  if (!registered) return ok(dagNoLongerRegistered(req.dagId));

  const { logger } = deps;
  const timeoutMs = registered.config.timeout;
  const fence = openSliceFence(req);
  const progress: SliceProgress = { phase: "setup", spendFailure: null, usedDecisionRemains: false };
  try {
    const startedJob = await req.job.startSlice(timeoutMs);
    if (!startedJob.ok) return err(startedJob.error);
    const fencedJob = deadlineFencedJob(startedJob.value, fence.assertAuthorized);
    const slice = executeSlice(deps, registered, req, fencedJob, fence, progress);
    const completion = await settleBeforeDeadline(
      slice,
      timeoutMs,
      fence.expire,
      lateSliceDiagnostics(logger, attribution),
    );
    if (completion.kind === "timed-out") return ok(sliceTimedOut(timeoutMs, logger, attribution));
    const settlement = completion.value;
    return ok(
      settlement.kind === "ran" ? toSettledOutcome(settlement.outcome, registered.dag) : authorityChangedOutcome(deps, req, settlement.changed),
    );
  } catch (e) {
    return ok(settleSliceFailure(e, req, progress, logger));
  }
};

export const createRunExecutor = (deps: RunExecutorDeps): RunExecutorPort => ({
  seedCheckpoint: async (dagId, input) =>
    seedRunCheckpoint(deps.sharedInfra, deps.getRegisteredDag(dagId), dagId, input),
  run: (req) => runSlice(deps, req),
});

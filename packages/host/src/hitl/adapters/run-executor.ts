/**
 * Production RunExecutor (ADR-0060) — bridges the HITL service to the framework
 * runtime and the host NodeContext. Mirrors the synchronous `run-dag` HTTP
 * handler's execution wiring (`createNodeContextForDag` + per-node minting), but
 * drives the RESUMABLE kernel entry (`runResumableDagJob`) over a durable,
 * run-store-backed `jobLike` so a run can park and resume.
 *
 * INV-6 sibling: each slice runs inside exactly one
 * `runAuthority.withRecordedAuthority` over the record's bound authority. The
 * lifecycle checks that authority against the host as it is now first (AD-12):
 * an `authority-changed` answer settles the run `failed`
 * (`authority-unavailable{authority-changed}`) before any context is built or
 * node runs. Otherwise the slice mints only through `mintingAuthorityOf` the
 * bracket's run; this executor builds no handle.
 *
 * `run` never throws: a framework run-failure (including an abort/timeout of an
 * execution slice or a DAG removed after durable acceptance) is mapped onto the
 * `failed` outcome. A post-transition checkpoint failure also fails the run
 * closed: retrying from the prior checkpoint could replay already-completed
 * side effects or a consumed human decision. A CONTEXT-BUILD fault (host wiring:
 * an invalid tenant team) is logged at `error` with the actual message and settles as the
 * `failed` outcome — NOT `err` — so the recorded `FrameworkError` keeps the
 * factory's descriptive message (the service's `err`→run-failure mapping would
 * drop it).
 */

import { match } from "ts-pattern";
import { asNonEmptyString, authorityChangedError, runResumableDagJob, ok, err, EXECUTOR_NODE_ID, asFrameworkError, safeErrorMessage, GENESIS_TRANSITIONS } from "@fuguejs/framework";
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
} from "@fuguejs/framework";
import { compileDagToMachine, persistDagContext } from "@fuguejs/framework/advanced";
import type { WorkerJobOutcome } from "@fuguejs/framework/advanced";
import { toJson } from "@fuguejs/framework";
import type { HostError } from "../../domain/host-error.js";
import { formatHostError } from "../../domain/host-error.js";
import type { SharedInfra, LogPort } from "../../ports.js";
import type { RegisteredDag } from "../../domain/registry.js";
import { createNodeContextForDag } from "../../adapters/node-context-factory.js";
import type { AgentClientMap } from "../../domain/auth.js";
import { agentClientIdForDag } from "../../domain/auth.js";
import type { RunAuthorityLifecycle } from "../../domain/delegated-custody-contract.js";
import { reauthorizationNeedOf } from "../../domain/acquisition-fault.js";
import { requirementsOf } from "../../domain/run-authority.js";
import type { AuthorityChange, AuthorityChanged } from "../../domain/run-authority-contract.js";
import { mintingAuthorityOf } from "../../adapters/run-authority-lifecycle.js";
import type { TenantId } from "../../domain/tenant.js";
import type { RunExecutorPort, RunExecOutcome, RunExecutionRequest, RunExecutionJob } from "../ports.js";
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

interface RunExecutorDeps {
  readonly sharedInfra: SharedInfra;
  /** Look up the currently-registered DAG (registry changes on git sync). */
  readonly getRegisteredDag: (dagId: string) => RegisteredDag | undefined;
  /**
   * The run-authority lifecycle's slice bracket (INV-6 sibling): each slice
   * runs inside one `withRecordedAuthority` over the record's bound authority,
   * which checks it against the host as it is now (AD-12) and builds the
   * slice's one minting handle. This executor builds none.
   */
  readonly runAuthority: Pick<RunAuthorityLifecycle, "withRecordedAuthority">;
  /**
   * DAG-id → agent-client-id map (`AGENT_CLIENT_MAP`, FR-040). Read only to
   * name the agent client of an `authority-changed` failure for a run admitted
   * unbrokered, which carries none of its own (see `driftedAgentOf`).
   */
  readonly agentClientMap?: AgentClientMap;
  /**
   * The worker's resolved routed `Tenant.id` (FR-013 / SC-001 / ADR-0067),
   * threaded into `createNodeContextForDag` so a resumed HITL run's cache /
   * checkpoint keys share the SAME `fugue:<tenant>:` namespace as the
   * synchronous run path and every other per-tenant store. Optional on the type,
   * but `host.ts` — the only caller that wires this executor — always passes a
   * resolved `Tenant.id`, falling back to the constant `default` rather than to
   * absence, so the shipped single-tenant path does NOT omit it. (The genuinely
   * omittable one is `createNodeContextForDag`'s `routedTenant`, which does fall
   * back to the `dag.team` derivation.)
   */
  readonly tenant?: TenantId;
  /** TTL of the durable HITL run record this slice may resume from. */
  readonly runRetentionTtlSec?: number;
  /**
   * REQUIRED host-wide operator ceiling on map-fan child concurrency (FR-030,
   * AD-8): `config.FAN_CHILD_CONCURRENCY_MAX`, already branded by the host
   * config parse (its only mint site), so an invalid setting fails startup
   * and can never reach an executor (FR-032). Required, so the executor can
   * never silently run on the framework's fallback instead of the operator's
   * setting. Forwarded verbatim into every `runResumableDagJob` slice as
   * `opts.fanConcurrencyCap` — operator configuration applied to EVERY run;
   * never a per-run or per-tenant input (FR-034, OOS-009).
   */
  readonly fanConcurrencyCap: FanConcurrencyCap;
  readonly logger?: LogPort;
}

/** Every diagnostic from one slice is attributed to the same run. */
type SliceAttribution = Pick<RunExecutionRequest, "runId" | "dagId">;

/**
 * `setup` = execution-fence/context build (host wiring), `execution` = the
 * kernel slice. Both settle as the `failed` outcome, but a setup fault is a
 * PERMANENT host-wiring condition (an invalid tenant team) — not an in-DAG
 * node crash — so the two phases log as different
 * events, at ERROR with the actual message: neither may be a silent,
 * detail-less warn.
 */
type SlicePhase = "setup" | "execution";

type SliceJob = JobLike<DagPhase, unknown, DagMachineContextPersisted>;

const frameworkCauseOf = (error: unknown): FrameworkError | null => {
  if (!((typeof error === "object" && error !== null) || typeof error === "function")) return null;
  try {
    // Recover the CANONICAL error rather than narrowing the attached cause: a
    // cause rehydrated from a durable HITL record may carry a pre-prompt-caching
    // `usage`, which `isFrameworkError` deliberately declines to narrow. Falling
    // back to the generic node-crash below would erase its kind/retriability.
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
  const persisted = persistDagContext(compiled.value.initialContext, registered.dag);
  // A fresh run starts at the kernel's genesis transition ordinal.
  return ok(toJson({ state: compiled.value.initialState, context: persisted, transitions: GENESIS_TRANSITIONS }));
};

/**
 * The DAG existed when seedCheckpoint accepted this durable run but was removed
 * by a later registry sync. Retrying cannot restore registry intent, so settle
 * the run instead of leaving it active forever.
 */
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
 * The cancellation + durable-write fence of one execution slice. The slice's
 * signal aborts on queue lease loss or at the deadline; once expired, every
 * durable write through the fenced job is refused.
 */
interface SliceFence {
  readonly signal: AbortSignal;
  readonly assertAuthorized: () => void;
  /** Deadline reached: revoke durable-write authority and abort the slice. */
  readonly expire: () => void;
  /** Detach the lease-loss listener once the slice has settled. */
  readonly release: () => void;
}

const openSliceFence = (leaseSignal: AbortSignal): SliceFence => {
  const controller = new AbortController();
  const abortForLeaseLoss = (): void => controller.abort(leaseSignal.reason);
  if (leaseSignal.aborted) abortForLeaseLoss();
  else leaseSignal.addEventListener("abort", abortForLeaseLoss, { once: true });
  const SLICE_TIMEOUT = Symbol("hitl-slice-timeout");
  let executionAuthorized = true;
  return {
    signal: controller.signal,
    assertAuthorized: () => {
      if (!executionAuthorized) {
        throw new Error("HITL execution slice attempted durable work after its deadline");
      }
    },
    expire: () => {
      executionAuthorized = false;
      controller.abort(SLICE_TIMEOUT);
    },
    release: () => leaseSignal.removeEventListener("abort", abortForLeaseLoss),
  };
};

/**
 * The bare failure a HITL run parks on (AD-13): an agent's delegated
 * credential needs its initiator's re-authorization (Entra refused it, or its
 * custody expired or is absent). `scope` is the capability that needed it.
 */
export type ReauthorizationRequiredError = {
  readonly kind: "authority-unavailable";
  readonly agentClientId: string;
  readonly scope: string;
  readonly cause: Extract<AuthorityUnavailableCause, { readonly kind: "reauthorization-required" }>;
};

/**
 * A `fan-child-failed` summary whose every cause is a re-authorization
 * requirement and which carries no budget refusal (ADR-0096 amendment, #77).
 * A map node is one wave node; a resume must not re-run a cause the remedy
 * cannot clear, so the summary parks only under the all-causes rule.
 */
export type FanReauthorizationFailure = Extract<FrameworkError, { readonly kind: "fan-child-failed" }> & Readonly<{
  readonly primary: IndexedError<ReauthorizationRequiredError>;
  readonly causes: Extract<FanFailureCauses<ReauthorizationRequiredError>, { readonly kind: "secondaries" }>;
}>;

/** What a HITL slice parks on: the bare failure, or an all-reauthorization fan summary. */
export type ParkableReauthorizationFailure = ReauthorizationRequiredError | FanReauthorizationFailure;

const isBareReauthorizationRequired = (error: FrameworkError): error is ReauthorizationRequiredError =>
  error.kind === "authority-unavailable" && error.cause.kind === "reauthorization-required";

/** The all-causes rule: every cause is re-authorization-required; a refusal is never parkable. */
const isEveryCauseReauthorizationRequired = (error: FrameworkError): error is FanReauthorizationFailure =>
  error.kind === "fan-child-failed" &&
  error.causes.kind === "secondaries" &&
  isBareReauthorizationRequired(error.primary.error) &&
  error.causes.secondary.every((secondary) => isBareReauthorizationRequired(secondary.error));

/**
 * The slice's park guard: a bare `authority-unavailable{reauthorization-required}`
 * parks, and a `fan-child-failed` summary parks only when every cause is that
 * failure and no refusal is attached. Every other failure, an application
 * failure or another authority cause included, settles the run as it always
 * did (AS-007, AS-008).
 */
export const isReauthorizationRequired: ParkOn<ParkableReauthorizationFailure> = (
  error,
): error is ParkableReauthorizationFailure =>
  isBareReauthorizationRequired(error) || isEveryCauseReauthorizationRequired(error);

/**
 * The kernel options of one slice; human-gate hooks stay behind the fence,
 * and a node failing for re-authorization parks the run (`parkOn`).
 * Exported so a unit test can assert the operator fan cap is forwarded. The
 * cap is a REQUIRED argument, mirroring `syncRunOptions` (adapters/run-composition.ts): neither
 * run path can build kernel options without the operator's setting.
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
  // Operator fan cap (FR-030, FR-034): one host-wide value, branded by the
  // host config parse and applied to EVERY run — never a per-run API.
  fanConcurrencyCap: operatorFanCap,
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
 * What an `authority-changed` failure names in place of an agent client when
 * the run has none to name: a run admitted unbrokered whose DAG this host maps
 * to no agent client. The framework's failure carries the agent client as a
 * required string, persisted as is, so the gap is stated by this explicit
 * marker, never by a blank id an operator cannot tell from a lost value.
 */
export const UNMAPPED_AGENT_CLIENT = "<unmapped>";

/**
 * The agent client a drifted run's failure names: the run's own for a
 * brokered authority. A run admitted unbrokered acted as no agent client, so
 * the failure names the DAG's agent client on this host, the one a brokered
 * admission of the DAG would act as, or the unmapped marker.
 */
const driftedAgentOf = (deps: RunExecutorDeps, req: RunExecutionRequest): string => {
  const { authority } = req.authority;
  return authority.kind === "unbrokered"
    ? (agentClientIdForDag(deps.agentClientMap ?? {}, req.dagId) ?? UNMAPPED_AGENT_CLIENT)
    : authority.agentClientId;
};

/**
 * A change as the run's failure names it: the capability and the change only.
 * A resource-changed change's resources (IN-22) and a permissions-changed
 * change's permissions (ADR-0106) stay in the domain value and the log line
 * (describedChangeOf); the persisted authority-unavailable cause
 * re-establishes exactly these two fields.
 */
const failureChangeOf = ({ capability, change }: AuthorityChange): AuthorityChangedCapability => ({ capability, change });

/** A change as the operator's log line reads it: what moved, from what to what. Names and permissions only, never a credential. */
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

/** What one slice settled as: the kernel's outcome, or the drift check's refusal before any node ran. */
type SliceSettlement =
  | { readonly kind: "ran"; readonly outcome: WorkerJobOutcome<unknown, ParkableReauthorizationFailure> }
  | { readonly kind: "authority-changed"; readonly changed: AuthorityChanged };

/**
 * Inside the slice's one `withRecordedAuthority`: build the slice's NodeContext
 * under the bracket's authority (setup), then run the resumable kernel
 * (execution) minting only through `mintingAuthorityOf` the bracket's run.
 */
const executeSlice = async (
  deps: RunExecutorDeps,
  registered: RegisteredDag,
  req: RunExecutionRequest,
  job: SliceJob,
  fence: SliceFence,
  markExecuting: () => void,
): Promise<SliceSettlement> => {
  const settled = await deps.runAuthority.withRecordedAuthority(req.authority, requirementsOf(registered.dag), async (run) => {
    const { ctx, meterMintedLlm } = await createNodeContextForDag(deps.sharedInfra, registered, req.runId, fence.signal, run.authority, {
      routedTenant: deps.tenant,
      resumableRunTtlSec: deps.runRetentionTtlSec,
    });
    markExecuting();
    return runResumableDagJob<unknown, unknown, ParkableReauthorizationFailure>(
      registered.dag,
      req.input,
      ctx,
      sliceRunOptions(deps.fanConcurrencyCap, req, job, fence, mintingAuthorityOf(run, meterMintedLlm)),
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
 * the caller's failure boundary settles it. A `parked` outcome (the framework
 * park seam, LC-3) is a node that failed for its delegated credential needing
 * the initiator's re-authorization (`isReauthorizationRequired`, the slice's
 * `parkOn`): it settles `awaiting-reauthorization` at that node, naming the
 * capability (the failure's scope) and why (AD-13), with a refusal's claims
 * challenge (ADR-0111). A parked fan summary is one map node's error: the
 * settle reads the primary's capability and reason, so the caller sees the
 * lowest-index cause and every other cause stays in the persisted summary
 * (ADR-0096 amendment, #77). Exported so a unit test pins every arm.
 */
export const toSettledOutcome = (outcome: WorkerJobOutcome<unknown, ParkableReauthorizationFailure>): RunExecOutcome =>
  match(outcome)
    .returnType<RunExecOutcome>()
    .with({ kind: "completed" }, ({ output }) => ({ kind: "completed", output }))
    .with({ kind: "suspended" }, ({ nodeId, prompt: raw }) => {
      const prompt = asNonEmptyString(raw);
      if (prompt === undefined) {
        throw new Error(`run suspended at '${nodeId}' with an empty review prompt`);
      }
      return { kind: "suspended", nodeId, prompt };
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
 * A failed slice whose durable checkpoint write also failed (or whose
 * checkpoint state cannot be inspected) fails closed; `null` when the
 * checkpoint channel is clean.
 */
const checkpointFailClosed = (
  sliceError: unknown,
  job: RunExecutionJob,
  logger: LogPort | undefined,
  attribution: SliceAttribution,
): RunExecOutcome | null => {
  let checkpointFailure: HostError | null;
  try {
    checkpointFailure = job.checkpointFailure();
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
 * Setup phase: a host wiring fault (the factory's fail-closed throws).
 * Execution phase: runResumableDagJob threw on a genuine run failure (incl.
 * abort). Checkpoint infrastructure failures fail closed first; all remaining
 * throws become a terminal failed outcome with the original diagnostic and are
 * logged at error with the message: the recorded FrameworkError carries that
 * message as the operator's durable diagnostic.
 */
const settleSliceFailure = (
  sliceError: unknown,
  job: RunExecutionJob,
  phase: SlicePhase,
  logger: LogPort | undefined,
  attribution: SliceAttribution,
): RunExecOutcome => {
  const closed = checkpointFailClosed(sliceError, job, logger, attribution);
  if (closed !== null) return closed;
  logWithoutThrowing(
    logger,
    "error",
    phase === "setup" ? "hitl: run slice setup failed" : "hitl: run slice failed",
    { ...attribution, error: safeErrorMessage(sliceError) },
  );
  return { kind: "failed", error: toFrameworkError(sliceError) };
};

/**
 * One execution slice runs from resume to the next gate/terminal — bounded
 * compute. The DAG's configured timeout bounds the slice (the human wait
 * happens BETWEEN slices, while parked, and is not bounded by this).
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
  const fence = openSliceFence(req.signal);
  let phase: SlicePhase = "setup";
  try {
    // JobLike is an external shell port. Keep both its typed Err and any
    // contract-violating throw inside run's never-throw boundary.
    const startedJob = await req.job.startSlice(timeoutMs);
    if (!startedJob.ok) return err(startedJob.error);
    const fencedJob = deadlineFencedJob(startedJob.value, fence.assertAuthorized);
    const slice = executeSlice(deps, registered, req, fencedJob, fence, () => {
      phase = "execution";
    });
    const completion = await settleBeforeDeadline(
      slice,
      timeoutMs,
      fence.expire,
      lateSliceDiagnostics(logger, attribution),
    );
    if (completion.kind === "timed-out") return ok(sliceTimedOut(timeoutMs, logger, attribution));
    const settlement = completion.value;
    return ok(
      settlement.kind === "ran" ? toSettledOutcome(settlement.outcome) : authorityChangedOutcome(deps, req, settlement.changed),
    );
  } catch (e) {
    return ok(settleSliceFailure(e, req.job, phase, logger, attribution));
  } finally {
    fence.release();
  }
};

export const createRunExecutor = (deps: RunExecutorDeps): RunExecutorPort => ({
  seedCheckpoint: async (dagId, input) =>
    seedRunCheckpoint(deps.getRegisteredDag(dagId), dagId, input),
  run: (req) => runSlice(deps, req),
});

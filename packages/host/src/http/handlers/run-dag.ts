/**
 * Run DAG handler — POST /dags/:id/run
 *
 * FR-020: sync DAGs answer 200 with the result; DAGs with a `humanReview` gate
 *         fork to the durable HITL engine and answer 202 + runId.
 * FR-026: error responses are machine-readable JSON.
 * FR-027: per-DAG concurrency limit exceeded returns 429 with Retry-After.
 * FR-028: per-DAG timeout returns 408 with the run ID.
 *
 * Run admission: every admission refusal precedes the HITL fork, concurrency,
 * the circuit and any context, and answers `run-authority-refused{refusal}`.
 * A sync run makes exactly one `runAuthority.withEstablishedAuthority` call,
 * which establishes the authority, fixes the deadline and releases by the
 * body's ending (INV-4 sibling); its AuthorizedRun is the only minting handle
 * (INV-6 sibling), and the route's timer runs to its deadline (IN-3). An
 * establishment refusal therefore comes after the concurrency token and the
 * circuit permit, and resolves the probe by its status (failure at 500+).
 */

import type { Context } from "hono";
import type {
  Result,
  NodeContext,
  FrameworkError,
  ScopedLlmMeter,
  RunId,
  DagId,
} from "@fuguejs/framework";
import {
  formatFrameworkError,
  runId as makeRunId,
  safeErrorMessage,
  tryDagId,
} from "@fuguejs/framework";
import type { DagDef } from "@fuguejs/framework";
import type { HostEnv } from "../env.js";
import type { NodeContextForDag } from "../../domain/run-context.js";
import { authorizeDagAccess } from "./dag-access.js";
import { errorResponse, hostUnavailableResponse, successResponse } from "../response.js";
import type { HostError } from "../../domain/host-error.js";
import {
  circuitOpen,
  discloseHostError,
  formatHostError,
  retryAfterSecondsFor,
} from "../../domain/host-error.js";
import type { RouteStep } from "../route-step.js";
import { isServerStatusRefusal, runAuthorityRefusedResponse } from "../run-authority-refused-response.js";
import { getRegistry } from "../../domain/host-state.js";
import { lookupDag } from "../../domain/registry.js";
import type { RegisteredDag, Registry } from "../../domain/registry.js";
import { acquire, release } from "../../domain/concurrency.js";
import type { AcquireToken, ConcurrencyState } from "../../domain/concurrency.js";
import { checkCircuit, markSuccess, markFailure } from "../../domain/circuit-guard.js";
import type { CircuitPermit } from "../../domain/circuit-guard.js";
import { DEFAULTS } from "../../domain/circuit-breaker.js";
import type { CircuitPort, CircuitConfig } from "../../domain/circuit-guard.js";
import { classifyFrameworkError } from "../../domain/framework-error-http.js";
import { durationOfMs, epochMsOf, remainingUntil } from "../../domain/duration.js";
import type {
  AdmitRunAuthorityFn,
  AdmittedRun,
  AuthorizedRun,
  EpochMs,
  RunAuthority,
  RunAuthorityRefusal,
  SyncRunBracket,
  SyncRunEnding,
} from "../../domain/run-authority-contract.js";
import type { HitlRunService } from "../../hitl/service.js";
import { settleBeforeDeadline, type DeadlineDiagnostics } from "../../domain/settle-before-deadline.js";
import { discloseAndLogFrameworkError, logWithoutThrowing } from "../../diagnostic-logging.js";
import type { LogPort } from "../../ports.js";
import { DELEGATED_AUTHORIZATION_HEADER, parseDelegatedTokenHeader } from "../delegated-token-header.js";

export interface RunDagDeps {
  /** Durable HITL run service (ADR-0060); when undefined a HITL DAG is refused 501. */
  readonly hitl?: HitlRunService;
  readonly admitRunAuthority: AdmitRunAuthorityFn;
  /** The route's whole view of the run-authority lifecycle. */
  readonly runAuthority: SyncRunBracket;
  readonly getConcurrency: () => ConcurrencyState;
  readonly setConcurrency: (s: ConcurrencyState) => void;
  readonly circuit: CircuitPort;
  readonly circuitConfig: CircuitConfig;
  readonly createContext: (
    registered: RegisteredDag,
    runId: RunId,
    signal: AbortSignal,
    authority: RunAuthority,
  ) => Promise<NodeContextForDag>;
  /** Mints each node's declared scopes at dispatch through the run's one handle; nothing for an unbrokered run. */
  readonly executeDag: <I, O>(
    dag: DagDef,
    input: I,
    ctx: NodeContext,
    run: AuthorizedRun,
    meterMintedLlm: ScopedLlmMeter,
  ) => Promise<Result<O, FrameworkError>>;
  readonly clock: () => number;
  readonly newRunId?: () => RunId;
  readonly logger?: LogPort;
}

/**
 * One response shape for every HostError this handler returns; status and
 * Retry-After come from the tables in `host-error.ts`.
 *
 * Security (OWASP A09/A05): the body is decided by `discloseHostError`, the
 * same authority the error-handler middleware reads. Some HostErrors (the HITL
 * `startRun` failure) never reach that middleware and can carry 5xx kinds whose
 * text splices internal state, so a server fault gets the generic message with
 * no `details`, and its detail is logged instead.
 */
const hostErrorResponse = (
  c: Context,
  dagId: string,
  error: HostError,
  details?: unknown,
  logger?: LogPort,
): Response => {
  const retryAfter = retryAfterSecondsFor(error);
  const disclosure = discloseHostError(error);
  const headers = retryAfter !== undefined
    ? { headers: { "Retry-After": String(retryAfter) } }
    : {};

  if (disclosure.kind === "server-fault") {
    logWithoutThrowing(logger, "error", "Host error in run-dag handler", {
      kind: error.kind,
      detail: disclosure.detail,
      dagId,
    });
    return errorResponse(c, disclosure.status, error.kind, disclosure.message, {
      dagId,
      ...headers,
    });
  }

  return errorResponse(c, disclosure.status, error.kind, disclosure.message, {
    dagId,
    ...(details !== undefined ? { details } : {}),
    ...headers,
  });
};

/** How a sync body's framework result ends the run: Ok completed, a cancelled run aborted, every other error failed. */
const endingOf = (result: Result<unknown, FrameworkError>): SyncRunEnding => ({
  outcome: result.ok ? "completed" : result.error.kind === "aborted" ? "aborted" : "failed",
});

const ABORTED: SyncRunEnding = { outcome: "aborted" };

/**
 * `resolveRawId` defaults to the `:id` path param; the custom-route fallback
 * (router.ts) maps a registration's `route` override back to its DAG id, so
 * both entry points share this one handler.
 */
export const createRunDagHandler = (
  deps: RunDagDeps,
  resolveRawId: (c: Context<HostEnv>) => string = (c) => c.req.param("id") ?? "",
) => {
  return async (c: Context<HostEnv>): Promise<Response> => {
    const rawId = resolveRawId(c);
    const dagIdResult = tryDagId(rawId);
    if (!dagIdResult.ok) {
      return errorResponse(c, 400, "invalid-dag-id", `Invalid DAG ID '${rawId}': ${dagIdResult.error}`, {
        details: { raw: rawId },
      });
    }
    const dagId = dagIdResult.value;
    const hostState = c.get("hostState");

    const unavailable = hostUnavailableResponse(c, hostState);
    if (unavailable) return unavailable;
    const servable = servableDag(c, getRegistry(hostState), dagId, deps.logger);
    if (!servable.ok) return servable.response;
    const registered = servable.value;

    const access = authorizeDagAccess(c, dagId, registered);
    if (!access.ok) return access.response;

    const input = await parseRunInput(c, dagId, registered);
    if (!input.ok) return input.response;

    // Admission precedes the HITL fork, concurrency, the circuit and any egress
    // beyond the delegated token's verification; it binds the run id minted here.
    const requestRunId = deps.newRunId?.() ?? makeRunId(crypto.randomUUID());
    const header = parseDelegatedTokenHeader(c.req.header(DELEGATED_AUTHORIZATION_HEADER));
    const admission = await deps.admitRunAuthority(access.identity, registered, header, requestRunId);
    if (!admission.ok) return runAuthorityRefusedResponse(c, admission.error, { dagId }, deps.logger);

    const isHitlDag = registered.dag.nodes.some((n) => n.humanReview !== undefined);
    if (isHitlDag) return startHitlRun(c, deps, dagId, admission.value, input.value);
    return runSync({ c, deps, registered, input: input.value, admitted: admission.value });
  };
};

/** "No registry yet" and "registry without this DAG" share one 404 shape; only `available` differs. */
const servableDag = (
  c: Context<HostEnv>,
  registry: Registry | undefined,
  dagId: DagId,
  logger: LogPort | undefined,
): RouteStep<RegisteredDag> => {
  const registered = registry ? lookupDag(registry, dagId) : undefined;
  if (!registered) {
    const available = registry ? Array.from(registry.dags.keys()) : [];
    const notFound: HostError = { kind: "dag-not-found", dagId, available };
    return { ok: false, response: hostErrorResponse(c, dagId, notFound, { available }) };
  }
  if (registered.status.kind === "disabled") {
    const disabled: HostError = { kind: "dag-disabled", dagId, reason: registered.status.reason };
    // 503 is a server fault: the reason is withheld from the body, so the
    // logger is its only channel to an operator.
    return { ok: false, response: hostErrorResponse(c, dagId, disabled, undefined, logger) };
  }
  return { ok: true, value: registered };
};

const parseRunInput = async (c: Context<HostEnv>, dagId: DagId, registered: RegisteredDag): Promise<RouteStep<unknown>> => {
  let input: unknown;
  try {
    input = await c.req.json();
  } catch (e: unknown) {
    const errorMsg = safeErrorMessage(e);
    const parseErr: HostError = { kind: "body-parse-failed", dagId, message: errorMsg };
    return { ok: false, response: hostErrorResponse(c, dagId, parseErr, { message: errorMsg }) };
  }
  const parseResult = registered.inputSchema.safeParse(input);
  if (!parseResult.success) {
    const issues = parseResult.error?.issues ?? [];
    const validationErr: HostError = { kind: "input-validation-failed", dagId, issues };
    return { ok: false, response: hostErrorResponse(c, dagId, validationErr, { issues }) };
  }
  return { ok: true, value: parseResult.data };
};

/**
 * HITL fork (ADR-0060): a `humanReview` DAG may park for an unbounded time, so
 * it is enqueued on the durable engine and answers 202; the client polls
 * `GET /runs/:runId`.
 */
const startHitlRun = async (
  c: Context<HostEnv>,
  deps: RunDagDeps,
  dagId: DagId,
  admitted: AdmittedRun,
  input: unknown,
): Promise<Response> => {
  if (!deps.hitl) {
    return errorResponse(c, 501, "hitl-not-configured",
      `DAG '${dagId}' declares human review but this host is not configured for HITL`,
      { dagId },
    );
  }
  const started = await deps.hitl.startRun(admitted, input);
  if (!started.ok) {
    return started.error.kind === "run-authority-refused"
      ? runAuthorityRefusedResponse(c, started.error.refusal, { dagId }, deps.logger)
      : hostErrorResponse(c, dagId, started.error, undefined, deps.logger);
  }
  return c.json(
    { ok: true as const, data: { runId: started.value.runId, status: "queued" }, runId: started.value.runId },
    202,
  );
};

/** The DAG's circuit-breaker override merged field by field over the host default. */
const effectiveCircuitConfig = (registered: RegisteredDag, host: CircuitConfig): CircuitConfig => {
  const cbOverride = registered.config.circuitBreaker;
  return {
    threshold: cbOverride?.failureThreshold ?? host.threshold,
    windowMs: host.windowMs,
    cooldownMs: cbOverride?.resetTimeoutMs ?? host.cooldownMs,
  };
};

/** Run id and DAG id are read from `admitted` alone, so no request can pair a run id with the wrong admission. */
type SyncRequest = {
  readonly c: Context<HostEnv>;
  readonly deps: RunDagDeps;
  readonly registered: RegisteredDag;
  readonly input: unknown;
  readonly admitted: AdmittedRun;
};

const runSync = async (request: SyncRequest): Promise<Response> => {
  const { deps, registered } = request;
  // Concurrency before the circuit: the half-open probe is single-use, and
  // spending it on a request then refused 429 would wedge the breaker at
  // half-open until the next git sync force-reset.
  const now = deps.clock();
  const circuitConfig = effectiveCircuitConfig(registered, deps.circuitConfig);
  const slot = admitExecution(request, now, circuitConfig);
  if (!slot.ok) return slot.response;
  const { token, permit } = slot.value;

  try {
    return await bracketedAnswer({ ...request, permit, circuitConfig });
  } finally {
    // Releases on every path. This read-transform-write must stay synchronous
    // (no await): the single-threaded event loop makes it atomic.
    const currentConcurrency = deps.getConcurrency();
    deps.setConcurrency(release(currentConcurrency, token));
  }
};

type ExecutionSlot = { readonly token: AcquireToken; readonly permit: CircuitPermit };

/** The concurrency token, then the circuit check; a denied circuit gives the token back. */
const admitExecution = (
  { c, deps, admitted }: SyncRequest,
  now: number,
  circuitConfig: CircuitConfig,
): RouteStep<ExecutionSlot> => {
  const { dagId } = admitted;
  const acquireResult = acquire(deps.getConcurrency(), dagId, now);
  if (!acquireResult.ok) {
    const atGlobalCapacity = acquireResult.error.kind === "global-at-capacity";
    const concErr: HostError = atGlobalCapacity
      ? { kind: "global-concurrency-exceeded" }
      : { kind: "dag-concurrency-exceeded", dagId };
    return { ok: false, response: hostErrorResponse(c, dagId, concErr, { scope: atGlobalCapacity ? "global" : "dag" }) };
  }
  deps.setConcurrency(acquireResult.value.state);
  const token = acquireResult.value.token;

  const circuitCheck = checkCircuit(deps.circuit, dagId, now, circuitConfig);
  if (!circuitCheck.allowed) {
    deps.setConcurrency(release(deps.getConcurrency(), token));
    // Retry-After falls back to the same DEFAULTS.cooldownMs `attemptReset`
    // uses, so the header matches the real reset window.
    const open = circuitOpen(dagId, circuitConfig.cooldownMs ?? DEFAULTS.cooldownMs);
    // A 503 server fault, and the pure breaker logs nothing: without the
    // logger an open breaker would be invisible end-to-end.
    return { ok: false, response: hostErrorResponse(c, dagId, open, undefined, deps.logger) };
  }
  return { ok: true, value: { token, permit: circuitCheck.permit } };
};

/**
 * A host malfunction is a `failure`; a settled "no" (a refusal below 500, a
 * policy refusal, a usage limit) is a `success`. The probe is always resolved,
 * so it never wedges.
 */
type CircuitVerdict = "success" | "failure";

type SyncAnswer = { readonly response: Response; readonly verdict: CircuitVerdict };

const refusalVerdict = (refusal: RunAuthorityRefusal): CircuitVerdict => (isServerStatusRefusal(refusal) ? "failure" : "success");

/** The route's only markSuccess / markFailure. */
const resolveProbe = ({ deps, permit, circuitConfig }: SyncRun, verdict: CircuitVerdict): void => {
  if (verdict === "failure") markFailure(permit, deps.clock(), circuitConfig);
  else markSuccess(permit, deps.clock());
};

/** A thrown bracket has no answer to carry a verdict: the probe fails once and the throw propagates unchanged. */
const failingProbeOnThrow = async <T>(run: SyncRun, bracket: () => Promise<T>): Promise<T> => {
  try {
    return await bracket();
  } catch (thrown: unknown) {
    resolveProbe(run, "failure");
    throw thrown;
  }
};

/** An establishment refusal means the body never ran: the refusal answers, its verdict decided by its status. */
const bracketedAnswer = async (run: SyncRun): Promise<Response> => {
  const { c, deps, registered, admitted } = run;
  const timeoutMs = registered.config.timeout;
  const bracketed = await failingProbeOnThrow(run, () =>
    deps.runAuthority.withEstablishedAuthority(admitted, durationOfMs(timeoutMs), (authorized, deadlineMs) =>
      runUnderAuthority(run, authorized, deadlineMs),
    ),
  );
  if (bracketed.ok) {
    resolveProbe(run, bracketed.value.verdict);
    return bracketed.value.response;
  }
  resolveProbe(run, refusalVerdict(bracketed.error));
  return runAuthorityRefusedResponse(c, bracketed.error, { dagId: admitted.dagId }, deps.logger);
};

type SyncRun = SyncRequest & {
  readonly permit: CircuitPermit;
  readonly circuitConfig: CircuitConfig;
};

type BodyAnswer = { readonly ending: SyncRunEnding; readonly value: SyncAnswer };

/** The route's own abort reason, telling its timeout apart from a caller cancel. */
const HOST_TIMEOUT = Symbol("host-timeout");

type PipelineSettlement = { readonly built: NodeContextForDag; readonly result: Result<unknown, FrameworkError> };

/** FR-028: the route's 408, a circuit failure. */
const timeoutAnswer = (run: SyncRun): BodyAnswer => {
  const { c, registered, admitted: { dagId, runId } } = run;
  const timeoutMs = registered.config.timeout;
  const timeoutErr: HostError = { kind: "timeout", dagId, runId, timeoutMs };
  return {
    ending: ABORTED,
    value: {
      response: errorResponse(c, 408, timeoutErr.kind, formatHostError(timeoutErr), { dagId, runId, details: { timeoutMs } }),
      verdict: "failure",
    },
  };
};

/** A pipeline settling after the route answered 408 is logged, never answered. */
const lateSettlementDiagnostics = (run: SyncRun): DeadlineDiagnostics<PipelineSettlement> => {
  const { deps, admitted: { dagId, runId } } = run;
  return {
    onLateFulfillment: ({ result }) =>
      result.ok
        ? logWithoutThrowing(deps.logger, "warn", "host: DAG execution completed after request deadline", {
            dagId,
            runId,
            consequence: "effects completed after HTTP 408; client retry may duplicate work",
          })
        : logWithoutThrowing(deps.logger, "error", "host: DAG execution failed after request deadline", {
            dagId,
            runId,
            error: formatFrameworkError(result.error),
          }),
    onLateRejection: (error) =>
      logWithoutThrowing(deps.logger, "error", "host: DAG pipeline rejected after request deadline", { dagId, runId, error: safeErrorMessage(error) }),
    onTimeoutCancellationFailure: (error) =>
      logWithoutThrowing(deps.logger, "error", "host: request timeout cancellation failed", { dagId, runId, error: safeErrorMessage(error) }),
  };
};

/**
 * A settled "no" (403), a rejected request (422) and a usage limit (429) are
 * not host malfunctions and count as a circuit `success`; 500 and 503 are a
 * `failure`. A server fault answers the generic message, its detail logged with
 * the run id the body carries so an operator can find it from a caller's report.
 */
const resultAnswer = (run: SyncRun, { built, result }: PipelineSettlement, durationMs: number): BodyAnswer => {
  const { c, deps, admitted: { dagId } } = run;
  const runId = built.ctx.runId;
  const ending = endingOf(result);
  if (result.ok) {
    return { ending, value: { response: successResponse(c, result.value, { runId, durationMs }), verdict: "success" } };
  }
  const { kind } = result.error;
  const cls = classifyFrameworkError(result.error);
  const disclosure = discloseAndLogFrameworkError(deps.logger, "host: DAG run failed", { dagId, runId }, result.error);
  return {
    ending,
    value: {
      response: errorResponse(c, disclosure.status, kind, disclosure.message, {
        details: disclosure.details,
        dagId,
        runId,
        ...(cls.retryAfterSeconds !== undefined ? { headers: { "Retry-After": String(cls.retryAfterSeconds) } } : {}),
      }),
      verdict: cls.countsAsCircuitFailure ? "failure" : "success",
    },
  };
};

/**
 * The bracket's body: races the pipeline against the run's deadline (IN-3: the
 * timer runs to `deadlineMs`, never from request arrival). A pipeline that
 * throws before the timeout rejects the body; the bracket releases and
 * rethrows, and `failingProbeOnThrow` fails the probe.
 */
const runUnderAuthority = async (run: SyncRun, authorized: AuthorizedRun, deadlineMs: EpochMs): Promise<BodyAnswer> => {
  const { deps, registered, input, admitted } = run;
  const controller = new AbortController();
  const startTime = deps.clock();
  const remaining = remainingUntil(deadlineMs, epochMsOf(startTime));
  if (remaining === 0) return timeoutAnswer(run);

  try {
    const pipeline = (async (): Promise<PipelineSettlement> => {
      const built = await deps.createContext(registered, admitted.runId, controller.signal, authorized.authority);
      const result = await deps.executeDag(registered.dag, input, built.ctx, authorized, built.meterMintedLlm);
      return { built, result };
    })();
    const completion = await settleBeforeDeadline(pipeline, remaining, () => controller.abort(HOST_TIMEOUT), lateSettlementDiagnostics(run));
    if (completion.kind === "timed-out") return timeoutAnswer(run);

    // A cooperative runtime settles cancellation as Result.err; the sentinel
    // tells this timeout from a caller cancel and keeps FR-028's 408.
    const { result } = completion.value;
    if (!result.ok && result.error.kind === "aborted" && controller.signal.reason === HOST_TIMEOUT) return timeoutAnswer(run);
    return resultAnswer(run, completion.value, deps.clock() - startTime);
  } catch (e: unknown) {
    // Only a rejection before the timeout reaches here; later ones are
    // late-settlement diagnostics.
    throw new Error(`Unhandled error executing DAG '${admitted.dagId}'`, { cause: e });
  }
};

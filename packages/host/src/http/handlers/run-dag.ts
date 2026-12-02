/**
 * Run DAG handler — POST /dags/:id/run
 *
 * FR-020: Executes a DAG and returns the result as JSON with 200 (the
 *         synchronous, non-HITL path). DAGs declaring a `humanReview` gate fork
 *         to the durable HITL engine and return 202 + runId instead (step 3).
 * FR-026: Error responses are machine-readable JSON with error/message/details/dagId/runId
 * FR-027: Per-DAG concurrency limit exceeded returns 429 with Retry-After
 * FR-028: Per-DAG timeout returns 408 with run ID (enables future resumption)
 *
 * Run admission (Component Design › Run Admission): after the body and schema
 * checks, `admitRunAuthority` decides the run's authority from the
 * authenticated identity, the registered DAG and the delegated-token header.
 * Every ADMISSION refusal precedes the HITL fork, concurrency, the circuit and
 * any context, and answers `run-authority-refused{refusal}`. A HITL DAG forks
 * with the AdmittedRun itself. A sync run makes exactly one
 * `runAuthority.withEstablishedAuthority` call: the bracket establishes (or
 * binds) the run's authority, fixes its deadline, and releases by the body's
 * ending (INV-4 sibling); the body hands `createContext` the bracket's
 * authority and `executeDag` the bracket's AuthorizedRun, the only minting
 * handle (INV-6 sibling). The route's timer runs to that deadline (IN-3). A
 * sync run's ESTABLISHMENT refusal therefore comes inside that bracket, after
 * the concurrency token and the circuit permit: it answers
 * `run-authority-refused{refusal}` too, and resolves the circuit probe by its
 * status (a failure at 500 or above, else a success).
 */

import type { Context } from "hono";
import type {
  AuthorityUnavailableError,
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
  httpStatusFor,
  retryAfterSecondsFor,
} from "../../domain/host-error.js";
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
import { logWithoutThrowing } from "../../hitl/diagnostic-logging.js";
import type { LogPort } from "../../ports.js";
import { DELEGATED_AUTHORIZATION_HEADER, parseDelegatedTokenHeader } from "../delegated-token-header.js";

// ---------------------------------------------------------------------------
// Types for the handler's dependencies (injectable for testing)
// ---------------------------------------------------------------------------

export interface RunDagDeps {
  /**
   * Durable HITL run service (ADR-0060). When a target DAG declares a
   * `humanReview` gate, the admitted run is enqueued here and the request
   * returns `202 {runId}` (poll `GET /runs/:runId`) instead of executing
   * inline. When undefined, a HITL DAG is refused (501) — the host must be
   * configured for human review. Non-HITL DAGs never touch this.
   */
  readonly hitl?: HitlRunService;
  /** Two-pass admission (the run-authority wiring's): every admission refusal precedes the HITL fork, concurrency and egress. */
  readonly admitRunAuthority: AdmitRunAuthorityFn;
  /** The sync bracket: the route's whole view of the run-authority lifecycle. */
  readonly runAuthority: SyncRunBracket;
  readonly getConcurrency: () => ConcurrencyState;
  readonly setConcurrency: (s: ConcurrencyState) => void;
  readonly circuit: CircuitPort;
  readonly circuitConfig: CircuitConfig;
  /** Build the base NodeContext for a run under the bracket's authority, handed back by identity. */
  readonly createContext: (
    registered: RegisteredDag,
    runId: RunId,
    signal: AbortSignal,
    authority: RunAuthority,
  ) => Promise<NodeContextForDag>;
  /**
   * Execute the DAG under the bracket's AuthorizedRun: the implementation
   * mints each node's declared scopes at dispatch through that run's one
   * handle (`mintingAuthorityOf`), and mints nothing for an unbrokered run.
   */
  readonly executeDag: <I, O>(
    dag: DagDef,
    input: I,
    ctx: NodeContext,
    run: AuthorizedRun,
    meterMintedLlm: ScopedLlmMeter,
  ) => Promise<Result<O, FrameworkError>>;
  readonly clock: () => number;
  readonly newRunId?: () => RunId;
  /** Optional structured diagnostics for failures settling after a hard deadline. */
  readonly logger?: LogPort;
}

/**
 * One response shape for every HostError this handler returns: status and
 * Retry-After both come from the authoritative tables in `host-error.ts`
 * (`httpStatusFor` / `retryAfterSecondsFor`) rather than being hand-copied per
 * call site, so a policy change lands in one place and the two can never
 * disagree about the same kind.
 *
 * SECURITY (information disclosure — OWASP A09/A05): what the body may say is
 * decided by `discloseHostError`, the SAME authority the error-handler
 * middleware reads. This handler renders some HostErrors itself — notably the
 * HITL `startRun` failure below, which never reaches that middleware and can
 * carry 5xx kinds (`internal-invariant-violated`, `spend-ledger-unavailable`)
 * whose formatted text splices raw internal state. A server fault therefore
 * gets the generic message with NO `details`, and its detail is logged instead.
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
  // Headers (e.g. Retry-After) stay safe to advertise on either branch.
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

/**
 * A refused run: `run-authority-refused{refusal}` at the table's status, the
 * typed refusal as `details`. IN-28: a refusal at 500 or above (a custody
 * defect, a rejected federation, an unreachable or unconfigured leg, an
 * unknown capability) is the operator's to act on, so it leaves one
 * server-side line naming its kind (and an establishment's reason), never a
 * claim or token: the refusal carries none.
 */
const refusedResponse = (c: Context, dagId: string, refusal: RunAuthorityRefusal, logger: LogPort | undefined): Response => {
  const error: HostError = { kind: "run-authority-refused", refusal };
  const status = httpStatusFor(error);
  if (status >= 500) {
    logWithoutThrowing(logger, "error", "run-dag: run authority refused at a server status", {
      kind: error.kind,
      refusal: refusal.kind,
      ...(refusal.kind === "delegation-not-established" ? { reason: refusal.reason } : {}),
      status,
      dagId,
    });
  }
  return hostErrorResponse(c, dagId, error, { refusal }, logger);
};

/** How a sync body's framework result ends the run: Ok completed, a cancelled run aborted, every other error failed. */
const endingOf = (result: Result<unknown, FrameworkError>): SyncRunEnding => ({
  outcome: result.ok ? "completed" : result.error.kind === "aborted" ? "aborted" : "failed",
});

const ABORTED: SyncRunEnding = { outcome: "aborted" };

/**
 * Creates the run-dag handler with injected dependencies.
 *
 * `resolveRawId` extracts the target DAG id from the request — defaults to the
 * `:id` path param. The custom-route fallback (router.ts) injects a resolver
 * that maps a registration's `route` override back to its DAG id, so both
 * entry points share this one handler (auth, concurrency, circuit, caching).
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

    // 1. Reject if host cannot serve requests (booting, draining, stopped)
    const unavailable = hostUnavailableResponse(c, hostState);
    if (unavailable) return unavailable;
    const servable = servableDag(c, getRegistry(hostState), dagId, deps.logger);
    if (!servable.ok) return servable.response;
    const registered = servable.value;

    // 1.5. Authorization — check team scope and carry the parsed identity.
    const access = authorizeDagAccess(c, dagId, registered);
    if (!access.ok) return access.response;

    // 2. Parse and validate input
    const input = await parseRunInput(c, dagId, registered);
    if (!input.ok) return input.response;

    // 2.5. Run admission: the run's authority, decided before the HITL fork,
    // concurrency, the circuit and any egress beyond the delegated token's
    // verification. The run id is minted here and bound by admission.
    const requestRunId = deps.newRunId?.() ?? makeRunId(crypto.randomUUID());
    const header = parseDelegatedTokenHeader(c.req.header(DELEGATED_AUTHORIZATION_HEADER));
    const admission = await deps.admitRunAuthority(access.identity, registered, header, requestRunId);
    if (!admission.ok) return refusedResponse(c, dagId, admission.error, deps.logger);

    const isHitlDag = registered.dag.nodes.some((n) => n.humanReview !== undefined);
    if (isHitlDag) return startHitlRun(c, deps, dagId, admission.value, input.value);
    return runSync({ c, deps, registered, input: input.value, runId: requestRunId }, dagId, admission.value);
  };
};

/** A route step's outcome: its value, or the response that already answers the request. */
type RouteStep<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly response: Response };

/**
 * The registered DAG the request targets, when this host serves it.
 * "no registry yet" and "registry without this DAG" are the SAME answer to the
 * caller — this DAG is not servable — and differ only in what can be listed
 * as available. Deriving `available` from the registry (empty when there is
 * none) keeps one 404 shape instead of two that could drift apart.
 */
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
    // 503 → `server-fault`: the reason is withheld from the body, so the
    // logger is the ONLY channel it can reach an operator through.
    return { ok: false, response: hostErrorResponse(c, dagId, disabled, undefined, logger) };
  }
  return { ok: true, value: registered };
};

/** The request body, parsed as JSON and validated against the DAG's input schema. */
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
 * 3. HITL fork (ADR-0060): a DAG declaring a `humanReview` gate cannot run
 * synchronously — it may park for a human for an unbounded time. Enqueue the
 * admitted run on the durable run engine and return 202 + runId; the client
 * polls `GET /runs/:runId`.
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
      ? refusedResponse(c, dagId, started.error.refusal, deps.logger)
      : hostErrorResponse(c, dagId, started.error, undefined, deps.logger);
  }
  // 202 Accepted: the run is queued for durable execution; poll GET /runs/:id.
  return c.json(
    { ok: true as const, data: { runId: started.value.runId, status: "queued" }, runId: started.value.runId },
    202,
  );
};

/**
 * Effective circuit config: per-DAG override (if declared) merged over the host
 * default. Each field the DAG omits falls back to the host-level config.
 */
const effectiveCircuitConfig = (registered: RegisteredDag, host: CircuitConfig): CircuitConfig => {
  const cbOverride = registered.config.circuitBreaker;
  return {
    threshold: cbOverride?.failureThreshold ?? host.threshold,
    windowMs: host.windowMs,
    cooldownMs: cbOverride?.resetTimeoutMs ?? host.cooldownMs,
  };
};

/** What the route knows of a sync run before it is admitted to execution. */
type SyncRequest = {
  readonly c: Context<HostEnv>;
  readonly deps: RunDagDeps;
  readonly registered: RegisteredDag;
  readonly input: unknown;
  readonly runId: RunId;
};

/** The sync path: admission to execution, then the one sync bracket. */
const runSync = async (request: SyncRequest, dagId: DagId, admitted: AdmittedRun): Promise<Response> => {
  const { deps, registered } = request;
  // 4. Acquire per-DAG concurrency token BEFORE consuming the circuit probe.
  //
  // INVARIANT: the circuit's half-open probe is a single-use resource. It must
  // only be spent on a request we are actually going to execute. If we consumed
  // it before concurrency admission and then rejected with 429, the breaker would
  // be stranded at half-open{testRequestAllowed:false} with no mark* call to move
  // it forward — wedged until the next git sync force-reset. So admission first.
  const now = deps.clock();
  const circuitConfig = effectiveCircuitConfig(registered, deps.circuitConfig);
  const slot = admitExecution(request, dagId, now, circuitConfig);
  if (!slot.ok) return slot.response;
  const { token, permit } = slot.value;

  // 6. Execute DAG inside the one sync bracket. INVARIANT: the outer finally
  // releases the concurrency token on every path, a rejected body included.
  try {
    return await bracketedAnswer({ ...request, permit, circuitConfig }, dagId, admitted);
  } finally {
    // INVARIANT: This read-transform-write MUST remain synchronous (no await).
    // Single-threaded event loop guarantees atomicity within a tick.
    const currentConcurrency = deps.getConcurrency();
    deps.setConcurrency(release(currentConcurrency, token));
  }
};

/** A run admitted to execution: its concurrency token and the circuit's permit. */
type ExecutionSlot = { readonly token: AcquireToken; readonly permit: CircuitPermit };

/** Steps 4 and 5: the concurrency token, then the circuit check; a denied circuit gives the token back. */
const admitExecution = (
  { c, deps }: SyncRequest,
  dagId: DagId,
  now: number,
  circuitConfig: CircuitConfig,
): RouteStep<ExecutionSlot> => {
  const acquireResult = acquire(deps.getConcurrency(), dagId, now);
  if (!acquireResult.ok) {
    // ONE test of the capacity scope: the error kind and the `scope` detail
    // are two views of the same fact.
    const atGlobalCapacity = acquireResult.error.kind === "global-at-capacity";
    const concErr: HostError = atGlobalCapacity
      ? { kind: "global-concurrency-exceeded" }
      : { kind: "dag-concurrency-exceeded", dagId };
    return { ok: false, response: hostErrorResponse(c, dagId, concErr, { scope: atGlobalCapacity ? "global" : "dag" }) };
  }
  deps.setConcurrency(acquireResult.value.state);
  const token = acquireResult.value.token;

  // 5. Check circuit breaker state. If it denies, release the slot we just took
  // so a rejected request leaves no trace on the concurrency counters.
  const circuitCheck = checkCircuit(deps.circuit, dagId, now, circuitConfig);
  if (!circuitCheck.allowed) {
    deps.setConcurrency(release(deps.getConcurrency(), token));
    // Its OWN kind, not `dag-disabled`: an open circuit clears after the
    // breaker's cooldown, and the advertised Retry-After is derived from the
    // DAG's effective `cooldownMs` rather than a hardcoded constant.
    // `cooldownMs` is optional on CircuitConfig; `attemptReset` falls back to
    // DEFAULTS.cooldownMs, so the advertised wait must fall back to the SAME
    // constant or the header would again diverge from the real reset window.
    const open = circuitOpen(dagId, circuitConfig.cooldownMs ?? DEFAULTS.cooldownMs);
    // Also 503 → `server-fault`. `circuit-breaker.ts` is a pure domain
    // module with no logging of its own, so without this an open breaker
    // is invisible end-to-end: withheld from the body AND never logged.
    return { ok: false, response: hostErrorResponse(c, dagId, open, undefined, deps.logger) };
  }
  return { ok: true, value: { token, permit: circuitCheck.permit } };
};

/**
 * How a sync run resolves the circuit's half-open probe. A host malfunction is
 * a `failure`; a settled "no" (a refusal below 500, a policy refusal, a usage
 * limit) is a `success`. The probe is always resolved, so it never wedges.
 */
type CircuitVerdict = "success" | "failure";

/** A sync run's answer: the response, and the verdict the probe is resolved with. */
type SyncAnswer = { readonly response: Response; readonly verdict: CircuitVerdict };

/** An establishment refusal at a server status is a host malfunction; a settled refusal is not. */
const refusalVerdict = (refusal: RunAuthorityRefusal): CircuitVerdict =>
  httpStatusFor({ kind: "run-authority-refused", refusal }) >= 500 ? "failure" : "success";

/** Marks the circuit probe by a verdict: the route's only markSuccess / markFailure. */
const resolveProbe = ({ deps, permit, circuitConfig }: SyncRun, verdict: CircuitVerdict): void => {
  if (verdict === "failure") markFailure(permit, deps.clock(), circuitConfig);
  else markSuccess(permit, deps.clock());
};

/**
 * A bracket that throws (its establishment, its minting handle's construction,
 * its custody release, or a rejected body it rethrows) has no answer to carry a
 * verdict: the probe is resolved as a failure, once, and the throw propagates
 * unchanged to the error handler. So a thrown bracket never wedges half-open.
 */
const failingProbeOnThrow = async <T>(run: SyncRun, bracket: () => Promise<T>): Promise<T> => {
  try {
    return await bracket();
  } catch (thrown: unknown) {
    resolveProbe(run, "failure");
    throw thrown;
  }
};

/**
 * The run inside the one sync bracket, its probe resolved by the answer's
 * verdict. An establishment refusal means the body never ran: the refusal
 * answers, its verdict decided by its status. A thrown bracket resolves it as
 * a failure before the throw propagates.
 */
const bracketedAnswer = async (run: SyncRun, dagId: DagId, admitted: AdmittedRun): Promise<Response> => {
  const { c, deps, registered } = run;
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
  return refusedResponse(c, dagId, bracketed.error, deps.logger);
};

/** Everything one sync run's body reads beyond the bracket's run and deadline. */
type SyncRun = SyncRequest & {
  readonly permit: CircuitPermit;
  readonly circuitConfig: CircuitConfig;
};

type BodyAnswer = { readonly ending: SyncRunEnding; readonly value: SyncAnswer };

/** The abort reason the route's own timeout cancels a pipeline with: tells it apart from a caller cancel. */
const HOST_TIMEOUT = Symbol("host-timeout");

/** What a run's pipeline settles with: the context it built and the DAG's result. */
type PipelineSettlement = { readonly built: NodeContextForDag; readonly result: Result<unknown, FrameworkError> };

/** FR-028: the route's 408, a circuit failure. */
const timeoutAnswer = (run: SyncRun): BodyAnswer => {
  const { c, registered, runId: requestRunId } = run;
  const dagId = registered.id;
  const timeoutMs = registered.config.timeout;
  const timeoutErr: HostError = { kind: "timeout", dagId, runId: requestRunId, timeoutMs };
  return {
    ending: ABORTED,
    value: {
      response: errorResponse(c, 408, timeoutErr.kind, formatHostError(timeoutErr), { dagId, runId: requestRunId, details: { timeoutMs } }),
      verdict: "failure",
    },
  };
};

/** The diagnostics a pipeline that settles after the route answered 408 leaves: logged, never answered. */
const lateSettlementDiagnostics = (run: SyncRun): DeadlineDiagnostics<PipelineSettlement> => {
  const { deps, registered, runId } = run;
  const dagId = registered.id;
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
 * An authority-unavailable failure's structured answer (FR-017, AS-034): the
 * scope, the agent client and the typed cause, so a caller reads
 * `reauthorization-required{reason}` without parsing the message. The cause
 * names only grants, keys, capabilities and closed reasons (INV-3), so no
 * credential material rides along. A `fan-child-failed` answers its primary
 * child's details, recursively through nested fans, exactly as
 * `classifyFrameworkError` takes its status from that primary, so a 401 always
 * carries the cause that decided it. Every other framework error has none.
 */
const failureDetailsOf = (error: FrameworkError): Pick<AuthorityUnavailableError, "scope" | "agentClientId" | "cause"> | undefined => {
  if (error.kind === "fan-child-failed") return failureDetailsOf(error.primary.error);
  return error.kind === "authority-unavailable" ? { scope: error.scope, agentClientId: error.agentClientId, cause: error.cause } : undefined;
};

/**
 * Map the DAG's Result to the HTTP answer (review I4). A settled authorization
 * "no" (policy-refusal / downstream-denied → 403) and a per-run usage limit
 * (llm-budget-exceeded → 429) are NOT host malfunctions: they map to
 * client-facing statuses and are a circuit `success`. Genuine execution
 * failures (500) and transient infra-unreachable (503) are a `failure`.
 */
const resultAnswer = (run: SyncRun, { built, result }: PipelineSettlement, durationMs: number): BodyAnswer => {
  const { c, registered } = run;
  const runId = built.ctx.runId;
  if (result.ok) {
    return { ending: endingOf(result), value: { response: successResponse(c, result.value, { runId, durationMs }), verdict: "success" } };
  }
  const cls = classifyFrameworkError(result.error);
  return {
    ending: endingOf(result),
    value: {
      response: errorResponse(c, cls.status, result.error.kind, formatFrameworkError(result.error), {
        details: failureDetailsOf(result.error),
        dagId: registered.id,
        runId,
        ...(cls.retryAfterSeconds !== undefined ? { headers: { "Retry-After": String(cls.retryAfterSeconds) } } : {}),
      }),
      verdict: cls.countsAsCircuitFailure ? "failure" : "success",
    },
  };
};

/**
 * The sync bracket's body: build the context under the bracket's authority,
 * execute under its AuthorizedRun, and race the pipeline against the run's
 * deadline (IN-3: the timer runs to `deadlineMs`, read through the route's one
 * clock conversion, never from request arrival). Answers the response with the
 * ending the bracket releases by; a pipeline that throws before the route's own
 * timeout (an AbortError included) rejects the body, and the bracket releases
 * and rethrows, so `failingProbeOnThrow` resolves the probe as a failure.
 */
const runUnderAuthority = async (run: SyncRun, authorized: AuthorizedRun, deadlineMs: EpochMs): Promise<BodyAnswer> => {
  const { deps, registered, input, runId: requestRunId } = run;
  const controller = new AbortController();
  const startTime = deps.clock();
  const remaining = remainingUntil(deadlineMs, epochMsOf(startTime));
  if (remaining === 0) return timeoutAnswer(run);

  try {
    const pipeline = (async (): Promise<PipelineSettlement> => {
      const built = await deps.createContext(registered, requestRunId, controller.signal, authorized.authority);
      const result = await deps.executeDag(registered.dag, input, built.ctx, authorized, built.meterMintedLlm);
      return { built, result };
    })();
    const completion = await settleBeforeDeadline(pipeline, remaining, () => controller.abort(HOST_TIMEOUT), lateSettlementDiagnostics(run));
    if (completion.kind === "timed-out") return timeoutAnswer(run);

    // A cooperative runtime usually settles cancellation as Result.err,
    // rather than throwing AbortError. The host-owned sentinel distinguishes
    // this timeout from caller cancellation and preserves FR-028's HTTP 408.
    const { result } = completion.value;
    if (!result.ok && result.error.kind === "aborted" && controller.signal.reason === HOST_TIMEOUT) return timeoutAnswer(run);
    return resultAnswer(run, completion.value, deps.clock() - startTime);
  } catch (e: unknown) {
    // A rejection reaching here preceded the route's timeout: once the timer
    // fires, settleBeforeDeadline has answered timed-out and every later
    // rejection is a late-settlement diagnostic. Wrap it for the error handler.
    throw new Error(`Unhandled error executing DAG '${registered.id}'`, { cause: e });
  }
};

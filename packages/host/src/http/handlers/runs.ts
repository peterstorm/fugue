/**
 * HITL run handlers (ADR-0060):
 *   GET  /reviews                — the open reviews the caller may decide (ADR-0142).
 *   GET  /runs/:runId            — poll a run's LC-2 status.
 *   GET  /runs/:runId/review     — what a suspended run has under review, whole (ADR-0123).
 *   POST /runs/:runId/approve    — one approval attempt at the named or current gate (FR-028).
 *   POST /runs/:runId/cancel     — withdraw a non-terminal run and close its review (#237).
 *   POST /runs/:runId/delegation — the initiator's re-authorization (AD-13).
 *
 * Authorization uses the immutable owning team captured on the run at durable
 * acceptance, so later DAG reassignment or removal cannot change access to a
 * historical run. The poll checks it here; the list of open reviews, a
 * review read, approval and re-authorization are authorized by the service
 * against the runs it loads.
 */

import { requireAuthIdentity, callerTeamLabel } from "./dag-access.js";
import { match, P } from "ts-pattern";
import type { Context } from "hono";
import type { ClaimsChallenge, HumanAction, Result, RunId } from "@fuguejs/framework";
import { claimsField, err, ok, safeErrorMessage, tryRunId, tryNodeId } from "@fuguejs/framework";
import type { HostEnv } from "../env.js";
import { canAccessDag } from "../../domain/auth.js";
import type { AuthIdentity } from "../../domain/auth.js";
import { errorResponse, successResponse } from "../response.js";
import type { HostError } from "../../domain/host-error.js";
import { discloseHostError } from "../../domain/host-error.js";
import { failedRunAnswerOf } from "../../domain/framework-error-http.js";
import type {
  AwaitingReauthorizationStatus,
  DelegatedAudienceAnswer,
  ReauthorizationView,
} from "../../domain/delegated-custody-contract.js";
import type { ApprovalAnswer, CancelAnswer, GateReview, ReviewAnswer } from "../../hitl/run-service-contract.js";
import type { HitlRunService } from "../../hitl/service.js";
import { encodeReviewedOutput } from "../../hitl/reviewed-output.js";
import { describeActingPrincipal } from "../../hitl/approval-display.js";
import { parseActedBy, parseNamedGate } from "../../hitl/types.js";
import type { ActedBy, ApprovalRequest, DecisionGate, RunView } from "../../hitl/types.js";
import { isJsonObject } from "../../hitl/json-object.js";
import type { LogPort } from "../../ports.js";
import { DELEGATED_AUTHORIZATION_HEADER, parseDelegatedTokenHeader } from "../delegated-token-header.js";
import type { RouteStep } from "../route-step.js";
import { runAuthorityRefusedResponse } from "../run-authority-refused-response.js";

interface RunsHandlerDeps {
  readonly hitl?: HitlRunService | undefined;
  /** Where a refusal at a server status leaves its operator line (IN-28). */
  readonly logger?: LogPort | undefined;
}

/** A parked refusal's claims challenge (ADR-0111); none for a custody reason. */
const parkedClaimsOf = (status: AwaitingReauthorizationStatus): ClaimsChallenge | undefined =>
  status.reason === "refused" ? status.claims : undefined;

/**
 * What the initiator's token must carry: the same `aud`/`tenant`/`scope` the
 * manifest's `required` block publishes plus any `claims` challenge, so a
 * browser client can request the token from this block alone. A gap names no
 * tenant, scope or claims: there is no token to step up.
 */
const presentedAudience = (answer: DelegatedAudienceAnswer, claims: ClaimsChallenge | undefined): Readonly<Record<string, unknown>> =>
  answer.kind === "audience"
    ? { audience: answer.audience, tenant: answer.tenant, scope: answer.scope, ...claimsField(claims) }
    : { audience: answer };

/** AS-034: `until` (epoch ms) and the window; a closed window presents nothing, no challenge either. */
const presentedView = (view: ReauthorizationView, claims: ClaimsChallenge | undefined): Readonly<Record<string, unknown>> =>
  view.window === "open"
    ? {
        until: view.until,
        window: view.window,
        ...presentedAudience(view.audience, claims),
        header: view.header,
        endpoint: view.endpoint,
      }
    : { until: view.until, window: view.window };

type AwaitingRunView = Extract<RunView, { readonly reauthorization: ReauthorizationView }>;

type SuspendedRunView = Extract<RunView, { readonly openUntil: number }>;

type MovingRunView = Exclude<RunView, AwaitingRunView | SuspendedRunView>;

const awaitingStatusView = ({ record: { status }, reauthorization }: AwaitingRunView): Readonly<Record<string, unknown>> => ({
  status: "awaiting-reauthorization",
  reauthorization: {
    nodeId: status.nodeId,
    capability: status.capability,
    reason: status.reason,
    ...presentedView(reauthorization, parkedClaimsOf(status)),
  },
});

/** `openUntil` (epoch ms) is when the review closes undecided and the run ends. */
const suspendedStatusView = ({ record: { status: { nodeId, prompt } }, executesAs, openUntil }: SuspendedRunView): Readonly<Record<string, unknown>> => ({
  status: "suspended",
  review: { nodeId, prompt, executesAs, openUntil },
});

const movingStatusView = ({ record }: MovingRunView): Readonly<Record<string, unknown>> =>
  match(record.status)
    .with({ kind: "queued" }, () => ({ status: "queued" }))
    .with({ kind: "running" }, () => ({ status: "running" }))
    .with({ kind: "reauthorized" }, (s) => ({
      status: "reauthorized",
      reauthorization: { nodeId: s.nodeId },
    }))
    .with({ kind: "completed" }, (s) => ({ status: "completed", output: s.output }))
    .with({ kind: "failed" }, (s) => ({ status: "failed", error: failedRunAnswerOf(s.error) }))
    .with({ kind: "cancelled" }, () => ({ status: "cancelled" }))
    .exhaustive();

/** Exhaustive, so a new status must pick its arm. */
const statusBlockOf = (view: RunView): Readonly<Record<string, unknown>> =>
  match(view)
    .with({ record: { status: { kind: "awaiting-reauthorization" } } }, awaitingStatusView)
    .with({ record: { status: { kind: "suspended" } } }, suspendedStatusView)
    .with(
      { record: { status: { kind: P.union("queued", "running", "reauthorized", "completed", "failed", "cancelled") } } },
      movingStatusView,
    )
    .exhaustive();

const isEnded = (status: RunView["record"]["status"]): boolean =>
  status.kind === "completed" || status.kind === "failed" || status.kind === "cancelled";

/** The raw rejection reason, nullable when a reject was recorded without one; absent for every other run. */
const rejectionReasonField = (status: RunView["record"]["status"]): Readonly<Record<string, unknown>> => {
  if (status.kind !== "failed" || status.error.kind !== "rejected") return {};
  return { rejectionReason: status.error.reason === "" ? null : status.error.reason };
};

/** Public JSON view of a run's status (never leaks internal checkpoint/identity). */
const statusView = (view: RunView): unknown => {
  const { status, updatedAtMs } = view.record;
  return {
    runId: view.record.runId,
    dagId: view.record.dagId,
    ...statusBlockOf(view),
    ...(isEnded(status) ? { endedAtMs: updatedAtMs } : {}),
    ...rejectionReasonField(status),
  };
};

const runNotFound = (c: Context<HostEnv>, runId: string): Response =>
  errorResponse(c, 404, "run-not-found", `Run '${runId}' not found`);

const hitlNotConfigured = (c: Context<HostEnv>): Response =>
  errorResponse(c, 501, "hitl-not-configured", "HITL is not configured on this host");

/** The forbidden refusal: names the caller's team label and the run's owner, never a user id. */
const forbidden = (c: Context<HostEnv>, identity: AuthIdentity, { record }: RunView): Response =>
  errorResponse(c, 403, "forbidden",
    `Token for '${callerTeamLabel(identity)}' cannot access run '${record.runId}' (run owned by '${record.ownerTeam}')`,
    { dagId: record.dagId },
  );

type RunCaller = { readonly runId: RunId; readonly identity: AuthIdentity };

const loadRunCaller = (c: Context<HostEnv>): RouteStep<RunCaller> => {
  const runIdRaw = c.req.param("runId") ?? "";
  const parsed = tryRunId(runIdRaw);
  if (!parsed.ok) return { ok: false, response: runNotFound(c, runIdRaw) };
  const authed = requireAuthIdentity(c);
  if (!authed.ok) return authed;
  return { ok: true, value: { runId: parsed.value, identity: authed.identity } };
};

/**
 * The one rendering of a service error on these routes: a server fault answers
 * the generic message, never its internal text (the service logged it). A
 * refused re-authorization goes through the shared `runAuthorityRefusedResponse`.
 */
const hostErrorResponse = (c: Context<HostEnv>, error: HostError, runId: RunId, logger: LogPort | undefined): Response => {
  if (error.kind === "run-authority-refused") return runAuthorityRefusedResponse(c, error.refusal, { runId }, logger);
  const { status, message } = discloseHostError(error);
  return errorResponse(c, status, error.kind, message, { runId });
};

export const createGetRunHandler = (deps: RunsHandlerDeps) =>
  async (c: Context<HostEnv>): Promise<Response> => {
    if (!deps.hitl) return hitlNotConfigured(c);
    const loaded = loadRunCaller(c);
    if (!loaded.ok) return loaded.response;
    const { runId, identity } = loaded.value;
    const fetched = await deps.hitl.getRun(runId);
    if (!fetched.ok) return hostErrorResponse(c, fetched.error, runId, deps.logger);
    const view = fetched.value;
    if (view === null) return runNotFound(c, runId);
    if (!canAccessDag(identity, view.record.ownerTeam)) return forbidden(c, identity, view);
    return successResponse(c, statusView(view));
  };

type DecisionBody = Readonly<Record<string, unknown>>;

const parseAction = (body: DecisionBody): Result<HumanAction, string> =>
  match(body.decision)
    .returnType<Result<HumanAction, string>>()
    .with("approve", () => ok({ kind: "approve" }))
    .with("approve-with-edit", () =>
      "newOutput" in body
        ? ok({ kind: "approve-with-edit", newOutput: body.newOutput })
        : err("approve-with-edit requires 'newOutput'"))
    .with("reject", () => {
      if (body.reason === undefined || body.reason === null) return ok({ kind: "reject", reason: "" });
      return typeof body.reason === "string"
        ? ok({ kind: "reject", reason: body.reason })
        : err("reject 'reason' must be a string when provided");
    })
    .with("reroute", () => {
      if (typeof body.targetNodeId !== "string") return err("reroute requires a string 'targetNodeId'");
      const target = tryNodeId(body.targetNodeId);
      if (!target.ok) return err(target.error);
      return ok({
        kind: "reroute",
        targetNodeId: target.value,
        ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
      });
    })
    .otherwise(() => err("decision must be one of: approve, approve-with-edit, reject, reroute"));

/**
 * `nodeId` and `opening` name the review the caller read, so the decision
 * cannot land on another gate, nor on a later output at the same one (ADR-0139).
 * `nodeId` alone means whichever review is open at that gate; neither, the
 * current gate.
 */
const parseGate = (body: DecisionBody): Result<DecisionGate, string> => {
  if (body.nodeId === undefined) return body.opening === undefined ? ok({ kind: "current" }) : err("opening requires 'nodeId'");
  if (typeof body.nodeId !== "string") return err("nodeId must be a string");
  const nodeId = tryNodeId(body.nodeId);
  if (!nodeId.ok) return nodeId;
  const gate = parseNamedGate(nodeId.value, body.opening);
  return gate.ok ? gate : err("opening must be a non-empty string");
};

type RequestedDecision = Pick<ApprovalRequest, "gate" | "action"> & { readonly actedBy?: ActedBy };

const parseOptionalActedBy = (body: DecisionBody): Result<ActedBy | undefined, string> => {
  if (body.actedBy === undefined) return ok(undefined);
  const parsed = parseActedBy(body.actedBy);
  return parsed.ok ? ok(parsed.value) : parsed;
};

const parseRequestedDecision = (body: unknown): Result<RequestedDecision, string> => {
  if (!isJsonObject(body)) return err("body must be a JSON object");
  const action = parseAction(body);
  if (!action.ok) return action;
  const gate = parseGate(body);
  if (!gate.ok) return gate;
  const actedBy = parseOptionalActedBy(body);
  if (!actedBy.ok) return actedBy;
  return ok({
    gate: gate.value,
    action: action.value,
    ...(actedBy.value === undefined ? {} : { actedBy: actedBy.value }),
  });
};

const parseDecisionBody = async (c: Context<HostEnv>, runId: RunId): Promise<RouteStep<RequestedDecision>> => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return { ok: false, response: errorResponse(c, 400, "body-parse-failed", "request body is not valid JSON", { runId }) };
  }
  const parsed = parseRequestedDecision(body);
  return parsed.ok
    ? parsed
    : { ok: false, response: errorResponse(c, 400, "invalid-decision", parsed.error, { runId }) };
};

/** A suspended run may have another review open than the one asked about, so it is not said to have none. */
const noPendingReviewText = (runId: RunId, { kind }: RunView["record"]["status"]): string =>
  kind === "suspended"
    ? `That review of run '${runId}' is no longer open: it was decided or closed, or the run was sent back and has a new one at GET /runs/${runId}/review`
    : `Run '${runId}' has no pending review to decide (status '${kind}')`;

const noPendingReview = (c: Context<HostEnv>, runId: RunId, { record: { status } }: RunView): Response =>
  errorResponse(c, 409, "run-not-suspended", noPendingReviewText(runId, status), {
    runId,
    details: { status: status.kind },
  });

/** Total for the response: an output the encoder cannot represent is shown as its safe message, never a 500. */
const reviewedOutputOf = (output: unknown): unknown => {
  try {
    return encodeReviewedOutput(output);
  } catch { // unread-failure: the output itself is shown instead
    return safeErrorMessage(output);
  }
};

const reviewBody = ({ output, ...review }: GateReview): Readonly<Record<string, unknown>> => ({
  ...review,
  actsAs: describeActingPrincipal(review.executesAs),
  output: reviewedOutputOf(output),
});

const reviewResponse = (c: Context<HostEnv>, runId: RunId, identity: AuthIdentity, answer: ReviewAnswer): Response =>
  match(answer)
    .returnType<Response>()
    .with({ outcome: "shown" }, ({ review }) => successResponse(c, reviewBody(review), { runId }))
    .with({ outcome: "not-pending" }, ({ view }) => noPendingReview(c, runId, view))
    .with({ outcome: "unauthorized" }, ({ view }) => forbidden(c, identity, view))
    .with({ outcome: "run-unknown" }, () => runNotFound(c, runId))
    .exhaustive();

export const createListReviewsHandler = (deps: RunsHandlerDeps) =>
  async (c: Context<HostEnv>): Promise<Response> => {
    if (!deps.hitl) return hitlNotConfigured(c);
    const authed = requireAuthIdentity(c);
    if (!authed.ok) return authed.response;
    const listed = await deps.hitl.listOpenReviews(authed.identity);
    if (listed.ok) return successResponse(c, { reviews: listed.value });
    const { status, message } = discloseHostError(listed.error);
    return errorResponse(c, status, listed.error.kind, message);
  };

export const createReadReviewHandler = (deps: RunsHandlerDeps) =>
  async (c: Context<HostEnv>): Promise<Response> => {
    const { hitl } = deps;
    if (!hitl) return hitlNotConfigured(c);
    const loaded = loadRunCaller(c);
    if (!loaded.ok) return loaded.response;
    const { runId, identity } = loaded.value;
    const read = await hitl.readReview(runId, identity);
    return read.ok ? reviewResponse(c, runId, identity, read.value) : hostErrorResponse(c, read.error, runId, deps.logger);
  };

const approvalResponse = (c: Context<HostEnv>, runId: RunId, identity: AuthIdentity, answer: ApprovalAnswer): Response =>
  match(answer)
    .returnType<Response>()
    .with({ outcome: "accepted" }, { outcome: "duplicate" }, ({ outcome, view }) =>
      successResponse(c, { runId, status: "resuming", outcome, executesAs: view.executesAs }, { runId }),
    )
    .with({ outcome: "not-pending" }, ({ view }) => noPendingReview(c, runId, view))
    .with({ outcome: "unauthorized" }, ({ view }) => forbidden(c, identity, view))
    .with({ outcome: "run-unknown" }, () => runNotFound(c, runId))
    .exhaustive();

export const createApproveRunHandler = (deps: RunsHandlerDeps) =>
  async (c: Context<HostEnv>): Promise<Response> => {
    const { hitl } = deps;
    if (!hitl) return hitlNotConfigured(c);
    const loaded = loadRunCaller(c);
    if (!loaded.ok) return loaded.response;
    const { runId, identity } = loaded.value;

    const requested = await parseDecisionBody(c, runId);
    if (!requested.ok) return requested.response;

    // A caller the owning team does not admit is `unauthorized`: audited, nothing written.
    const recorded = await hitl.recordApproval(runId, {
      channel: "http",
      identity,
      ...requested.value,
    });
    return recorded.ok ? approvalResponse(c, runId, identity, recorded.value) : hostErrorResponse(c, recorded.error, runId, deps.logger);
  };

type CancelRequestBody = { readonly actedBy?: ActedBy };

/** POST /cancel accepts an empty body or a JSON object naming only optional attribution. */
const parseCancelBody = async (c: Context<HostEnv>, runId: RunId): Promise<RouteStep<CancelRequestBody>> => {
  let text: string;
  try {
    text = await c.req.text();
  } catch {
    return { ok: false, response: errorResponse(c, 400, "body-parse-failed", "request body could not be read", { runId }) };
  }
  if (text.trim() === "") return { ok: true, value: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, response: errorResponse(c, 400, "body-parse-failed", "request body is not valid JSON", { runId }) };
  }
  if (!isJsonObject(raw)) return { ok: false, response: errorResponse(c, 400, "invalid-cancel", "body must be a JSON object", { runId }) };
  if (Object.keys(raw).some((key) => key !== "actedBy")) {
    return { ok: false, response: errorResponse(c, 400, "invalid-cancel", "body may carry only 'actedBy'", { runId }) };
  }
  if (raw.actedBy === undefined) return { ok: true, value: {} };
  const actedBy = parseActedBy(raw.actedBy);
  return actedBy.ok
    ? { ok: true, value: { actedBy: actedBy.value } }
    : { ok: false, response: errorResponse(c, 400, "invalid-cancel", actedBy.error, { runId }) };
};

const cancelResponse = (c: Context<HostEnv>, runId: RunId, identity: AuthIdentity, answer: CancelAnswer): Response =>
  match(answer)
    .returnType<Response>()
    .with({ outcome: "accepted" }, { outcome: "duplicate" }, ({ outcome, view }) =>
      successResponse(c, { runId, status: "cancelled", outcome, endedAtMs: view.record.updatedAtMs }, { runId }),
    )
    .with({ outcome: "already-ended" }, ({ view }) =>
      errorResponse(c, 409, "run-already-ended", `Run '${runId}' has already ended (status '${view.record.status.kind}')`, {
        runId,
        details: { status: view.record.status.kind },
      }),
    )
    .with({ outcome: "unauthorized" }, ({ view }) => forbidden(c, identity, view))
    .with({ outcome: "run-unknown" }, () => runNotFound(c, runId))
    .exhaustive();

export const createCancelRunHandler = (deps: RunsHandlerDeps) =>
  async (c: Context<HostEnv>): Promise<Response> => {
    const { hitl } = deps;
    if (!hitl) return hitlNotConfigured(c);
    const loaded = loadRunCaller(c);
    if (!loaded.ok) return loaded.response;
    const { runId, identity } = loaded.value;
    const requested = await parseCancelBody(c, runId);
    if (!requested.ok) return requested.response;
    const cancelled = await hitl.cancelRun(runId, identity, requested.value.actedBy);
    return cancelled.ok
      ? cancelResponse(c, runId, identity, cancelled.value)
      : hostErrorResponse(c, cancelled.error, runId, deps.logger);
  };

/**
 * AD-13, FR-027: the header is parsed here and verified by the service. 409
 * `run-not-awaiting-reauthorization` covers an unknown run, one not awaiting,
 * and one re-authorized by another presentation first. Only the recorded
 * initiator can be accepted, so no owner-team check precedes the service's.
 */
export const createReauthorizeRunHandler = (deps: RunsHandlerDeps) =>
  async (c: Context<HostEnv>): Promise<Response> => {
    const { hitl } = deps;
    if (!hitl) return hitlNotConfigured(c);
    const loaded = loadRunCaller(c);
    if (!loaded.ok) return loaded.response;
    const { runId, identity } = loaded.value;
    const header = parseDelegatedTokenHeader(c.req.header(DELEGATED_AUTHORIZATION_HEADER));
    const reauthorized = await hitl.reauthorizeRun(runId, { identity, header });
    return reauthorized.ok
      ? c.json({ ok: true as const, data: { runId, status: "reauthorized" }, runId }, 202)
      : hostErrorResponse(c, reauthorized.error, runId, deps.logger);
  };

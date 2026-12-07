/**
 * HITL run handlers (ADR-0060):
 *   GET  /runs/:runId          — poll a run's status (LC-2: queued/running/
 *                                suspended/awaiting-reauthorization/reauthorized/
 *                                completed/failed), a suspended run's review block
 *                                stating the principal its gated step acts as, and
 *                                an awaiting run's block stating what its initiator
 *                                presents (the audience with the delegating leg's
 *                                tenant and scope, Entra's claims challenge when
 *                                it refused with one, the header and the endpoint)
 *                                until when. The async counterpart to the
 *                                synchronous run response.
 *   POST /runs/:runId/approve  — one approval attempt at the run's current gate
 *                                (FR-028): the service stores the whole decision,
 *                                approver included (first writer wins), audits the
 *                                attempt and wakes the run. Body:
 *                                { decision: "approve" | "reject" |
 *                                  "approve-with-edit" | "reroute", ... }.
 *   POST /runs/:runId/delegation — the initiator's re-authorization of a run
 *                                awaiting it (AD-13): the delegated token in
 *                                X-Fugue-Delegated-Authorization; 202, a
 *                                run-authority-refused refusal (a refused
 *                                on-behalf-of naming its claims challenge in
 *                                details.refusal.claims, ADR-0111), or 409
 *                                run-not-awaiting-reauthorization.
 *
 * Authorization mirrors run submission: the caller's identity must be able to
 * access the immutable owning team captured on the run at durable acceptance.
 * Later DAG reassignment or removal cannot change historical-run access. The
 * status poll checks it here; an approval hands the caller's identity to the
 * service, which authorizes it against the run it loads and answers a refused
 * approver `unauthorized` (audited, nothing written), refused 403 here.
 */

import { requireAuthIdentity, callerTeamLabel } from "./dag-access.js";
import { match, P } from "ts-pattern";
import type { Context } from "hono";
import type { ClaimsChallenge, FrameworkError, HumanAction, Result, RunId } from "@fuguejs/framework";
import { claimsField, err, ok, tryRunId, tryNodeId } from "@fuguejs/framework";
import type { HostEnv } from "../env.js";
import { canAccessDag } from "../../domain/auth.js";
import type { AuthIdentity } from "../../domain/auth.js";
import { errorResponse, successResponse } from "../response.js";
import type { HostError } from "../../domain/host-error.js";
import { discloseHostError } from "../../domain/host-error.js";
import { discloseFrameworkError } from "../../domain/framework-error-http.js";
import type { FrameworkErrorDetails } from "../../domain/framework-error-http.js";
import type {
  AwaitingReauthorizationStatus,
  DelegatedAudienceAnswer,
  ReauthorizationView,
} from "../../domain/delegated-custody-contract.js";
import type { ApprovalAnswer, HitlRunService } from "../../hitl/service.js";
import type { RunView } from "../../hitl/types.js";
import type { LogPort } from "../../ports.js";
import { DELEGATED_AUTHORIZATION_HEADER, parseDelegatedTokenHeader } from "../delegated-token-header.js";
import type { RouteStep } from "../route-step.js";
import { runAuthorityRefusedResponse } from "../run-authority-refused-response.js";

interface RunsHandlerDeps {
  readonly hitl?: HitlRunService;
  /** Where a refusal at a server status leaves its operator line (IN-28). */
  readonly logger?: LogPort;
}

/** A parked refusal's claims challenge (ADR-0111), the challenge `parseClaimsChallenge` wrote; none for a custody reason or a refusal that named none. */
const parkedClaimsOf = (status: AwaitingReauthorizationStatus): ClaimsChallenge | undefined =>
  status.reason === "refused" ? status.claims : undefined;

/**
 * What the initiator's token must carry, as the awaiting block states it: a
 * named audience as the expected `aud` GUID beside the delegating leg's
 * `tenant` and `scope`, the same values the DAG manifest's `required` block
 * publishes, and the parked refusal's `claims` challenge when it named one, so
 * a browser client can request the token from this block alone; a gap as its
 * own `{kind}` under `audience`, naming no tenant, scope or claims: there is
 * no token to step up.
 */
const presentedAudience = (answer: DelegatedAudienceAnswer, claims: ClaimsChallenge | undefined): Readonly<Record<string, unknown>> =>
  answer.kind === "audience"
    ? { audience: answer.audience, tenant: answer.tenant, scope: answer.scope, ...claimsField(claims) }
    : { audience: answer };

/**
 * What to present and until when, as the `GET /runs/:runId` awaiting block
 * states it (AS-034): `until` in epoch ms and the window; open, what the token
 * must carry (`presentedAudience`: the audience with its tenant, scope and any
 * claims challenge, or the gap), the header and the endpoint; closed, nothing
 * to present, no challenge either.
 */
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

/** An awaiting run's view: the variant of `RunView` that carries what to present (runViewOf issues it for every awaiting record, each holding a delegated authority). */
type AwaitingRunView = Extract<RunView, { readonly reauthorization: ReauthorizationView }>;

/** Every other run's view: its status is any LC-2 state but awaiting-reauthorization. */
type UnparkedRunView = Exclude<RunView, AwaitingRunView>;

/** An awaiting run's block: the node, capability and reason from its status, then what to present (with the status's claims challenge, if any) and until when. */
const awaitingStatusView = ({ record: { status }, reauthorization }: AwaitingRunView): Readonly<Record<string, unknown>> => ({
  status: "awaiting-reauthorization",
  reauthorization: {
    nodeId: status.nodeId,
    capability: status.capability,
    reason: status.reason,
    ...presentedView(reauthorization, parkedClaimsOf(status)),
  },
});

const unparkedStatusView = ({ record, executesAs }: UnparkedRunView): Readonly<Record<string, unknown>> =>
  match(record.status)
    .with({ kind: "queued" }, () => ({ status: "queued" }))
    .with({ kind: "running" }, () => ({ status: "running" }))
    .with({ kind: "suspended" }, (s) => ({
      status: "suspended",
      review: { nodeId: s.nodeId, prompt: s.prompt, executesAs },
    }))
    .with({ kind: "reauthorized" }, (s) => ({
      status: "reauthorized",
      reauthorization: { nodeId: s.nodeId },
    }))
    .with({ kind: "completed" }, (s) => ({ status: "completed", output: s.output }))
    .with({ kind: "failed" }, (s) => ({ status: "failed", error: failedRunError(s.error) }))
    .exhaustive();

/**
 * A failed run's `error` block, as the sync run response would say it (#59):
 * `discloseFrameworkError` decides, so a server fault reads the generic
 * message with no details (its detail was logged once, when the run settled
 * failed), and a settled answer keeps its caller-facing line and details.
 */
const failedRunError = (error: FrameworkError): FailedRunError => {
  const { message, details } = discloseFrameworkError(error);
  return { kind: error.kind, message, ...(details !== undefined ? { details } : {}) };
};

/** A failed run's `error` block: its kind and what the disclosure lets the caller read. */
type FailedRunError = {
  readonly kind: FrameworkError["kind"];
  readonly message: string;
  readonly details?: FrameworkErrorDetails;
};

/**
 * A run's status block, chosen by the view's discriminant (`record.status.kind`):
 * awaiting-reauthorization is the arm that carries what to present; every other
 * LC-2 state is unparked. Exhaustive, so a new status must pick its arm.
 */
const statusBlockOf = (view: RunView): Readonly<Record<string, unknown>> =>
  match(view)
    .with({ record: { status: { kind: "awaiting-reauthorization" } } }, awaitingStatusView)
    .with(
      { record: { status: { kind: P.union("queued", "running", "suspended", "reauthorized", "completed", "failed") } } },
      unparkedStatusView,
    )
    .exhaustive();

/** Public JSON view of a run's status (never leaks internal checkpoint/identity). */
const statusView = (view: RunView): unknown => ({
  runId: view.record.runId,
  dagId: view.record.dagId,
  ...statusBlockOf(view),
});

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

/** The route's run id and the authenticated caller. */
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
 * THE one rendering of a service error on these routes, through
 * `discloseHostError`: a server fault (a store outage, an internal invariant
 * breach) answers its status with the generic message, never its internal
 * text (the service logged it); a caller-facing error keeps its curated
 * message. A refused re-authorization is answered by the shared
 * `runAuthorityRefusedResponse`, as run-dag answers one: its refusal's status
 * with `details: {refusal}`, and the IN-28 operator line at 500 or above.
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

// ── Approval body parsing ────────────────────────────────────────────────────

/** A JSON object off the wire: an array, `null` or a scalar is not one. */
const isJsonObject = (body: unknown): body is Readonly<Record<string, unknown>> =>
  typeof body === "object" && body !== null && !Array.isArray(body);

/** Parse the request body into a `HumanAction`, or a human-readable error. */
const parseDecision = (body: unknown): Result<HumanAction, string> => {
  if (!isJsonObject(body)) return err("body must be a JSON object");

  return match(body.decision)
    .returnType<Result<HumanAction, string>>()
    .with("approve", () => ok({ kind: "approve" }))
    .with("approve-with-edit", () =>
      "newOutput" in body
        ? ok({ kind: "approve-with-edit", newOutput: body.newOutput })
        : err("approve-with-edit requires 'newOutput'"))
    .with("reject", () =>
      typeof body.reason === "string"
        ? ok({ kind: "reject", reason: body.reason })
        : err("reject requires a string 'reason'"))
    .with("reroute", () => {
      if (typeof body.targetNodeId !== "string") return err("reroute requires a string 'targetNodeId'");
      // Parse the target through the smart constructor — the body is untrusted.
      const target = tryNodeId(body.targetNodeId);
      if (!target.ok) return err(target.error);
      return ok({
        kind: "reroute",
        targetNodeId: target.value,
        ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
      });
    })
    .otherwise(() => err("decision must be one of: approve, approve-with-edit, reject, reroute"));
};

const parseDecisionBody = async (c: Context<HostEnv>, runId: RunId): Promise<RouteStep<HumanAction>> => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return { ok: false, response: errorResponse(c, 400, "body-parse-failed", "request body is not valid JSON", { runId }) };
  }
  const parsed = parseDecision(body);
  return parsed.ok
    ? parsed
    : { ok: false, response: errorResponse(c, 400, "invalid-decision", parsed.error, { runId }) };
};

/**
 * The response to a decided attempt. Accepted and duplicate answer 200 with
 * the outcome and the principal the gated step acts as; not-pending is a 409
 * naming the run's status; unauthorized is a 403 naming the caller's team
 * label and the run's owner; an unknown run is a 404.
 */
const approvalResponse = (c: Context<HostEnv>, runId: RunId, identity: AuthIdentity, answer: ApprovalAnswer): Response =>
  match(answer)
    .returnType<Response>()
    .with({ outcome: "accepted" }, { outcome: "duplicate" }, ({ outcome, view }) =>
      successResponse(c, { runId, status: "resuming", outcome, executesAs: view.executesAs }, { runId }),
    )
    .with({ outcome: "not-pending" }, ({ view }) =>
      errorResponse(c, 409, "run-not-suspended", `Run '${runId}' has no pending review to decide (status '${view.record.status.kind}')`, {
        runId,
        details: { status: view.record.status.kind },
      }),
    )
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

    const action = await parseDecisionBody(c, runId);
    if (!action.ok) return action.response;

    // One attempt at the run's CURRENT suspended gate, authorized by the
    // service against the run's owning team: an unknown run is run-unknown, one
    // parked at no gate has nothing pending (not-pending), and a caller the
    // owning team does not admit is unauthorized (audited, nothing written).
    const recorded = await hitl.recordApproval(runId, {
      channel: "http",
      identity,
      gate: { kind: "current" },
      action: action.value,
    });
    return recorded.ok ? approvalResponse(c, runId, identity, recorded.value) : hostErrorResponse(c, recorded.error, runId, deps.logger);
  };

// ── Re-authorization (AD-13) ─────────────────────────────────────────────────

/**
 * POST /runs/:runId/delegation: the initiator's re-authorization of a run
 * parked awaiting it (AD-13, FR-027). The caller's identity and the
 * X-Fugue-Delegated-Authorization header (parsed here, verified by the
 * service) go to the service, which audits the call and answers it: 202
 * `{ok: true}` once the run is re-authorized and woken; a refusal per
 * `hostErrorResponse`; 409 `run-not-awaiting-reauthorization` for
 * a run that is unknown, not awaiting, or re-authorized by another
 * presentation first. Only the run's recorded initiator can be accepted, so
 * no owner-team check precedes the service's.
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

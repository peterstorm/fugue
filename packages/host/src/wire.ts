/**
 * @fuguejs/host/wire — the host's HTTP wire contract and a small typed client
 * (#238).
 *
 * Consumers used to hand-write Zod schemas for `GET /runs/:id` and drifted from
 * the host. These schemas are the one public description of every answer this
 * module covers: parse the host's JSON with them instead of casting it. The
 * client is a thin shell over an injected `fetch`: it builds the paths,
 * attaches the bearer token, parses the answer, and returns a `Result` with a
 * typed failure.
 */

import { z } from "zod";
import { CUSTODY_REAUTHORIZATION_REASONS, claimsChallengeSchema, err, ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";

const nonEmpty = z.string().min(1);

/** Epoch milliseconds, as the host writes `endedAtMs`, `openUntil`, and `until`. */
const epochMs = z.number().int().nonnegative();

const failedRunErrorSchema = z.object({
  kind: z.string().min(1),
  message: z.string(),
  details: z.unknown().optional(),
});

const initiatorSchema = z.object({
  realmSub: nonEmpty,
  entra: z.object({ oid: nonEmpty, tid: nonEmpty }),
});

const actingPrincipalSchema = z.union([
  z.object({ kind: z.literal("unbrokered") }),
  z.object({
    kind: z.literal("app"),
    agent: nonEmpty,
    asAgent: z.array(z.string()),
  }),
  z.object({
    kind: z.literal("delegating"),
    agent: nonEmpty,
    asAgent: z.array(z.string()),
    onBehalfOf: z.object({
      initiator: initiatorSchema,
      capabilities: z.array(z.string()).min(1),
    }),
  }),
]);

const runBase = {
  runId: nonEmpty,
  dagId: nonEmpty,
  endedAtMs: epochMs.optional(),
  /** Present only when a `rejected` run ended; nullable when the reject had no reason. */
  rejectionReason: z.string().nullable().optional(),
};

const openedReviewSchema = z.object({
  nodeId: nonEmpty,
  prompt: nonEmpty,
  executesAs: actingPrincipalSchema,
  openUntil: epochMs,
});

const delegatedAudienceGapSchema = z.union([
  z.object({ kind: z.literal("delegation-unconfigured") }),
  z.object({ kind: z.literal("agent-unmapped"), agentClientId: nonEmpty }),
]);

const reauthorizationFields = {
  nodeId: nonEmpty,
  capability: nonEmpty,
  reason: z.enum(["refused", ...CUSTODY_REAUTHORIZATION_REASONS]),
};

const awaitingReauthorizationSchema = z.union([
  z.object({
    ...reauthorizationFields,
    window: z.literal("closed"),
    until: epochMs,
  }),
  z.object({
    ...reauthorizationFields,
    window: z.literal("open"),
    until: epochMs,
    audience: nonEmpty,
    tenant: nonEmpty,
    scope: nonEmpty,
    claims: claimsChallengeSchema.optional(),
    header: nonEmpty,
    endpoint: nonEmpty,
  }),
  z.object({
    ...reauthorizationFields,
    window: z.literal("open"),
    until: epochMs,
    audience: delegatedAudienceGapSchema,
    claims: claimsChallengeSchema.optional(),
    header: nonEmpty,
    endpoint: nonEmpty,
  }),
]);

/**
 * The `data` of `GET /runs/:id`, a discriminated union on `status`. It includes
 * every LC-2 status the host reports: `queued`, `running`, `suspended`,
 * `awaiting-reauthorization`, `reauthorized`, `completed`, `failed`, and
 * `cancelled` (#237).
 */
export const RunStatusSchema = z.discriminatedUnion("status", [
  z.object({ ...runBase, status: z.literal("queued") }),
  z.object({ ...runBase, status: z.literal("running") }),
  z.object({ ...runBase, status: z.literal("reauthorized"), reauthorization: z.object({ nodeId: nonEmpty }) }),
  z.object({ ...runBase, status: z.literal("completed"), output: z.unknown().optional() }),
  z.object({ ...runBase, status: z.literal("failed"), error: failedRunErrorSchema }),
  z.object({ ...runBase, status: z.literal("cancelled") }),
  z.object({ ...runBase, status: z.literal("suspended"), review: openedReviewSchema }),
  z.object({
    ...runBase,
    status: z.literal("awaiting-reauthorization"),
    reauthorization: awaitingReauthorizationSchema,
  }),
]);

/** One review in `GET /reviews`. */
export const OpenReviewSchema = z.object({
  runId: nonEmpty,
  dagId: nonEmpty,
  nodeId: nonEmpty,
  opening: nonEmpty,
  prompt: nonEmpty,
  openUntil: epochMs,
});

/** The `data` of `GET /runs/:runId/review`: the whole output, and the DAG's text when it chose one (ADR-0148). */
export const RunReviewSchema = z.object({
  runId: nonEmpty,
  dagId: nonEmpty,
  nodeId: nonEmpty,
  opening: nonEmpty,
  prompt: nonEmpty,
  openUntil: epochMs,
  executesAs: actingPrincipalSchema,
  actsAs: z.string(),
  output: z.unknown().optional(),
  text: z.string().optional(),
});

const idempotencyOutcome = z.enum(["accepted", "duplicate"]);

/** The attribution a trusted API caller may send with a decision (#237). */
export const ActedBySchema = z.string().trim().min(1).max(256).refine(
  (value) => !/[\u0000-\u001f\u007f]/.test(value),
  { message: "actedBy must not contain control characters" },
);

const gateFields = {
  nodeId: nonEmpty.optional(),
  opening: nonEmpty.optional(),
  actedBy: ActedBySchema.optional(),
};

/** Bodies `POST /runs/:runId/approve` accepts (ADR-0139: a decision names the review it read). */
export const DecisionRequestSchema = z.discriminatedUnion("decision", [
  z.object({ ...gateFields, decision: z.literal("approve") }),
  z.object({ ...gateFields, decision: z.literal("approve-with-edit"), newOutput: z.unknown() }),
  z.object({ ...gateFields, decision: z.literal("reject"), reason: z.string().nullable().optional() }),
  z.object({
    ...gateFields,
    decision: z.literal("reroute"),
    targetNodeId: nonEmpty,
    reason: z.string().optional(),
  }),
]);

/** Bodies `POST /runs/:runId/cancel` accepts: empty, or only optional attribution (#237). */
export const CancelRequestSchema = z.strictObject({
  actedBy: ActedBySchema.optional(),
});

export const ApiErrorSchema = z.object({
  ok: z.literal(false),
  error: nonEmpty,
  message: z.string(),
  details: z.unknown().optional(),
  dagId: nonEmpty.optional(),
  runId: nonEmpty.optional(),
});

const queuedStartDataSchema = z.object({
  runId: nonEmpty,
  status: z.literal("queued"),
});

/** `POST /dags/:id/run` for a HITL DAG: 202 with the new run id. */
export const QueuedRunStartResponseSchema = z.object({
  ok: z.literal(true),
  data: queuedStartDataSchema,
  runId: nonEmpty,
});

/** `POST /dags/:id/run` for a synchronous DAG: 200 with the DAG's output. */
export const SyncRunResponseSchema = z.object({
  ok: z.literal(true),
  data: z.unknown().optional(),
  runId: nonEmpty.optional(),
  durationMs: z.number().nonnegative().optional(),
});

/** `GET /runs/:runId` success envelope. */
export const RunStatusResponseSchema = z.object({
  ok: z.literal(true),
  data: RunStatusSchema,
  runId: nonEmpty.optional(),
  durationMs: z.number().nonnegative().optional(),
});

/** `GET /runs/:runId/review` success envelope. */
export const ReviewResponseSchema = z.object({
  ok: z.literal(true),
  data: RunReviewSchema,
  runId: nonEmpty.optional(),
});

/** `GET /reviews` success envelope. */
export const ReviewsResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({ reviews: z.array(OpenReviewSchema) }),
});

/** `POST /runs/:runId/approve` success envelope. */
export const DecisionResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    runId: nonEmpty,
    status: z.literal("resuming"),
    outcome: idempotencyOutcome,
    executesAs: actingPrincipalSchema,
  }),
  runId: nonEmpty.optional(),
});

/** `POST /runs/:runId/cancel` success envelope. */
export const CancelResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    runId: nonEmpty,
    status: z.literal("cancelled"),
    outcome: idempotencyOutcome,
    endedAtMs: epochMs,
  }),
  runId: nonEmpty.optional(),
});

export type RunStatus = z.infer<typeof RunStatusSchema>;
export type OpenReview = z.infer<typeof OpenReviewSchema>;
export type RunReview = z.infer<typeof RunReviewSchema>;
export type DecisionRequest = z.infer<typeof DecisionRequestSchema>;
export type CancelRequest = z.infer<typeof CancelRequestSchema>;
export type ApiError = z.infer<typeof ApiErrorSchema>;
export type DecisionAnswer = z.infer<typeof DecisionResponseSchema>["data"];
export type CancelAnswer = z.infer<typeof CancelResponseSchema>["data"];

/** What `POST /dags/:id/run` answers: queued for a HITL DAG, or the synchronous output. */
export type StartRunAnswer =
  | { readonly kind: "queued"; readonly runId: string }
  | { readonly kind: "sync"; readonly output: unknown; readonly runId?: string; readonly durationMs?: number };

// ── Paths ────────────────────────────────────────────────────────────────────

const segment = encodeURIComponent;

export const reviewsPath = (): string => "/reviews";
export const dagRunPath = (dagId: string): string => `/dags/${segment(dagId)}/run`;
export const runStatusPath = (runId: string): string => `/runs/${segment(runId)}`;
export const runReviewPath = (runId: string): string => `/runs/${segment(runId)}/review`;
export const runApprovePath = (runId: string): string => `/runs/${segment(runId)}/approve`;
export const runCancelPath = (runId: string): string => `/runs/${segment(runId)}/cancel`;
export const runDelegationPath = (runId: string): string => `/runs/${segment(runId)}/delegation`;

// ── Client ───────────────────────────────────────────────────────────────────

export type WireFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Why a wire call did not return the parsed answer the caller asked for. */
export type WireFailure =
  | { readonly kind: "http"; readonly status: number; readonly code: string; readonly message: string; readonly details?: unknown }
  | { readonly kind: "unreachable"; readonly message: string }
  | { readonly kind: "invalid-response"; readonly status: number; readonly issues: readonly string[] };

export interface HostWireClientOptions {
  /** The host origin, e.g. `http://127.0.0.1:3000`. A trailing slash is ignored. */
  readonly origin: string;
  /** The team token or admin token sent as `Authorization: Bearer …`. */
  readonly token: string;
  readonly fetch?: WireFetch | undefined;
}

export interface HostWireClient {
  readonly startRun: (dagId: string, input: unknown) => Promise<Result<StartRunAnswer, WireFailure>>;
  readonly getRun: (runId: string) => Promise<Result<RunStatus, WireFailure>>;
  readonly readReview: (runId: string) => Promise<Result<RunReview, WireFailure>>;
  readonly listReviews: () => Promise<Result<readonly OpenReview[], WireFailure>>;
  readonly decide: (runId: string, decision: DecisionRequest) => Promise<Result<DecisionAnswer, WireFailure>>;
  readonly cancel: (runId: string, request?: CancelRequest) => Promise<Result<CancelAnswer, WireFailure>>;
}

const issuesOf = (error: z.ZodError): readonly string[] =>
  error.issues.map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "<root>"}: ${issue.message}`);

const errorOf = (status: number, raw: unknown): WireFailure => {
  const parsed = ApiErrorSchema.safeParse(raw);
  return parsed.success
    ? {
        kind: "http",
        status,
        code: parsed.data.error,
        message: parsed.data.message,
        ...(parsed.data.details === undefined ? {} : { details: parsed.data.details }),
      }
    : {
        kind: "invalid-response",
        status,
        issues: ["the error body does not match ApiErrorSchema", ...issuesOf(parsed.error)],
      };
};

type WireReply = { readonly status: number; readonly raw: unknown };
type WireCall = (method: "GET" | "POST", path: string, body?: unknown) => Promise<Result<WireReply, WireFailure>>;

const parsedOf = <T>(
  schema: z.ZodType<T>,
  status: number,
  raw: unknown,
  accepted: readonly number[],
): Result<T, WireFailure> => {
  if (status < 200 || status >= 300) return err(errorOf(status, raw));
  if (!accepted.includes(status)) {
    return err({ kind: "invalid-response", status, issues: [`unexpected HTTP status ${status} for this endpoint`] });
  }
  const parsed = schema.safeParse(raw);
  return parsed.success ? ok(parsed.data) : err({ kind: "invalid-response", status, issues: issuesOf(parsed.error) });
};

const callHostWire = async (
  origin: string,
  token: string,
  doFetch: WireFetch,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<Result<WireReply, WireFailure>> => {
  let response: Response;
  try {
    response = await doFetch(`${origin}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (error) {
    return err({ kind: "unreachable", message: error instanceof Error ? error.message : String(error) });
  }
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    return err({ kind: "invalid-response", status: response.status, issues: ["response body is not valid JSON"] });
  }
  return ok({ status: response.status, raw });
};

const askWire = async <T>(
  call: WireCall,
  method: "GET" | "POST",
  path: string,
  body: unknown,
  schema: z.ZodType<T>,
  accepted: readonly number[],
): Promise<Result<T, WireFailure>> => {
  const reply = await call(method, path, body);
  return reply.ok ? parsedOf(schema, reply.value.status, reply.value.raw, accepted) : reply;
};

const askWireData = async <D>(
  call: WireCall,
  method: "GET" | "POST",
  path: string,
  body: unknown,
  schema: z.ZodType<{ readonly ok: true; readonly data: D }>,
  accepted: readonly number[],
): Promise<Result<D, WireFailure>> => {
  const answer = await askWire(call, method, path, body, schema, accepted);
  return answer.ok ? ok(answer.value.data) : answer;
};

/** Build a client over an injected `fetch`; no I/O happens until a method is called. */
export const createHostWireClient = (options: HostWireClientOptions): HostWireClient => {
  const origin = options.origin.replace(/\/+$/, "");
  const doFetch: WireFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const call: WireCall = (method, path, body) => callHostWire(origin, options.token, doFetch, method, path, body);

  return {
    startRun: async (dagId, input) => {
      const reply = await call("POST", dagRunPath(dagId), input);
      if (!reply.ok) return reply;
      if (reply.value.status === 202) {
        const parsed = parsedOf(QueuedRunStartResponseSchema, reply.value.status, reply.value.raw, [202]);
        return parsed.ok ? ok({ kind: "queued", runId: parsed.value.data.runId }) : parsed;
      }
      const parsed = parsedOf(SyncRunResponseSchema, reply.value.status, reply.value.raw, [200]);
      if (!parsed.ok) return parsed;
      const { data, runId, durationMs } = parsed.value;
      return ok({
        kind: "sync",
        output: data,
        ...(runId === undefined ? {} : { runId }),
        ...(durationMs === undefined ? {} : { durationMs }),
      });
    },
    getRun: (runId) => askWireData(call, "GET", runStatusPath(runId), undefined, RunStatusResponseSchema, [200]),
    readReview: (runId) => askWireData(call, "GET", runReviewPath(runId), undefined, ReviewResponseSchema, [200]),
    listReviews: async () => {
      const listed = await askWireData(call, "GET", reviewsPath(), undefined, ReviewsResponseSchema, [200]);
      return listed.ok ? ok(listed.value.reviews) : listed;
    },
    decide: (runId, decision) =>
      askWireData(call, "POST", runApprovePath(runId), DecisionRequestSchema.parse(decision), DecisionResponseSchema, [200]),
    cancel: (runId, request) =>
      askWireData(call, "POST", runCancelPath(runId), request === undefined ? undefined : CancelRequestSchema.parse(request), CancelResponseSchema, [200]),
  };
};

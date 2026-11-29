/**
 * CT-5 acceptance — HITL decision record and approval audit (AS-043, FR-028).
 *
 * Every run starts at proxyToWorker with a realm user JWT, crosses an
 * in-process UDS transport into a worker that verifies the signed tenant header
 * and mounts createAuthMiddleware, createRunDagHandler, createGetRunHandler and
 * createApproveRunHandler (errorResponse for refusals), and is admitted by the
 * wiring's admitRunAuthority. One composeRunAuthorityWiring and one
 * composeHitlRunService are composed per world over the identity fakes, the
 * in-memory Redis and an in-process QueueBackend; the queue worker runs
 * service.processRun. Approvals enter only through POST /runs/:runId/approve
 * and the Teams bot handler (handleBotActivity), whose clicks replay the card
 * the production Bot Framework renderer delivered. Review cards are rendered by
 * the production createBotFrameworkNotifier and createWebhookNotifier, faked
 * only at their transports. No approver, decision, run record or authority is
 * hand-built. The only test-side decorations sit on fakes' edges: the queue
 * delivery can be held (every accepted attempt is made with it held, so the
 * decision stays unconsumed while its write is counted and further attempts
 * arrive), every Redis call is observed (so every value the decision key ever
 * held is known), and one checkpoint write can lose its lease (the lock key is
 * deleted just before it).
 *
 * Supported domain (each row is decided below):
 *
 *   attempt                                          | channel | outcome      | store
 *   -------------------------------------------------+---------+--------------+--------------------------------
 *   first authorized approve of a pending gate       | both    | accepted     | one whole decision, approver in
 *   first authorized reject (with its reason)        | both    | accepted     | one whole decision, approver in
 *   first authorized approve-with-edit or reroute    | http    | accepted     | one whole decision, approver in
 *   same approver and action again, gate unconsumed  | http    | duplicate    | unchanged
 *   same Teams activity redelivered                  | teams   | duplicate    | unchanged, answered idempotently
 *   another authorized approver after resolution     | both    | not-pending  | unchanged (409 over HTTP)
 *   a run with no pending gate (completed)           | both    | not-pending  | unchanged (409 over HTTP)
 *   an unknown run id                                | both    | not-pending  | nothing written
 *   an identity canAccessDag refuses                 | both    | unauthorized | nothing written (403 over HTTP)
 *
 * The Teams review card offers approve and reject only; approve-with-edit and
 * reroute enter over HTTP alone. Each consumed decision, of any action, becomes
 * exactly one ApprovalRecord carrying that action kind (a reroute re-parks the
 * run at its gate, and the next passage appends one more).
 *
 * What these tests decide about shapes (the implementation's freedom ends here):
 * - The decision key `fugue:<tenant>:hitl:decision:<runId>…` holds one
 *   HitlDecision: `{channel: "http", approver: realm-user | team | admin}` or
 *   `{channel: "teams", approver: teams-user, teamsActivityId}`, with
 *   `action` (a HumanAction) and `decidedAtMs`. ApproverRef is exactly
 *   `{kind: "realm-user", realmSub, entra: {oid, tid}}`, `{kind: "team", team}`,
 *   `{kind: "admin"}` or `{kind: "teams-user", aadObjectId}`.
 * - The checkpoint key `fugue:<tenant>:hitl:ckpt:<runId>` holds the envelope
 *   `{checkpoint, approvals}`; each ApprovalRecord is the decision's channel,
 *   approver and teamsActivityId, with `nodeId`, `action` (the HumanAction
 *   kind) and `decidedAtMs`.
 * - A hitl-decision audit record is one call on the audit channel tagged
 *   "hitl-decision" (its message, or a top-level string field of its payload),
 *   whose structured payload carries `outcome`, `runId` and the decision's
 *   channel-discriminated `channel` and `approver` (a Teams attempt with its
 *   activity id) and, when accepted, `initiator` and `executesAs`. Only an
 *   unauthorized or not-pending attempt (an unknown run) may name
 *   `approver: {kind: "unknown"}`, on either channel, when none could be derived.
 * - The acting principal is CT-1's ExecutesAs: on the RunNotification handed
 *   to the notifiers, in `data.review.executesAs` of GET /runs/:runId, in
 *   `data.executesAs` of a successful approve response (beside
 *   `data.outcome`), and on the accepted audit record.
 *
 * The wiring and HITL composition modules load per world, so while either is
 * missing each testcase fails on its import, never collection.
 */

import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { z } from "zod";
import {
  DAG_INPUT,
  createTransformNode,
  dagId as makeDagId,
  defineDag,
  fromJson,
  gitSha,
  ok,
  runId as makeRunId,
  withHumanReview,
} from "@fuguejs/framework";
import type { DagId, QueueBackend, WorkerHandle } from "@fuguejs/framework";
import { proxyToWorker } from "../../supervisor/uds-proxy.js";
import { createAuthMiddleware } from "../../http/middleware/auth.js";
import { createRunDagHandler } from "../../http/handlers/run-dag.js";
import type { RunDagDeps } from "../../http/handlers/run-dag.js";
import { createApproveRunHandler, createGetRunHandler } from "../../http/handlers/runs.js";
import { errorResponse } from "../../http/response.js";
import { createErrorHandler } from "../../http/middleware/error-handler.js";
import type { HostEnv } from "../../http/env.js";
import { handleBotActivity } from "../../hitl/adapters/bot/messages-handler.js";
import { createBotFrameworkNotifier } from "../../hitl/adapters/bot/notifier.js";
import { createRedisConversationStore } from "../../hitl/adapters/bot/conversation-store.js";
import { REVIEW_VERB } from "../../hitl/adapters/bot/card.js";
import { createWebhookNotifier } from "../../hitl/adapters/webhook-notifier.js";
import type { HumanReviewNotifierPort } from "../../hitl/ports.js";
import { freeze } from "../../domain/registry.js";
import type { RegisteredDag } from "../../domain/registry.js";
import type { HostState } from "../../domain/host-state.js";
import { initConcurrency } from "../../domain/concurrency.js";
import type { ConcurrencyState } from "../../domain/concurrency.js";
import { initCircuit } from "../../domain/circuit-breaker.js";
import type { CircuitState } from "../../domain/circuit-breaker.js";
import { parseHostConfig } from "../../domain/config.js";
import type { HostConfig } from "../../domain/config.js";
import { createRedisTokenStore } from "../../adapters/token-store.js";
import { markTenant } from "../../domain/tenant.js";
import type { Tenant } from "../../domain/tenant.js";
import { TENANT_HEADER_NAME, verifyTenantHeader } from "../../domain/tenant-header.js";
import type { AuthenticatedUser, Team } from "../../domain/auth.js";
import { epochMsOf } from "../../domain/duration.js";
import type { HitlRedisPort, LogPort, RedisPort, SharedInfra } from "../../ports.js";
import type {
  CapabilityCatalog,
  ComposeRunAuthorityWiringFn,
  RunStartWiring,
} from "../../domain/run-authority-contract.js";
import {
  createCapturingAuditSink,
  createCapturingLogger,
  createCapturingTracer,
  createFakeRealmVerifier,
  createFakeVerifyBotToken,
  createIdentityTransports,
  createInMemoryRedis,
  createInProcessQueueBackend,
  createInProcessUdsTransport,
  createRecordingBotConnector,
  createRecordingWebhookHttp,
  createSharedInfra,
  identityDeploymentEnv,
} from "./support/identity-fakes.js";
import type {
  AuditCall,
  CapturingLogger,
  IdentityDeployment,
  InMemoryRedis,
  InProcessUdsTransport,
  RecordingBotConnector,
  RecordingWebhookHttp,
} from "./support/identity-fakes.js";
import { createCredentialLedger } from "./support/credential-sentinel.js";
import type { CredentialLedger } from "./support/credential-sentinel.js";
import {
  AGENT_CLIENT,
  ALLOWED_CLIENT,
  BLUEPRINT,
  DELEGATED_HEADER,
  ENTRA_TENANT,
  SUPERVISOR_HMAC_KEY,
  TEAM_A,
  TENANT_ID,
  USER_OID,
  USER_SUB,
  createAcceptanceSigners,
  identityDeploymentOf,
  nowSec,
} from "./support/acceptance-world.js";
import type { AcceptanceSigners } from "./support/acceptance-world.js";

// ── Deployment ───────────────────────────────────────────────────────────────

const MAIL_SEND = "msgraph:mail.send";
const CALENDAR_READ = "msgraph:calendar.read";

/** The parsed test catalog (OOS-004): one app and one delegated capability. */
const TEST_CATALOG = {
  [MAIL_SEND]: { authority: "app", resource: "graph" },
  [CALENDAR_READ]: { authority: "delegated", resource: "graph" },
} as const;

/** The gated node every acceptance DAG parks at. */
const GATE = "review";

const SOCKET_PATH = "/run/fugue/acme.sock";
const FRONTEND_CLIENT = "leaddesk-frontend";

const BOT_TOKEN = "bot-framework-acceptance-token";
const BOT_ID = "28:fugue-review-bot";
const TEAMS_SERVICE_URL = "https://smba.trafficmanager.net/emea/";
const TEAMS_CONVERSATION = "19:team-a-review-channel@thread.tacv2";
/** The Teams team (aadGroupId) whose channel HITL_TEAM_CHANNELS routes team-a's cards to. */
const TEAM_A_GROUP = "6a7b8c9d-0e1f-4a2b-9c3d-5e6f7a8b9c0d";

const WEBHOOK_URL = "https://hooks.acceptance.test/workflows/review";
const APPROVAL_BASE_URL = "https://fugue.acceptance.test";

type RealmUser = { readonly sub: string; readonly oid: string; readonly teams: readonly string[] };

/** The submitting user: team-a, the realm and Entra identity every run is initiated by. */
const INITIATOR_USER: RealmUser = { sub: USER_SUB, oid: USER_OID, teams: ["team-a"] };
const APPROVER: RealmUser = { sub: "realm-approver-4b21", oid: "2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f", teams: ["team-a"] };
const SECOND_APPROVER: RealmUser = { sub: "realm-approver-9d07", oid: "3d4e5f6a-7b8c-4d9e-8f0a-2b3c4d5e6f7a", teams: ["team-a"] };
/** A realm user of team-b only: canAccessDag refuses them every team-a run. */
const OUTSIDER: RealmUser = { sub: "realm-outsider-e5a8", oid: "4e5f6a7b-8c9d-4e0f-9a1b-3c4d5e6f7a8b", teams: ["team-b"] };

type TeamsUser = { readonly aadObjectId: string; readonly name: string };

const TEAMS_APPROVER: TeamsUser = { aadObjectId: "5f6a7b8c-9d0e-4f1a-8b2c-4d5e6f7a8b9c", name: "Teams Approver" };
const TEAMS_SECOND_APPROVER: TeamsUser = { aadObjectId: "6a7b8c9d-0e1f-4a2b-8c3d-5e6f7a8b9c0e", name: "Teams Second" };
/** Mapped by HITL_APPROVER_TEAMS to team-b only: canAccessDag refuses them every team-a run. */
const TEAMS_OUTSIDER: TeamsUser = { aadObjectId: "7b8c9d0e-1f2a-4b3c-9d4e-6f7a8b9c0d1f", name: "Teams Outsider" };

/** The host env beyond the identity deployment: the Teams approver and channel maps. */
const HITL_ENV: Readonly<Record<string, string>> = {
  HITL_APPROVER_TEAMS: JSON.stringify({
    [TEAMS_APPROVER.aadObjectId]: ["team-a"],
    [TEAMS_SECOND_APPROVER.aadObjectId]: ["team-a"],
    [TEAMS_OUTSIDER.aadObjectId]: ["team-b"],
  }),
  HITL_TEAM_CHANNELS: JSON.stringify({ [TEAM_A_GROUP]: "team-a" }),
};

// ── The acting principal each run kind must show (CT-1's ExecutesAs) ────────

const INITIATOR = { realmSub: USER_SUB, entra: { oid: USER_OID, tid: ENTRA_TENANT } };

type RunKind = "app" | "delegated";

const EXECUTES_AS: Readonly<Record<RunKind, unknown>> = {
  app: { kind: "app", agent: AGENT_CLIENT, asAgent: [MAIL_SEND] },
  delegated: {
    kind: "delegating",
    agent: AGENT_CLIENT,
    asAgent: [MAIL_SEND],
    onBehalfOf: { initiator: INITIATOR, capabilities: [CALENDAR_READ] },
  },
};

const realmUserRef = (u: RealmUser) => ({ kind: "realm-user" as const, realmSub: u.sub, entra: { oid: u.oid, tid: ENTRA_TENANT } });
const teamsUserRef = (u: TeamsUser) => ({ kind: "teams-user" as const, aadObjectId: u.aadObjectId });

// ── DAGs (built per world: a defineDag failure fails a testcase, never collection) ──

const sha = gitSha("d".repeat(40));

/** One transform node requiring `requires`, parked by its human-review gate. */
const gatedDag = (id: string, requires: readonly string[]): RegisteredDag => {
  const review = withHumanReview(
    {
      ...createTransformNode({
        id: GATE,
        inputSchema: z.unknown(),
        outputSchema: z.unknown(),
        transform: (input: unknown) => ok({ drafted: input }),
      }),
      requires: requires as never,
    },
    { prompt: "Approve the drafted action?" },
  );
  const dag = defineDag({ id, nodes: { review }, edges: [{ from: DAG_INPUT, to: GATE }], outputNodeId: GATE });
  return {
    id: makeDagId(id),
    team: TEAM_A,
    route: `/dags/${id}/run`,
    dag,
    inputSchema: z.object({ query: z.string() }),
    config: { timeout: 10_000, maxConcurrency: 10, cacheTtlMs: 0, checkpointTtlMs: 3_600_000 },
    meta: { description: `acceptance ${id}`, version: "1.0" },
    loadedAt: Date.now(),
    sha,
    status: { kind: "healthy" },
    prompts: new Map(),
    modulePath: `/tmp/dags/${TEAM_A}/${id}/dag.ts`,
  };
};

/** app: the gate needs only an app capability (a user-app run); delegated: it also needs a delegated one. */
const acceptanceDags = (): Readonly<Record<RunKind, RegisteredDag>> => ({
  app: gatedDag("hitl-app-dag", [MAIL_SEND]),
  delegated: gatedDag("hitl-delegated-dag", [MAIL_SEND, CALENDAR_READ]),
});

// ── Wire shapes, parsed (never cast) ─────────────────────────────────────────

const entraPrincipalSchema = z.object({ oid: z.string(), tid: z.string() }).strict();
const httpApproverSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("realm-user"), realmSub: z.string(), entra: entraPrincipalSchema }).strict(),
  z.object({ kind: z.literal("team"), team: z.string() }).strict(),
  z.object({ kind: z.literal("admin") }).strict(),
]);
const teamsApproverSchema = z.object({ kind: z.literal("teams-user"), aadObjectId: z.string() }).strict();
const humanActionKindSchema = z.enum(["approve", "approve-with-edit", "reject", "reroute"]);

/** ApprovalChannel: the http approvers only on http, a teams-user only on teams with its activity id. */
const approvalChannelShapes = {
  http: { channel: z.literal("http"), approver: httpApproverSchema },
  teams: { channel: z.literal("teams"), approver: teamsApproverSchema, teamsActivityId: z.string().min(1) },
} as const;

/** The one value the decision key holds (HitlDecision): no shape without its approver. */
const storedDecisionSchema = z.discriminatedUnion("channel", [
  z.object({ ...approvalChannelShapes.http, action: z.object({ kind: humanActionKindSchema }).passthrough(), decidedAtMs: z.number().int().nonnegative() }),
  z.object({ ...approvalChannelShapes.teams, action: z.object({ kind: humanActionKindSchema }).passthrough(), decidedAtMs: z.number().int().nonnegative() }),
]);
type StoredDecision = z.infer<typeof storedDecisionSchema>;

const approvalRecordSchema = z.discriminatedUnion("channel", [
  z.object({ ...approvalChannelShapes.http, nodeId: z.string(), action: humanActionKindSchema, decidedAtMs: z.number().int().nonnegative() }),
  z.object({ ...approvalChannelShapes.teams, nodeId: z.string(), action: humanActionKindSchema, decidedAtMs: z.number().int().nonnegative() }),
]);
type ApprovalRecord = z.infer<typeof approvalRecordSchema>;

/** The checkpoint key's envelope: the framework checkpoint and the run's approvals, written together. */
const checkpointEnvelopeSchema = z.object({ checkpoint: z.unknown(), approvals: z.array(approvalRecordSchema) });

const attemptOutcomeSchema = z.enum(["accepted", "duplicate", "not-pending", "unauthorized"]);
type AttemptOutcome = z.infer<typeof attemptOutcomeSchema>;

const auditedAttemptShape = {
  outcome: attemptOutcomeSchema,
  runId: z.string(),
  initiator: z.unknown().optional(),
  executesAs: z.unknown().optional(),
} as const;

/** An approver no identity could be derived for: only ever refused, never accepted or duplicate. */
const unknownApproverAttemptShape = {
  ...auditedAttemptShape,
  outcome: z.enum(["unauthorized", "not-pending"]),
  approver: z.object({ kind: z.literal("unknown") }).strict(),
} as const;

/**
 * A hitl-decision audit record: its channel ties its approver exactly as the
 * stored decision's does (ApprovalChannel), or names an unknown approver on
 * either channel for an unauthorized or unknown-run attempt.
 */
const hitlDecisionAuditSchema = z.union([
  z.discriminatedUnion("channel", [
    z.object({ ...auditedAttemptShape, ...approvalChannelShapes.http }).passthrough(),
    z.object({ ...auditedAttemptShape, ...approvalChannelShapes.teams }).passthrough(),
  ]),
  z.discriminatedUnion("channel", [
    z.object({ ...unknownApproverAttemptShape, channel: z.literal("http") }).passthrough(),
    z.object({ ...unknownApproverAttemptShape, channel: z.literal("teams"), teamsActivityId: z.string().min(1) }).passthrough(),
  ]),
]);
type HitlDecisionAudit = z.infer<typeof hitlDecisionAuditSchema>;

const jsonObjectSchema = z.record(z.string(), z.unknown());
const approveSuccessSchema = z.object({
  ok: z.literal(true),
  data: z.object({ outcome: attemptOutcomeSchema, executesAs: z.unknown() }).passthrough(),
});
const refusalSchema = z.object({ ok: z.literal(false), error: z.string(), message: z.string() }).passthrough();
const runStatusSchema = z.object({ ok: z.literal(true), data: z.object({ status: z.string() }).passthrough() });
const reviewBlockSchema = z.object({
  ok: z.literal(true),
  data: z.object({ status: z.literal("suspended"), review: z.object({ nodeId: z.string(), executesAs: z.unknown() }).passthrough() }).passthrough(),
});
const notificationSchema = z.object({ runId: z.string(), executesAs: z.unknown() }).passthrough();

const parseOrFail = <T>(schema: z.ZodType<T>, raw: unknown, what: string): T => {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`${what} does not have the decided shape: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}\n${JSON.stringify(raw)}`);
  }
  return parsed.data;
};

/** A stored value as the HITL adapters encode it (framework toJson), read back as unknown. */
const decodeStored = (raw: string): unknown => {
  try {
    return fromJson(raw);
  } catch {
    const parsed: unknown = JSON.parse(raw);
    return parsed;
  }
};

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> => typeof v === "object" && v !== null && !Array.isArray(v);

// ── The decisions approvers submit ───────────────────────────────────────────

type HumanActionKind = z.infer<typeof humanActionKindSchema>;

/** What the stored decision's action must carry: its kind and the fields its approver submitted. */
type ExpectedAction = { readonly kind: HumanActionKind } & Readonly<Record<string, unknown>>;

/** A POST /runs/:runId/approve body and the action the stored decision must carry for it. */
type HttpDecision = { readonly body: Readonly<Record<string, unknown>>; readonly action: ExpectedAction };

const REJECT_REASON = "The drafted action mails the wrong distribution list.";
const EDITED_OUTPUT = { drafted: "corrected by the approver" };
const REROUTE_REASON = "Redraft against the updated brief.";

/** Every HumanAction the approve route accepts; the Teams card offers only approve and reject. */
const HTTP_DECISIONS: Readonly<Record<HumanActionKind, HttpDecision>> = {
  approve: { body: { decision: "approve" }, action: { kind: "approve" } },
  reject: { body: { decision: "reject", reason: REJECT_REASON }, action: { kind: "reject", reason: REJECT_REASON } },
  "approve-with-edit": {
    body: { decision: "approve-with-edit", newOutput: EDITED_OUTPUT },
    action: { kind: "approve-with-edit", newOutput: EDITED_OUTPUT },
  },
  // A reroute to the gate's own wave re-runs the gated node, which parks at the gate again.
  reroute: {
    body: { decision: "reroute", targetNodeId: GATE, reason: REROUTE_REASON },
    action: { kind: "reroute", targetNodeId: GATE, reason: REROUTE_REASON },
  },
};

/** The decisions on the Teams review card. */
type CardDecision = "approve" | "reject";

// ── Keys (the production HITL keyspace under the routed tenant) ──────────────

const decisionKeyPrefix = (runId: string): string => `fugue:${TENANT_ID}:hitl:decision:${runId}`;
const checkpointKey = (runId: string): string => `fugue:${TENANT_ID}:hitl:ckpt:${runId}`;
const leaseKey = (runId: string): string => `fugue:${TENANT_ID}:hitl:lock:${runId}`;

// ── Edge decorations: observed Redis, observed audit, held queue, fan-out notifier ──

/** One change of a decision key, observed after the Redis call that made it (null: removed). */
type DecisionKeyChange = { readonly key: string; readonly value: string | null };

type ObservedRedis = {
  readonly redis: RedisPort & HitlRedisPort;
  /** Every value any decision key ever held, in order, and every removal. */
  readonly decisionHistory: readonly DecisionKeyChange[];
  /** Arm one lost lease: the next guarded checkpoint write for `runId` finds its lease key deleted. */
  readonly loseLeaseAtNextCheckpointWrite: (runId: string) => void;
  /** What the store held right after the faulted write, once it happened. */
  readonly lostLeaseSnapshot: () => LostLeaseSnapshot | undefined;
};

type LostLeaseSnapshot = {
  readonly checkpointBefore: string | undefined;
  readonly checkpointAfter: string | undefined;
  readonly decisionAfter: readonly { readonly key: string; readonly value: string }[];
  readonly written: unknown;
};

const DECISION_KEYSPACE = `fugue:${TENANT_ID}:hitl:decision:`;

/**
 * The in-memory Redis behind a recording edge: after every call the decision
 * keyspace is diffed into the history, and one armed fault deletes a run's
 * lease key just before its guarded checkpoint write (setIfValues on the ckpt
 * key), so that write must fail its lease guard.
 */
const observeRedis = (storage: InMemoryRedis): ObservedRedis => {
  const history: DecisionKeyChange[] = [];
  let seen = new Map<string, string>();
  const recordDecisionChanges = (): void => {
    const now = new Map(storage.entries(DECISION_KEYSPACE).map((e) => [e.key, e.value] as const));
    for (const [key, value] of now) if (seen.get(key) !== value) history.push({ key, value });
    for (const key of seen.keys()) if (!now.has(key)) history.push({ key, value: null });
    seen = now;
  };
  let armed: string | undefined;
  let snapshot: LostLeaseSnapshot | undefined;
  const valueAt = (key: string): string | undefined => storage.entries(key).find((e) => e.key === key)?.value;

  const inner = storage.redis;
  const redis = new Proxy(inner, {
    get: (target, property, receiver) => {
      const member: unknown = Reflect.get(target, property, receiver);
      if (typeof member !== "function") return member;
      return async (...args: unknown[]) => {
        const faulted = property === "setIfValues" && armed !== undefined && args[1] === checkpointKey(armed);
        const runId = armed;
        const checkpointBefore = faulted && runId !== undefined ? valueAt(checkpointKey(runId)) : undefined;
        if (faulted && runId !== undefined) {
          armed = undefined;
          await inner.del(leaseKey(runId));
        }
        const result: unknown = await Reflect.apply(member, target, args);
        recordDecisionChanges();
        if (faulted && runId !== undefined) {
          snapshot = {
            checkpointBefore,
            checkpointAfter: valueAt(checkpointKey(runId)),
            decisionAfter: storage.entries(decisionKeyPrefix(runId)),
            written: result,
          };
        }
        return result;
      };
    },
  });
  return {
    redis,
    decisionHistory: history,
    loseLeaseAtNextCheckpointWrite: (runId) => {
      armed = runId;
    },
    lostLeaseSnapshot: () => snapshot,
  };
};

/** One audit-channel call and how many decision-key changes had happened when it was emitted. */
type AuditEmission = { readonly call: AuditCall; readonly decisionChangesBefore: number };

type ObservedAudit = { readonly sink: LogPort; readonly emissions: readonly AuditEmission[] };

/** The capturing audit sink, each emission stamped with the decision history's length at that moment. */
const observeAudit = (history: readonly DecisionKeyChange[]): ObservedAudit => {
  const capturing = createCapturingAuditSink();
  const emissions: AuditEmission[] = [];
  const sink = new Proxy(capturing.sink, {
    get: (target, property, receiver) => {
      const member: unknown = Reflect.get(target, property, receiver);
      if (typeof member !== "function") return member;
      return async (...args: unknown[]) => {
        const before = history.length;
        await Reflect.apply(member, target, args);
        const call = capturing.records[capturing.records.length - 1];
        if (call !== undefined) emissions.push({ call, decisionChangesBefore: before });
      };
    },
  });
  return { sink, emissions };
};

type HeldQueue = {
  readonly backend: QueueBackend;
  readonly hold: () => void;
  readonly isHeld: () => boolean;
  readonly release: () => Promise<void>;
};

/** The in-process QueueBackend with a delivery gate: while held, enqueues wait and are delivered on release. */
const createHeldQueue = (): HeldQueue => {
  const inner = createInProcessQueueBackend();
  let held: (() => Promise<void>)[] | undefined;
  const backend: QueueBackend = {
    createQueue: (name, opts) => {
      const handle = inner.createQueue(name, opts);
      return {
        ...handle,
        enqueue: async (id, data, enqueueOpts) => {
          if (held === undefined) return handle.enqueue(id, data, enqueueOpts);
          held.push(() => handle.enqueue(id, data, enqueueOpts));
        },
        drain: () => handle.drain(),
        close: () => handle.close(),
      };
    },
    createWorker: (name, process, opts) => inner.createWorker(name, process, opts),
    close: () => inner.close(),
  };
  return {
    backend,
    hold: () => {
      held ??= [];
    },
    isHeld: () => held !== undefined,
    release: async () => {
      const pending = held ?? [];
      held = undefined;
      for (const deliver of pending) await deliver();
    },
  };
};

/**
 * Both production renderers behind the one notifier the composition takes:
 * each port method the renderers implement is called on both, its notification
 * recorded as handed over; the first renderer's failure, if any, is the answer.
 * Only the renderers' own methods are answered, so the notifier is never
 * mistaken for a promise.
 */
const fanOutNotifier = (
  renderers: readonly [HumanReviewNotifierPort, ...HumanReviewNotifierPort[]],
  notifications: unknown[],
): HumanReviewNotifierPort =>
  new Proxy(renderers[0], {
    get: (target, property, receiver) => {
      if (typeof Reflect.get(target, property, receiver) !== "function") return undefined;
      return async (...args: unknown[]) => {
        if (args.length > 0) notifications.push(args[0]);
        const results: unknown[] = [];
        for (const renderer of renderers) {
          const member: unknown = Reflect.get(renderer, property);
          if (typeof member === "function") results.push(await Reflect.apply(member, renderer, args));
        }
        return results.find((r) => isRecord(r) && r.ok === false) ?? results[0];
      };
    },
  });

// ── The production seams, loaded per world ───────────────────────────────────

/** The HITL service as the queue worker and the reconciliation timer use it. */
type HitlServiceSeam = {
  processRun(lease: never): Promise<unknown>;
  reconcileActiveRuns(): Promise<unknown>;
};

/** composeHitlRunService's arguments: host.ts's HitlWiringArgs over the one wiring (runAuthority) and the audit channel. */
type HitlCompositionArgs = {
  readonly config: HostConfig;
  readonly sharedInfra: SharedInfra;
  readonly routedTenant: typeof TENANT_ID;
  readonly logger: LogPort;
  readonly runAuthority: RunStartWiring;
  readonly queueBackend: QueueBackend;
  readonly getHostState: () => HostState;
  readonly audit: LogPort;
};

type ComposeHitlRunService = (
  args: HitlCompositionArgs,
  queueBackend: QueueBackend,
  notifier: HumanReviewNotifierPort,
) => {
  readonly service: HitlServiceSeam;
  readonly runQueue: { startWorker(processRun: HitlServiceSeam["processRun"], opts?: { readonly concurrency?: number }): WorkerHandle };
};

type CompositionSeams = {
  readonly composeRunAuthorityWiring: ComposeRunAuthorityWiringFn;
  readonly composeHitlRunService: ComposeHitlRunService;
};

/** The two compositions: missing modules fail each testcase on import, not collection. */
const compositionSeams = async (): Promise<CompositionSeams> => {
  const { composeRunAuthorityWiring } = await import("../../adapters/run-authority-wiring.js");
  const { composeHitlRunService } = await import("../../adapters/run-composition.js");
  return { composeRunAuthorityWiring, composeHitlRunService: composeHitlRunService as unknown as ComposeHitlRunService };
};

// ── The world ────────────────────────────────────────────────────────────────

let signers: AcceptanceSigners;

beforeAll(async () => {
  signers = await createAcceptanceSigners();
});

type Exchange = { readonly status: number; readonly json: Readonly<Record<string, unknown>> };
type BotReply = { readonly status: number; readonly body?: unknown };

type World = {
  readonly dags: Readonly<Record<RunKind, RegisteredDag>>;
  readonly redis: ObservedRedis;
  readonly storage: InMemoryRedis;
  readonly audit: ObservedAudit;
  readonly bot: RecordingBotConnector;
  readonly webhook: RecordingWebhookHttp;
  readonly notifications: readonly unknown[];
  readonly queue: HeldQueue;
  readonly service: HitlServiceSeam;
  readonly start: (kind: RunKind) => Promise<string>;
  readonly getRun: (runId: string, as: RealmUser) => Promise<Exchange>;
  /** POST /runs/:runId/approve with `decision`'s body (an approve unless given). */
  readonly approveOverHttp: (runId: string, as: RealmUser, decision?: HttpDecision) => Promise<Exchange>;
  readonly clickInTeams: (data: unknown, from: TeamsUser, activityId: string) => Promise<BotReply>;
  readonly close: () => Promise<void>;
};

const openWorlds: World[] = [];

afterEach(async () => {
  for (const world of openWorlds.splice(0)) await world.close();
});

const unwrap = <T, E>(r: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E }, what: string): T => {
  if (!r.ok) throw new Error(`${what}: ${JSON.stringify(r.error)}`);
  return r.value;
};

const deploymentOf = (dags: Readonly<Record<RunKind, RegisteredDag>>): IdentityDeployment =>
  identityDeploymentOf({ mappedDags: Object.values(dags).map((d) => d.id) });

const realmUserTokens = (deployment: IdentityDeployment, ledger: CredentialLedger) => async (user: RealmUser): Promise<string> => {
  const realm = deployment.realm;
  if (realm === undefined) throw new Error("the CT-5 deployment is brokered");
  const token = await signers.realm.sign({
    iss: realm.issuer,
    aud: [realm.audience],
    azp: FRONTEND_CLIENT,
    sub: user.sub,
    teams: user.teams,
    entra_oid: user.oid,
    entra_tid: ENTRA_TENANT,
    iat: nowSec(),
    exp: nowSec() + 300,
    jti: ledger.sentinels["realm-user-token"],
  });
  ledger.record("realm-user-token", token);
  return token;
};

/** The initiator's Entra user token for a delegated run: bound to the realm user, carrying the delegated scope. */
const initiatorEntraToken = async (deployment: IdentityDeployment, ledger: CredentialLedger): Promise<string> => {
  const token = await signers.entra.sign({
    iss: `https://login.microsoftonline.com/${ENTRA_TENANT}/v2.0`,
    tid: ENTRA_TENANT,
    aud: BLUEPRINT,
    azp: ALLOWED_CLIENT,
    oid: USER_OID,
    sub: "entra-pairwise-subject",
    scp: `User.Read ${deployment.delegation?.scope ?? ""}`,
    ver: "2.0",
    iat: nowSec(),
    nbf: nowSec() - 30,
    exp: nowSec() + 3600,
    jti: ledger.sentinels["entra-user-token"],
  });
  ledger.record("entra-user-token", token);
  return token;
};

const circuitStore = (): RunDagDeps["circuit"] => {
  const circuits = new Map<DagId, CircuitState>();
  return {
    get: (id: DagId) => circuits.get(id) ?? initCircuit(Date.now()),
    set: (id: DagId, s: CircuitState) => {
      circuits.set(id, s);
    },
  };
};

/** The sync path's two hops: a HITL DAG never takes them, so reaching either fails the testcase. */
const syncPathUnreached = (): Pick<RunDagDeps, "createContext" | "executeDag"> => {
  const unreached = async (): Promise<never> => {
    throw new Error("CT-5: a HITL DAG must fork to the HITL run service, never the sync path");
  };
  return { createContext: unreached, executeDag: unreached } as unknown as Pick<RunDagDeps, "createContext" | "executeDag">;
};

/** The worker's fail-closed tenant-header check (host.ts), in front of the app. */
const tenantCheckedWorker = (app: Hono<HostEnv>) => (req: Request): Response | Promise<Response> => {
  const outcome = verifyTenantHeader(SUPERVISOR_HMAC_KEY, TENANT_ID, req.headers.get(TENANT_HEADER_NAME) ?? undefined);
  if (outcome.kind === "ok") return app.fetch(req);
  return new Response(JSON.stringify({ error: "tenant principal verification failed", reason: outcome.kind }), { status: 401 });
};

const buildWorld = async (): Promise<World> => {
  const seams = await compositionSeams();
  const { parseCapabilityCatalog } = await import("../../domain/capability-catalog.js");
  const dags = acceptanceDags();
  const deployment = deploymentOf(dags);
  const config = unwrap(parseHostConfig({ ...identityDeploymentEnv(deployment), ...HITL_ENV }), "host config");
  const catalog: CapabilityCatalog = unwrap(parseCapabilityCatalog(TEST_CATALOG), "test catalog");
  const ledger = createCredentialLedger();
  const fakes = createIdentityTransports({
    ledger,
    realm: { issuer: deployment.realm?.issuer ?? "", signer: signers.realm },
    entra: { tenants: [ENTRA_TENANT], signer: signers.entra },
  });
  const storage = createInMemoryRedis();
  const redis = observeRedis(storage);
  const logger: CapturingLogger = createCapturingLogger();
  const tracer = createCapturingTracer();
  const audit = observeAudit(redis.decisionHistory);

  const wiring = unwrap(
    seams.composeRunAuthorityWiring({
      config,
      catalog,
      redis: redis.redis,
      routedTenant: TENANT_ID,
      transports: fakes.transports,
      logger,
      tracer,
      audit: audit.sink,
      now: () => epochMsOf(Date.now()),
    }),
    "composeRunAuthorityWiring",
  );

  const registry = freeze(Object.values(dags), sha, Date.now());
  const hostState: HostState = { phase: "ready", registry, lastSyncAt: Date.now(), lastSyncSha: sha };

  const conversations = createRedisConversationStore(redis.redis, TENANT_ID, logger);
  const bot = createRecordingBotConnector();
  const webhook = createRecordingWebhookHttp();
  const notifications: unknown[] = [];
  const notifier = fanOutNotifier(
    [
      createBotFrameworkNotifier({ connector: bot, conversations }),
      createWebhookNotifier({ webhookUrl: WEBHOOK_URL, approvalBaseUrl: APPROVAL_BASE_URL }, webhook),
    ],
    notifications,
  );

  const queue = createHeldQueue();
  const sharedInfra = createSharedInfra({ redis: redis.redis, logger, tracer });
  const { service, runQueue } = seams.composeHitlRunService(
    {
      config,
      sharedInfra,
      routedTenant: TENANT_ID,
      logger,
      runAuthority: wiring,
      queueBackend: queue.backend,
      getHostState: () => hostState,
      audit: audit.sink,
    },
    queue.backend,
    notifier,
  );
  const worker = runQueue.startWorker(service.processRun, { concurrency: 2 });

  // The composition is loaded per world (compositionSeams), so this file can name its
  // service only as HitlServiceSeam: the processRun and reconcileActiveRuns the worker
  // and the timer call. Each handler's dependency record wants hitl/service.ts's whole
  // HitlRunService, so the composed service is cast to it once per record: routeDeps
  // (RunDagDeps, with the sync-path stubs), runsDeps (the GET and approve handlers'
  // deps) and botDeps (handleBotActivity's deps), the last built further below.
  let concurrency: ConcurrencyState = initConcurrency(50, 10);
  let runCounter = 0;
  const routeDeps = {
    hitl: service,
    admitRunAuthority: wiring.admitRunAuthority,
    runAuthority: wiring.lifecycle,
    ...syncPathUnreached(),
    getConcurrency: () => concurrency,
    setConcurrency: (next: ConcurrencyState) => {
      concurrency = next;
    },
    circuit: circuitStore(),
    circuitConfig: { threshold: 5, windowMs: 60_000 },
    clock: () => Date.now(),
    newRunId: () => makeRunId(`ct5-run-${++runCounter}`),
    logger,
  } as unknown as RunDagDeps;
  const runsDeps = { hitl: service } as unknown as Parameters<typeof createGetRunHandler>[0];

  const app = new Hono<HostEnv>();
  app.onError(createErrorHandler(logger));
  app.use("*", async (c, next) => {
    c.set("hostState", hostState);
    await next();
  });
  const realm = deployment.realm;
  app.use(
    "*",
    createAuthMiddleware({
      adminToken: deployment.adminToken,
      tokenStore: createRedisTokenStore(redis.redis, TENANT_ID, logger),
      logger,
      ...(realm === undefined
        ? {}
        : {
            realmJwt: {
              verify: createFakeRealmVerifier(signers.realm),
              expectedIss: realm.issuer,
              expectedAud: realm.audience,
              authorizeUserRun: (user: AuthenticatedUser, dagTeam: Team) => user.teams.includes(dagTeam),
            },
          }),
    }),
  );
  app.post("/dags/:id/run", createRunDagHandler(routeDeps));
  app.get("/runs/:runId", createGetRunHandler(runsDeps));
  app.post("/runs/:runId/approve", createApproveRunHandler(runsDeps));
  app.notFound((c) => errorResponse(c, 404, "not-found", "No route"));

  const uds: InProcessUdsTransport = createInProcessUdsTransport(tenantCheckedWorker(app));
  const proxyLogger = createCapturingLogger();
  const tenant: Tenant = markTenant(TENANT_ID, TEAM_A);
  const realmToken = realmUserTokens(deployment, ledger);

  const forward = async (inbound: Request): Promise<Exchange> => {
    const proxied = await proxyToWorker({ hmacKey: SUPERVISOR_HMAC_KEY, transport: uds.transport, logger: proxyLogger }, inbound, tenant, SOCKET_PATH);
    if (!proxied.ok) throw new Error(`proxyToWorker failed: ${JSON.stringify(proxied.error)}`);
    const text = await proxied.value.text();
    const raw: unknown = text.length > 0 ? JSON.parse(text) : {};
    return { status: proxied.value.status, json: parseOrFail(jsonObjectSchema, raw, "an HTTP response body") };
  };

  const botDeps = {
    verify: createFakeVerifyBotToken(BOT_TOKEN),
    hitl: service,
    conversations,
    approverTeams: config.HITL_APPROVER_TEAMS,
    teamChannels: config.HITL_TEAM_CHANNELS,
    logger,
  } as unknown as Parameters<typeof handleBotActivity>[0];
  const toBot = async (activity: unknown): Promise<BotReply> =>
    handleBotActivity(botDeps, { authHeader: `Bearer ${BOT_TOKEN}`, activity });

  // The bot joins team-a's channel: the production handler stores the reference the notifier routes team-a's cards to.
  const joined = await toBot({
    type: "conversationUpdate",
    serviceUrl: TEAMS_SERVICE_URL,
    channelId: "msteams",
    conversation: { id: TEAMS_CONVERSATION },
    recipient: { id: BOT_ID },
    channelData: { team: { aadGroupId: TEAM_A_GROUP } },
  });
  expect(joined.status).toBe(200);

  const world: World = {
    dags,
    redis,
    storage,
    audit,
    bot,
    webhook,
    notifications,
    queue,
    service,
    start: async (kind) => {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${await realmToken(INITIATOR_USER)}`,
      };
      if (kind === "delegated") headers[DELEGATED_HEADER] = await initiatorEntraToken(deployment, ledger);
      const started = await forward(
        new Request(`${APPROVAL_BASE_URL}/dags/${dags[kind].id}/run`, { method: "POST", headers, body: JSON.stringify({ query: "acceptance" }) }),
      );
      expect(started.status).toBe(202);
      const data = parseOrFail(z.object({ data: z.object({ runId: z.string() }).passthrough() }).passthrough(), started.json, "the run start response");
      return data.data.runId;
    },
    getRun: async (runId, as) =>
      forward(new Request(`${APPROVAL_BASE_URL}/runs/${runId}`, { method: "GET", headers: { Authorization: `Bearer ${await realmToken(as)}` } })),
    approveOverHttp: async (runId, as, decision = HTTP_DECISIONS.approve) =>
      forward(
        new Request(`${APPROVAL_BASE_URL}/runs/${runId}/approve`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${await realmToken(as)}` },
          body: JSON.stringify(decision.body),
        }),
      ),
    clickInTeams: async (data, from, activityId) =>
      toBot({
        type: "invoke",
        name: "adaptiveCard/action",
        id: activityId,
        channelId: "msteams",
        serviceUrl: TEAMS_SERVICE_URL,
        conversation: { id: TEAMS_CONVERSATION },
        recipient: { id: BOT_ID },
        from: { id: `29:${from.aadObjectId}`, aadObjectId: from.aadObjectId, name: from.name },
        value: { action: { type: "Action.Execute", verb: REVIEW_VERB, data } },
      }),
    close: async () => {
      await queue.release();
      await worker.close();
      await queue.backend.close();
    },
  };
  openWorlds.push(world);
  return world;
};

// ── Waiting on the queue worker ──────────────────────────────────────────────

const eventually = async (what: string, ready: () => Promise<boolean> | boolean, onEach?: () => Promise<unknown>, timeoutMs = 15_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await ready()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    if (onEach !== undefined) await onEach();
    await Bun.sleep(10);
  }
};

const statusOf = async (world: World, runId: string): Promise<string> => {
  const polled = await world.getRun(runId, INITIATOR_USER);
  return polled.status === 200 ? parseOrFail(runStatusSchema, polled.json, "the run status").data.status : `http-${polled.status}`;
};

const mentionsRun = (value: unknown, runId: string): boolean => JSON.stringify(value).includes(runId);

/** Parked at the gate, with the review card delivered on both transports. */
const awaitReview = async (world: World, runId: string): Promise<void> =>
  eventually(`run ${runId} is suspended and its review card is delivered on both transports`, async () =>
    (await statusOf(world, runId)) === "suspended" &&
    world.bot.sent.some((s) => mentionsRun(s.activity, runId)) &&
    world.webhook.posted.some((p) => mentionsRun(p.body, runId)),
  );

/** Settled past its gate: `completed` after an approve, `failed` after a reject. */
const awaitStatus = async (world: World, runId: string, status: "completed" | "failed", onEach?: () => Promise<unknown>): Promise<void> =>
  eventually(`run ${runId} is ${status} past its gate`, async () => (await statusOf(world, runId)) === status, onEach);

/** The `decision` action data on the review card the Bot Framework renderer delivered for `runId`, as Teams posts it back. */
const actionOnCard = (world: World, runId: string, decision: CardDecision): Readonly<Record<string, unknown>> => {
  const delivered = world.bot.sent.find((s) => mentionsRun(s.activity, runId));
  if (delivered === undefined) throw new Error(`no review card was delivered for ${runId}`);
  const found: Readonly<Record<string, unknown>>[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (isRecord(node)) {
      if (node.verb === REVIEW_VERB && node.decision === decision && node.runId === runId) found.push(node);
      Object.values(node).forEach(walk);
    }
  };
  walk(delivered.activity);
  const action = found[0];
  if (action === undefined) throw new Error(`the delivered card for ${runId} carries no ${decision} action`);
  return action;
};

// ── Reading the authoritative records ────────────────────────────────────────

const decisionChangesFor = (world: World, runId: string): readonly DecisionKeyChange[] =>
  world.redis.decisionHistory.filter((c) => c.key.startsWith(decisionKeyPrefix(runId)));

/** FR-028: every value the run's decision key ever held is one whole decision carrying its approver; returns them. */
const decisionsEverStored = (world: World, runId: string): readonly StoredDecision[] =>
  decisionChangesFor(world, runId).flatMap((c) =>
    c.value === null ? [] : [parseOrFail(storedDecisionSchema, decodeStored(c.value), `a value of the decision key ${c.key}`)],
  );

const liveDecisionKeys = (world: World, runId: string): readonly string[] =>
  world.storage.entries(decisionKeyPrefix(runId)).map((e) => e.key);

/** The persisted approvals, or undefined while no checkpoint is stored for the run. */
const storedApprovals = (world: World, runId: string): readonly ApprovalRecord[] | undefined => {
  const stored = world.storage.entries(checkpointKey(runId)).find((e) => e.key === checkpointKey(runId));
  return stored === undefined
    ? undefined
    : parseOrFail(checkpointEnvelopeSchema, decodeStored(stored.value), "the checkpoint envelope").approvals;
};

const approvalsOf = (world: World, runId: string): readonly ApprovalRecord[] => {
  const approvals = storedApprovals(world, runId);
  if (approvals === undefined) throw new Error(`no checkpoint is stored for ${runId}`);
  return approvals;
};

/** The ApprovalRecord the executor must persist for a consumed decision: equal to it, at the gate. */
const approvalRecordOf = (decision: StoredDecision): ApprovalRecord =>
  decision.channel === "teams"
    ? { channel: "teams", approver: decision.approver, teamsActivityId: decision.teamsActivityId, nodeId: GATE, action: decision.action.kind, decidedAtMs: decision.decidedAtMs }
    : { channel: "http", approver: decision.approver, nodeId: GATE, action: decision.action.kind, decidedAtMs: decision.decidedAtMs };

const HITL_DECISION = "hitl-decision";

/** The structured payload of an audit call tagged hitl-decision, or undefined for any other audit record. */
const hitlDecisionPayloadOf = (call: AuditCall): unknown => {
  const objects = call.args.filter(isRecord);
  const tagged =
    call.method === HITL_DECISION ||
    call.method === "hitlDecision" ||
    call.args.includes(HITL_DECISION) ||
    objects.some((o) => Object.values(o).includes(HITL_DECISION));
  if (!tagged) return undefined;
  return objects.find((o) => "outcome" in o) ?? objects[0] ?? {};
};

type DecisionAuditEmission = { readonly record: HitlDecisionAudit; readonly decisionChangesBefore: number };

const decisionAudits = (world: World): readonly DecisionAuditEmission[] =>
  world.audit.emissions.flatMap((e) => {
    const payload = hitlDecisionPayloadOf(e.call);
    return payload === undefined
      ? []
      : [{ record: parseOrFail(hitlDecisionAuditSchema, payload, "a hitl-decision audit record"), decisionChangesBefore: e.decisionChangesBefore }];
  });

type Attempted<T> = { readonly reply: T; readonly audit: HitlDecisionAudit };

/**
 * One approval attempt: it produces exactly one hitl-decision audit record,
 * emitted after the write. An accepted attempt makes exactly one decision-key
 * write, already made when its record is emitted; any other attempt writes
 * nothing to a decision key. An accepted attempt is made with the queue held:
 * otherwise the worker could consume the decision and clear its key before the
 * count is read.
 */
const attempt = async <T>(world: World, expected: AttemptOutcome, act: () => Promise<T>): Promise<Attempted<T>> => {
  if (expected === "accepted" && !world.queue.isHeld()) {
    throw new Error("an accepted attempt is made with the queue held, so the worker cannot clear the decision before it is counted");
  }
  const auditsBefore = decisionAudits(world).length;
  const changesBefore = world.redis.decisionHistory.length;
  const reply = await act();
  const emitted = decisionAudits(world).slice(auditsBefore);
  expect(emitted).toHaveLength(1);
  const [only] = emitted;
  if (only === undefined) throw new Error("no hitl-decision audit record was emitted");
  expect(only.record.outcome).toBe(expected);
  const writes = expected === "accepted" ? 1 : 0;
  expect(world.redis.decisionHistory.length).toBe(changesBefore + writes);
  expect(only.decisionChangesBefore).toBe(changesBefore + writes);
  return { reply, audit: only.record };
};

const expectApproveSucceeded = (exchange: Exchange, outcome: AttemptOutcome, executesAs: unknown): void => {
  expect(exchange.status).toBeGreaterThanOrEqual(200);
  expect(exchange.status).toBeLessThan(300);
  const body = parseOrFail(approveSuccessSchema, exchange.json, "the approve response");
  expect(body.data.outcome).toBe(outcome);
  expect(body.data.executesAs).toEqual(executesAs);
};

const expectRefused = (exchange: Exchange, status: number): void => {
  expect(exchange.status).toBe(status);
  parseOrFail(refusalSchema, exchange.json, "an errorResponse refusal");
};

/** The acting principal names no approver: neither realm approver nor any Teams approver appears in it. */
const expectNoApproverIn = (value: unknown): void => {
  const rendered = JSON.stringify(value);
  for (const identifier of [
    APPROVER.sub,
    APPROVER.oid,
    SECOND_APPROVER.sub,
    SECOND_APPROVER.oid,
    TEAMS_APPROVER.aadObjectId,
    TEAMS_SECOND_APPROVER.aadObjectId,
  ]) {
    expect(rendered).not.toContain(identifier);
  }
};

/** The review card each renderer delivered, the notification it rendered, and the GET review block all state `executesAs`. */
const expectReviewStatesActingPrincipal = async (world: World, runId: string, kind: RunKind): Promise<void> => {
  const executesAs = EXECUTES_AS[kind];
  const handedOver = world.notifications
    .filter((n) => mentionsRun(n, runId))
    .map((n) => parseOrFail(notificationSchema, n, "the review notification handed to the notifiers"));
  expect(handedOver.length).toBeGreaterThan(0);
  for (const notification of handedOver) expect(notification.executesAs).toEqual(executesAs);

  const cards = [
    ...world.bot.sent.filter((s) => mentionsRun(s.activity, runId)).map((s) => JSON.stringify(s.activity)),
    ...world.webhook.posted.filter((p) => mentionsRun(p.body, runId)).map((p) => JSON.stringify(p.body)),
  ];
  expect(cards).toHaveLength(2);
  for (const card of cards) {
    expect(card).toContain(AGENT_CLIENT);
    expect(card).toContain(MAIL_SEND);
    if (kind === "delegated") {
      expect(card).toContain(CALENDAR_READ);
      expect(card.includes(USER_SUB) || card.includes(USER_OID)).toBe(true);
    } else {
      expect(card).not.toContain(CALENDAR_READ);
    }
  }

  const status = await world.getRun(runId, APPROVER);
  expect(status.status).toBe(200);
  expect(parseOrFail(reviewBlockSchema, status.json, "the GET /runs/:runId review block").data.review.executesAs).toEqual(executesAs);
};

/** After the executor consumed the decision: exactly one ApprovalRecord equal to it, then the decision key cleared. */
const expectApprovalPersisted = (world: World, runId: string): StoredDecision => {
  const stored = decisionsEverStored(world, runId);
  expect(stored).toHaveLength(1);
  const [decision] = stored;
  if (decision === undefined) throw new Error(`no decision was ever stored for ${runId}`);
  expect(approvalsOf(world, runId)).toEqual([approvalRecordOf(decision)]);
  expect(liveDecisionKeys(world, runId)).toEqual([]);
  const changes = decisionChangesFor(world, runId);
  expect(changes.map((c) => c.value === null)).toEqual([false, true]);
  return decision;
};

/** The audit log is a projection that agrees with both authoritative records. */
const expectAuditAgrees = (accepted: HitlDecisionAudit, decision: StoredDecision, kind: RunKind): void => {
  expect(accepted.channel).toBe(decision.channel);
  expect(accepted.approver).toEqual(decision.approver);
  if (decision.channel === "teams") {
    expect(accepted.channel === "teams" ? accepted.teamsActivityId : undefined).toBe(decision.teamsActivityId);
  }
  expect(accepted.initiator).toEqual(INITIATOR);
  expect(accepted.executesAs).toEqual(EXECUTES_AS[kind]);
  expectNoApproverIn(accepted.executesAs);
};

/** The run's first accepted attempt, and the one decision it stored: carrying `action`, decided while the attempt ran. */
const acceptDecision = async <T>(
  world: World,
  runId: string,
  action: ExpectedAction,
  act: () => Promise<T>,
): Promise<Attempted<T> & { readonly decision: StoredDecision }> => {
  const before = Date.now();
  const accepted = await attempt(world, "accepted", act);
  const after = Date.now();
  const stored = decisionsEverStored(world, runId);
  expect(stored).toHaveLength(1);
  const [decision] = stored;
  if (decision === undefined) throw new Error(`the accepted attempt stored no decision for ${runId}`);
  expect(decision.action).toMatchObject(action);
  expect(decision.decidedAtMs).toBeGreaterThanOrEqual(before);
  expect(decision.decidedAtMs).toBeLessThanOrEqual(after);
  return { ...accepted, decision };
};

/** A held sequence's attempts, in order: one decision was ever stored, whatever arrived after it. */
const SEQUENCE_OUTCOMES: readonly AttemptOutcome[] = ["unauthorized", "accepted", "duplicate", "not-pending", "not-pending"];

const expectOneDecisionAcrossAttempts = (world: World, runId: string, stored: StoredDecision): void => {
  expect(decisionsEverStored(world, runId)).toEqual([stored]);
  expect(decisionAudits(world).map((a) => a.record.outcome)).toEqual([...SEQUENCE_OUTCOMES]);
};

/** Deliver any held wakeups, let the executor consume the decision, then check both authoritative records and the audit. */
const completeWithOneApproval = async (world: World, runId: string, accepted: HitlDecisionAudit, kind: RunKind): Promise<StoredDecision> => {
  await world.queue.release();
  await awaitStatus(world, runId, "completed");
  const decision = expectApprovalPersisted(world, runId);
  expectAuditAgrees(accepted, decision, kind);
  return decision;
};

const TEST_TIMEOUT_MS = 60_000;

// ── AS-043: every attempt, one decision, one audit record each ───────────────

describe("CT-5 approval attempts", () => {
  test(
    "AS-043: over HTTP, an unauthorized realm user writes nothing, one approval is accepted, the same approver's repeat is duplicate and a second approver on either channel is not-pending (409 over HTTP), each audited once after the write",
    async () => {
      const world = await buildWorld();
      const runId = await world.start("app");
      await awaitReview(world, runId);
      world.queue.hold();

      const refused = await attempt(world, "unauthorized", () => world.approveOverHttp(runId, OUTSIDER));
      expectRefused(refused.reply, 403);
      expect(refused.audit.channel).toBe("http");
      expect(refused.audit.runId).toBe(runId);
      expect(refused.audit.approver).toEqual(realmUserRef(OUTSIDER));
      expect(liveDecisionKeys(world, runId)).toEqual([]);

      const accepted = await acceptDecision(world, runId, HTTP_DECISIONS.approve.action, () => world.approveOverHttp(runId, APPROVER));
      expectApproveSucceeded(accepted.reply, "accepted", EXECUTES_AS.app);
      expect(accepted.audit.channel).toBe("http");
      expect(accepted.audit.approver).toEqual(realmUserRef(APPROVER));
      expect(accepted.decision.channel).toBe("http");
      expect(accepted.decision.approver).toEqual(realmUserRef(APPROVER));

      const repeated = await attempt(world, "duplicate", () => world.approveOverHttp(runId, APPROVER));
      expectApproveSucceeded(repeated.reply, "duplicate", EXECUTES_AS.app);
      expect(repeated.audit.channel).toBe("http");
      expect(repeated.audit.approver).toEqual(realmUserRef(APPROVER));

      const later = await attempt(world, "not-pending", () => world.approveOverHttp(runId, SECOND_APPROVER));
      expectRefused(later.reply, 409);
      expect(later.audit.channel).toBe("http");
      expect(later.audit.approver).toEqual(realmUserRef(SECOND_APPROVER));

      const laterInTeams = await attempt(world, "not-pending", () =>
        world.clickInTeams(actionOnCard(world, runId, "approve"), TEAMS_APPROVER, "activity-after-http"),
      );
      expect(laterInTeams.reply.status).toBe(200);
      expect(laterInTeams.audit.channel).toBe("teams");
      expect(laterInTeams.audit.approver).toEqual(teamsUserRef(TEAMS_APPROVER));

      expectOneDecisionAcrossAttempts(world, runId, accepted.decision);
      await completeWithOneApproval(world, runId, accepted.audit, "app");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "AS-043: from Teams, an unauthorized Teams user writes nothing, a card click is accepted with its activity id, its redelivery is duplicate and answered idempotently, and a second approver on either channel is not-pending (409 over HTTP)",
    async () => {
      const world = await buildWorld();
      const runId = await world.start("app");
      await awaitReview(world, runId);
      world.queue.hold();
      const approve = actionOnCard(world, runId, "approve");

      const refused = await attempt(world, "unauthorized", () => world.clickInTeams(approve, TEAMS_OUTSIDER, "activity-outsider"));
      expect(refused.reply.status).toBe(200);
      expect(refused.audit.channel).toBe("teams");
      expect(refused.audit.runId).toBe(runId);
      expect(refused.audit.approver).toEqual(teamsUserRef(TEAMS_OUTSIDER));
      expect(liveDecisionKeys(world, runId)).toEqual([]);

      const accepted = await acceptDecision(world, runId, HTTP_DECISIONS.approve.action, () => world.clickInTeams(approve, TEAMS_APPROVER, "activity-approve-1"));
      expect(accepted.reply.status).toBe(200);
      expect(accepted.audit.channel).toBe("teams");
      expect(accepted.audit.approver).toEqual(teamsUserRef(TEAMS_APPROVER));
      expect(accepted.decision.channel).toBe("teams");
      expect(accepted.decision.approver).toEqual(teamsUserRef(TEAMS_APPROVER));
      expect(accepted.decision.channel === "teams" ? accepted.decision.teamsActivityId : undefined).toBe("activity-approve-1");

      const redelivered = await attempt(world, "duplicate", () => world.clickInTeams(approve, TEAMS_APPROVER, "activity-approve-1"));
      expect(redelivered.reply).toEqual(accepted.reply);
      expect(redelivered.audit.channel).toBe("teams");

      const later = await attempt(world, "not-pending", () => world.clickInTeams(approve, TEAMS_SECOND_APPROVER, "activity-approve-2"));
      expect(later.reply.status).toBe(200);
      expect(later.audit.approver).toEqual(teamsUserRef(TEAMS_SECOND_APPROVER));

      const laterOverHttp = await attempt(world, "not-pending", () => world.approveOverHttp(runId, APPROVER));
      expectRefused(laterOverHttp.reply, 409);
      expect(laterOverHttp.audit.channel).toBe("http");

      expectOneDecisionAcrossAttempts(world, runId, accepted.decision);
      await completeWithOneApproval(world, runId, accepted.audit, "app");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "AS-043: a run with no pending gate and an unknown run id are not-pending on both channels, each audited once, nothing written",
    async () => {
      const world = await buildWorld();
      const runId = await world.start("app");
      await awaitReview(world, runId);
      const approve = actionOnCard(world, runId, "approve");
      world.queue.hold();
      await attempt(world, "accepted", () => world.approveOverHttp(runId, APPROVER));
      await world.queue.release();
      await awaitStatus(world, runId, "completed");
      const changesAfterCompletion = world.redis.decisionHistory.length;

      const overHttp = await attempt(world, "not-pending", () => world.approveOverHttp(runId, SECOND_APPROVER));
      expectRefused(overHttp.reply, 409);
      expect(overHttp.audit.runId).toBe(runId);
      expect(overHttp.audit.channel).toBe("http");

      const inTeams = await attempt(world, "not-pending", () => world.clickInTeams(approve, TEAMS_APPROVER, "activity-after-completion"));
      expect(inTeams.reply.status).toBe(200);
      expect(inTeams.audit.runId).toBe(runId);
      expect(inTeams.audit.channel).toBe("teams");

      const unknownRun = "ct5-unknown-run";
      const unknownOverHttp = await attempt(world, "not-pending", () => world.approveOverHttp(unknownRun, APPROVER));
      expect([404, 409]).toContain(unknownOverHttp.reply.status);
      parseOrFail(refusalSchema, unknownOverHttp.reply.json, "the unknown-run refusal");
      expect(unknownOverHttp.audit.runId).toBe(unknownRun);
      expect(unknownOverHttp.audit.channel).toBe("http");

      const unknownInTeams = await attempt(world, "not-pending", () =>
        world.clickInTeams({ ...approve, runId: unknownRun }, TEAMS_APPROVER, "activity-unknown-run"),
      );
      expect(unknownInTeams.reply.status).toBe(200);
      expect(unknownInTeams.audit.runId).toBe(unknownRun);
      expect(unknownInTeams.audit.channel).toBe("teams");

      expect(world.redis.decisionHistory.length).toBe(changesAfterCompletion);
      expect(liveDecisionKeys(world, runId)).toEqual([]);
      expect(liveDecisionKeys(world, unknownRun)).toEqual([]);
      expect(approvalsOf(world, runId)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );
});

// ── AS-043: the acting principal shown to approvers ──────────────────────────

describe("CT-5 acting principal", () => {
  test(
    "AS-043: an app run's review card on both transports, its GET /runs/:runId review block, the approve response and the accepted audit record all state the agent client acting as itself, never the approver",
    async () => {
      const world = await buildWorld();
      const runId = await world.start("app");
      await awaitReview(world, runId);
      await expectReviewStatesActingPrincipal(world, runId, "app");
      world.queue.hold();

      const accepted = await attempt(world, "accepted", () => world.approveOverHttp(runId, APPROVER));
      expectApproveSucceeded(accepted.reply, "accepted", EXECUTES_AS.app);
      expect(accepted.audit.executesAs).toEqual(EXECUTES_AS.app);
      expectNoApproverIn(accepted.audit.executesAs);

      await world.queue.release();
      await awaitStatus(world, runId, "completed");
      expectAuditAgrees(accepted.audit, expectApprovalPersisted(world, runId), "app");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "AS-043: a delegated run's review card on both transports, its GET /runs/:runId review block, the approve response and the accepted audit record all state the agent client on behalf of the initiator for exactly the delegated capabilities, never the approver",
    async () => {
      const world = await buildWorld();
      const runId = await world.start("delegated");
      await awaitReview(world, runId);
      await expectReviewStatesActingPrincipal(world, runId, "delegated");
      world.queue.hold();

      const accepted = await attempt(world, "accepted", () => world.approveOverHttp(runId, APPROVER));
      expectApproveSucceeded(accepted.reply, "accepted", EXECUTES_AS.delegated);
      expect(accepted.audit.executesAs).toEqual(EXECUTES_AS.delegated);
      expectNoApproverIn(accepted.audit.executesAs);

      await world.queue.release();
      await awaitStatus(world, runId, "completed");
      expectAuditAgrees(accepted.audit, expectApprovalPersisted(world, runId), "delegated");
    },
    TEST_TIMEOUT_MS,
  );
});

// ── FR-028: one atomic decision value, one ApprovalRecord ────────────────────

describe("CT-5 decision record", () => {
  test(
    "FR-028: an HTTP decision is one whole value with its approver, channel and decision time, becomes exactly one equal ApprovalRecord in the checkpoint write past the gate, then the decision key is cleared",
    async () => {
      const world = await buildWorld();
      const runId = await world.start("delegated");
      await awaitReview(world, runId);
      expect(approvalsOf(world, runId)).toEqual([]);
      world.queue.hold();

      const accepted = await attempt(world, "accepted", () => world.approveOverHttp(runId, SECOND_APPROVER));
      await world.queue.release();
      await awaitStatus(world, runId, "completed");

      const decision = expectApprovalPersisted(world, runId);
      expect(decision.channel).toBe("http");
      expect(decision.approver).toEqual(realmUserRef(SECOND_APPROVER));
      expectAuditAgrees(accepted.audit, decision, "delegated");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-028: a Teams decision is one whole value with its approver, channel, decision time and activity id, becomes exactly one equal ApprovalRecord in the checkpoint write past the gate, then the decision key is cleared",
    async () => {
      const world = await buildWorld();
      const runId = await world.start("app");
      await awaitReview(world, runId);
      expect(approvalsOf(world, runId)).toEqual([]);
      world.queue.hold();

      const accepted = await attempt(world, "accepted", () =>
        world.clickInTeams(actionOnCard(world, runId, "approve"), TEAMS_SECOND_APPROVER, "activity-fr028"),
      );
      await world.queue.release();
      await awaitStatus(world, runId, "completed");

      const decision = expectApprovalPersisted(world, runId);
      expect(decision.channel).toBe("teams");
      expect(decision.approver).toEqual(teamsUserRef(TEAMS_SECOND_APPROVER));
      expect(decision.channel === "teams" ? decision.teamsActivityId : undefined).toBe("activity-fr028");
      expectAuditAgrees(accepted.audit, decision, "app");
    },
    TEST_TIMEOUT_MS,
  );

  const SETTLING_HTTP_DECISIONS: readonly { readonly decision: HttpDecision; readonly settles: "completed" | "failed" }[] = [
    { decision: HTTP_DECISIONS.reject, settles: "failed" },
    { decision: HTTP_DECISIONS["approve-with-edit"], settles: "completed" },
  ];

  for (const { decision: submitted, settles } of SETTLING_HTTP_DECISIONS) {
    test(
      `FR-028: an HTTP ${submitted.action.kind} is audited once as accepted, stored as one whole decision carrying that action and its approver, and becomes exactly one matching ApprovalRecord as the run settles ${settles}, then the decision key is cleared`,
      async () => {
        const world = await buildWorld();
        const runId = await world.start("app");
        await awaitReview(world, runId);
        world.queue.hold();

        const accepted = await acceptDecision(world, runId, submitted.action, () => world.approveOverHttp(runId, APPROVER, submitted));
        expectApproveSucceeded(accepted.reply, "accepted", EXECUTES_AS.app);
        expect(accepted.decision.channel).toBe("http");
        expect(accepted.decision.approver).toEqual(realmUserRef(APPROVER));

        await world.queue.release();
        await awaitStatus(world, runId, settles);
        const decision = expectApprovalPersisted(world, runId);
        expect(decision).toEqual(accepted.decision);
        expect(approvalsOf(world, runId).map((a) => a.action)).toEqual([submitted.action.kind]);
        expectAuditAgrees(accepted.audit, decision, "app");
        expect(decisionAudits(world).map((a) => a.record.outcome)).toEqual(["accepted"]);
      },
      TEST_TIMEOUT_MS,
    );
  }

  test(
    "FR-028: a Teams reject is audited once as accepted, stored as one whole decision carrying the card's reason, its approver and activity id, and becomes exactly one matching ApprovalRecord as the run fails, then the decision key is cleared",
    async () => {
      const world = await buildWorld();
      const runId = await world.start("app");
      await awaitReview(world, runId);
      world.queue.hold();
      // Teams posts the card's reason input back merged into the Reject action's data.
      const reject = { ...actionOnCard(world, runId, "reject"), reason: REJECT_REASON };

      const accepted = await acceptDecision(world, runId, HTTP_DECISIONS.reject.action, () =>
        world.clickInTeams(reject, TEAMS_APPROVER, "activity-reject"),
      );
      expect(accepted.reply.status).toBe(200);
      expect(accepted.decision.approver).toEqual(teamsUserRef(TEAMS_APPROVER));
      expect(accepted.decision.channel === "teams" ? accepted.decision.teamsActivityId : undefined).toBe("activity-reject");

      await world.queue.release();
      await awaitStatus(world, runId, "failed");
      const decision = expectApprovalPersisted(world, runId);
      expect(decision).toEqual(accepted.decision);
      expect(approvalsOf(world, runId).map((a) => a.action)).toEqual(["reject"]);
      expectAuditAgrees(accepted.audit, decision, "app");
      expect(decisionAudits(world).map((a) => a.record.outcome)).toEqual(["accepted"]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-028: an HTTP reroute is audited once as accepted, stored as one whole decision carrying its target, becomes exactly one matching ApprovalRecord as the run re-parks at its gate, and the next passage appends exactly one more",
    async () => {
      const world = await buildWorld();
      const runId = await world.start("app");
      await awaitReview(world, runId);
      world.queue.hold();

      const reroute = HTTP_DECISIONS.reroute;
      const accepted = await acceptDecision(world, runId, reroute.action, () => world.approveOverHttp(runId, APPROVER, reroute));
      expectApproveSucceeded(accepted.reply, "accepted", EXECUTES_AS.app);

      await world.queue.release();
      await eventually(`run ${runId} re-parked at its gate with the reroute recorded`, async () =>
        (await statusOf(world, runId)) === "suspended" &&
        storedApprovals(world, runId)?.length === 1 &&
        liveDecisionKeys(world, runId).length === 0 &&
        world.notifications.filter((n) => mentionsRun(n, runId)).length >= 2,
      );
      const rerouted = expectApprovalPersisted(world, runId);
      expect(rerouted).toEqual(accepted.decision);
      expectAuditAgrees(accepted.audit, rerouted, "app");

      world.queue.hold();
      const next = await attempt(world, "accepted", () => world.approveOverHttp(runId, SECOND_APPROVER));
      expectApproveSucceeded(next.reply, "accepted", EXECUTES_AS.app);
      await world.queue.release();
      await awaitStatus(world, runId, "completed");

      const stored = decisionsEverStored(world, runId);
      expect(stored).toHaveLength(2);
      const [first, approved] = stored;
      if (first === undefined || approved === undefined) throw new Error(`the two gate passages of ${runId} stored no two decisions`);
      expect(first).toEqual(rerouted);
      expect(approved.approver).toEqual(realmUserRef(SECOND_APPROVER));
      expect(approved.action).toMatchObject(HTTP_DECISIONS.approve.action);
      expect(approvalsOf(world, runId)).toEqual([approvalRecordOf(rerouted), approvalRecordOf(approved)]);
      expect(decisionChangesFor(world, runId).map((c) => c.value === null)).toEqual([false, true, false, true]);
      expect(liveDecisionKeys(world, runId)).toEqual([]);
      expectAuditAgrees(next.audit, approved, "app");
      expect(decisionAudits(world).map((a) => a.record.outcome)).toEqual(["accepted", "accepted"]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-028: a checkpoint write past the gate that lost its lease writes neither the checkpoint nor the approval and keeps the decision; the retried slice records exactly one ApprovalRecord",
    async () => {
      const world = await buildWorld();
      const runId = await world.start("app");
      await awaitReview(world, runId);
      world.queue.hold();
      const accepted = await acceptDecision(world, runId, HTTP_DECISIONS.approve.action, () => world.approveOverHttp(runId, APPROVER));

      world.redis.loseLeaseAtNextCheckpointWrite(runId);
      await world.queue.release();
      await eventually("the lease-lost checkpoint write happened", () => world.redis.lostLeaseSnapshot() !== undefined);
      const snapshot = world.redis.lostLeaseSnapshot();
      if (snapshot === undefined) throw new Error("the lease-lost checkpoint write left no snapshot");
      expect(snapshot.written).toEqual(ok(false));
      expect(snapshot.checkpointBefore).toBeDefined();
      expect(snapshot.checkpointAfter).toEqual(snapshot.checkpointBefore);
      expect(snapshot.decisionAfter.map((e) => decodeStored(e.value))).toEqual([accepted.decision]);

      // The reconciliation timer's sweep wakes the run the lost lease left behind.
      let lastSweep = 0;
      await awaitStatus(world, runId, "completed", async () => {
        if (Date.now() - lastSweep < 250) return;
        lastSweep = Date.now();
        await world.service.reconcileActiveRuns();
      });
      expectAuditAgrees(accepted.audit, expectApprovalPersisted(world, runId), "app");
      expect(decisionAudits(world).map((a) => a.record.outcome)).toEqual(["accepted"]);
    },
    TEST_TIMEOUT_MS,
  );
});

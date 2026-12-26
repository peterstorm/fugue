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
 * The world imports the wiring and HITL composition statically, at their own
 * types (support/hitl-world.ts), so a drift between the world and production
 * fails to compile.
 */

import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  DAG_INPUT,
  createTransformNode,
  dagId as makeDagId,
  defineDag,
  gitSha,
  ok,
  withHumanReview,
} from "@fuguejs/framework";
import type { RegisteredDag } from "../../domain/registry.js";
import type { HitlRedisPort, LogPort, RedisPort } from "../../ports.js";
import { auditPayloadTagged, createCapturingAuditSink } from "./support/capturing-sinks.js";
import { createInMemoryRedis, observeRedis, oneShotFault } from "./support/in-memory-redis.js";
import type { AuditCall } from "./support/capturing-sinks.js";
import type { IdentityDeployment } from "./support/identity-deployment.js";
import type { InMemoryRedis } from "./support/in-memory-redis.js";
import { approvalChannelShapes, refusalSchema, storedDecisionSchema } from "./support/hitl-wire-schemas.js";
import type { ApprovalRecord, HumanActionKind, StoredDecision } from "./support/hitl-wire-schemas.js";
import {
  ACCEPTANCE_INITIATOR,
  AGENT_CLIENT,
  TEAM_A,
  TENANT_ID,
  USER_OID,
  USER_SUB,
  identityDeploymentOf,
  GRAPH_CATALOG,
  MAIL_SEND,
  SITES_READ,
  declaredCapabilities,
} from "./support/acceptance-world.js";
import {
  APPROVER,
  OUTSIDER,
  TEAMS_APPROVER,
  checkpointKeyOf,
  decodeStored,
  realmUserRef,
  startedRunId,
  teamsUserRef,
} from "./support/hitl-fixtures.js";
import { TEAM_A_GROUP, buildHitlWorld, initiatorEntraToken } from "./support/hitl-world.js";
import { eventually, actionOnCard, awaitReview, awaitStatus, mentionsRun, statusOf } from "./support/hitl-waits.js";
import { approvalsOf, storedApprovals } from "./support/hitl-records.js";
import { parseOrFail } from "./support/parse.js";
import { useWorldScope } from "./support/world-scope.js";
import type { Exchange, RealmUser, TeamsUser } from "./support/hitl-fixtures.js";
import type { HitlWorld } from "./support/hitl-world.js";

/** Closes every world after its testcase (the shared world scope). */
const scope = useWorldScope();

// ── Deployment ───────────────────────────────────────────────────────────────

/** The gated node every acceptance DAG parks at. */
const GATE = "review";

const SECOND_APPROVER: RealmUser = { sub: "realm-approver-9d07", oid: "3d4e5f6a-7b8c-4d9e-8f0a-2b3c4d5e6f7a", teams: ["team-a"] };

const TEAMS_SECOND_APPROVER: TeamsUser = { aadObjectId: "6a7b8c9d-0e1f-4a2b-8c3d-5e6f7a8b9c0e", name: "Teams Second" };
/** Mapped by HITL_APPROVER_TEAMS to team-b only: canAccessDag refuses them every team-a run. */
const TEAMS_OUTSIDER: TeamsUser = { aadObjectId: "7b8c9d0e-1f2a-4b3c-9d4e-6f7a8b9c0d1f", name: "Teams Outsider" };

/** The host env beyond the identity deployment: the Teams approver and channel maps. */
const HITL_ENV: Readonly<Record<string, string>> = {
  AGENT_CLIENT_SCOPES: JSON.stringify({ [AGENT_CLIENT]: [MAIL_SEND, SITES_READ] }),
  HITL_APPROVER_TEAMS: JSON.stringify({
    [TEAMS_APPROVER.aadObjectId]: ["team-a"],
    [TEAMS_SECOND_APPROVER.aadObjectId]: ["team-a"],
    [TEAMS_OUTSIDER.aadObjectId]: ["team-b"],
  }),
  HITL_TEAM_CHANNELS: JSON.stringify({ [TEAM_A_GROUP]: "team-a" }),
};

// ── The acting principal each run kind must show (CT-1's ExecutesAs) ────────

type RunKind = "app" | "delegated";

const EXECUTES_AS: Readonly<Record<RunKind, unknown>> = {
  app: { kind: "app", agent: AGENT_CLIENT, asAgent: [MAIL_SEND] },
  delegated: {
    kind: "delegating",
    agent: AGENT_CLIENT,
    asAgent: [MAIL_SEND],
    onBehalfOf: { initiator: ACCEPTANCE_INITIATOR, capabilities: [SITES_READ] },
  },
};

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
      requires: declaredCapabilities(requires),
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
  delegated: gatedDag("hitl-delegated-dag", [MAIL_SEND, SITES_READ]),
});

// ── Wire shapes, parsed (never cast) ─────────────────────────────────────────
// The decision key's, checkpoint envelope's and refusal's shapes are CT-5's
// shared strict ones (support/hitl-wire-schemas.ts); the audit and response
// shapes below are this file's own.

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

const approveSuccessSchema = z.object({
  ok: z.literal(true),
  data: z.object({ outcome: attemptOutcomeSchema, executesAs: z.unknown() }).passthrough(),
});
const reviewBlockSchema = z.object({
  ok: z.literal(true),
  data: z.object({ status: z.literal("suspended"), review: z.object({ nodeId: z.string(), executesAs: z.unknown() }).passthrough() }).passthrough(),
});
const notificationSchema = z.object({ runId: z.string(), executesAs: z.unknown() }).passthrough();

// ── The decisions approvers submit ───────────────────────────────────────────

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

// ── Keys (the production HITL keyspace under the routed tenant) ──────────────

const decisionKeyPrefix = (runId: string): string => `fugue:${TENANT_ID}:hitl:decision:${runId}`;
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

const GuardedWritesSchema = z.array(z.object({ key: z.string() }));

/** Whether a setAllIfValues call's writes (its second argument) write `key`. */
const writesKey = (writes: unknown, key: string): boolean => {
  const parsed = GuardedWritesSchema.safeParse(writes);
  return parsed.success && parsed.data.some((write) => write.key === key);
};

/**
 * The in-memory Redis behind a recording edge: after every call the decision
 * keyspace is diffed into the history, and one armed fault deletes a run's
 * lease key just before its guarded checkpoint write (setAllIfValues writing
 * the ckpt key), so that write must fail its lease guard.
 */
const observeDecisionsAndLease = (storage: InMemoryRedis): ObservedRedis => {
  const history: DecisionKeyChange[] = [];
  let seen = new Map<string, string>();
  const recordDecisionChanges = (): void => {
    const now = new Map(storage.entries(DECISION_KEYSPACE).map((e) => [e.key, e.value] as const));
    for (const [key, value] of now) if (seen.get(key) !== value) history.push({ key, value });
    for (const key of seen.keys()) if (!now.has(key)) history.push({ key, value: null });
    seen = now;
  };
  const leaseLoss = oneShotFault<string>();
  let snapshot: LostLeaseSnapshot | undefined;
  const valueAt = (key: string): string | undefined => storage.entries(key).find((e) => e.key === key)?.value;

  const redis = observeRedis(storage.redis, async (call, proceed) => {
    const runId = call.method === "setAllIfValues" ? leaseLoss.fire((armed) => writesKey(call.args[1], checkpointKeyOf(armed))) : undefined;
    if (runId === undefined) {
      const result = await proceed();
      recordDecisionChanges();
      return result;
    }
    const checkpointBefore = valueAt(checkpointKeyOf(runId));
    await storage.redis.del(leaseKey(runId));
    const result = await proceed();
    recordDecisionChanges();
    snapshot = {
      checkpointBefore,
      checkpointAfter: valueAt(checkpointKeyOf(runId)),
      decisionAfter: storage.entries(decisionKeyPrefix(runId)),
      written: result,
    };
    return result;
  });
  return {
    redis,
    decisionHistory: history,
    loseLeaseAtNextCheckpointWrite: leaseLoss.arm,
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

// ── The world ────────────────────────────────────────────────────────────────

/** The shared HITL world (buildHitlWorld) with this file's observed Redis and audit, and its two run kinds. */
type World = Omit<HitlWorld, "approve"> & {
  readonly dags: Readonly<Record<RunKind, RegisteredDag>>;
  readonly redis: ObservedRedis;
  readonly audit: ObservedAudit;
  readonly start: (kind: RunKind) => Promise<string>;
  /** POST /runs/:runId/approve with `decision`'s body (an approve unless given). */
  readonly approveOverHttp: (runId: string, as: RealmUser, decision?: HttpDecision) => Promise<Exchange>;
};

const deploymentOf = (dags: Readonly<Record<RunKind, RegisteredDag>>): IdentityDeployment =>
  identityDeploymentOf({ mappedDags: Object.values(dags).map((d) => d.id) });

const buildWorld = async (): Promise<World> => {
  const dags = acceptanceDags();
  const deployment = deploymentOf(dags);
  const storage = createInMemoryRedis();
  const redis = observeDecisionsAndLease(storage);
  const audit = observeAudit(redis.decisionHistory);
  const base = await buildHitlWorld(scope, {
    dags: Object.values(dags),
    // The parsed test catalog (OOS-004): one app and one delegated capability.
    catalog: GRAPH_CATALOG,
    deployment,
    env: HITL_ENV,
    audit: audit.sink,
    storage,
    redis: redis.redis,
    syncPath: "unreached",
    runIdPrefix: "ct5-run",
  });
  return {
    ...base,
    dags,
    redis,
    audit,
    start: async (kind) =>
      startedRunId(await base.startRun(dags[kind].id, kind === "delegated" ? await initiatorEntraToken(deployment, base.ledger) : undefined)),
    approveOverHttp: (runId, as, decision = HTTP_DECISIONS.approve) => base.approve(runId, as, decision.body),
  };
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

/** The ApprovalRecord the executor must persist for a consumed decision: equal to it, at the gate. */
const approvalRecordOf = (decision: StoredDecision): ApprovalRecord =>
  decision.channel === "teams"
    ? { channel: "teams", approver: decision.approver, teamsActivityId: decision.teamsActivityId, nodeId: GATE, action: decision.action.kind, decidedAtMs: decision.decidedAtMs }
    : { channel: "http", approver: decision.approver, nodeId: GATE, action: decision.action.kind, decidedAtMs: decision.decidedAtMs };

/** The Teams activity id a decision or its audit record carries; undefined on the http channel, which has none. */
const teamsActivityIdOf = (
  decision: { readonly channel: "http" } | { readonly channel: "teams"; readonly teamsActivityId: string },
): string | undefined => (decision.channel === "teams" ? decision.teamsActivityId : undefined);

type DecisionAuditEmission = { readonly record: HitlDecisionAudit; readonly decisionChangesBefore: number };

const decisionAudits = (world: World): readonly DecisionAuditEmission[] =>
  world.audit.emissions.flatMap((e) => {
    const payload = auditPayloadTagged(e.call, "hitl-decision");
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
      expect(card).toContain(SITES_READ);
      expect(card.includes(USER_SUB) || card.includes(USER_OID)).toBe(true);
    } else {
      expect(card).not.toContain(SITES_READ);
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

/** The outcomes the run's review cards were changed to in Teams, by message, in order. */
const outcomesInTeams = (world: World, runId: string): readonly (readonly [string, string | undefined])[] =>
  world.bot.edited
    .filter((e) => mentionsRun(e.activity, runId))
    .map(({ message, activity }) => [message.messageId, /(?:Approved|Rejected|Sent back)[^"]* by [^"]*\./.exec(JSON.stringify(activity))?.[0]] as const);

/** The audit log is a projection that agrees with both authoritative records. */
const expectAuditAgrees = (accepted: HitlDecisionAudit, decision: StoredDecision, kind: RunKind): void => {
  expect(accepted.channel).toBe(decision.channel);
  expect(accepted.approver).toEqual(decision.approver);
  if (decision.channel === "teams") {
    expect(teamsActivityIdOf(accepted)).toBe(decision.teamsActivityId);
  }
  expect(accepted.initiator).toEqual(ACCEPTANCE_INITIATOR);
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
  expect<typeof SEQUENCE_OUTCOMES>(decisionAudits(world).map((a) => a.record.outcome)).toEqual(SEQUENCE_OUTCOMES);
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
      expect(teamsActivityIdOf(accepted.decision)).toBe("activity-approve-1");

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

// ── FR-028: concurrent first approvals race to one decision ──────────────────

/** One authorized approver's first approval: who it is, the channel it arrives on, and how it is answered. */
type Racer = {
  readonly approver: StoredDecision["approver"];
  readonly channel: "http" | "teams";
  readonly act: (world: World, runId: string) => Promise<{ readonly status: number }>;
  /** The status this racer is answered with when it wins, and when it loses. */
  readonly status: { readonly accepted: number; readonly "not-pending": number };
};

const httpRacer = (approver: RealmUser): Racer => ({
  approver: realmUserRef(approver),
  channel: "http",
  act: (world, runId) => world.approveOverHttp(runId, approver),
  status: { accepted: 200, "not-pending": 409 },
});

const teamsRacer = (approver: TeamsUser, activityId: string): Racer => ({
  approver: teamsUserRef(approver),
  channel: "teams",
  act: (world, runId) => world.clickInTeams(actionOnCard(world, runId, "approve"), approver, activityId),
  status: { accepted: 200, "not-pending": 200 },
});

/**
 * Whether an attempt (an audit record) is this racer's: the same channel and
 * an equal approver, compared structurally (key order is no part of an
 * ApproverRef), never through a serialization.
 */
const sameApprover = (racer: Racer, attempt: { readonly channel: string; readonly approver: unknown }): boolean =>
  attempt.channel === racer.channel && Bun.deepEquals(attempt.approver, racer.approver, true);

const RACES: readonly { readonly name: string; readonly racers: readonly [Racer, Racer] }[] = [
  { name: "two realm users over HTTP", racers: [httpRacer(APPROVER), httpRacer(SECOND_APPROVER)] },
  { name: "a realm user over HTTP and a Teams user from the card", racers: [httpRacer(APPROVER), teamsRacer(TEAMS_APPROVER, "activity-race")] },
];

describe("CT-5 concurrent approvals", () => {
  for (const race of RACES) {
    test(
      `FR-028, AS-043: ${race.name} approving one pending gate at the same time store exactly one decision — one attempt accepted, the other not-pending, each audited once`,
      async () => {
        const world = await buildWorld();
        const runId = await world.start("app");
        await awaitReview(world, runId);
        world.queue.hold();
        const auditsBefore = decisionAudits(world).length;
        const changesBefore = world.redis.decisionHistory.length;

        // Both first approvals are in flight together: neither is sent after the other is answered.
        const replies = await Promise.all(race.racers.map((racer) => racer.act(world, runId)));

        const emitted = decisionAudits(world).slice(auditsBefore);
        expect(emitted).toHaveLength(2);
        expect(emitted.map((e) => e.record.outcome).toSorted()).toEqual(["accepted", "not-pending"]);
        // Exactly one decision-key write, made before the accepted record was emitted.
        expect(world.redis.decisionHistory.length).toBe(changesBefore + 1);
        const stored = decisionsEverStored(world, runId);
        expect(stored).toHaveLength(1);
        const [decision] = stored;
        if (decision === undefined) throw new Error(`the race stored no decision for ${runId}`);
        const accepted = emitted.find((e) => e.record.outcome === "accepted");
        if (accepted === undefined) throw new Error("no attempt was accepted");
        expect(accepted.decisionChangesBefore).toBe(changesBefore + 1);

        // The decision is the accepted racer's, and each racer was answered as its outcome says.
        const winner = race.racers.find((racer) => sameApprover(racer, accepted.record));
        if (winner === undefined) throw new Error(`the accepted record names no racer: ${JSON.stringify(accepted.record)}`);
        expect(decision.channel).toBe(winner.channel);
        expect(decision.approver).toEqual(winner.approver);
        race.racers.forEach((racer, i) => {
          const outcome = racer === winner ? "accepted" : "not-pending";
          const audited = emitted.find((e) => sameApprover(racer, e.record));
          expect(audited?.record.outcome).toBe(outcome);
          expect(replies[i]?.status).toBe(racer.status[outcome]);
        });

        await completeWithOneApproval(world, runId, accepted.record, "app");
      },
      TEST_TIMEOUT_MS,
    );
  }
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
      // Decided outside Teams, so nobody clicked the card: the channel sees who decided all the same (#158).
      await eventually("the review card shows the decision", () => world.bot.edited.length > 0);
      expect(outcomesInTeams(world, runId)).toEqual([["message-1", `Approved by realm user ${SECOND_APPROVER.sub}.`]]);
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
      expect(teamsActivityIdOf(decision)).toBe("activity-fr028");
      expectAuditAgrees(accepted.audit, decision, "app");
      // The click's own edit, by the clicker's name; the resumed run does not write over it.
      expect(outcomesInTeams(world, runId)).toEqual([["message-1", `Approved by ${TEAMS_SECOND_APPROVER.name}.`]]);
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
      expect(teamsActivityIdOf(accepted.decision)).toBe("activity-reject");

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
      // Each passage's card keeps its own outcome.
      await eventually("both review cards show their decision", () => world.bot.edited.length >= 2);
      expect(outcomesInTeams(world, runId)).toEqual([
        ["message-1", `Sent back to node \`${GATE}\` by realm user ${APPROVER.sub}.`],
        ["message-2", `Approved by realm user ${SECOND_APPROVER.sub}.`],
      ]);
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

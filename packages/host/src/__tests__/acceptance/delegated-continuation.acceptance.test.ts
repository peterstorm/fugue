/**
 * CT-3 acceptance — run authority continuity across suspension (AS-007,
 * AS-008, AS-020, AS-026, AS-027, AS-028, AS-038, FR-016, FR-017, FR-023,
 * FR-025). Re-authorization is decided in run-reauthorization.acceptance.test.ts.
 *
 * The world is the shared HITL world (support/hitl-world.ts). Every run starts
 * at proxyToWorker with a realm user JWT (and, when delegated,
 * X-Fugue-Delegated-Authorization), crosses an in-process UDS transport into a
 * worker that verifies the signed tenant header and mounts
 * createAuthMiddleware, createRunDagHandler, createGetRunHandler and
 * createApproveRunHandler (errorResponse for refusals). One
 * composeRunAuthorityWiring feeds the route, the sync path
 * (createRunContextFactory, createDagExecutor) and composeHitlRunService, as
 * host.ts composes them; the HITL queue worker runs service.processRun over an
 * in-process QueueBackend. Approvals enter only through POST
 * /runs/:runId/approve and the Teams bot handler, whose clicks replay the card
 * the production Bot Framework renderer delivered. Notices are rendered by the
 * production createBotFrameworkNotifier and createWebhookNotifier, faked only
 * at BotConnectorPort and WebhookHttp. Only transports, Redis, the queue
 * backend, the Bot Framework token verifier and the clock (setSystemTime) are
 * fakes: no plan, authority, approver, run record or custody record is
 * hand-built. The DAGs are real framework DAGs whose fetch nodes call the
 * narrowed handles the executor mints; a node hook is the test's only lever
 * inside a run (a clock move, a custody-key deletion, a scripted failure), and
 * it acts on a fake edge.
 *
 * The fake Entra token endpoint issues every credential as a ledger sentinel
 * tagged with what it was issued for (grant, client, user oid), so the bearer a
 * handle presents to the Graph transport proves whose credential backs it.
 *
 * Supported domain (each row is a testcase below):
 *
 *   run kind              | between start and the later node         | outcome
 *   ----------------------+------------------------------------------+---------------------------------------------
 *   HITL user-app         | suspended; inbound tokens expired        | resumes and completes under the agent's own
 *                         |                                          | Entra identity; attribution from the record
 *   sync user-app         | later nodes after the tokens' expiry     | completes, no user token consulted
 *   HITL user-delegated   | start                                    | one on-behalf-of exchange through the agent
 *                         |                                          | identity (T1), for the initiator
 *   HITL user-delegated   | suspended up to 1 s before custody       | redeems the custody credential through the
 *                         | expiry (604800 s by default)             | agent identity; acts for the initiator
 *   HITL user-delegated   | approved by another realm user or a      | acts for the initiator only; the approver is
 *                         | mapped Teams user                        | recorded as the approver
 *   any delegated run     | every terminal state                     | no delegated credential retrievable
 *
 * Unsupported (each a typed outcome, none falling back to app):
 *
 *   condition                                         | outcome
 *   --------------------------------------------------+------------------------------------------------------
 *   sync run: refresh refused, custody absent or      | HTTP 401 authority-unavailable{reauthorization-required
 *   expired                                           | {reason}}, never suspends, no app fallback
 *   approving a run that is not suspended             | 409 through errorResponse, nothing recorded
 *   an approver canAccessDag refuses                  | 403, nothing recorded
 *   custody past its expiry                           | the ciphertext is gone (its TTL never outlives the binding)
 *
 * Laws (testcases below): custody is written once and never rotated; no
 * credential material on any surface, and custody at rest is ciphertext
 * only, opening under its own binding alone. Release is total over every run
 * ending through the teardown testcases here (one per ending a world can
 * reach); the pure tables live beside their functions:
 * domain/__tests__/custody-release.property.test.ts (releaseCauseOf over
 * every RunBracketEnding) and domain/__tests__/delegated-custody.property.test.ts
 * (LC-1's transitions, refuse from held alone).
 *
 * What these tests decide about shapes (the implementation's freedom ends here):
 * - Custody lives at `fugue:<tenant>:authority:custody:<runId>` as
 *   `{kind: "held", sealed: {kid, iv, ciphertext}}` or `{kind: "revoked",
 *   reason: "refused"}`, with a TTL of custodyTtlSecOf(binding expiry, now).
 * - The run record at `fugue:<tenant>:hitl:run:<runId>` carries the bare
 *   RunAuthority; for a user-delegated run its `delegation.custodyExpiresAtMs`
 *   and `delegation.runDeadlineMs` as integer milliseconds.
 * - A sync delegated refusal is HTTP 401 with `error: "authority-unavailable"`.
 * - The checkpoint key `fugue:<tenant>:hitl:ckpt:<runId>` holds `{checkpoint,
 *   approvals}` (CT-5), and a hitl-decision audit record names the approver.
 *
 * The world imports the wiring and composition statically, at their own
 * types (support/hitl-world.ts); the custody domain modules load in the
 * testcases that decide them.
 */

import { describe, expect, test } from "bun:test";
import { decodeJwt } from "jose";
import { z } from "zod";
import { DAG_INPUT, defineDag, nodeId as makeNodeId, REAUTHORIZATION_REASONS, toJson } from "@fuguejs/framework";
import type { RegisteredDag } from "../../domain/registry.js";
import { addDuration, durationOfMs, durationOfSeconds, epochMsOf } from "../../domain/duration.js";
import {
  ACCEPTANCE_INITIATOR,
  AGENT_CLIENT,
  AGENT_ENTRA_ID,
  SITES_READ_DELEGATED_SCOPE,
  TENANT_ID,
  USER_OID,
  identityDeploymentOf,
  CUSTODY_KEYSPACE,
  GRAPH_CATALOG,
  MAIL_SEND,
  SITES_READ,
  custodyKeyOf,
  onBehalfOfExchanges,
  refreshRequests,
} from "./support/acceptance-world.js";
import { createCapturingAuditSink } from "./support/capturing-sinks.js";
import { createInMemoryRedis, observeRedis, oneShotFault } from "./support/in-memory-redis.js";
import { stringClaim, issuedOfKind } from "./support/entra-token-endpoint.js";
import type { CapturingAuditSink } from "./support/capturing-sinks.js";
import type { ClockControl } from "./support/clock-control.js";
import type { InMemoryRedis } from "./support/in-memory-redis.js";
import type { IssuedToken } from "./support/entra-token-endpoint.js";
import type { JwtClaims } from "./support/jwt-signer.js";
import { assertCustodyCiphertextOnly, assertNoCredentialMaterial, capturedSurfaces } from "./support/credential-sentinel.js";
import type { CustodyOpenCheck } from "./support/credential-sentinel.js";
import { probeOutcomeOfRunView, transplantOpenCheck } from "./support/custody-transplant-probe.js";
import { refusalSchema } from "./support/hitl-wire-schemas.js";
import {
  APPROVER,
  HITL_KEYSPACE,
  OUTSIDER,
  TEAMS_APPROVER,
  checkpointKeyOf,
  decodeStored,
  realmUserRef,
  runKeyOf,
  startedRunId,
  teamsUserRef,
} from "./support/hitl-fixtures.js";
import { TEAM_A_GROUP, buildHitlWorld } from "./support/hitl-world.js";
import { eventually, actionOnCard, awaitReview, awaitStatus, statusOf } from "./support/hitl-waits.js";
import { custodyAtRest, approvalsOf, siteReads, storedRunRecord, surfacesOf } from "./support/hitl-records.js";
import { capabilityNode, createNodeObservation, gatedWaveDag, registeredDag } from "./support/hitl-dags.js";
import { isRecord, parseOrFail, unwrap } from "./support/parse.js";
import { induceParkCause } from "./support/park-causes.js";
import { useWorldScope } from "./support/world-scope.js";
import type { BotReply, Exchange, TeamsUser } from "./support/hitl-fixtures.js";
import type { GraphCall } from "./support/hitl-edges.js";
import type { ParkCause, ParkLever } from "./support/park-causes.js";
import type { HitlWorld } from "./support/hitl-world.js";
import type { NodeObservation } from "./support/hitl-dags.js";

// ── Deployment ───────────────────────────────────────────────────────────────

const CUSTODY_DEFAULT_MAX_SEC = 604_800;
const TEST_TIMEOUT_MS = 30_000;

/** The host env beyond the identity deployment: the Teams approver and channel maps, and the agent's scopes. */
const HITL_ENV: Readonly<Record<string, string>> = {
  HITL_APPROVER_TEAMS: JSON.stringify({ [TEAMS_APPROVER.aadObjectId]: ["team-a"] }),
  HITL_TEAM_CHANNELS: JSON.stringify({ [TEAM_A_GROUP]: "team-a" }),
  AGENT_CLIENT_SCOPES: JSON.stringify({ [AGENT_CLIENT]: [MAIL_SEND, SITES_READ] }),
};

// ── Wire shapes, parsed (never cast) ─────────────────────────────────────────

const syncResultSchema = z.object({ ok: z.literal(true), runId: z.string() }).passthrough();
const authorityUnavailableSchema = z
  .object({
    ok: z.literal(false),
    error: z.literal("authority-unavailable"),
    message: z.string(),
  })
  .passthrough();
const delegationWindowSchema = z.object({ runDeadlineMs: z.number().int(), custodyExpiresAtMs: z.number().int() });
const recordedAuthoritySchema = z.object({
  authority: z
    .object({
      kind: z.string(),
      agentClientId: z.string(),
      initiator: z.object({ realmSub: z.string(), entra: z.object({ oid: z.string(), tid: z.string() }) }),
      delegation: delegationWindowSchema.optional(),
    })
    .passthrough(),
}).passthrough();
// The checkpoint envelope's ApprovalRecords and a refused answer parse through CT-5's strict shapes (support/hitl-wire-schemas.ts).

// ── DAGs: real framework nodes calling the narrowed handles ──────────────────

/**
 * HITL: `draft` (gated) → `send` and `read` (one wave) → `done`. The app DAG
 * requires only mail.send; the delegated one has `draft` and `read` read the
 * site on the initiator's behalf, `send` mail as the agent.
 */
const hitlDag = (observe: NodeObservation, id: string, delegated: boolean): RegisteredDag =>
  gatedWaveDag(observe, id, {
    draft: delegated ? [SITES_READ] : [MAIL_SEND],
    send: [MAIL_SEND],
    read: delegated ? [SITES_READ] : [MAIL_SEND],
  });

/**
 * Sync: `first` → `later`, each requiring its own capabilities. A capability
 * is acquired when its node is dispatched, before the node runs, so a hook
 * that must act before a delegated acquisition sits on a node requiring none.
 */
const syncDag = (
  observe: NodeObservation,
  id: string,
  requires: { readonly first: readonly string[]; readonly later: readonly string[] },
  timeout: number,
): RegisteredDag => {
  const first = capabilityNode(observe, "first", requires.first);
  const later = capabilityNode(observe, "later", requires.later);
  const dag = defineDag({
    id,
    nodes: { first, later },
    edges: [
      { from: DAG_INPUT, to: "first" },
      { from: "first", to: "later" },
    ],
    outputNodeId: "later",
  });
  return registeredDag(id, dag, timeout);
};

const DAG_KEYS = ["hitlApp", "hitlDelegated", "syncApp", "syncDelegated", "syncDelegatedLate", "syncDelegatedSlow"] as const;
type DagKey = (typeof DAG_KEYS)[number];

const both = (capability: string) => ({ first: [capability], later: [capability] });

/**
 * The late DAG acquires its one delegated capability at `later`, so a hook on
 * `first` changes custody before that acquisition. The slow DAG keeps a whole-second window: a window under one second is past-expiry and
 * refused at start (whole-second TTLs), so it would never reach the timeout.
 */
const acceptanceDags = (observe: NodeObservation): Readonly<Record<DagKey, RegisteredDag>> => ({
  hitlApp: hitlDag(observe, "ct3-hitl-app", false),
  hitlDelegated: hitlDag(observe, "ct3-hitl-delegated", true),
  syncApp: syncDag(observe, "ct3-sync-app", both(MAIL_SEND), 120_000),
  syncDelegated: syncDag(observe, "ct3-sync-delegated", both(SITES_READ), 120_000),
  syncDelegatedLate: syncDag(observe, "ct3-sync-delegated-late", { first: [], later: [SITES_READ] }, 120_000),
  syncDelegatedSlow: syncDag(observe, "ct3-sync-delegated-slow", both(SITES_READ), 1_500),
});

const DELEGATED_DAGS: readonly DagKey[] = ["hitlDelegated", "syncDelegated", "syncDelegatedLate", "syncDelegatedSlow"];

// ── The world ────────────────────────────────────────────────────────────────

const scope = useWorldScope();
const { controlClock } = scope;

type World = Omit<HitlWorld, "clickInTeams"> &
  NodeObservation & {
    readonly dags: Readonly<Record<DagKey, RegisteredDag>>;
    readonly audit: CapturingAuditSink;
    readonly entraUserToken: (claims?: JwtClaims) => Promise<string>;
    /** Start a HITL run through the route; returns its run id after the 202. */
    readonly start: (dag: DagKey) => Promise<string>;
    readonly submit: (dag: DagKey) => Promise<Exchange>;
    /** Click `decision` on the review card the Bot Framework renderer delivered for `runId`. */
    readonly clickInTeams: (runId: string, from: TeamsUser, decision: "approve" | "reject", activityId: string) => Promise<BotReply>;
    /** Arm one fault: the next HITL run record creation finds Redis unavailable at its first write, so nothing of the run is stored. */
    readonly failNextRunCreation: () => void;
    /** The Redis methods called on custody keys, in order. */
    readonly custodyCalls: () => readonly string[];
  };

type WorldOptions = { readonly env?: Readonly<Record<string, string>> };

const CHECKPOINT_KEYSPACE = `${HITL_KEYSPACE}ckpt:`;

/**
 * The in-memory Redis behind one armed fault: the next create-once write of a
 * checkpoint key (a run record creation's first write) answers
 * redis-unavailable without reaching the store; every other call is the store's.
 * Every call on a custody key is recorded by method.
 */
const faultableRunCreation = (storage: InMemoryRedis) => {
  const fault = oneShotFault<"run-creation">();
  const custodyCalls: string[] = [];
  const redis = observeRedis(storage.redis, async (call, proceed) => {
    if (call.args.some((arg) => typeof arg === "string" && arg.startsWith(CUSTODY_KEYSPACE))) custodyCalls.push(call.method);    const creating = call.method === "setNx" && typeof call.args[0] === "string" && call.args[0].startsWith(CHECKPOINT_KEYSPACE);
    if (creating && fault.fire(() => true) !== undefined) return { ok: false, error: { kind: "redis-unavailable", operation: "setNx" } };
    return proceed();
  });
  return { redis, failNextRunCreation: () => fault.arm("run-creation"), custodyCalls: (): readonly string[] => [...custodyCalls] };
};

const buildWorld = async (options: WorldOptions = {}): Promise<World> => {
  const observe = createNodeObservation();
  const dags = acceptanceDags(observe);
  const audit = createCapturingAuditSink();
  const storage = createInMemoryRedis();
  const { redis, failNextRunCreation, custodyCalls } = faultableRunCreation(storage);
  const world = await buildHitlWorld(scope, {
    dags: Object.values(dags),
    catalog: GRAPH_CATALOG,
    deployment: identityDeploymentOf({ mappedDags: Object.values(dags).map((d) => d.id) }),
    env: { ...HITL_ENV, ...options.env },
    audit: audit.sink,
    storage,
    redis,
    syncPath: "composed",
    runIdPrefix: "ct3-run",
  });
  const entraUserToken = (claims?: JwtClaims): Promise<string> => world.entraToken("entra-user-token", claims);
  const submit = async (dag: DagKey): Promise<Exchange> =>
    world.startRun(dags[dag].id, DELEGATED_DAGS.includes(dag) ? `Bearer ${await entraUserToken()}` : undefined);
  return {
    ...world,
    ...observe,
    dags,
    audit,
    entraUserToken,
    start: async (dag) => startedRunId(await submit(dag)),
    submit,
    clickInTeams: async (runId, from, decision, activityId) => world.clickInTeams(actionOnCard(world, runId, decision), from, activityId),
    failNextRunCreation,
    custodyCalls,
  };
};

// ── Reading the authoritative records ────────────────────────────────────────

const recordedAuthority = (world: World, runId: string) =>
  parseOrFail(recordedAuthoritySchema, storedRunRecord(world, runId), "the run record").authority;

/** The credential a Graph call presented, as the fake Entra endpoint issued it. */
const credentialOf = (world: World, call: GraphCall): IssuedToken => {
  const token = world.issued.get(call.bearer);
  if (token === undefined) throw new Error(`a Graph call presented a bearer the Entra fake never issued: ${call.url}`);
  return token;
};

const mailSends = (world: World): readonly GraphCall[] => world.graph.filter((g) => g.method === "POST" && g.url.includes("/sendMail"));

const auditPayloads = (world: World): readonly Readonly<Record<string, unknown>>[] => world.audit.records.flatMap((r) => r.args.filter(isRecord));

/** FR-025: every delegated credential a handle presented was issued on the initiator's behalf, and none on another user's. */
const expectActsForInitiatorOnly = (world: World, since = 0): void => {
  const reads = siteReads(world).slice(since);
  expect(reads.length).toBeGreaterThan(0);
  for (const call of reads) {
    expect(credentialOf(world, call)).toMatchObject({ kind: "obo-access-token", oid: USER_OID });
  }
};

/** AS-007, AS-008: every app credential a handle presented was issued to the agent's own Entra identity, never on a user's behalf. */
const expectAgentIdentityOnly = (world: World): void => {
  const sends = mailSends(world);
  expect(sends.length).toBeGreaterThan(0);
  for (const call of sends) {
    const credential = credentialOf(world, call);
    expect(credential).toMatchObject({ grant: "client_credentials", kind: "entra-app-access-token", client: AGENT_ENTRA_ID });
    // Issued on no user's behalf: an app credential carries no oid at all.
    expect(credential).not.toHaveProperty("oid");
  }
};

const syncRunIdOf = (exchange: Exchange): string => {
  const runId = exchange.json.runId;
  if (typeof runId !== "string") throw new Error(`the sync response names no run id: ${exchange.text}`);
  return runId;
};

// ── Supported: app runs survive suspension and token expiry ──────────────────

describe("CT-3 app runs", () => {
  test(
    "AS-007: a user-app HITL run resumed after the initiator's tokens expired completes under the agent identity, attribution from the record",
    async () => {
      const { clock: c } = controlClock();
      const world = await buildWorld();
      const runId = await world.start("hitlApp");
      await awaitReview(world, runId);
      // Every inbound token the run was started with has expired.
      c.advance(durationOfMs(3_601_000));
      const approved = await world.approve(runId, APPROVER);
      expect(approved.status).toBe(200);
      await awaitStatus(world, runId, "completed");

      expect(world.nodeRuns.get("send")).toBe(1);
      expectAgentIdentityOnly(world);
      expect(onBehalfOfExchanges(world)).toHaveLength(0);
      const authority = recordedAuthority(world, runId);
      expect(authority.kind).toBe("user-app");
      expect(authority.initiator).toEqual(ACCEPTANCE_INITIATOR);
      // The resumed mint's audit names the initiator from the record, not the approver.
      const sendAudits = auditPayloads(world).filter((p) => p.runId === runId && p.nodeId === "send");
      expect(sendAudits.length).toBeGreaterThan(0);
      for (const payload of sendAudits) {
        expect(JSON.stringify(payload)).toContain(USER_OID);
        expect(JSON.stringify(payload)).not.toContain(APPROVER.oid);
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-016: a user-app HITL run approved from a Teams card after token expiry completes with no user token presented after start",
    async () => {
      const { clock: c } = controlClock();
      const world = await buildWorld();
      const runId = await world.start("hitlApp");
      await awaitReview(world, runId);
      c.advance(durationOfMs(7_200_000));
      const clicked = await world.clickInTeams(runId, TEAMS_APPROVER, "approve", "activity-app-1");
      expect(clicked.status).toBe(200);
      await awaitStatus(world, runId, "completed");
      expectAgentIdentityOnly(world);
      // No Entra request after start carried a user assertion: app runs need no user token.
      expect(world.calls.entra.filter((r) => r.form.assertion !== undefined)).toHaveLength(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "AS-008: a sync user-app run whose later node executes after the inbound tokens expired succeeds under the agent identity",
    async () => {
      const { clock: c } = controlClock();
      const world = await buildWorld();
      world.hooks.set("later", async () => {
        c.advance(durationOfMs(3_601_000));
      });
      const res = await world.submit("syncApp");
      expect(res.status).toBe(200);
      parseOrFail(syncResultSchema, res.json, "the sync result");
      expect(world.nodeRuns.get("later")).toBe(1);
      expect(mailSends(world)).toHaveLength(2);
      expectAgentIdentityOnly(world);
    },
    TEST_TIMEOUT_MS,
  );
});

// ── Supported: delegated runs ────────────────────────────────────────────────

describe("CT-3 delegated runs", () => {
  test(
    "AS-020: a delegated run's first on-behalf-of exchange is made by the agent identity (T1 as client assertion) for the initiator's Entra token",
    async () => {
      const world = await buildWorld();
      const runId = await world.start("hitlDelegated");
      await awaitReview(world, runId);
      const exchanges = onBehalfOfExchanges(world);
      expect(exchanges).toHaveLength(1);
      const [exchange] = exchanges;
      const t1 = new Set(issuedOfKind(world, "t1-token").map((t) => t.value));
      expect(exchange?.form.client_id).toBe(AGENT_ENTRA_ID);
      expect(t1.has(exchange?.form.client_assertion ?? "")).toBe(true);
      expect(exchange?.form.client_secret).toBeUndefined();
      expect(stringClaim(decodeJwt(exchange?.form.assertion ?? ""), "oid")).toBe(USER_OID);
      // Exactly the capability's permissions and offline_access: never `.default` (ADR-0106).
      expect(exchange?.form.scope?.split(" ")).toEqual([SITES_READ_DELEGATED_SCOPE, "offline_access"]);
      // The gated node read the site before suspending, on the initiator's behalf.
      expect(world.nodeRuns.get("draft")).toBe(1);
      expectActsForInitiatorOnly(world);
      expect(custodyAtRest(world, runId)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-017: with the production defaults the custody binding expires exactly 604800 s after establishment, under custodyTtlSecOf of it",
    async () => {
      const { custodyTtlSecOf } = await import("../../domain/delegated-custody.js");
      const { t0 } = controlClock();
      const world = await buildWorld();
      const runId = await world.start("hitlDelegated");
      await awaitReview(world, runId);
      const delegation = recordedAuthority(world, runId).delegation;
      expect(delegation?.custodyExpiresAtMs).toBe(t0 + CUSTODY_DEFAULT_MAX_SEC * 1000);
      expect(delegation?.runDeadlineMs).toBe(t0 + CUSTODY_DEFAULT_MAX_SEC * 1000);
      const ttl = world.storage.ttlSecOf(custodyKeyOf(runId));
      expect(ttl).toBe(custodyTtlSecOf(epochMsOf(t0 + CUSTODY_DEFAULT_MAX_SEC * 1000), t0));
      expect(ttl).toBe(CUSTODY_DEFAULT_MAX_SEC);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "AS-026: resumed one second before custody expiry, the run redeems the sealed credential through the agent identity and acts for the initiator",
    async () => {
      const { clock: c, t0 } = controlClock();
      const world = await buildWorld();
      const runId = await world.start("hitlDelegated");
      await awaitReview(world, runId);
      const stored = issuedOfKind(world, "refresh-token");
      expect(stored).toHaveLength(1);
      const before = custodyAtRest(world, runId);
      const readsBefore = siteReads(world).length;
      c.set(addDuration(t0, durationOfSeconds(CUSTODY_DEFAULT_MAX_SEC - 1)));
      const approved = await world.approve(runId, APPROVER);
      expect(approved.status).toBe(200);
      await awaitStatus(world, runId, "completed");

      const redeems = refreshRequests(world);
      expect(redeems.length).toBeGreaterThan(0);
      for (const r of redeems) {
        expect(r.form.refresh_token).toBe(stored[0]?.value);
        expect(r.form.client_id).toBe(AGENT_ENTRA_ID);
      }
      expectActsForInitiatorOnly(world, readsBefore);
      expect(world.nodeRuns.get("read")).toBe(1);
      // Written once (D1): the bytes custody held until the run ended were establishment's.
      expect(before).toHaveLength(1);
      expect(onBehalfOfExchanges(world)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-017: custody's ciphertext never outlives its binding — one second past expiry the custody key is gone",
    async () => {
      const { clock: c, t0 } = controlClock();
      const world = await buildWorld({ env: { DELEGATED_CUSTODY_MAX_SEC: "3600" } });
      const runId = await world.start("hitlDelegated");
      await awaitReview(world, runId);
      expect(world.storage.ttlSecOf(custodyKeyOf(runId))).toBe(3600);
      c.set(addDuration(t0, durationOfMs(3_601_000)));
      expect(custodyAtRest(world, runId)).toHaveLength(0);
    },
    TEST_TIMEOUT_MS,
  );
});

// ── Supported: approval lends no authority ───────────────────────────────────

describe("CT-3 approvers", () => {
  test(
    "AS-028: a delegated run approved over HTTP by another realm user acts for the initiator; the approver is recorded as the approver",
    async () => {
      const world = await buildWorld();
      const runId = await world.start("hitlDelegated");
      await awaitReview(world, runId);
      const readsBefore = siteReads(world).length;
      const approved = await world.approve(runId, APPROVER);
      expect(approved.status).toBe(200);
      await awaitStatus(world, runId, "completed");

      expectActsForInitiatorOnly(world, readsBefore);
      expect(siteReads(world).length).toBeGreaterThan(readsBefore);
      const approvals = approvalsOf(world, runId);
      expect(approvals).toHaveLength(1);
      expect(approvals[0]).toMatchObject({ channel: "http", approver: realmUserRef(APPROVER), nodeId: "draft", action: "approve" });
      const decisionAudits = auditPayloads(world).filter((p) => p.runId === runId && p.outcome === "accepted");
      expect(decisionAudits).toHaveLength(1);
      expect(decisionAudits[0]).toMatchObject({ channel: "http", approver: realmUserRef(APPROVER) });
      // No credential was ever issued on the approver's behalf.
      expect([...world.issued.values()].filter((t) => "oid" in t && t.oid === APPROVER.oid)).toHaveLength(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-025: a delegated run approved from a Teams card by a mapped Teams user acts for the initiator; teams-user is recorded as the approver",
    async () => {
      const world = await buildWorld();
      const runId = await world.start("hitlDelegated");
      await awaitReview(world, runId);
      const readsBefore = siteReads(world).length;
      const clicked = await world.clickInTeams(runId, TEAMS_APPROVER, "approve", "activity-delegated-1");
      expect(clicked.status).toBe(200);
      await awaitStatus(world, runId, "completed");

      expectActsForInitiatorOnly(world, readsBefore);
      const approvals = approvalsOf(world, runId);
      expect(approvals).toHaveLength(1);
      expect(approvals[0]).toMatchObject({ channel: "teams", approver: teamsUserRef(TEAMS_APPROVER), nodeId: "draft" });
      const decisionAudits = auditPayloads(world).filter((p) => p.runId === runId && p.outcome === "accepted");
      expect(decisionAudits).toHaveLength(1);
      expect(decisionAudits[0]).toMatchObject({ channel: "teams", approver: teamsUserRef(TEAMS_APPROVER) });
      expect([...world.issued.values()].filter((t) => "oid" in t && t.oid === TEAMS_APPROVER.aadObjectId)).toHaveLength(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "AS-028: approving a run that is not suspended is refused 409 through errorResponse and records nothing",
    async () => {
      const world = await buildWorld();
      const runId = await world.start("hitlDelegated");
      await awaitReview(world, runId);
      expect((await world.approve(runId, APPROVER)).status).toBe(200);
      await awaitStatus(world, runId, "completed");
      const approvalsBefore = approvalsOf(world, runId);
      const again = await world.approve(runId, APPROVER);
      expect(again.status).toBe(409);
      parseOrFail(refusalSchema, again.json, "the 409 refusal");
      expect(approvalsOf(world, runId)).toEqual(approvalsBefore);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-025: an identity the approver authorization refuses records nothing and the run stays suspended",
    async () => {
      const world = await buildWorld();
      const runId = await world.start("hitlDelegated");
      await awaitReview(world, runId);
      // The gated node's own delegated acquisition redeemed before the gate; a refused approval adds none.
      const redeemsAtGate = refreshRequests(world).length;
      const refused = await world.approve(runId, OUTSIDER);
      expect(refused.status).toBe(403);
      parseOrFail(refusalSchema, refused.json, "the 403 refusal");
      expect(world.storage.entries(`fugue:${TENANT_ID}:hitl:decision:${runId}`)).toHaveLength(0);
      expect(await statusOf(world, runId)).toBe("suspended");
      expect(refreshRequests(world)).toHaveLength(redeemsAtGate);
    },
    TEST_TIMEOUT_MS,
  );
});

// ── Unsupported: a sync delegated run never suspends ─────────────────────────

describe("CT-3 sync delegated refusals", () => {
  /**
   * One park cause on a sync run. The refusal is scripted before the run
   * starts; custody is lost on `first`, after establishment and before
   * `later`'s delegated acquisition, through the shared park-cause lever.
   */
  type SyncRefusalRow = {
    readonly env?: Readonly<Record<string, string>>;
    readonly lever: (clock: ClockControl) => ParkLever;
    readonly pulled: "before-start" | "at-first";
  };

  const CUSTODY_MAX_SEC = 60;

  /** One row per re-authorization reason: a reason added to the framework's set fails to compile here until it has a row. */
  const rows: { readonly [R in ParkCause]: SyncRefusalRow } = {
    refused: { lever: () => ({ cause: "refused" }), pulled: "before-start" },
    "custody-absent": { lever: () => ({ cause: "custody-absent", of: "every-run" }), pulled: "at-first" },
    "custody-unopenable": { lever: () => ({ cause: "custody-unopenable", of: "every-run" }), pulled: "at-first" },
    "custody-expired": {
      env: { DELEGATED_CUSTODY_MAX_SEC: String(CUSTODY_MAX_SEC) },
      lever: (clock) => ({ cause: "custody-expired", clock }),
      pulled: "at-first",
    },
  };

  for (const reason of REAUTHORIZATION_REASONS) {
    const row = { reason, ...rows[reason] };
    test(
      `FR-017: a sync delegated run whose ${row.reason === "refused" ? "refresh Entra refuses" : `custody is ${row.reason.replace("custody-", "")}`} fails 401 authority-unavailable{reauthorization-required{${row.reason}}}, never suspends, no app fallback`,
      async () => {
        const { clock: c } = controlClock();
        const world = await buildWorld(row.env === undefined ? {} : { env: row.env });
        const lever = row.lever(c);
        if (row.pulled === "before-start") await induceParkCause(world, lever);
        else {
          world.hooks.set("first", async () => {
            await induceParkCause(world, lever);
          });
        }
        const appTokensBefore = issuedOfKind(world, "entra-app-access-token").length;
        const res = await world.submit("syncDelegatedLate");
        expect(res.status).toBe(401);
        const refused = parseOrFail(authorityUnavailableSchema, res.json, "the sync refusal");
        expect(JSON.stringify(refused)).toContain("reauthorization-required");
        expect(JSON.stringify(refused)).toContain(row.reason);
        // Never suspended, never parked: no HITL record exists for a sync run.
        expect(world.storage.entries(HITL_KEYSPACE).filter((e) => e.key.includes(":hitl:run:"))).toHaveLength(0);
        // No app fallback: no app credential was issued for the delegated capability.
        expect(issuedOfKind(world, "entra-app-access-token").length).toBe(appTokensBefore);
        // `first` ran; `later`'s delegated acquisition was refused at dispatch, so it never ran.
        expect(world.nodeRuns.get("first")).toBe(1);
        expect(world.nodeRuns.get("later")).toBeUndefined();
        assertNoCredentialMaterial(capturedSurfaces({ httpResponses: [res.text, res.json] }), world.ledger.needles());
        // The bracket released custody at its ending.
        expect(world.storage.entries(CUSTODY_KEYSPACE)).toHaveLength(0);
      },
      TEST_TIMEOUT_MS,
    );
  }
});

// ── Teardown: no delegated credential outlives its run ───────────────────────

/** The stored checkpoint envelope (CT-5's `{checkpoint, approvals}`), its approvals kept whole for a rewrite. */
const storedEnvelopeSchema = z.strictObject({ checkpoint: z.string(), approvals: z.array(z.unknown()) });

/** FR-023: nothing under the run's custody key, and nothing in the custody keyspace at all. */
const expectNoCredentialRetrievable = (world: World, runId: string): void => {
  expect(custodyAtRest(world, runId)).toHaveLength(0);
  expect(world.storage.entries(CUSTODY_KEYSPACE)).toHaveLength(0);
};

describe("CT-3 teardown", () => {
  test(
    "AS-027: a delegated HITL run that completed leaves no delegated credential retrievable",
    async () => {
      const world = await buildWorld();
      const runId = await world.start("hitlDelegated");
      await awaitReview(world, runId);
      expect(custodyAtRest(world, runId)).toHaveLength(1);
      expect((await world.approve(runId, APPROVER)).status).toBe(200);
      await awaitStatus(world, runId, "completed");
      expectNoCredentialRetrievable(world, runId);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "AS-027: a delegated HITL run whose gate was rejected settles failed and leaves no delegated credential retrievable",
    async () => {
      const world = await buildWorld();
      const runId = await world.start("hitlDelegated");
      await awaitReview(world, runId);
      const redeemsAtGate = refreshRequests(world).length;
      expect((await world.approve(runId, APPROVER, { decision: "reject", reason: "Wrong recipient list." })).status).toBe(200);
      await awaitStatus(world, runId, "failed");
      expectNoCredentialRetrievable(world, runId);
      // A rejected gate resumes nothing: no redeem after the gate.
      expect(refreshRequests(world)).toHaveLength(redeemsAtGate);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-023: a delegated HITL run whose node fails after resume settles failed and leaves no delegated credential retrievable",
    async () => {
      const world = await buildWorld();
      world.hooks.set("send", async () => ({ kind: "validation", nodeId: makeNodeId("send"), message: "the drafted mail was refused downstream" }));
      const runId = await world.start("hitlDelegated");
      await awaitReview(world, runId);
      expect((await world.approve(runId, APPROVER)).status).toBe(200);
      await awaitStatus(world, runId, "failed");
      expectNoCredentialRetrievable(world, runId);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "AS-027: a delegated HITL run whose record was evicted before its resume wake leaves no delegated credential retrievable",
    async () => {
      const world = await buildWorld();
      const runId = await world.start("hitlDelegated");
      await awaitReview(world, runId);
      const redeemsAtGate = refreshRequests(world).length;
      world.queue.hold();
      expect((await world.approve(runId, APPROVER)).status).toBe(200);
      unwrap(await world.storage.redis.del(runKeyOf(runId)), "record eviction");
      await world.queue.release();
      await eventually(`the evicted run ${runId}'s custody is released`, () => custodyAtRest(world, runId).length === 0);
      expectNoCredentialRetrievable(world, runId);
      // An evicted run is never resumed: no redeem after the gate.
      expect(refreshRequests(world)).toHaveLength(redeemsAtGate);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-023: a delegated HITL run whose checkpoint is corrupt at its resume wake settles failed and leaves no delegated credential retrievable",
    async () => {
      const world = await buildWorld();
      const runId = await world.start("hitlDelegated");
      await awaitReview(world, runId);
      const redeemsAtGate = refreshRequests(world).length;
      world.queue.hold();
      expect((await world.approve(runId, APPROVER)).status).toBe(200);
      // Tear the stored checkpoint the resume would load, keeping its envelope (and the approval) well-formed.
      const key = checkpointKeyOf(runId);
      const stored = world.storage.entries(key).find((e) => e.key === key);
      const ttlSec = world.storage.ttlSecOf(key);
      if (stored === undefined || ttlSec === undefined) throw new Error(`no expiring checkpoint stored for ${runId}`);
      const envelope = parseOrFail(storedEnvelopeSchema, decodeStored(stored.value), "the stored checkpoint envelope");
      unwrap(await world.storage.redis.set(key, toJson({ ...envelope, checkpoint: "}{ torn" }), { expiresInSec: ttlSec }), "checkpoint tear");
      expect(custodyAtRest(world, runId)).toHaveLength(1);
      await world.queue.release();
      await awaitStatus(world, runId, "failed");
      await eventually(`the corrupt run ${runId}'s custody is released`, () => custodyAtRest(world, runId).length === 0);
      expectNoCredentialRetrievable(world, runId);
      // A corrupt checkpoint is never resumed: no redeem after the gate.
      expect(refreshRequests(world)).toHaveLength(redeemsAtGate);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-023: a delegated HITL run whose record cannot be persisted is refused and leaves no delegated credential retrievable",
    async () => {
      const world = await buildWorld();
      const hitlBefore = world.storage.entries(HITL_KEYSPACE);
      world.failNextRunCreation();
      const res = await world.submit("hitlDelegated");
      expect(res.status).toBeGreaterThanOrEqual(500);
      parseOrFail(refusalSchema, res.json, "the persist failure");
      // Establishment ran (the one OBO exchange) and wrote custody; the abandoned persist then released it.
      expect(onBehalfOfExchanges(world)).toHaveLength(1);
      expect(world.custodyCalls().filter((method) => method.startsWith("set"))).not.toHaveLength(0);
      expect(world.storage.entries(HITL_KEYSPACE)).toEqual(hitlBefore);
      expect(world.storage.entries(CUSTODY_KEYSPACE)).toHaveLength(0);
      // No run exists to resume, so nothing redeems the custody credential.
      expect(refreshRequests(world)).toHaveLength(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "AS-027: a sync delegated run that completed leaves no delegated credential retrievable",
    async () => {
      const world = await buildWorld();
      const res = await world.submit("syncDelegated");
      expect(res.status).toBe(200);
      expectNoCredentialRetrievable(world, syncRunIdOf(res));
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-023: a sync delegated run whose node failed leaves no delegated credential retrievable",
    async () => {
      const world = await buildWorld();
      world.hooks.set("later", async () => ({ kind: "validation", nodeId: makeNodeId("later"), message: "scripted node failure" }));
      const res = await world.submit("syncDelegated");
      expect(res.status).toBeGreaterThanOrEqual(400);
      parseOrFail(refusalSchema, res.json, "the sync failure");
      expectNoCredentialRetrievable(world, syncRunIdOf(res));
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-023: a sync delegated run aborted by the route's timeout leaves no delegated credential retrievable once it settles",
    async () => {
      const world = await buildWorld();
      let settled = false;
      world.hooks.set("later", async () => {
        await Bun.sleep(2_000);
        settled = true;
      });
      const res = await world.submit("syncDelegatedSlow");
      expect(res.status).toBe(408);
      const runId = syncRunIdOf(res);
      await eventually("the timed-out pipeline settles", () => settled);
      await eventually(`the timed-out run ${runId}'s custody is released`, () => custodyAtRest(world, runId).length === 0);
      expectNoCredentialRetrievable(world, runId);
    },
    TEST_TIMEOUT_MS,
  );
});

// ── Laws ─────────────────────────────────────────────────────────────────────

/**
 * The binding-integrity open check over one world, through support's
 * transplant probe: a record is its own run's when it holds the bytes its run
 * stored at establishment, under that run's key; the probe is another
 * suspended delegated run, approved after the transplant, that acted when it
 * completed.
 */
const custodyOpensIn = (world: World, ownRunId: string, establishedBytes: string): CustodyOpenCheck =>
  transplantOpenCheck(
    {
      storage: world.storage,
      storedRefreshTokens: () => issuedOfKind(world, "refresh-token").filter((t) => t.oid === USER_OID).map((t) => t.value),
      presentedRefreshTokens: () => refreshRequests(world).map((r) => r.form.refresh_token ?? ""),
      withProbeRun: async (body) => {
        const probe = await world.start("hitlDelegated");
        await awaitReview(world, probe);
        return body({
          custodyKey: custodyKeyOf(probe),
          act: async () => {
            expect((await world.approve(probe, APPROVER)).status).toBe(200);
            await eventually(`the probe run ${probe} settles`, async () =>
              ["completed", "failed", "awaiting-reauthorization"].includes(await statusOf(world, probe)),
            );
            return probeOutcomeOfRunView((await world.getRun(probe)).json);
          },
        });
      },
    },
    (record) => record.key === custodyKeyOf(ownRunId) && record.value === establishedBytes,
  );

describe("CT-3 laws", () => {
  test(
    "AS-038: no credential material on any surface across establishment, suspension, approval, resume, refusal and teardown; custody at rest is ciphertext only at every step",
    async () => {
      const world = await buildWorld();
      const runId = await world.start("hitlDelegated");
      await awaitReview(world, runId);
      const established = custodyAtRest(world, runId);
      expect(established).toHaveLength(1);
      const establishedBytes = established[0]?.value ?? "";
      // The node-context surfaces are captured, not empty: the gated node was handed its handle and its context.
      expect(world.handles.length).toBeGreaterThan(0);
      expect(world.origins.length).toBeGreaterThan(0);
      assertNoCredentialMaterial(surfacesOf(world), world.ledger.needles());

      // An identity the approver authorization refuses, then the approver.
      expect((await world.approve(runId, OUTSIDER)).status).toBe(403);
      expect((await world.approve(runId, APPROVER)).status).toBe(200);
      await eventually(`run ${runId} redeemed after resume`, () => refreshRequests(world).length > 0);
      const afterRedeem = custodyAtRest(world, runId);
      await awaitStatus(world, runId, "completed");
      expect(world.ledger.needles().some((n) => n.kind === "redeem-refresh-token")).toBe(true);
      assertNoCredentialMaterial(surfacesOf(world), world.ledger.needles());

      // A sync run's refusal, for the error surface.
      const disarm = await induceParkCause(world, { cause: "refused" });
      const refused = await world.submit("syncDelegated");
      expect(refused.status).toBe(401);
      disarm();
      assertNoCredentialMaterial(surfacesOf(world), world.ledger.needles());

      // Each custody snapshot is ciphertext only, opening under its own binding alone.
      const opens = custodyOpensIn(world, runId, establishedBytes);
      for (const snapshot of [established, afterRedeem]) {
        await assertCustodyCiphertextOnly(snapshot, world.ledger.needles(), opens);
      }
      assertNoCredentialMaterial(surfacesOf(world), world.ledger.needles());
      // Only this run's custody: the open check's probe runs park on the
      // transplanted bytes and, parked, keep their custody (AD-13).
      expect(custodyAtRest(world, runId)).toHaveLength(0);
    },
    TEST_TIMEOUT_MS * 2,
  );

  test(
    "FR-017: custody is written once — redeems across two resumed nodes present the stored refresh credential and leave the custody bytes unchanged",
    async () => {
      const world = await buildWorld();
      const runId = await world.start("hitlDelegated");
      await awaitReview(world, runId);
      const before = custodyAtRest(world, runId);
      expect(before).toHaveLength(1);
      const established = before[0]!.value;
      // The gated node's own delegated acquisition redeemed before the gate.
      const redeemsAtGate = refreshRequests(world).length;
      expect(redeemsAtGate).toBeGreaterThan(0);
      // The custody bytes each resumed node finds when it runs, after its dispatch's acquisition.
      const custodyWrites: string[] = [];
      const snapshotCustody = async (): Promise<void> => {
        custodyWrites.push(...custodyAtRest(world, runId).map((r) => r.value));
      };
      world.hooks.set("send", snapshotCustody);
      world.hooks.set("read", snapshotCustody);
      expect((await world.approve(runId, APPROVER)).status).toBe(200);
      await awaitStatus(world, runId, "completed");
      const stored = issuedOfKind(world, "refresh-token").map((t) => t.value);
      expect(stored).toHaveLength(1);
      // Redeems before the gate and after the resume, each presenting the one stored credential.
      const redeems = refreshRequests(world);
      expect(redeems.length).toBeGreaterThanOrEqual(2);
      expect(redeems.length).toBeGreaterThan(redeemsAtGate);
      for (const r of redeems) expect(r.form.refresh_token).toBe(stored[0]);
      // Both resumed nodes ran, and each found custody holding establishment's bytes.
      expect(custodyWrites).toEqual([established, established]);
      // Every redeem-returned refresh credential was dropped unread.
      const redeemed = issuedOfKind(world, "redeem-refresh-token").map((t) => t.value);
      for (const value of redeemed) expect(JSON.stringify(world.storage.entries())).not.toContain(value);
    },
    TEST_TIMEOUT_MS,
  );
});

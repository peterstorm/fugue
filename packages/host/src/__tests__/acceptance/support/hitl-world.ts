/**
 * The HITL acceptance world: one assembly of the production HITL run path over
 * the identity fakes, shared by CT-3 (delegated-continuation,
 * run-reauthorization) and CT-5 (hitl-decision-record) so every HITL
 * acceptance file starts, suspends, approves, notifies and resumes through
 * exactly the same path.
 *
 * A request enters at proxyToWorker, crosses an in-process UDS transport into
 * a worker that applies host.ts's fail-closed tenant-header check, and is
 * served by an app mounting createAuthMiddleware, createRunDagHandler,
 * createGetRunHandler, createApproveRunHandler and (when asked)
 * createReauthorizeRunHandler, refusals serialized by errorResponse. One
 * composeRunAuthorityWiring feeds the route, the sync path
 * (createRunContextFactory, createDagExecutor, or an unreached guard for a
 * world that only runs HITL DAGs) and composeHitlRunService, as host.ts
 * composes them; the HITL queue worker runs service.processRun over an
 * in-process QueueBackend that can be held. Review cards and notices are
 * rendered by the production createBotFrameworkNotifier and
 * createWebhookNotifier, faked only at BotConnectorPort and WebhookHttp, and
 * Teams clicks enter through handleBotActivity.
 *
 * Only transports, Redis, the queue backend, the Bot Framework token verifier
 * and the clock are fakes. The Entra token endpoint is identity-fakes' tagged
 * one (entraTokenAnswer), recorded and scriptable per testcase; the Graph
 * transport is identity-fakes' too, answering a site read with a site and a
 * mail send with 202, and records the bearer each handle presented.
 *
 * The worker, its auth middleware and the forwarder are acceptance-world's
 * worker harness (workerHarness, realmJwtDeps, createForwarder), handed the
 * production imports below, so the HITL and run-start worlds share one request
 * path. The production factories are imported statically and used at their own
 * types: a drift between this world and production fails to compile.
 */

import { afterEach, expect } from "bun:test";
import { match } from "ts-pattern";
import { z } from "zod";
import {
  DAG_INPUT,
  createFetchNode,
  createTransformNode,
  defineDag,
  err,
  gitSha,
  nodeId as makeNodeId,
  ok,
  runId as makeRunId,
  tryFromJson,
  withHumanReview,
} from "@fuguejs/framework";
import type { FrameworkError, QueueBackend, Result, WorkerHandle } from "@fuguejs/framework";
import type { HttpPostResponse } from "../../../adapters/fetch-http-post.js";
import type { GraphRequest, GraphResponse } from "../../../adapters/graph-capability.js";
import { composeRunAuthorityWiring } from "../../../adapters/run-authority-wiring.js";
import { composeHitlRunService, createDagExecutor, createRunContextFactory } from "../../../adapters/run-composition.js";
import { proxyToWorker } from "../../../supervisor/uds-proxy.js";
import { createAuthMiddleware } from "../../../http/middleware/auth.js";
import { createRunDagHandler } from "../../../http/handlers/run-dag.js";
import type { RunDagDeps } from "../../../http/handlers/run-dag.js";
import { createApproveRunHandler, createGetRunHandler, createReauthorizeRunHandler } from "../../../http/handlers/runs.js";
import { errorResponse } from "../../../http/response.js";
import { handleBotActivity } from "../../../hitl/adapters/bot/messages-handler.js";
import { parseApproverTeams } from "../../../hitl/identity.js";
import { createBotFrameworkNotifier } from "../../../hitl/adapters/bot/notifier.js";
import { createRedisConversationStore } from "../../../hitl/adapters/bot/conversation-store.js";
import { REVIEW_VERB } from "../../../hitl/adapters/bot/card.js";
import { createWebhookNotifier } from "../../../hitl/adapters/webhook-notifier.js";
import type { HumanReviewNotifierPort } from "../../../hitl/ports.js";
import type { RunNotification } from "../../../hitl/types.js";
import type { HitlRunService } from "../../../hitl/service.js";
import { parseCapabilityCatalog } from "../../../domain/capability-catalog.js";
import { freeze } from "../../../domain/registry.js";
import type { RegisteredDag } from "../../../domain/registry.js";
import type { HostState } from "../../../domain/host-state.js";
import { initConcurrency } from "../../../domain/concurrency.js";
import type { ConcurrencyState } from "../../../domain/concurrency.js";
import { parseHostConfig } from "../../../domain/config.js";
import type { HostConfig } from "../../../domain/config.js";
import { createRedisTokenStore, tokenStoreRedisOf } from "../../../adapters/token-store.js";
import { KEYED_TOKEN_POSTURE } from "../../fixtures/team-token.js";
import { durationOfSeconds, epochMsOf } from "../../../domain/duration.js";
import { custodySecondsOf } from "../../../domain/delegated-custody.js";
import type { HitlRedisPort, LogPort, RedisPort, SharedInfra } from "../../../ports.js";
import type { ReauthorizationReason } from "../../../domain/capability-authority-contract.js";
import type { CapabilityCatalog, EpochMs, IdentityTransports } from "../../../domain/run-authority-contract.js";
import type { RunContinuityWiring } from "../../../domain/delegated-custody-contract.js";
import {
  createCapturingLogger,
  createCapturingTracer,
  createClockControl,
  createFakeVerifyBotToken,
  createIdentityTransports,
  createInMemoryRedis,
  createInProcessQueueBackend,
  createIssuedTokens,
  createRecordingBotConnector,
  createRecordingWebhookHttp,
  createSharedInfra,
  identityDeploymentEnv,
} from "./identity-fakes.js";
import type {
  CapturedFormPost,
  CapturingAuditSink,
  CapturingLogger,
  CapturingTracer,
  ClockControl,
  IdentityDeployment,
  IdentityTransportFakes,
  InMemoryRedis,
  IssuedTokens,
  JwtClaims,
  JwtSigner,
  RecordingBotConnector,
  RecordingWebhookHttp,
} from "./identity-fakes.js";
import { capturedSurfaces, createCredentialLedger } from "./credential-sentinel.js";
import type { CapturedSurfaces, CredentialLedger } from "./credential-sentinel.js";
import { isRecord, parseOrFail, unwrap } from "./parse.js";
import { checkpointEnvelopeSchema } from "./hitl-wire-schemas.js";
import type { ApprovalRecord } from "./hitl-wire-schemas.js";
import {
  ACCEPTANCE_USER,
  CUSTODY_KEYSPACE,
  DELEGATED_HEADER,
  ENTRA_TENANT,
  MAIL_SEND,
  SITES_READ,
  TEAM_A,
  TENANT_ID,
  circuitStore,
  createAcceptanceSigners,
  createForwarder,
  custodyKeyOf,
  retireCustodyKid,
  declaredCapabilities,
  realmJwtDeps,
  registeredDagOf,
  signEntraUserToken,
  signRealmUserToken,
  workerHarness,
} from "./acceptance-world.js";
import type { AcceptanceSigners, EntraUserTokenKind, HttpExchange, RealmUserClaims, RealmUserTokenKind } from "./acceptance-world.js";

export { isRecord, parseOrFail, unwrap } from "./parse.js";
export { CUSTODY_KEYSPACE, GRAPH_CATALOG, MAIL_SEND, SITES_READ, custodyKeyOf, declaredCapabilities, onBehalfOfExchanges, refreshRequests } from "./acceptance-world.js";
export { issuedOfKind } from "./identity-fakes.js";

// ── The deployment's edges ───────────────────────────────────────────────────

const BASE_URL = "https://fugue.acceptance.test";

const BOT_TOKEN = "bot-framework-acceptance-token";
const BOT_ID = "28:fugue-review-bot";
const TEAMS_SERVICE_URL = "https://smba.trafficmanager.net/emea/";
const TEAMS_CONVERSATION = "19:team-a-review-channel@thread.tacv2";
/** The Teams team (aadGroupId) whose channel HITL_TEAM_CHANNELS routes team-a's cards to. */
export const TEAM_A_GROUP = "6a7b8c9d-0e1f-4a2b-9c3d-5e6f7a8b9c0d";
const WEBHOOK_URL = "https://hooks.acceptance.test/workflows/review";

/**
 * The realm's and Entra's signing keys every HITL world signs with, created
 * once: the realm verifier, the Entra JWKS fake and initiatorEntraToken must
 * share one key set.
 */
let signerSet: Promise<AcceptanceSigners> | undefined;
export const hitlSigners = (): Promise<AcceptanceSigners> => (signerSet ??= createAcceptanceSigners());

// ── People ───────────────────────────────────────────────────────────────────

export type RealmUser = RealmUserClaims;
export type TeamsUser = { readonly aadObjectId: string; readonly name: string };

/** The submitting user: team-a, the realm and Entra identity every run is initiated by. */
export const INITIATOR: RealmUser = ACCEPTANCE_USER;
export const APPROVER: RealmUser = { sub: "realm-approver-4b21", oid: "2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f", teams: ["team-a"] };
/** A realm user of team-b only: canAccessDag refuses them every team-a run. */
export const OUTSIDER: RealmUser = { sub: "realm-outsider-e5a8", oid: "4e5f6a7b-8c9d-4e0f-9a1b-3c4d5e6f7a8b", teams: ["team-b"] };
export const TEAMS_APPROVER: TeamsUser = { aadObjectId: "5f6a7b8c-9d0e-4f1a-8b2c-4d5e6f7a8b9c", name: "Teams Approver" };

export const realmUserRef = (u: RealmUser) => ({ kind: "realm-user" as const, realmSub: u.sub, entra: { oid: u.oid, tid: ENTRA_TENANT } });
export const teamsUserRef = (u: TeamsUser) => ({ kind: "teams-user" as const, aadObjectId: u.aadObjectId });

// ── Keys (the production keyspace under the routed tenant) ───────────────────

export const runKeyOf = (runId: string): string => `fugue:${TENANT_ID}:hitl:run:${runId}`;
export const checkpointKeyOf = (runId: string): string => `fugue:${TENANT_ID}:hitl:ckpt:${runId}`;
export const HITL_KEYSPACE = `fugue:${TENANT_ID}:hitl:`;

// ── Wire shapes, parsed (never cast) ─────────────────────────────────────────

/**
 * A stored HITL value (run record, checkpoint, decision) decoded exactly as the
 * production adapters decode it: framework fromJson, with no fallback. A value
 * the production decoder rejects fails the testcase.
 */
export const decodeStored = (raw: string): unknown => {
  const decoded = tryFromJson(raw);
  if (!decoded.ok) throw new Error(`a stored value the production decoder (fromJson) rejects: ${decoded.error.message}`);
  return decoded.value;
};

const runStatusSchema = z.object({ ok: z.literal(true), data: z.object({ status: z.string() }).passthrough() });
const startedSchema = z.object({ data: z.object({ runId: z.string() }).passthrough() }).passthrough();

/** One HTTP exchange through proxyToWorker: the status, the body text and its parsed JSON object. */
export type Exchange = HttpExchange;
export type BotReply = { readonly status: number; readonly body?: unknown };

/** The run id of a HITL start, after its 202. */
export const startedRunId = (started: Exchange): string => {
  expect(started.status).toBe(202);
  return parseOrFail(startedSchema, started.json, "the run start response").data.runId;
};

// ── The CT-3 catalog and DAGs: real framework nodes calling the narrowed handles ──

const sha = gitSha("e".repeat(40));
const MAIL = { from: "agent@acme.test", to: "lead@acme.test", subject: "Follow-up", body: "Drafted by the agent." };
const SITE_ID = "acme.sharepoint.com,site-1";

/** A per-world lever on one node, acting on a fake edge; a returned error fails the node. */
type NodeHook = () => Promise<FrameworkError | void>;

/** The per-testcase levers on the capability nodes: a hook set for a node runs before it calls its handles. */
export type NodeHooks = { readonly set: (nodeId: string, hook: NodeHook) => void };

/** The append-only recorder the capability nodes write through: nothing it records can be reset or reordered. */
export type NodeRecorder = {
  readonly ran: (nodeId: string) => void;
  /** The handles a node was handed (each handle, then its members) and the rest of its context. */
  readonly handed: (handles: readonly unknown[], origin: unknown) => void;
  readonly handleFailed: (failure: unknown) => void;
  readonly hookOf: (nodeId: string) => NodeHook | undefined;
};

/**
 * What the capability nodes saw, for the FR-022 scan (surfacesOf): every
 * handle a node was handed, the rest of every node context (the run's
 * authority as the node sees it), and every failure a handle answered. Every
 * view is read-only and the nodes append through `recorder`, so no testcase
 * can reset or reorder what the scan reads.
 */
export type NodeObservation = {
  readonly nodeRuns: ReadonlyMap<string, number>;
  readonly hooks: NodeHooks;
  readonly handles: readonly unknown[];
  readonly origins: readonly unknown[];
  readonly handleFailures: readonly unknown[];
  readonly recorder: NodeRecorder;
};

export const createNodeObservation = (): NodeObservation => {
  const nodeRuns = new Map<string, number>();
  const hooks = new Map<string, NodeHook>();
  const handles: unknown[] = [];
  const origins: unknown[] = [];
  const handleFailures: unknown[] = [];
  return {
    nodeRuns,
    hooks: {
      set: (nodeId, hook) => {
        hooks.set(nodeId, hook);
      },
    },
    handles,
    origins,
    handleFailures,
    recorder: {
      ran: (nodeId) => {
        nodeRuns.set(nodeId, (nodeRuns.get(nodeId) ?? 0) + 1);
      },
      handed: (handed, origin) => {
        handles.push(...handed);
        origins.push(origin);
      },
      handleFailed: (failure) => {
        handleFailures.push(failure);
      },
      hookOf: (nodeId) => hooks.get(nodeId),
    },
  };
};

/** The node context's own values besides the handles of `requires`, as the node was handed them. */
const contextBesides = (ctx: unknown, requires: readonly string[]): Readonly<Record<string, unknown>> =>
  isRecord(ctx) ? Object.fromEntries(Object.entries(ctx).filter(([key, value]) => !requires.includes(key) && typeof value !== "function")) : {};

/** The node calls each required capability's narrowed handle: sendMail for mail.send, readSite for sites.read. */
const callHandle = async (ctx: unknown, capability: string, nodeId: string): Promise<Result<unknown, FrameworkError>> => {
  const handle = isRecord(ctx) ? ctx[capability] : undefined;
  if (capability === MAIL_SEND && isRecord(handle) && typeof handle.sendMail === "function") {
    const sendMail = handle.sendMail as (m: typeof MAIL) => Promise<Result<unknown, FrameworkError>>;
    return sendMail(MAIL);
  }
  if (capability === SITES_READ && isRecord(handle) && typeof handle.readSite === "function") {
    const readSite = handle.readSite as (id: string) => Promise<Result<unknown, FrameworkError>>;
    return readSite(SITE_ID);
  }
  return err({ kind: "validation", nodeId: makeNodeId(nodeId), message: `no ${capability} handle on the node context` });
};

/**
 * A fetch node declaring `requires` that counts its runs, runs its hook (if
 * any), then calls the narrowed handle of each capability in `calls` (every
 * requirement unless given): a requirement it declares but does not call is
 * acquired at dispatch and passed through unused.
 */
export const capabilityNode = (observe: NodeObservation, id: string, requires: readonly string[], calls: readonly string[] = requires) =>
  createFetchNode({
    id,
    inputSchema: z.unknown(),
    outputSchema: z.unknown(),
    requires: declaredCapabilities(requires),
    fetch: async (_input: unknown, ctx: unknown) => {
      const { recorder } = observe;
      recorder.ran(id);
      const handed = requires.flatMap((capability) => {
        const handle = isRecord(ctx) ? ctx[capability] : undefined;
        return [handle, ...(isRecord(handle) ? Object.values(handle) : [])];
      });
      recorder.handed(handed, contextBesides(ctx, requires));
      const hooked = await recorder.hookOf(id)?.();
      if (hooked !== undefined) return err(hooked);
      for (const capability of calls) {
        const used = await callHandle(ctx, capability, id);
        if (!used.ok) {
          recorder.handleFailed(used.error);
          return used;
        }
      }
      return ok({ node: id });
    },
  });

const collectNode = (id: string) =>
  createTransformNode({ id, inputSchema: z.unknown(), outputSchema: z.unknown(), transform: (input: unknown) => ok({ collected: input }) });

/** A healthy team-a registration of `dag` under `id`, timing out after `timeout` ms. */
export const registeredDag = (id: string, dag: RegisteredDag["dag"], timeout: number): RegisteredDag =>
  registeredDagOf({ id, team: TEAM_A, dag, timeout, sha });

/** What each node of the gated wave DAG requires. */
type GatedWaveRequires = { readonly draft: readonly string[]; readonly send: readonly string[]; readonly read: readonly string[] };

/** HITL: `draft` (gated) → `send` and `read` (one wave) → `done`, each capability node requiring its capabilities. */
export const gatedWaveDag = (observe: NodeObservation, id: string, requires: GatedWaveRequires): RegisteredDag => {
  const draft = withHumanReview(capabilityNode(observe, "draft", requires.draft), { prompt: "Send the drafted follow-up?" });
  const send = capabilityNode(observe, "send", requires.send);
  const read = capabilityNode(observe, "read", requires.read);
  const done = collectNode("done");
  const dag = defineDag({
    id,
    nodes: { draft, send, read, done },
    edges: [
      { from: DAG_INPUT, to: "draft" },
      { from: "draft", to: "send" },
      { from: "draft", to: "read" },
      { from: "send", to: "done" },
      { from: "read", to: "done" },
    ],
    outputNodeId: "done",
  });
  return registeredDag(id, dag, 10_000);
};

// ── The Entra token endpoint, scriptable per testcase ────────────────────────

/** A scripted token-endpoint answer, or undefined for the default answer. */
type Responder = (request: CapturedFormPost) => HttpPostResponse | undefined;

const INVALID_GRANT: HttpPostResponse = {
  status: 400,
  json: { error: "invalid_grant", error_description: "AADSTS50057: The user account is disabled.", error_codes: [50057] },
};

/** Refuse every refresh redeem (Entra's invalid_grant); every other request takes the default answer. */
export const refuseRefresh: Responder = (r) => (r.form.grant_type === "refresh_token" ? INVALID_GRANT : undefined);

/** One Graph request a handle made, as the Graph transport captured it: its method, URL and the bearer it presented. */
export type GraphCall = GraphRequest;

/** How Graph answers the CT-3 handles: a GET reads a site, a POST sends mail. */
const siteAndMailAnswer = (req: GraphRequest): GraphResponse =>
  req.method === "GET" ? { status: 200, json: { displayName: "Acme site" } } : { status: 202, json: {} };

// ── Park causes: what makes the delegated credential unavailable after resume ──

/** AS-034, FR-017: the four causes a run's delegated credential is unavailable when a node next needs it (custody-unopenable since #73). */
export type ParkCause = ReauthorizationReason;

/**
 * The lever inducing one park cause on a world's own fake edges. refused:
 * Entra refuses every refresh redeem. custody-absent: the custody record of
 * `runId`, or of every run, is deleted. custody-unopenable: the custody record
 * of `runId`, or of every run, stays in place but names a key id the keyring
 * no longer holds (a retired kid), so it reads as held and cannot be opened.
 * custody-expired: the clock moves one second past the custody cap the world
 * was booted with (deployedCustodyMaxSec of its config) from now, so every
 * custody record established before it is past its cap.
 */
export type ParkLever =
  | { readonly cause: "refused" }
  | { readonly cause: "custody-absent" | "custody-unopenable"; readonly of: { readonly runId: string } | "every-run" }
  | { readonly cause: "custody-expired"; readonly clock: ClockControl };

/** Undo a scripted answer, so later requests take the answer before it again. */
export type DisarmPark = () => void;

const NOTHING_TO_DISARM: DisarmPark = () => undefined;

/**
 * The custody cap a world's config deploys, in seconds: DELEGATED_CUSTODY_MAX_SEC
 * bounded by HITL_RUN_TTL_SEC (the default when unset), through the production
 * custodySecondsOf the leg planner applies, so it is the cap custody is written under.
 */
export const deployedCustodyMaxSec = (config: Pick<HostConfig, "DELEGATED_CUSTODY_MAX_SEC" | "HITL_RUN_TTL_SEC">): number =>
  unwrap(custodySecondsOf(config.DELEGATED_CUSTODY_MAX_SEC, config.HITL_RUN_TTL_SEC), "the deployed custody cap");

/** The custody keys a lever names: one run's, or every run's in the world. */
const custodyKeysOf = (storage: InMemoryRedis, of: { readonly runId: string } | "every-run"): readonly string[] =>
  of === "every-run" ? storage.entries(CUSTODY_KEYSPACE).map((e) => e.key) : [custodyKeyOf(of.runId)];

/** Pull the lever on the world; resolves to its disarm once the cause is in place. */
export const induceParkCause = async (world: Pick<HitlWorld, "scriptEntra" | "storage" | "config">, lever: ParkLever): Promise<DisarmPark> =>
  match(lever)
    .with({ cause: "refused" }, (): DisarmPark => world.scriptEntra(refuseRefresh))
    .with({ cause: "custody-absent" }, async ({ of }): Promise<DisarmPark> => {
      for (const key of custodyKeysOf(world.storage, of)) unwrap(await world.storage.redis.del(key), "custody delete");
      return NOTHING_TO_DISARM;
    })
    .with({ cause: "custody-unopenable" }, async ({ of }): Promise<DisarmPark> => {
      for (const key of custodyKeysOf(world.storage, of)) await retireCustodyKid(world.storage, key);
      return NOTHING_TO_DISARM;
    })
    .with({ cause: "custody-expired" }, ({ clock }): DisarmPark => {
      clock.advance(durationOfSeconds(deployedCustodyMaxSec(world.config) + 1));
      return NOTHING_TO_DISARM;
    })
    .exhaustive();

// ── Edge decorations: held queue, fan-out notifier ───────────────────────────

export type HeldQueue = {
  readonly backend: QueueBackend;
  readonly hold: () => void;
  readonly isHeld: () => boolean;
  readonly release: () => Promise<void>;
  /**
   * Quiescence: resolves once every job handed to the backend so far, delayed
   * ones included, has been processed, and every job those enqueued in turn.
   * Each queue is drained until a round enqueues nothing; held jobs stay held.
   * A negative assertion ("exactly one notice") made after it sees every
   * delivery the run could still make, never a fixed interval's worth.
   */
  readonly settle: () => Promise<void>;
};

/** Drain rounds settle allows before it reports a queue that never goes quiet. */
const SETTLE_ROUNDS = 50;

/** The in-process QueueBackend with a delivery gate: while held, enqueues wait and are delivered on release. */
export const createHeldQueue = (): HeldQueue => {
  const inner = createInProcessQueueBackend();
  let held: (() => Promise<void>)[] | undefined;
  const drains: (() => Promise<void>)[] = [];
  let delivered = 0;
  const backend: QueueBackend = {
    createQueue: (name, opts) => {
      const handle = inner.createQueue(name, opts);
      drains.push(() => handle.drain());
      return {
        ...handle,
        enqueue: async (id, data, enqueueOpts) => {
          if (held === undefined) {
            delivered += 1;
            return handle.enqueue(id, data, enqueueOpts);
          }
          held.push(async () => {
            delivered += 1;
            await handle.enqueue(id, data, enqueueOpts);
          });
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
    settle: async () => {
      for (let round = 0; round < SETTLE_ROUNDS; round++) {
        const before = delivered;
        for (const drain of drains) await drain();
        if (delivered === before) return;
      }
      throw new Error(`the HITL queue never went quiet: jobs were still being enqueued after ${SETTLE_ROUNDS} drain rounds`);
    },
  };
};

/**
 * Both production renderers behind the one notifier the composition takes:
 * each notification is recorded as handed over, then handed to every renderer
 * in order; the first renderer's failure, if any, is the answer. Every port
 * method is implemented here at its own type, so a method added to, removed
 * from or retyped on HumanReviewNotifierPort fails to compile.
 */
export const fanOutNotifier = (
  renderers: readonly [HumanReviewNotifierPort, ...HumanReviewNotifierPort[]],
  notifications: RunNotification[],
): HumanReviewNotifierPort => ({
  notify: async (notification) => {
    notifications.push(notification);
    const [first, ...rest] = renderers;
    const answer = await first.notify(notification);
    const answers = [answer];
    for (const renderer of rest) answers.push(await renderer.notify(notification));
    return answers.find((a) => !a.ok) ?? answer;
  },
});

// ── The sync path ────────────────────────────────────────────────────────────

/** The sync path's two hops: a HITL DAG never takes them, so reaching either fails the testcase. */
const syncPathUnreached = (): Pick<RunDagDeps, "createContext" | "executeDag"> => {
  const unreached = async (): Promise<never> => {
    throw new Error("a HITL DAG must fork to the HITL run service, never the sync path");
  };
  return { createContext: unreached, executeDag: unreached };
};

// ── Tokens ───────────────────────────────────────────────────────────────────

/**
 * The initiator's delegated presentation for a delegated run: the
 * `X-Fugue-Delegated-Authorization` header value `Bearer <jwt>` (FR-036,
 * AD-7), over an Entra user token bound to the realm user and carrying the
 * delegated scope. Its consumer hands it to `startRun` verbatim, which sends
 * it as that header, exactly as a delegated-continuation caller does.
 */
export const initiatorEntraToken = async (deployment: IdentityDeployment, ledger: CredentialLedger): Promise<string> =>
  `Bearer ${await signEntraUserToken({
    signer: (await hitlSigners()).entra,
    ledger,
    kind: "entra-user-token",
    delegatedScope: deployment.delegation?.scope,
  })}`;

/** A realm user token from the deployment's realm for `user`, recorded in the ledger under `kind`. */
const realmUserTokens = (deployment: IdentityDeployment, ledger: CredentialLedger, signer: JwtSigner) =>
  async (user: RealmUser, kind: RealmUserTokenKind = "realm-user-token"): Promise<string> => {
    const realm = deployment.realm;
    if (realm === undefined) throw new Error("the HITL world's deployment is not brokered: no realm user token exists");
    return signRealmUserToken({ signer, ledger, kind, user, realm });
  };

// ── World scope: worlds closed and the clock restored after each testcase ────

export type ClockAt = { readonly clock: ClockControl; readonly t0: EpochMs };

export type WorldScope = {
  /** Close `world` after the current testcase. */
  readonly track: <W extends { readonly close: () => Promise<void> }>(world: W) => W;
  /** The testcase's controlled clock, frozen at a whole second on the first call (a later call answers the same one); restored after it. */
  readonly controlClock: () => ClockAt;
};

type Closable = { readonly close: () => Promise<void> };

/**
 * A testcase's teardown: close every world, each even when an earlier close
 * rejected, then restore the clock whatever happened, so no later testcase
 * inherits a frozen clock or a live queue worker. Every close failure is
 * reported: one is rethrown as it was, several together in one AggregateError.
 */
export const closeWorldsAndRestoreClock = async (worlds: readonly Closable[], clock: Pick<ClockControl, "restore"> | undefined): Promise<void> => {
  const failures: unknown[] = [];
  try {
    for (const world of worlds) {
      try {
        await world.close();
      } catch (e) {
        failures.push(e);
      }
    }
  } finally {
    clock?.restore();
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, `${failures.length} worlds failed to close`);
};

/** Registers the afterEach that closes every tracked world and restores the clock; call once, at a test file's top level. */
export const useWorldScope = (): WorldScope => {
  const open: Closable[] = [];
  let clock: ClockAt | undefined;
  afterEach(async () => {
    const restoring = clock?.clock;
    clock = undefined;
    await closeWorldsAndRestoreClock(open.splice(0), restoring);
  });
  return {
    track: (world) => {
      open.push(world);
      return world;
    },
    // One controlled clock per testcase: a second call answers the first, which the teardown restores.
    controlClock: () => {
      if (clock !== undefined) return clock;
      const control = createClockControl();
      const t0 = epochMsOf(Math.floor(Date.now() / 1000) * 1000);
      control.set(t0);
      clock = { clock: control, t0 };
      return clock;
    },
  };
};

// ── The world ────────────────────────────────────────────────────────────────

export type HitlWorldOptions = {
  /** The registry; every DAG must be mapped to an agent by `deployment`. */
  readonly dags: readonly RegisteredDag[];
  /** The raw test catalog, parsed by the production parseCapabilityCatalog. */
  readonly catalog: Readonly<Record<string, unknown>>;
  readonly deployment: IdentityDeployment;
  /** Host env beyond the deployment's (HITL maps, scope assignments, overrides), applied last. */
  readonly env?: Readonly<Record<string, string>>;
  /** The wiring's audit channel. */
  readonly audit: LogPort;
  /** The in-memory Redis behind the world; a fresh one unless rebooting over an earlier world's. */
  readonly storage?: InMemoryRedis | undefined;
  /** The Redis port every adapter is given: `storage.redis`, or a decoration of it. */
  readonly redis?: RedisPort & HitlRedisPort;
  readonly ledger?: CredentialLedger | undefined;
  readonly issued?: IssuedTokens | undefined;
  /** composed: createRunContextFactory and createDagExecutor; unreached: a world that only runs HITL DAGs. */
  readonly syncPath: "composed" | "unreached";
  /** Mount POST /runs/:runId/delegation (createReauthorizeRunHandler). */
  readonly reauthorization?: boolean;
  readonly runIdPrefix: string;
};

/**
 * A re-authorization: who presents (a realm user, under a fresh token minted
 * for them; a raw bearer such as the admin or a team CI token; or no
 * Authorization header at all), with which X-Fugue-Delegated-Authorization
 * value (undefined sends none).
 */
export type Presentation = { readonly delegated?: string } & (
  | { readonly as: RealmUser }
  | { readonly bearer: string }
  | { readonly anonymous: true }
);

export type HitlWorld = {
  readonly config: HostConfig;
  /** The host env the config was parsed from. */
  readonly env: Readonly<Record<string, string>>;
  readonly deployment: IdentityDeployment;
  readonly signers: AcceptanceSigners;
  readonly ledger: CredentialLedger;
  readonly issued: IssuedTokens;
  readonly fakes: IdentityTransportFakes;
  readonly storage: InMemoryRedis;
  /** The worker's logger: the auth middleware, the routes, the wiring and the HITL composition log here. */
  readonly logger: CapturingLogger;
  /** proxyToWorker's own logger: the supervisor side of every request. */
  readonly proxyLogger: CapturingLogger;
  readonly tracer: CapturingTracer;
  readonly bot: RecordingBotConnector;
  readonly webhook: RecordingWebhookHttp;
  /** Every notification handed to the notifiers, as handed over. */
  readonly notifications: readonly RunNotification[];
  readonly queue: HeldQueue;
  readonly service: HitlRunService;
  /** Every Entra token request, scripted ones included. */
  readonly calls: { readonly entra: readonly CapturedFormPost[] };
  /**
   * Script the Entra token endpoint for the testcase, read on every request: a
   * request the given responder answers takes that answer, any other the answer
   * before it. Returns the disarm that restores the answer before it.
   */
  readonly scriptEntra: (responder: Responder) => DisarmPark;
  readonly graph: readonly GraphCall[];
  readonly responses: readonly Exchange[];
  /** Every proxyToWorker failure, as the proxy reported it. */
  readonly errors: readonly unknown[];
  readonly realmToken: (user: RealmUser, kind?: RealmUserTokenKind) => Promise<string>;
  /** An Entra user token for the blueprint, the initiator's unless `claims` override, recorded under `kind`. */
  readonly entraToken: (kind: EntraUserTokenKind, claims?: JwtClaims, signer?: JwtSigner) => Promise<string>;
  /** POST /dags/:id/run as the initiator, with `delegated` as the X-Fugue-Delegated-Authorization value, verbatim. */
  readonly startRun: (dagId: string, delegated?: string) => Promise<Exchange>;
  readonly getRun: (runId: string, as?: RealmUser) => Promise<Exchange>;
  readonly approve: (runId: string, as: RealmUser, body?: Readonly<Record<string, unknown>>) => Promise<Exchange>;
  readonly reauthorize: (runId: string, presentation: Presentation) => Promise<Exchange>;
  /** A Teams Action.Execute on the review card, carrying `data` as the card's action data. */
  readonly clickInTeams: (data: unknown, from: TeamsUser, activityId: string) => Promise<BotReply>;
  /** Idempotent. */
  readonly close: () => Promise<void>;
};

/** The fakes and capturing edges one world is assembled over. */
type WorldEdges = Pick<HitlWorld, "config" | "env" | "ledger" | "issued" | "fakes" | "storage" | "logger" | "tracer" | "calls" | "scriptEntra" | "graph"> & {
  readonly transports: IdentityTransports;
  readonly redis: RedisPort & HitlRedisPort;
};

/** The testcase's Entra script: the responder armed last, or none (the endpoint's own answer). */
const entraScript = (): { readonly answer: Responder; readonly arm: HitlWorld["scriptEntra"] } => {
  let current: Responder | undefined;
  return {
    answer: (request) => current?.(request),
    arm: (responder) => {
      const before = current;
      // A request the responder leaves unanswered takes the answer before it.
      current = (request) => responder(request) ?? before?.(request);
      return () => {
        current = before;
      };
    },
  };
};

const worldEdges = (options: HitlWorldOptions, signers: AcceptanceSigners): WorldEdges => {
  const env = { ...identityDeploymentEnv(options.deployment), ...options.env };
  const ledger = options.ledger ?? createCredentialLedger();
  const script = entraScript();
  const fakes = createIdentityTransports({
    ledger,
    realm: { issuer: options.deployment.realm?.issuer ?? "", signer: signers.realm },
    entra: { tenants: [ENTRA_TENANT], signer: signers.entra },
    issued: options.issued ?? createIssuedTokens(),
    graphAnswer: siteAndMailAnswer,
    // The testcase's script, read on every request; undefined takes the endpoint's own answer.
    script: { entraToken: script.answer },
  });
  const storage = options.storage ?? createInMemoryRedis();
  return {
    config: unwrap(parseHostConfig(env), "host config"),
    env,
    ledger,
    issued: fakes.issued,
    fakes,
    calls: { entra: fakes.requests.entraToken },
    scriptEntra: script.arm,
    graph: fakes.requests.graph,
    transports: fakes.transports,
    storage,
    redis: options.redis ?? storage.redis,
    logger: createCapturingLogger(),
    tracer: createCapturingTracer(),
  };
};

/** The production notifiers, faked only at their transports, behind one fan-out notifier. */
const productionNotifiers = (edges: WorldEdges) => {
  const conversations = createRedisConversationStore(edges.redis, TENANT_ID, edges.logger);
  const bot = createRecordingBotConnector();
  const webhook = createRecordingWebhookHttp();
  const notifications: RunNotification[] = [];
  const notifier = fanOutNotifier(
    [
      createBotFrameworkNotifier({ connector: bot, conversations }),
      createWebhookNotifier({ webhookUrl: WEBHOOK_URL, approvalBaseUrl: BASE_URL }, webhook),
    ],
    notifications,
  );
  return { conversations, bot, webhook, notifications, notifier };
};

type ComposedRunPath = ReturnType<typeof productionNotifiers> & {
  readonly wiring: RunContinuityWiring;
  readonly hostState: HostState;
  readonly sharedInfra: SharedInfra;
  readonly queue: HeldQueue;
  readonly service: HitlRunService;
  readonly worker: WorkerHandle;
};

/** One composeRunAuthorityWiring and one composeHitlRunService over the edges, as host.ts composes them, its queue worker started. */
const composeRunPath = (options: HitlWorldOptions, edges: WorldEdges): ComposedRunPath => {
  const catalog: CapabilityCatalog = unwrap(parseCapabilityCatalog(options.catalog), "test catalog");
  const { config, redis, logger, tracer } = edges;
  const wiring = unwrap(
    composeRunAuthorityWiring({ config, catalog, redis, routedTenant: TENANT_ID, transports: edges.transports, logger, tracer, audit: options.audit, now: () => epochMsOf(Date.now()) }),
    "composeRunAuthorityWiring",
  );
  const hostState: HostState = { phase: "ready", registry: freeze(options.dags, sha, Date.now()), lastSyncAt: Date.now(), lastSyncSha: sha };
  const notifiers = productionNotifiers(edges);
  const queue = createHeldQueue();
  const sharedInfra = createSharedInfra({ redis, logger, tracer });
  const { service, runQueue } = composeHitlRunService(
    { config, sharedInfra, routedTenant: TENANT_ID, runAuthority: wiring, getHostState: () => hostState, audit: options.audit },
    queue.backend,
    notifiers.notifier,
  );
  return { ...notifiers, wiring, hostState, sharedInfra, queue, service, worker: runQueue.startWorker(service.processRun, { concurrency: 2 }) };
};

/** The run route's deps: admission and the bracket from the wiring, the HITL service, and the sync path. */
const routeDepsOf = (options: HitlWorldOptions, edges: WorldEdges, run: ComposedRunPath): RunDagDeps => {
  let concurrency: ConcurrencyState = initConcurrency(50, 10);
  let runCounter = 0;
  return {
    hitl: run.service,
    admitRunAuthority: run.wiring.admitRunAuthority,
    runAuthority: run.wiring.lifecycle,
    ...(options.syncPath === "composed"
      ? { createContext: createRunContextFactory(run.sharedInfra, TENANT_ID), executeDag: createDagExecutor(edges.config) }
      : syncPathUnreached()),
    getConcurrency: () => concurrency,
    setConcurrency: (next: ConcurrencyState) => {
      concurrency = next;
    },
    circuit: circuitStore(),
    circuitConfig: { threshold: 5, windowMs: 60_000 },
    clock: () => Date.now(),
    newRunId: () => makeRunId(`${options.runIdPrefix}-${++runCounter}`),
    logger: edges.logger,
  };
};

/** The worker harness with the run route, then the runs routes (status, approve and, when asked, re-authorization). */
const hitlWorker = (options: HitlWorldOptions, edges: WorldEdges, run: ComposedRunPath, signers: AcceptanceSigners) => {
  const runsDeps = { hitl: run.service };
  const { logger } = edges;
  const { realm, adminToken } = options.deployment;
  const realmJwt = realm === undefined ? {} : { realmJwt: realmJwtDeps(signers.realm, realm) };
  return workerHarness({
    seams: { createAuthMiddleware, errorResponse },
    hostState: run.hostState,
    logger,
    auth: { adminToken, tokenStore: createRedisTokenStore(tokenStoreRedisOf(edges.redis), TENANT_ID, KEYED_TOKEN_POSTURE, logger), logger, ...realmJwt },
    routes: (app) => {
      app.post("/dags/:id/run", createRunDagHandler(routeDepsOf(options, edges, run)));
      app.get("/runs/:runId", createGetRunHandler(runsDeps));
      app.post("/runs/:runId/approve", createApproveRunHandler(runsDeps));
      if (options.reauthorization === true) app.post("/runs/:runId/delegation", createReauthorizeRunHandler(runsDeps));
    },
  });
};

type RouteRequests = Pick<HitlWorld, "startRun" | "getRun" | "approve" | "reauthorize">;

/** A presentation's own headers: a realm user's fresh re-authorization token, a raw bearer, or no Authorization at all. */
const presenterHeaders = async (
  presentation: Presentation,
  authorized: (as: RealmUser, kind?: RealmUserTokenKind) => Promise<Record<string, string>>,
): Promise<Record<string, string>> => {
  if ("as" in presentation) return authorized(presentation.as, "reauthorization-realm-user-token");
  if ("bearer" in presentation) return { "Content-Type": "application/json", Authorization: `Bearer ${presentation.bearer}` };
  return { "Content-Type": "application/json" };
};

/** The start, status, approve and re-authorization routes, each authenticated by a fresh realm user token. */
const routeRequests = (forward: (inbound: Request) => Promise<Exchange>, realmToken: HitlWorld["realmToken"]): RouteRequests => {
  const authorized = async (as: RealmUser, kind?: RealmUserTokenKind): Promise<Record<string, string>> => ({
    "Content-Type": "application/json",
    Authorization: `Bearer ${await realmToken(as, kind)}`,
  });
  const post = (path: string, headers: Record<string, string>, body: string): Promise<Exchange> =>
    forward(new Request(`${BASE_URL}${path}`, { method: "POST", headers, body }));
  return {
    startRun: async (dagId, delegated) => {
      const headers = await authorized(INITIATOR);
      if (delegated !== undefined) headers[DELEGATED_HEADER] = delegated;
      return post(`/dags/${dagId}/run`, headers, JSON.stringify({ query: "acceptance" }));
    },
    getRun: async (runId, as = INITIATOR) =>
      forward(new Request(`${BASE_URL}/runs/${runId}`, { method: "GET", headers: { Authorization: `Bearer ${await realmToken(as)}` } })),
    approve: async (runId, as, body = { decision: "approve" }) => post(`/runs/${runId}/approve`, await authorized(as), JSON.stringify(body)),
    reauthorize: async (runId, presentation) => {
      const headers = await presenterHeaders(presentation, authorized);
      if (presentation.delegated !== undefined) headers[DELEGATED_HEADER] = presentation.delegated;
      return post(reauthorizationEndpointOf(runId), headers, "{}");
    },
  };
};

/** The Teams channel through handleBotActivity: the bot joins team-a's channel, then cards are clicked in it. */
const teamsChannel = async (edges: WorldEdges, run: ComposedRunPath): Promise<HitlWorld["clickInTeams"]> => {
  const botDeps = {
    verify: createFakeVerifyBotToken(BOT_TOKEN),
    hitl: run.service,
    conversations: run.conversations,
    messages: run.bot,
    // Parsed once, as host.ts's composition root parses it.
    approverTeams: parseApproverTeams(edges.config.HITL_APPROVER_TEAMS).approvers,
    teamChannels: edges.config.HITL_TEAM_CHANNELS,
    logger: edges.logger,
  };
  const toBot = async (activity: unknown): Promise<BotReply> => handleBotActivity(botDeps, { authHeader: `Bearer ${BOT_TOKEN}`, activity });
  const inChannel = { serviceUrl: TEAMS_SERVICE_URL, channelId: "msteams", conversation: { id: TEAMS_CONVERSATION }, recipient: { id: BOT_ID } };
  // The production handler stores the reference the notifier routes team-a's cards to.
  const joined = await toBot({ type: "conversationUpdate", ...inChannel, membersAdded: [{ id: BOT_ID }], channelData: { team: { aadGroupId: TEAM_A_GROUP } } });
  expect(joined.status).toBe(200);
  return async (data, from, activityId) =>
    toBot({
      type: "invoke",
      name: "adaptiveCard/action",
      id: activityId,
      replyToId: "review-card-message",
      ...inChannel,
      from: { id: `29:${from.aadObjectId}`, aadObjectId: from.aadObjectId, name: from.name },
      value: { action: { type: "Action.Execute", verb: REVIEW_VERB, data } },
    });
};

export const buildHitlWorld = async (scope: WorldScope, options: HitlWorldOptions): Promise<HitlWorld> => {
  const signers = await hitlSigners();
  const edges = worldEdges(options, signers);
  const run = composeRunPath(options, edges);
  const proxyLogger = createCapturingLogger();
  const { responses, errors, forward } = createForwarder(proxyToWorker, hitlWorker(options, edges, run, signers), proxyLogger);
  const { deployment } = options;
  const realmToken = realmUserTokens(deployment, edges.ledger, signers.realm);
  const clickInTeams = await teamsChannel(edges, run);
  const { queue, worker } = run;
  let closed = false;
  const { config, env, ledger, issued, fakes, storage, logger, tracer, calls, scriptEntra, graph } = edges;
  return scope.track({
    config,
    env,
    ledger,
    issued,
    fakes,
    storage,
    logger,
    proxyLogger,
    tracer,
    calls,
    scriptEntra,
    graph,
    deployment,
    signers,
    bot: run.bot,
    webhook: run.webhook,
    notifications: run.notifications,
    queue,
    service: run.service,
    responses,
    errors,
    realmToken,
    entraToken: (kind, claims, signer = signers.entra) => signEntraUserToken({ signer, ledger, kind, claims, delegatedScope: deployment.delegation?.scope }),
    ...routeRequests(forward, realmToken),
    clickInTeams,
    close: async () => {
      if (closed) return;
      closed = true;
      await queue.release();
      await worker.close();
      await queue.backend.close();
    },
  });
};

/** The route a parked run is re-authorized through. */
export const reauthorizationEndpointOf = (runId: string): string => `/runs/${runId}/delegation`;

// ── Waiting on the queue worker ──────────────────────────────────────────────

/** Polls `ready` until it holds; measured on the monotonic clock, so a frozen wall clock (setSystemTime) never stalls it. */
export const eventually = async (what: string, ready: () => Promise<boolean> | boolean, onEach?: () => Promise<unknown>, timeoutMs = 15_000): Promise<void> => {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (await ready()) return;
    if (performance.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    if (onEach !== undefined) await onEach();
    await Bun.sleep(10);
  }
};

type RunReader = { readonly getRun: (runId: string) => Promise<{ readonly status: number; readonly json: unknown }> };

/** The run's status as GET /runs/:runId shows the initiator, or `http-<status>` when it is not shown. */
export const statusOf = async (world: RunReader, runId: string): Promise<string> => {
  const polled = await world.getRun(runId);
  return polled.status === 200 ? parseOrFail(runStatusSchema, polled.json, "the run status").data.status : `http-${polled.status}`;
};

export const mentionsRun = (value: unknown, runId: string): boolean => JSON.stringify(value).includes(runId);

export const awaitStatus = async (world: RunReader, runId: string, status: string, onEach?: () => Promise<unknown>): Promise<void> =>
  eventually(`run ${runId} is ${status}`, async () => (await statusOf(world, runId)) === status, onEach);

type ReviewReader = RunReader & {
  readonly bot: RecordingBotConnector;
  readonly webhook: RecordingWebhookHttp;
};

/** Parked at its gate, with the review card delivered on both transports. */
export const awaitReview = async (world: ReviewReader, runId: string): Promise<void> =>
  eventually(`run ${runId} is suspended and its review card is delivered on both transports`, async () =>
    (await statusOf(world, runId)) === "suspended" &&
    world.bot.sent.some((s) => mentionsRun(s.activity, runId)) &&
    world.webhook.posted.some((p) => mentionsRun(p.body, runId)),
  );

/** The `decision` action data on the review card the Bot Framework renderer delivered for `runId`, as Teams posts it back. */
export const actionOnCard = (
  world: { readonly bot: RecordingBotConnector },
  runId: string,
  decision: "approve" | "reject",
): Readonly<Record<string, unknown>> => {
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

type StoredEntry = { readonly key: string; readonly value: string };

/** The live entry stored under exactly `key` (entries reads by prefix, so a longer key sharing it is not this one), or undefined. */
const exactEntry = (world: Pick<HitlWorld, "storage">, key: string): StoredEntry | undefined =>
  world.storage.entries(key).find((e) => e.key === key);

/** The run's custody record at rest: its key and stored bytes, or nothing. */
export const custodyAtRest = (world: Pick<HitlWorld, "storage">, runId: string): readonly StoredEntry[] => {
  const stored = exactEntry(world, custodyKeyOf(runId));
  return stored === undefined ? [] : [stored];
};

/** The run record's stored value, decoded. */
export const storedRunRecord = (world: Pick<HitlWorld, "storage">, runId: string): unknown => {
  const stored = exactEntry(world, runKeyOf(runId));
  if (stored === undefined) throw new Error(`no run record is stored for ${runId}`);
  return decodeStored(stored.value);
};

/** The persisted approvals of the run's checkpoint envelope, or undefined while no checkpoint is stored for it. */
export const storedApprovals = (world: Pick<HitlWorld, "storage">, runId: string): readonly ApprovalRecord[] | undefined => {
  const stored = exactEntry(world, checkpointKeyOf(runId));
  return stored === undefined ? undefined : parseOrFail(checkpointEnvelopeSchema, decodeStored(stored.value), "the checkpoint envelope").approvals;
};

/** The persisted approvals of the run's checkpoint envelope; no checkpoint stored fails the testcase. */
export const approvalsOf = (world: Pick<HitlWorld, "storage">, runId: string): readonly ApprovalRecord[] => {
  const approvals = storedApprovals(world, runId);
  if (approvals === undefined) throw new Error(`no checkpoint is stored for ${runId}`);
  return approvals;
};

export const siteReads = (world: Pick<HitlWorld, "graph">): readonly GraphCall[] =>
  world.graph.filter((g) => g.method === "GET" && g.url.includes("/sites/"));

/** Every source surfacesOf reads: the world's capturing edges, the wiring's audit channel and what its capability nodes saw. */
type SurfaceSources = Pick<HitlWorld, "logger" | "proxyLogger" | "tracer" | "responses" | "errors" | "storage" | "bot" | "webhook"> &
  Pick<NodeObservation, "handles" | "origins" | "handleFailures"> & {
    readonly audit: CapturingAuditSink;
    /** Every notification handed to the notifiers; the scan reads each as it was handed over, whatever its shape. */
    readonly notifications: readonly unknown[];
  };

/**
 * Every surface FR-022 names, each from where the HITL world captures it:
 * logs (the worker's and proxyToWorker's), audit, spans, HTTP responses, errors (proxy failures and failures a
 * handle answered), the handles the capability nodes were handed, the rest of
 * each node context (origins), the HITL and custody keyspaces, and everything
 * the notifiers and their transports received.
 */
export const surfacesOf = (world: SurfaceSources): CapturedSurfaces =>
  capturedSurfaces({
    logs: [...world.logger.lines, ...world.proxyLogger.lines],
    audit: world.audit.records,
    spans: world.tracer.spans,
    httpResponses: world.responses.flatMap((r) => [r.text, r.json]),
    errors: [...world.errors, ...world.handleFailures],
    handles: world.handles,
    origins: world.origins,
    runRecords: world.storage.entries(HITL_KEYSPACE),
    custodyAtRest: world.storage.entries(CUSTODY_KEYSPACE),
    notifications: [...world.notifications, ...world.bot.sent, ...world.bot.edited, ...world.webhook.posted],
  });

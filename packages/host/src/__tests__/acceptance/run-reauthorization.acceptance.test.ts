/**
 * CT-3 acceptance — re-authorization of a parked delegated HITL run (AS-034,
 * AS-041, FR-027). Continuation, custody and teardown are decided in
 * delegated-continuation.acceptance.test.ts.
 *
 * The world is the shared HITL world (support/hitl-world.ts: proxyToWorker →
 * tenant-checked worker → createAuthMiddleware → createRunDagHandler,
 * createGetRunHandler, createApproveRunHandler and
 * createReauthorizeRunHandler; one composeRunAuthorityWiring feeding the route,
 * the sync path and composeHitlRunService; the production notifiers faked only
 * at their transports), so a park, its notice, its status view and its
 * re-authorization all run through production code. Re-authorization enters
 * only through `POST /runs/:runId/delegation`. Only transports, Redis (every
 * call observed), the queue backend, the Bot Framework token verifier and the
 * clock are fakes; a world can be rebooted over the same Redis with another
 * configuration (the agent's removal from the Entra directory).
 *
 * The parked DAG: `draft` (gated, mail.send) → `send` (mail.send) and `read`
 * (sites.read, delegated) in one wave → `done`. After approval `send`
 * completes and `read` needs the delegated credential; the park is decided
 * there.
 *
 * Supported domain (each row is a testcase below):
 *
 *   park cause (after resume)             | GET status / notice                        | re-authorization by the initiator
 *   --------------------------------------+--------------------------------------------+-------------------------------------
 *   Entra refuses the refresh             | awaiting-reauthorization{read, sites.read, | 202; one new on-behalf-of; custody
 *   (invalid_grant)                       | refused}, one notice to the owner team     | re-established, expiry min(t + max,
 *   custody key deleted while suspended   | … {custody-absent}, zero Entra redeems     | deadline); resumes at read, send not
 *   custody kid retired while suspended   | … {custody-unopenable}, zero Entra redeems |   (re-authorized as custody-absent is)
 *   custody expired (MAX 3600, +3601 s)   | … {custody-expired}, zero custody reads    | re-run; completes; deadline unchanged
 *
 * Unsupported (refused with a typed error, audited once, run left awaiting,
 * custody unchanged):
 *
 *   presentation                                     | outcome
 *   -------------------------------------------------+-----------------------------------------------------------
 *   another realm user                               | 403 reauthorization-initiator-mismatch, zero JWKS requests
 *   an Entra token of another oid                    | 403 identity-binding-mismatch{oid}
 *   a token failing a run-start check                | 401 delegated-token-invalid{reason} (AS-040's included)
 *   no delegated header                              | 401 reauthorization-token-required{audience} only
 *   under one second of the run deadline left        | 410 reauthorization-window-closed
 *   the agent left the Entra directory since start   | 503 reauthorization-agent-unmapped
 *   a run not awaiting re-authorization              | 409 run-not-awaiting-reauthorization
 *   a second concurrent presentation                 | 409 run-not-awaiting-reauthorization; one park, one notice
 *   a presentation racing the record's eviction      | 409, no credential retrievable
 *
 * Laws (testcases below): one notice per park; the run deadline is never
 * later after any number of re-authorizations; custody's TTL never exceeds the
 * record's; a parked run never re-authorized fails past its deadline, audited
 * expired once; no credential material on the notice, the view or any
 * response; no app fallback, whatever the run kind (a sync run fails 401).
 *
 * What these tests decide about shapes (the implementation's freedom ends here):
 * - GET /runs/:runId of a parked run: `data.status: "awaiting-reauthorization"`
 *   and `data.reauthorization: {nodeId, capability, reason, until, window}`,
 *   `until` the run deadline in epoch ms; with `window: "open"` it also names
 *   `audience` (the expected `aud`, or `{kind}` of a gap), `header:
 *   "X-Fugue-Delegated-Authorization"` and `endpoint:
 *   "/runs/<runId>/delegation"`, and beside a named audience the delegation
 *   leg's `tenant` and `scope` (a gap names neither); with `window: "closed"`
 *   none of them. A run parked `refused` under Entra's claims challenge
 *   (ADR-0111) also names `claims` while the window is open, never closed.
 * - A run start or a re-authorization Entra answers with a step-up is refused
 *   403 `delegation-not-established{refused, claims}`; the notice never names
 *   the challenge.
 * - The notice, as each transport received it, names the run id, node,
 *   capability, reason, audience, header, endpoint and deadline (its epoch ms
 *   or ISO-8601 form), and is the only delivered item naming the endpoint.
 * - POST /runs/:runId/delegation answers 202 `{ok: true}`. A refusal is
 *   errorResponse's `{ok: false, error: "run-authority-refused", details:
 *   {refusal}}` at the refusal table's status; a run not awaiting is 409
 *   `error: "run-not-awaiting-reauthorization"`.
 * - Each call writes one audit record tagged delegation-reauthorization (its
 *   message, a method name or a top-level string of its payload) whose payload
 *   carries `runId` and `outcome` (`accepted`, `refused` with `refusal`, or
 *   `expired`), and no claim value.
 *
 * The world imports the wiring, composition and re-authorization handler
 * statically, at their own types (support/hitl-world.ts), so a drift between
 * the world and production fails to compile.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { z } from "zod";
import { match } from "ts-pattern";
import { DAG_INPUT, defineDag, REAUTHORIZATION_REASONS } from "@fuguejs/framework";
import type { RegisteredDag } from "../../domain/registry.js";
import type { ReauthorizeRunRefusal } from "../../domain/delegated-custody-contract.js";
import { addDuration, durationOfMs, durationOfSeconds, epochMsOf } from "../../domain/duration.js";
import { auditPayloadTagged, createCapturingAuditSink, createCapturingLogger } from "./support/capturing-sinks.js";
import { createInMemoryRedis, observeRedis, oneShotFault } from "./support/in-memory-redis.js";
import { ENTRA_EXPIRES_IN_SEC, issuedOfKind, ON_BEHALF_OF_GRANT } from "./support/entra-token-endpoint.js";
import type { CapturingAuditSink } from "./support/capturing-sinks.js";
import type { IdentityDeployment } from "./support/identity-deployment.js";
import type { InMemoryRedis } from "./support/in-memory-redis.js";
import type { JwtClaims, JwtSigner } from "./support/jwt-signer.js";
import { assertNoCredentialMaterial, capturedSurfaces } from "./support/credential-sentinel.js";
import { custodyKindsOf, custodyRecordsIn } from "./support/custody-records.js";
import { createRedisTokenStore, tokenStoreRedisOf } from "../../adapters/token-store.js";
import { KEYED_TOKEN_POSTURE } from "../fixtures/team-token.js";
import { parseOrFail, unwrap } from "./support/parse.js";
import { refusalStatusOf, runAuthorityRefusedSchema } from "./support/hitl-wire-schemas.js";
import { parseEntraClientId } from "../../domain/entra-guid.js";
import { CA_CLAIMS, CA_CLAIMS_TEXT, CA_POLICY_ID } from "../../domain/__tests__/fixtures/claims-challenge.js";
import {
  ADMIN_TOKEN,
  AGENT_CLIENT,
  AGENT_ENTRA_ID,
  BLUEPRINT,
  CUSTODY_KEYSPACE,
  DELEGATED_HEADER,
  DELEGATED_SCOPE,
  ENTRA_TENANT,
  GRAPH_CATALOG,
  INVALID_ENTRA_TOKEN_CASES,
  MAIL_SEND,
  SITES_READ,
  TEAM_A,
  TENANT_ID,
  USER_OID,
  custodyKeyOf,
  identityDeploymentOf,
  mintTeamTokens,
  onBehalfOfExchanges,
  refreshRequests,
} from "./support/acceptance-world.js";
import type { AcceptanceSigners } from "./support/acceptance-world.js";
import { APPROVER, HITL_KEYSPACE, INITIATOR, hitlSigners, runKeyOf, startedRunId } from "./support/hitl-fixtures.js";
import { TEAM_A_GROUP, buildHitlWorld, reauthorizationEndpointOf as endpointOf } from "./support/hitl-world.js";
import { eventually, awaitStatus, statusOf } from "./support/hitl-waits.js";
import { custodyAtRest, siteReads, storedRunRecord, surfacesOf } from "./support/hitl-records.js";
import { capabilityNode, createNodeObservation, gatedWaveDag, registeredDag } from "./support/hitl-dags.js";
import { induceParkCause } from "./support/park-causes.js";
import { useWorldScope } from "./support/world-scope.js";
import type { ClockAt } from "./support/world-scope.js";
import type { HitlWorld, Presentation } from "./support/hitl-world.js";
import type { Exchange } from "./support/hitl-fixtures.js";
import type { NodeObservation } from "./support/hitl-dags.js";
import type { ParkCause, ParkLever } from "./support/park-causes.js";

// ── Deployment ───────────────────────────────────────────────────────────────

const RUN_TTL_SEC = 604_800;
const TEST_TIMEOUT_MS = 30_000;
const PARKED_NODE = "read";

/** The agent the DAGs are remapped to once AGENT_CLIENT leaves the Entra directory. */
const SUCCESSOR_AGENT = "fugue-agent-ops";
const SUCCESSOR_ENTRA_ID = "d4c3b2a1-6f5e-4b7a-8d9c-5d4c3b2a1f0e";

const OTHER_OID = "9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f";
/** The blueprint as a reauthorization-token-required refusal names it: its audience, parsed as an Entra client id. */
const BLUEPRINT_CLIENT_ID = unwrap(parseEntraClientId(BLUEPRINT), "the blueprint client id");

/** The host env beyond the identity deployment: the owner team's channel, and `agent`'s scopes. */
const baseEnv = (agent: string): Readonly<Record<string, string>> => ({
  HITL_TEAM_CHANNELS: JSON.stringify({ [TEAM_A_GROUP]: "team-a" }),
  AGENT_CLIENT_SCOPES: JSON.stringify({ [agent]: [MAIL_SEND, SITES_READ] }),
});

let signers: AcceptanceSigners;

beforeAll(async () => {
  signers = await hitlSigners();
});

// ── Wire shapes, parsed (never cast) ─────────────────────────────────────────

/** The served park reasons: exactly the park causes, read from the framework's one list (checked complete against the cause at compile time). */
const reasonSchema = z.enum(REAUTHORIZATION_REASONS);

const viewCore = { nodeId: z.string(), capability: z.string(), reason: reasonSchema, until: z.number().int() } as const;
// An open window on a refusal that named a claims challenge (ADR-0111) names it; a closed one never does.
const openCore = {
  ...viewCore,
  window: z.literal("open"),
  header: z.literal(DELEGATED_HEADER),
  endpoint: z.string(),
  claims: z.string().optional(),
} as const;
const gapSchema = z.object({ kind: z.enum(["agent-unmapped", "delegation-unconfigured"]) }).passthrough();
// An open window names the audience with the delegation leg's tenant and scope, or a gap with neither.
const reauthorizationViewSchema = z.union([
  z.object({ ...openCore, audience: z.string(), tenant: z.string(), scope: z.string() }).strict(),
  z.object({ ...openCore, audience: gapSchema }).strict(),
  z.object({ ...viewCore, window: z.literal("closed") }).strict(),
]);
type ReauthorizationView = z.infer<typeof reauthorizationViewSchema>;
const awaitingSchema = z.object({
  ok: z.literal(true),
  data: z.object({ status: z.literal("awaiting-reauthorization"), reauthorization: reauthorizationViewSchema }).passthrough(),
});
const acceptedSchema = z.object({ ok: z.literal(true) }).passthrough();
// A refused presentation parses through the one run-authority-refused shape (support/hitl-wire-schemas.ts).
const notAwaitingSchema = z.object({ ok: z.literal(false), error: z.literal("run-not-awaiting-reauthorization") }).passthrough();
/** A recorded instant: a non-negative integer of ms, parsed into the brand the controlled clock is set with. */
const epochMsField = z.number().int().nonnegative().transform(epochMsOf);
const recordedDelegationSchema = z.object({
  authority: z.object({ delegation: z.object({ runDeadlineMs: epochMsField, custodyExpiresAtMs: epochMsField }) }).passthrough(),
}).passthrough();
const reauthorizationAuditSchema = z.object({
  runId: z.string(),
  outcome: z.enum(["accepted", "refused", "expired"]),
  refusal: z.object({ kind: z.string() }).passthrough().optional(),
}).passthrough();

// ── The DAGs ─────────────────────────────────────────────────────────────────

/** HITL: `draft` (gated, app) → `send` (app) and `read` (delegated), one wave → `done`. */
const parkingDag = (observe: NodeObservation): RegisteredDag =>
  gatedWaveDag(observe, "ct3-reauth", { draft: [MAIL_SEND], send: [MAIL_SEND], read: [SITES_READ] });

/** Sync: one delegated node; it cannot park. */
const syncDelegatedDag = (observe: NodeObservation): RegisteredDag => {
  const read = capabilityNode(observe, PARKED_NODE, [SITES_READ]);
  const dag = defineDag({ id: "ct3-reauth-sync", nodes: { read }, edges: [{ from: DAG_INPUT, to: PARKED_NODE }], outputNodeId: PARKED_NODE });
  return registeredDag("ct3-reauth-sync", dag, 120_000);
};

// ── Edge decoration: observed Redis ──────────────────────────────────────────

/** One Redis call: its method and key argument. */
type KeyedRedisCall = { readonly method: string; readonly key: unknown };

type ObservedRedis = {
  readonly redis: InMemoryRedis["redis"];
  readonly calls: readonly KeyedRedisCall[];
  /** Arm one eviction: the run record is deleted just before the next read of that run's custody key. */
  readonly evictRecordAtNextCustodyRead: (runId: string) => void;
};

/** Every call logged by method and key; one armed eviction of a run record at the next read of its custody key. */
const observeCallsAndEviction = (storage: InMemoryRedis): ObservedRedis => {
  const calls: KeyedRedisCall[] = [];
  const eviction = oneShotFault<string>();
  const redis = observeRedis(storage.redis, async (call, proceed) => {
    calls.push({ method: call.method, key: call.args[0] });
    const runId = call.method === "get" ? eviction.fire((armed) => call.args[0] === custodyKeyOf(armed)) : undefined;
    if (runId !== undefined) await storage.redis.del(runKeyOf(runId));
    return proceed();
  });
  return { redis, calls, evictRecordAtNextCustodyRead: eviction.arm };
};

// ── The world ────────────────────────────────────────────────────────────────

const scope = useWorldScope();
const { controlClock } = scope;

type World = Omit<HitlWorld, "approve" | "getRun"> &
  NodeObservation & {
    /** What a reboot over this world carries: its custody keyring and its env overrides. */
    readonly carriedEnv: Readonly<Record<string, string>>;
    readonly redis: ObservedRedis;
    readonly audit: CapturingAuditSink;
    /** A fresh Entra user token for re-authorization (its sentinel kind), with claim overrides. */
    readonly reauthorizationEntraToken: (claims?: JwtClaims, signer?: JwtSigner) => Promise<string>;
    readonly start: () => Promise<string>;
    readonly submitSync: () => Promise<Exchange>;
    readonly getRun: (runId: string) => Promise<Exchange>;
    readonly approve: (runId: string) => Promise<Exchange>;
  };

/** The successor deployment: every DAG remapped to SUCCESSOR_AGENT, AGENT_CLIENT gone from the Entra directory. */
const withoutAgent = (deployment: IdentityDeployment): IdentityDeployment => ({
  ...deployment,
  agentClientMap: Object.fromEntries(Object.keys(deployment.agentClientMap).map((dag) => [dag, SUCCESSOR_AGENT])),
  agentClientCredentials: { [SUCCESSOR_AGENT]: { clientId: SUCCESSOR_AGENT, clientSecret: "successor-client-secret-acceptance" } },
  ...(deployment.entra === undefined
    ? {}
    : {
        entra: {
          ...deployment.entra,
          agentIdentities: { [SUCCESSOR_AGENT]: SUCCESSOR_ENTRA_ID },
          // Under agent-id the successor takes over the departed agent's blueprint, so the parked run's audience is unchanged.
          ...(deployment.entra.blueprints === undefined ? {} : { blueprints: { [SUCCESSOR_AGENT]: BLUEPRINT } }),
        },
      }),
});

type WorldOptions = {
  readonly env?: Readonly<Record<string, string>>;
  /** Reboot over an earlier world's Redis, ledger and custody keyring. */
  readonly over?: World;
  readonly agentRemoved?: boolean;
};

const buildWorld = async (options: WorldOptions = {}): Promise<World> => {
  const observe = createNodeObservation();
  const dag = parkingDag(observe);
  const syncDag = syncDelegatedDag(observe);
  const original = identityDeploymentOf({ mappedDags: [dag.id, syncDag.id] });
  const removed = options.agentRemoved === true;
  const storage = options.over?.storage ?? createInMemoryRedis();
  const redis = observeCallsAndEviction(storage);
  const audit = createCapturingAuditSink();
  const world = await buildHitlWorld(scope, {
    dags: [dag, syncDag],
    catalog: GRAPH_CATALOG,
    deployment: removed ? withoutAgent(original) : original,
    env: { ...baseEnv(removed ? SUCCESSOR_AGENT : AGENT_CLIENT), ...options.over?.carriedEnv, ...options.env },
    audit: audit.sink,
    storage,
    redis: redis.redis,
    ledger: options.over?.ledger,
    issued: options.over?.issued,
    syncPath: "composed",
    reauthorization: true,
    runIdPrefix: options.over === undefined ? "ct3-reauth-run" : "ct3-reauth-run-reboot",
  });
  const startDelegated = async (dagId: string): Promise<Exchange> =>
    world.startRun(dagId, `Bearer ${await world.entraToken("entra-user-token")}`);
  return {
    ...world,
    ...observe,
    carriedEnv: { DELEGATED_CUSTODY_KEYS: world.env.DELEGATED_CUSTODY_KEYS ?? "", ...options.env },
    redis,
    audit,
    reauthorizationEntraToken: (claims, signer) => world.entraToken("reauthorization-entra-user-token", claims, signer),
    start: async () => startedRunId(await startDelegated(dag.id)),
    submitSync: () => startDelegated(syncDag.id),
    getRun: (runId) => world.getRun(runId),
    approve: (runId) => world.approve(runId, APPROVER),
  };
};

// ── Parking, reading ─────────────────────────────────────────────────────────

const viewOf = async (world: World, runId: string): Promise<ReauthorizationView> =>
  parseOrFail(awaitingSchema, (await world.getRun(runId)).json, "the awaiting-reauthorization status").data.reauthorization;

const recordedDelegation = (world: World, runId: string) =>
  parseOrFail(recordedDelegationSchema, storedRunRecord(world, runId), "the run record").authority.delegation;

const custodyReads = (world: World, runId: string) => world.redis.calls.filter((c) => c.method === "get" && c.key === custodyKeyOf(runId));

/** Everything delivered at either notifier transport naming the run's re-authorization endpoint: the notices. */
const noticesFor = (world: World, runId: string) => ({
  bot: world.bot.sent.filter((s) => JSON.stringify(s.activity).includes(endpointOf(runId))),
  webhook: world.webhook.posted.filter((p) => JSON.stringify(p.body).includes(endpointOf(runId))),
});

const reauthorizationAudits = (world: World, runId: string) =>
  world.audit.records
    .flatMap((call) => {
      const payload = auditPayloadTagged(call, "delegation-reauthorization");
      return payload === undefined ? [] : [payload];
    })
    .map((p) => parseOrFail(reauthorizationAuditSchema, p, "a delegation-reauthorization audit record"))
    .filter((p) => p.runId === runId);

/** The custody cap the custody-expired worlds are booted with (DELEGATED_CUSTODY_MAX_SEC). */
const CUSTODY_EXPIRED_MAX_SEC = 3600;

/** The shared lever for a park cause on `runId`: custody-expired moves the controlled clock past the custody cap the world was booted with. */
const leverFor = (reason: ParkCause, runId: string, clockControl: ClockAt | undefined): ParkLever =>
  match(reason)
    .with("refused", (): ParkLever => ({ cause: "refused" }))
    .with("custody-absent", (): ParkLever => ({ cause: "custody-absent", of: { runId } }))
    .with("custody-unopenable", (): ParkLever => ({ cause: "custody-unopenable", of: { runId } }))
    .with("custody-expired", (): ParkLever => {
      if (clockControl === undefined) throw new Error("custody-expired needs the controlled clock");
      return { cause: "custody-expired", clock: clockControl.clock };
    })
    .exhaustive();

/** Start, suspend at the gate, cause the park, approve, and wait for awaiting-reauthorization. */
const parkRun = async (world: World, reason: ParkCause, clockControl?: ClockAt): Promise<string> => {
  const runId = await world.start();
  await awaitStatus(world, runId, "suspended");
  const disarm = await induceParkCause(world, leverFor(reason, runId, clockControl));
  expect((await world.approve(runId)).status).toBe(200);
  await awaitStatus(world, runId, "awaiting-reauthorization");
  disarm();
  return runId;
};

/** The initiator presenting a fresh Entra user token. */
const freshPresentation = async (world: World): Promise<Presentation & { readonly delegated: string }> => ({
  as: INITIATOR,
  delegated: `Bearer ${await world.reauthorizationEntraToken()}`,
});

/** A refused presentation leaves everything as it was: one audit, still awaiting, custody bytes unchanged. */
const expectRefusedUnchanged = async (
  world: World,
  runId: string,
  res: Exchange,
  status: number,
  refusal: ReauthorizeRunRefusal,
  custodyBefore: readonly { readonly key: string; readonly value: string }[],
  auditsBefore: number,
): Promise<void> => {
  expect(res.status).toBe(status);
  const served = parseOrFail(runAuthorityRefusedSchema, res.json, "the refusal").details.refusal;
  expect(served).toEqual(refusal);
  // The status is the one the refusal table gives that refusal.
  expect(refusalStatusOf(served)).toBe(status);
  expect(await statusOf(world, runId)).toBe("awaiting-reauthorization");
  expect(custodyAtRest(world, runId)).toEqual(custodyBefore);
  const audits = reauthorizationAudits(world, runId);
  expect(audits).toHaveLength(auditsBefore + 1);
  expect(audits[audits.length - 1]).toMatchObject({ outcome: "refused", refusal });
  assertNoCredentialMaterial(capturedSurfaces({ httpResponses: [res.text], audit: world.audit.records }), world.ledger.needles());
};

const ISO_OR_DIGITS = (until: number): readonly string[] => [String(until), new Date(until).toISOString()];

// ── Supported: park, notice and re-authorization per cause ───────────────────

/**
 * One park cause. Its appIssuedAfterApproval is the exact number of app
 * credentials Entra issues between the approval and the park: `draft` acquired
 * mail.send's before the gate; `send` reuses it while it is live (no clock
 * movement: 0), and acquires exactly one fresh one when the clock moved past its
 * ENTRA_EXPIRES_IN_SEC lifetime (custody-expired advances CUSTODY_EXPIRED_MAX_SEC
 * + 1 s: 1). The parked delegated node never acquires one.
 */
type ParkCauseRow = {
  readonly reason: ParkCause;
  readonly env?: Readonly<Record<string, string>>;
  readonly maxSec: number;
  readonly appIssuedAfterApproval: 0 | 1;
};

/** One row per re-authorization reason: a reason added to the framework's set fails to compile here until it has a row. */
const PARK_CAUSE_ROWS: { readonly [R in ParkCause]: Omit<ParkCauseRow, "reason"> } = {
  refused: { maxSec: RUN_TTL_SEC, appIssuedAfterApproval: 0 },
  "custody-absent": { maxSec: RUN_TTL_SEC, appIssuedAfterApproval: 0 },
  // #73: a present record its keyring cannot open parks custody-unopenable, never custody-absent,
  // and the initiator re-authorizes it exactly as an absent one (the re-authorization rows below).
  "custody-unopenable": { maxSec: RUN_TTL_SEC, appIssuedAfterApproval: 0 },
  "custody-expired": {
    env: { DELEGATED_CUSTODY_MAX_SEC: String(CUSTODY_EXPIRED_MAX_SEC) },
    maxSec: CUSTODY_EXPIRED_MAX_SEC,
    appIssuedAfterApproval: CUSTODY_EXPIRED_MAX_SEC + 1 > ENTRA_EXPIRES_IN_SEC ? 1 : 0,
  },
};

const PARK_CAUSES: readonly ParkCauseRow[] = REAUTHORIZATION_REASONS.map((reason) => ({ reason, ...PARK_CAUSE_ROWS[reason] }));

describe("CT-3 park", () => {
  for (const cause of PARK_CAUSES) {
    test(
      `AS-034: a delegated HITL run whose ${cause.reason} delegated credential is needed after resume parks awaiting-reauthorization{${cause.reason}}, never falls back to app, and its siblings are not re-run`,
      async () => {
        const control = controlClock();
        const world = await buildWorld(cause.env === undefined ? {} : { env: cause.env });
        const runId = await world.start();
        await awaitStatus(world, runId, "suspended");
        const deadline = recordedDelegation(world, runId).runDeadlineMs;
        const readsBefore = custodyReads(world, runId).length;
        const refreshesBefore = refreshRequests(world).length;
        await induceParkCause(world, leverFor(cause.reason, runId, control));
        const appBefore = issuedOfKind(world, "entra-app-access-token").length;
        const graphBefore = world.graph.length;
        expect((await world.approve(runId)).status).toBe(200);
        await awaitStatus(world, runId, "awaiting-reauthorization");

        const view = await viewOf(world, runId);
        expect(view).toEqual({
          nodeId: PARKED_NODE,
          capability: SITES_READ,
          reason: cause.reason,
          until: deadline,
          window: "open",
          audience: BLUEPRINT,
          tenant: ENTRA_TENANT,
          scope: DELEGATED_SCOPE,
          header: DELEGATED_HEADER,
          endpoint: endpointOf(runId),
        });
        // The completed sibling of the parked wave ran once; the parked node is not done.
        expect(world.nodeRuns.get("send")).toBe(1);
        expect(world.nodeRuns.get("done")).toBeUndefined();
        // No app fallback for the delegated capability: nothing read the site (only the parked
        // node requires sites.read, and it never ran); the one mail send after approval
        // presented the agent's app credential; and Entra issued exactly the app credentials
        // that send needed (see ParkCauseRow), each the one it presented.
        expect(siteReads(world)).toHaveLength(0);
        const sendBearers = world.graph
          .slice(graphBefore)
          .filter((g) => g.method === "POST" && g.url.includes("/sendMail"))
          .map((g) => g.bearer);
        expect(sendBearers).toHaveLength(1);
        expect(world.issued.get(sendBearers[0] ?? "")).toMatchObject({ kind: "entra-app-access-token", client: AGENT_ENTRA_ID });
        const appIssued = issuedOfKind(world, "entra-app-access-token").slice(appBefore);
        expect(appIssued.map((t) => t.value)).toEqual(sendBearers.slice(0, cause.appIssuedAfterApproval));
        if (cause.reason === "custody-absent" || cause.reason === "custody-unopenable") expect(refreshRequests(world).length).toBe(refreshesBefore);
        if (cause.reason === "custody-expired") {
          expect(custodyReads(world, runId).length).toBe(readsBefore);
          expect(refreshRequests(world).length).toBe(refreshesBefore);
        }
        if (cause.reason === "refused") expect(custodyRecordsIn(custodyAtRest(world, runId))).toEqual([{ kind: "revoked", reason: "refused" }]);
      },
      TEST_TIMEOUT_MS,
    );
  }

  test(
    "AS-034: the owner team's channel receives exactly one re-authorization-required notice per park, as each production renderer built it, naming what to present and until when",
    async () => {
      const world = await buildWorld();
      const runId = await parkRun(world, "refused");
      const view = await viewOf(world, runId);
      await eventually("the notice reaches both transports", () => {
        const n = noticesFor(world, runId);
        return n.bot.length > 0 && n.webhook.length > 0;
      });
      await world.service.reconcileActiveRuns();
      // Every delivery the reconcile (or any job it woke) could still make has been made.
      await world.queue.settle();
      const notices = noticesFor(world, runId);
      expect(notices.bot).toHaveLength(1);
      expect(notices.webhook).toHaveLength(1);
      for (const delivered of [notices.bot[0]?.activity, notices.webhook[0]?.body]) {
        const text = JSON.stringify(delivered);
        for (const field of [runId, PARKED_NODE, SITES_READ, "refused", BLUEPRINT, DELEGATED_HEADER, endpointOf(runId)]) expect(text).toContain(field);
        expect(ISO_OR_DIGITS(view.until).some((form) => text.includes(form))).toBe(true);
      }
      assertNoCredentialMaterial(
        capturedSurfaces({ notifications: [...world.notifications, ...world.bot.sent, ...world.webhook.posted], httpResponses: world.responses.map((r) => r.text) }),
        world.ledger.needles(),
      );
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "AS-034: a sync delegated run whose refresh is refused never parks — it fails 401 reauthorization-required with no app fallback",
    async () => {
      const world = await buildWorld();
      await induceParkCause(world, { cause: "refused" });
      const res = await world.submitSync();
      expect(res.status).toBe(401);
      expect(res.json.error).toBe("authority-unavailable");
      expect(res.text).toContain("reauthorization-required");
      expect(world.storage.entries(HITL_KEYSPACE).filter((e) => e.key.includes(":hitl:run:"))).toHaveLength(0);
      expect(noticesFor(world, String(res.json.runId ?? "")).bot).toHaveLength(0);
      assertNoCredentialMaterial(capturedSurfaces({ httpResponses: [res.text] }), world.ledger.needles());
    },
    TEST_TIMEOUT_MS,
  );
});

// ── Conditional Access step-up (ADR-0111) ────────────────────────────────────

/** Entra's answer when a Conditional Access policy demands a step-up: interaction_required, AADSTS50076, the policy's claims. */
const STEP_UP_ANSWER = {
  status: 400,
  json: {
    error: "interaction_required",
    error_description: "AADSTS50076: Due to a configuration change made by your administrator, you must use multi-factor authentication.",
    error_codes: [50076],
    claims: CA_CLAIMS_TEXT,
  },
} as const;

/** The refusal a client receives for Entra's step-up answer: refused, naming the challenge as the parser writes it. */
const STEP_UP_REFUSAL = { kind: "delegation-not-established", reason: "refused", claims: CA_CLAIMS } as const;

describe("ADR-0111: Entra's claims challenge reaches the client", () => {
  test(
    "run start: an on-behalf-of exchange Entra answers with a step-up refuses the start 403 delegation-not-established{refused, claims}, for a HITL and a sync DAG alike",
    async () => {
      const world = await buildWorld();
      world.scriptEntra((r) => (r.form.grant_type === ON_BEHALF_OF_GRANT ? STEP_UP_ANSWER : undefined));
      for (const dagId of ["ct3-reauth", "ct3-reauth-sync"]) {
        const res = await world.startRun(dagId, `Bearer ${await world.entraToken("entra-user-token")}`);
        expect(res.status).toBe(403);
        const served = parseOrFail(runAuthorityRefusedSchema, res.json, "the refusal").details.refusal;
        expect<unknown>(served).toEqual(STEP_UP_REFUSAL);
        expect(refusalStatusOf(served)).toBe(403);
        assertNoCredentialMaterial(capturedSurfaces({ httpResponses: [res.text] }), world.ledger.needles());
      }
      expect(world.storage.entries(HITL_KEYSPACE).filter((e) => e.key.includes(":hitl:run:"))).toHaveLength(0);
      expect(world.storage.entries(CUSTODY_KEYSPACE)).toHaveLength(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "mid-run: a refresh Entra answers with a step-up parks the run refused, its open block naming the challenge; the notice names none",
    async () => {
      const world = await buildWorld();
      const runId = await world.start();
      await awaitStatus(world, runId, "suspended");
      const disarm = world.scriptEntra((r) => (r.form.grant_type === "refresh_token" ? STEP_UP_ANSWER : undefined));
      expect((await world.approve(runId)).status).toBe(200);
      await awaitStatus(world, runId, "awaiting-reauthorization");
      disarm();

      const view = await viewOf(world, runId);
      expect(view).toEqual({
        nodeId: PARKED_NODE,
        capability: SITES_READ,
        reason: "refused",
        until: recordedDelegation(world, runId).runDeadlineMs,
        window: "open",
        audience: BLUEPRINT,
        tenant: ENTRA_TENANT,
        scope: DELEGATED_SCOPE,
        claims: CA_CLAIMS,
        header: DELEGATED_HEADER,
        endpoint: endpointOf(runId),
      });
      // The parked status is persisted with the challenge; custody is revoked, as for any refusal.
      expect(storedRunRecord(world, runId)).toMatchObject({ status: { kind: "awaiting-reauthorization", reason: "refused", claims: CA_CLAIMS } });
      expect(custodyRecordsIn(custodyAtRest(world, runId))).toEqual([{ kind: "revoked", reason: "refused" }]);
      expect(siteReads(world)).toHaveLength(0);

      await eventually("the notice reaches both transports", () => {
        const n = noticesFor(world, runId);
        return n.bot.length > 0 && n.webhook.length > 0;
      });
      const notices = noticesFor(world, runId);
      for (const delivered of [...notices.bot.map((n) => n.activity), ...notices.webhook.map((n) => n.body)]) {
        const text = JSON.stringify(delivered);
        expect(text).toContain("refused");
        expect(text).not.toContain(CA_POLICY_ID);
        expect(text).not.toContain("claims");
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "re-authorization: a presentation whose on-behalf-of exchange Entra answers with a step-up is refused 403 naming the challenge; the run stays awaiting",
    async () => {
      const world = await buildWorld();
      const runId = await parkRun(world, "refused");
      const custodyBefore = custodyAtRest(world, runId);
      const auditsBefore = reauthorizationAudits(world, runId).length;
      world.scriptEntra((r) => (r.form.grant_type === ON_BEHALF_OF_GRANT ? STEP_UP_ANSWER : undefined));

      const res = await world.reauthorize(runId, await freshPresentation(world));

      await expectRefusedUnchanged(world, runId, res, 403, STEP_UP_REFUSAL, custodyBefore, auditsBefore);
    },
    TEST_TIMEOUT_MS,
  );
});

describe("CT-3 re-authorization", () => {
  for (const cause of PARK_CAUSES) {
    test(
      `AS-041: the initiator re-authorizes a run parked ${cause.reason}: 202, one new on-behalf-of exchange, custody under the new binding until min(t + max, deadline), resumes at the parked node and completes`,
      async () => {
        const control = controlClock();
        const world = await buildWorld(cause.env === undefined ? {} : { env: cause.env });
        const runId = await parkRun(world, cause.reason, control);
        const deadline = recordedDelegation(world, runId).runDeadlineMs;
        const exchangesBefore = onBehalfOfExchanges(world).length;
        world.queue.hold();
        const presentation = await freshPresentation(world);
        const res = await world.reauthorize(runId, presentation);
        expect(res.status).toBe(202);
        parseOrFail(acceptedSchema, res.json, "the re-authorization response");

        const exchanges = onBehalfOfExchanges(world).slice(exchangesBefore);
        expect(exchanges).toHaveLength(1);
        expect(exchanges[0]?.form.assertion).toBe(presentation.delegated?.replace("Bearer ", ""));
        expect(exchanges[0]?.form.client_id).toBe(AGENT_ENTRA_ID);
        // The re-established window: a fresh custody expiry, the deadline unchanged (INV-8).
        const now = Date.now();
        const delegation = recordedDelegation(world, runId);
        expect(delegation.runDeadlineMs).toBe(deadline);
        expect(delegation.custodyExpiresAtMs).toBe(epochMsOf(Math.min(now + cause.maxSec * 1000, deadline)));
        const custodyTtl = world.storage.ttlSecOf(custodyKeyOf(runId));
        expect(custodyTtl).toBe(Math.floor((delegation.custodyExpiresAtMs - now) / 1000));
        expect(custodyTtl ?? Infinity).toBeLessThanOrEqual(world.storage.ttlSecOf(runKeyOf(runId)) ?? 0);
        expect(custodyKindsOf(custodyAtRest(world, runId))).toEqual(["held"]);

        const readsBefore = siteReads(world).length;
        const refreshesBefore = refreshRequests(world).length;
        await world.queue.release();
        await awaitStatus(world, runId, "completed");
        // Resumed at the parked node from its checkpoint: the sibling and the gate are not re-run.
        expect(world.nodeRuns.get("send")).toBe(1);
        expect(world.nodeRuns.get("draft")).toBe(1);
        // The custody record opened to the new credential under the re-established binding.
        const newRefresh = issuedOfKind(world, "refresh-token").filter((t) => t.assertion === exchanges[0]?.form.assertion);
        expect(newRefresh).toHaveLength(1);
        const redeems = refreshRequests(world).slice(refreshesBefore);
        expect(redeems.length).toBeGreaterThan(0);
        for (const r of redeems) expect(r.form.refresh_token).toBe(newRefresh[0]?.value);
        const reads = siteReads(world).slice(readsBefore);
        expect(reads.length).toBeGreaterThan(0);
        for (const call of reads) expect(world.issued.get(call.bearer)).toMatchObject({ kind: "obo-access-token", oid: USER_OID });
        expect(reauthorizationAudits(world, runId)).toEqual([expect.objectContaining({ outcome: "accepted" })]);
        expect(custodyAtRest(world, runId)).toHaveLength(0);
      },
      TEST_TIMEOUT_MS,
    );
  }

  test(
    "FR-027: a run parked custody-expired (DELEGATED_CUSTODY_MAX_SEC=3600) is re-authorized with a fresh 3600 s custody window",
    async () => {
      const control = controlClock();
      const world = await buildWorld({ env: { DELEGATED_CUSTODY_MAX_SEC: "3600" } });
      const runId = await parkRun(world, "custody-expired", control);
      world.queue.hold();
      expect((await world.reauthorize(runId, await freshPresentation(world))).status).toBe(202);
      expect(world.storage.ttlSecOf(custodyKeyOf(runId))).toBe(3600);
      expect(recordedDelegation(world, runId).custodyExpiresAtMs).toBe(epochMsOf(Date.now() + 3_600_000));
    },
    TEST_TIMEOUT_MS,
  );
});

// ── Unsupported: refused presentations ───────────────────────────────────────

describe("CT-3 re-authorization refusals", () => {
  test(
    "AS-041: another realm user presenting for the run is refused 403 reauthorization-initiator-mismatch with zero JWKS requests",
    async () => {
      const world = await buildWorld();
      const runId = await parkRun(world, "refused");
      const custodyBefore = custodyAtRest(world, runId);
      const jwksBefore = world.fakes.requests.entraJwks.length;
      const res = await world.reauthorize(runId, { as: APPROVER, delegated: `Bearer ${await world.reauthorizationEntraToken({ oid: APPROVER.oid })}` });
      await expectRefusedUnchanged(world, runId, res, 403, { kind: "reauthorization-initiator-mismatch", field: "identity" }, custodyBefore, 0);
      expect(world.fakes.requests.entraJwks.length).toBe(jwksBefore);
    },
    TEST_TIMEOUT_MS,
  );

  // Only a realm user can be the initiator: the admin and a team's CI token are authenticated callers, never
  // initiators, so each is refused before its (valid, the initiator's own) Entra token is verified.
  const NON_USER_CALLERS: readonly { readonly caller: string; readonly bearer: (world: World) => Promise<string> }[] = [
    { caller: "the admin token", bearer: async () => ADMIN_TOKEN },
    {
      caller: "a team CI token",
      bearer: async (world) => {
        const minted = await mintTeamTokens(createRedisTokenStore(tokenStoreRedisOf(world.storage.redis), TENANT_ID, KEYED_TOKEN_POSTURE, createCapturingLogger()), {
          kind: "behaviour",
          teams: { owner: TEAM_A },
        });
        return minted.owner;
      },
    },
  ];
  for (const { caller, bearer } of NON_USER_CALLERS) {
    test(
      `AS-041: ${caller} presenting the initiator's Entra token is refused 403 reauthorization-initiator-mismatch{identity} with zero JWKS requests`,
      async () => {
        const world = await buildWorld();
        const runId = await parkRun(world, "refused");
        const custodyBefore = custodyAtRest(world, runId);
        const jwksBefore = world.fakes.requests.entraJwks.length;
        const res = await world.reauthorize(runId, { bearer: await bearer(world), delegated: `Bearer ${await world.reauthorizationEntraToken()}` });
        await expectRefusedUnchanged(world, runId, res, 403, { kind: "reauthorization-initiator-mismatch", field: "identity" }, custodyBefore, 0);
        expect(world.fakes.requests.entraJwks.length).toBe(jwksBefore);
        expect(onBehalfOfExchanges(world)).toHaveLength(1);
      },
      TEST_TIMEOUT_MS,
    );
  }

  test(
    "AS-041: a presentation with no Authorization header is refused 401 unauthorized before the route, nothing audited, the run left awaiting",
    async () => {
      const world = await buildWorld();
      const runId = await parkRun(world, "refused");
      const custodyBefore = custodyAtRest(world, runId);
      const jwksBefore = world.fakes.requests.entraJwks.length;
      const res = await world.reauthorize(runId, { anonymous: true, delegated: `Bearer ${await world.reauthorizationEntraToken()}` });
      expect(res.status).toBe(401);
      expect(res.json.error).toBe("unauthorized");
      expect(await statusOf(world, runId)).toBe("awaiting-reauthorization");
      expect(custodyAtRest(world, runId)).toEqual(custodyBefore);
      expect(reauthorizationAudits(world, runId)).toHaveLength(0);
      expect(world.fakes.requests.entraJwks.length).toBe(jwksBefore);
      expect(onBehalfOfExchanges(world)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "AS-041: the initiator presenting an Entra token of another oid is refused 403 identity-binding-mismatch{oid}",
    async () => {
      const world = await buildWorld();
      const runId = await parkRun(world, "refused");
      const custodyBefore = custodyAtRest(world, runId);
      const res = await world.reauthorize(runId, { as: INITIATOR, delegated: `Bearer ${await world.reauthorizationEntraToken({ oid: OTHER_OID })}` });
      await expectRefusedUnchanged(world, runId, res, 403, { kind: "identity-binding-mismatch", field: "oid" }, custodyBefore, 0);
      expect(onBehalfOfExchanges(world)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  // The run-start verifier's claim checks, shared with run-start admission: every DelegatedTokenInvalidReason but the header's own `malformed` (below).
  for (const row of Object.values(INVALID_ENTRA_TOKEN_CASES)) {
    test(
      `AS-041: a re-authorization token failing the run-start ${row.reason} check is refused 401 delegated-token-invalid{${row.reason}}, audited once, the run left awaiting${row.withheld === undefined ? "" : ", never naming the claim value"}`,
      async () => {
        const world = await buildWorld();
        const runId = await parkRun(world, "refused");
        const custodyBefore = custodyAtRest(world, runId);
        const token = await world.reauthorizationEntraToken(row.claims(), signers[row.signer]);
        const res = await world.reauthorize(runId, { as: INITIATOR, delegated: `Bearer ${token}` });
        await expectRefusedUnchanged(world, runId, res, 401, { kind: "delegated-token-invalid", reason: row.reason }, custodyBefore, 0);
        expect(onBehalfOfExchanges(world)).toHaveLength(1);
        if (row.withheld !== undefined) expect(res.text).not.toContain(row.withheld);
      },
      TEST_TIMEOUT_MS,
    );
  }

  test(
    "AS-041: a malformed delegated header is refused 401 delegated-token-invalid{malformed} with zero JWKS requests",
    async () => {
      const world = await buildWorld();
      const runId = await parkRun(world, "refused");
      const custodyBefore = custodyAtRest(world, runId);
      const jwksBefore = world.fakes.requests.entraJwks.length;
      const res = await world.reauthorize(runId, { as: INITIATOR, delegated: "Bearer not-a-jwt" });
      await expectRefusedUnchanged(world, runId, res, 401, { kind: "delegated-token-invalid", reason: "malformed" }, custodyBefore, 0);
      expect(world.fakes.requests.entraJwks.length).toBe(jwksBefore);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-027: no delegated header is refused 401 reauthorization-token-required naming the audience only",
    async () => {
      const world = await buildWorld();
      const runId = await parkRun(world, "custody-absent");
      const custodyBefore = custodyAtRest(world, runId);
      const res = await world.reauthorize(runId, { as: INITIATOR });
      await expectRefusedUnchanged(world, runId, res, 401, { kind: "reauthorization-token-required", audience: BLUEPRINT_CLIENT_ID }, custodyBefore, 0);
      expect(res.text).toContain(DELEGATED_HEADER);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-027: with under one second of the run deadline left the presentation is refused 410 reauthorization-window-closed",
    async () => {
      const control = controlClock();
      const world = await buildWorld();
      const runId = await parkRun(world, "refused", control);
      const deadline = recordedDelegation(world, runId).runDeadlineMs;
      const custodyBefore = custodyAtRest(world, runId);
      const presentation = await freshPresentation(world);
      control.clock.set(epochMsOf(deadline - 500));
      const res = await world.reauthorize(runId, presentation);
      expect(res.status).toBe(410);
      const served = parseOrFail(runAuthorityRefusedSchema, res.json, "the refusal").details.refusal;
      expect(served).toEqual({ kind: "reauthorization-window-closed" });
      expect(refusalStatusOf(served)).toBe(410);
      // No held record before the presentation or after it.
      expect(custodyKindsOf(custodyAtRest(world, runId))).not.toContain("held");
      expect(custodyKindsOf(custodyBefore)).not.toContain("held");
      expect(reauthorizationAudits(world, runId)).toEqual([expect.objectContaining({ outcome: "refused", refusal: { kind: "reauthorization-window-closed" } })]);
    },
    TEST_TIMEOUT_MS,
  );

  // The window's edge is one whole second (custodyTtlSecOf ≥ 1): 1000 ms before the deadline is the last open
  // instant and 999 ms the first closed one. Each side is pinned at the instant itself; a wider margin (1001 ms open,
  // 500 ms closed above) would pass whichever way the comparison drifted by a millisecond.
  test(
    "FR-027: exactly one second before the run deadline the presentation is accepted 202, custody re-established until the deadline under a 1 s TTL",
    async () => {
      const control = controlClock();
      const world = await buildWorld();
      const runId = await parkRun(world, "refused", control);
      const deadline = recordedDelegation(world, runId).runDeadlineMs;
      control.clock.set(epochMsOf(deadline - 1000));
      // Minted at the boundary instant, so the presented Entra token is live there.
      const presentation = await freshPresentation(world);
      world.queue.hold();
      const res = await world.reauthorize(runId, presentation);
      expect(res.status).toBe(202);
      parseOrFail(acceptedSchema, res.json, "the acceptance");
      const delegation = recordedDelegation(world, runId);
      expect(delegation.runDeadlineMs).toBe(deadline);
      expect(delegation.custodyExpiresAtMs).toBe(deadline);
      expect(custodyKindsOf(custodyAtRest(world, runId))).toEqual(["held"]);
      expect(world.storage.ttlSecOf(custodyKeyOf(runId))).toBe(1);
      expect(reauthorizationAudits(world, runId)).toEqual([expect.objectContaining({ outcome: "accepted" })]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-027: 999 ms before the run deadline (under one whole second) the presentation is refused 410 reauthorization-window-closed",
    async () => {
      const control = controlClock();
      const world = await buildWorld();
      const runId = await parkRun(world, "refused", control);
      const deadline = recordedDelegation(world, runId).runDeadlineMs;
      const custodyBefore = custodyAtRest(world, runId);
      control.clock.set(epochMsOf(deadline - 999));
      const res = await world.reauthorize(runId, await freshPresentation(world));
      await expectRefusedUnchanged(world, runId, res, 410, { kind: "reauthorization-window-closed" }, custodyBefore, 0);
      expect(onBehalfOfExchanges(world)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "AS-041: once the run's agent left the Entra directory, re-authorization is refused 503 reauthorization-agent-unmapped before any JWKS request",
    async () => {
      const first = await buildWorld();
      const runId = await parkRun(first, "refused");
      const custodyBefore = custodyAtRest(first, runId);
      await first.close();
      const rebooted = await buildWorld({ over: first, agentRemoved: true });
      const view = await viewOf(rebooted, runId);
      expect(view).toMatchObject({ window: "open", audience: { kind: "agent-unmapped" } });
      // A gap names no tenant or scope: the host states them exactly when it can state the audience.
      expect(view).not.toHaveProperty("tenant");
      expect(view).not.toHaveProperty("scope");
      const presentation = await freshPresentation(rebooted);
      const res = await rebooted.reauthorize(runId, presentation);
      await expectRefusedUnchanged(rebooted, runId, res, 503, { kind: "reauthorization-agent-unmapped" }, custodyBefore, 0);
      expect(rebooted.fakes.requests.entraJwks).toHaveLength(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-027: a run not awaiting re-authorization (suspended at its gate) is refused 409 run-not-awaiting-reauthorization, audited once",
    async () => {
      const world = await buildWorld();
      const runId = await world.start();
      await awaitStatus(world, runId, "suspended");
      const custodyBefore = custodyAtRest(world, runId);
      const res = await world.reauthorize(runId, await freshPresentation(world));
      expect(res.status).toBe(409);
      parseOrFail(notAwaitingSchema, res.json, "the 409 refusal");
      expect(await statusOf(world, runId)).toBe("suspended");
      expect(custodyAtRest(world, runId)).toEqual(custodyBefore);
      expect(onBehalfOfExchanges(world)).toHaveLength(1);
      expect(reauthorizationAudits(world, runId)).toEqual([expect.objectContaining({ outcome: "refused" })]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "AS-041: two concurrent initiator presentations get one 202 and one 409 run-not-awaiting-reauthorization, each audited once; custody opens under the winner's binding with no second park",
    async () => {
      const world = await buildWorld();
      const runId = await parkRun(world, "refused");
      world.queue.hold();
      const presentations = [await freshPresentation(world), await freshPresentation(world)] as const;
      const answers = await Promise.all(presentations.map((p) => world.reauthorize(runId, p)));
      expect(answers.map((a) => a.status).sort()).toEqual([202, 409]);
      const loser = answers.find((a) => a.status === 409);
      parseOrFail(notAwaitingSchema, loser?.json, "the losing presentation's 409");
      const winner = presentations[answers.findIndex((a) => a.status === 202)];
      const audits = reauthorizationAudits(world, runId);
      expect(audits).toHaveLength(2);
      expect(audits.map((a) => a.outcome).sort()).toEqual(["accepted", "refused"]);

      const refreshesBefore = refreshRequests(world).length;
      await world.queue.release();
      await awaitStatus(world, runId, "completed");
      const winnerRefresh = issuedOfKind(world, "refresh-token").filter(
        (t) => t.assertion === winner?.delegated?.replace("Bearer ", ""),
      );
      expect(winnerRefresh).toHaveLength(1);
      for (const r of refreshRequests(world).slice(refreshesBefore)) expect(r.form.refresh_token).toBe(winnerRefresh[0]?.value);
      expect(noticesFor(world, runId).bot).toHaveLength(1);
      expect(noticesFor(world, runId).webhook).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-027: a presentation racing the record's eviction gets 409 and leaves no credential retrievable",
    async () => {
      const world = await buildWorld();
      const runId = await parkRun(world, "custody-absent");
      world.redis.evictRecordAtNextCustodyRead(runId);
      const res = await world.reauthorize(runId, await freshPresentation(world));
      expect(res.status).toBe(409);
      parseOrFail(notAwaitingSchema, res.json, "the 409 refusal");
      expect(custodyAtRest(world, runId)).toHaveLength(0);
      expect(world.storage.entries(runKeyOf(runId))).toHaveLength(0);
    },
    TEST_TIMEOUT_MS,
  );
});

// ── Laws ─────────────────────────────────────────────────────────────────────

describe("CT-3 re-authorization laws", () => {
  test(
    "AS-041: the run deadline is never later after any number of re-authorizations, and each park sends exactly one notice",
    async () => {
      const control = controlClock();
      const world = await buildWorld();
      const runId = await parkRun(world, "refused", control);
      const deadline = recordedDelegation(world, runId).runDeadlineMs;
      // Entra keeps refusing every refresh until the rounds are done.
      const disarm = await induceParkCause(world, { cause: "refused" });
      for (let round = 1; round <= 2; round++) {
        control.clock.advance(durationOfMs(86_400_000));
        expect((await world.reauthorize(runId, await freshPresentation(world))).status).toBe(202);
        expect(recordedDelegation(world, runId).runDeadlineMs).toBe(deadline);
        expect(recordedDelegation(world, runId).custodyExpiresAtMs).toBeLessThanOrEqual(deadline);
        // Entra refuses the new credential's refresh too: the run parks again, with one more notice.
        await awaitStatus(world, runId, "awaiting-reauthorization");
        await eventually(`park ${round + 1}'s notice is delivered`, () => noticesFor(world, runId).bot.length === round + 1);
        expect(noticesFor(world, runId).webhook).toHaveLength(round + 1);
        expect((await viewOf(world, runId)).until).toBe(deadline);
      }
      disarm();
      expect((await world.reauthorize(runId, await freshPresentation(world))).status).toBe(202);
      await awaitStatus(world, runId, "completed");
    },
    TEST_TIMEOUT_MS * 2,
  );

  test(
    "FR-027: a parked run its initiator never re-authorizes shows the window closed past its deadline, and the next sweep fails it, audited expired once, no credential retrievable",
    async () => {
      const control = controlClock();
      const world = await buildWorld();
      const runId = await world.start();
      await awaitStatus(world, runId, "suspended");
      // Park an hour in, so the record (refreshed at the park) outlives the run deadline.
      control.clock.advance(durationOfMs(3_600_000));
      const disarm = await induceParkCause(world, { cause: "refused" });
      expect((await world.approve(runId)).status).toBe(200);
      await awaitStatus(world, runId, "awaiting-reauthorization");
      disarm();
      const deadline = recordedDelegation(world, runId).runDeadlineMs;

      control.clock.set(addDuration(deadline, durationOfMs(1000)));
      const closed = await viewOf(world, runId);
      expect(closed).toEqual({ nodeId: PARKED_NODE, capability: SITES_READ, reason: "refused", until: deadline, window: "closed" });
      await world.service.reconcileActiveRuns();
      await awaitStatus(world, runId, "failed");
      await world.service.reconcileActiveRuns();
      await world.queue.settle();
      expect(reauthorizationAudits(world, runId).filter((a) => a.outcome === "expired")).toHaveLength(1);
      expect(custodyAtRest(world, runId)).toHaveLength(0);
      expect(world.storage.entries(CUSTODY_KEYSPACE)).toHaveLength(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-027: a record evicted while awaiting leaves no credential retrievable — custody's TTL is never later than the record's",
    async () => {
      const control = controlClock();
      const world = await buildWorld();
      const runId = await parkRun(world, "refused", control);
      world.queue.hold();
      expect((await world.reauthorize(runId, await freshPresentation(world))).status).toBe(202);
      // Re-established custody is written with the record, and never outlives it.
      const custodyTtl = world.storage.ttlSecOf(custodyKeyOf(runId));
      const recordTtl = world.storage.ttlSecOf(runKeyOf(runId));
      expect(custodyTtl).toBeDefined();
      expect(custodyTtl ?? Infinity).toBeLessThanOrEqual(recordTtl ?? 0);
      // The record is evicted at its TTL: by then custody is gone too.
      control.clock.advance(durationOfSeconds((recordTtl ?? 0) + 1));
      expect(world.storage.entries(runKeyOf(runId))).toHaveLength(0);
      expect(custodyAtRest(world, runId)).toHaveLength(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "AS-034: no credential material in any response, notice, view, audit record, log line, span or run record across park, refusals and re-authorization",
    async () => {
      const world = await buildWorld();
      const runId = await parkRun(world, "refused");
      await world.reauthorize(runId, { as: APPROVER, delegated: `Bearer ${await world.reauthorizationEntraToken({ oid: APPROVER.oid })}` });
      await world.reauthorize(runId, { as: INITIATOR, delegated: `Bearer ${await world.reauthorizationEntraToken({ oid: OTHER_OID })}` });
      expect((await world.reauthorize(runId, await freshPresentation(world))).status).toBe(202);
      await awaitStatus(world, runId, "completed");
      expect(world.ledger.needles().some((n) => n.kind === "reauthorization-entra-user-token")).toBe(true);
      expect(world.ledger.needles().some((n) => n.kind === "reauthorization-realm-user-token")).toBe(true);
      assertNoCredentialMaterial(surfacesOf(world), world.ledger.needles());
    },
    TEST_TIMEOUT_MS,
  );
});

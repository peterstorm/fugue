/**
 * CT-6 acceptance — resume-slice authority scoping (AS-042, FR-026, NFR-010).
 *
 * A resume slice runs only under the authority admitted at run start, checked
 * against the host as it is now (AD-12). Every testcase starts a HITL run on
 * one host, waits until it is suspended at its gate, closes that host, and
 * boots a SECOND host (its own composeRunAuthorityWiring and
 * composeHitlRunService, its own boot catalog, its own registration of the
 * DAG) over the same in-memory Redis: a redeployed host. The run is approved
 * on the second host through POST /runs/:runId/approve, which wakes the
 * resume slice there; GET /runs/:runId on the second host shows how it ended.
 *
 * A brokered host is the shared HITL world (support/hitl-world.ts:
 * proxyToWorker → tenant-checked worker → createAuthMiddleware →
 * createRunDagHandler, createGetRunHandler, createApproveRunHandler; the
 * production notifiers faked only at their transports). An unbrokered host
 * (no REALM_JWT_ISSUER) has no realm user, so it is a world of its own
 * (support/unbrokered-world.ts: proxyToWorker → tenant-checked worker →
 * createRouter, its deps assembled by host.ts's own buildRouterDeps), its
 * requests authenticated by the admin token as on a real unbrokered host.
 * Only transports, Redis, the queue backend and the clock are fakes: no plan,
 * authority, run record or catalog value is hand-built. Each brokered host
 * parses its own test catalog with the production parseCapabilityCatalog; an
 * unbrokered host is given no catalog and boots the code catalog as host.ts
 * does when none is handed (bootCapabilityCatalog), which its unbrokered
 * BrokeringNow never consults.
 *
 * The DAG on every host: `draft` (gated) → `send` and `read` (one wave) →
 * `done`, real framework fetch nodes. On a brokered host a node calls the
 * narrowed handle of each mail.send or sites.read requirement; every other
 * requirement is passed through (another provider serves it) and called by
 * nobody. On an unbrokered host no node calls a handle.
 *
 * Drift (each row a testcase; the second host's slice fails
 * authority-unavailable{authority-changed} naming exactly these changes,
 * sorted by capability, before any node runs, with zero realm, Entra, JWKS
 * and Graph egress, custody released):
 *
 *   run admitted on the first host        | second host's boot catalog / brokering      | changes
 *   --------------------------------------+---------------------------------------------+------------------------------------------
 *   app: mail.send, sites.read            | mail.send made delegated                    | mail.send mode-changed
 *   app: mail.send, sites.read            | sites.read removed                          | sites.read removed
 *   app: mail.send; crm:accounts.read     | a crm key added (crm now brokered)          | crm:accounts.read newly-brokered
 *   passed through                        |                                             |
 *   app: mail.send, sites.read            | mail.send's resource now dynamics           | mail.send resource-changed (IN-22)
 *   app: mail.send, sites.read;           | mail.send delegated, sites.read removed,    | crm:accounts.read newly-brokered,
 *   crm:accounts.read passed through      | crm brokered                                | mail.send mode-changed, sites.read removed
 *   delegated: sites.read (delegated),    | sites.read made app                         | sites.read mode-changed; the custody
 *   mail.send (app); custody held         |                                             | credential released
 *   unbrokered (no REALM_JWT_ISSUER):     | REALM_JWT_ISSUER set, catalog mail.send     | mail.send newly-brokered (http and crm,
 *   http, mail.send, crm:accounts.read    |                                             | not brokered there, never reported)
 *
 * No drift (the slice resumes and the run completes on the second host):
 *
 *   an app run on an unchanged brokered host (the remaining nodes mint there)
 *   an unbrokered run on an unchanged unbrokered host (zero egress anywhere)
 *
 * Widening (NFR-010): an app run whose DAG the second host registers with the
 * same nodes and edges (the resume fingerprint still matches) but changed
 * requirements:
 *
 *   `read` newly requires sites.read (a catalog capability the run was not
 *   admitted for): the drift check passes (a name neither admitted nor passed
 *   through is never reported), and `read` fails
 *   authority-unavailable{capability-not-admitted} naming sites.read; the node
 *   never runs, no Graph site is read, and no realm or Entra request names
 *   sites.read.
 *   `read` newly requires `http` (not brokered): the run completes, `read` ran.
 *
 * What these tests decide about shapes (the implementation's freedom ends here):
 * - The failed run record at `fugue:<tenant>:hitl:run:<runId>` carries
 *   `status: {kind: "failed", error}` with `error` the framework's
 *   authority-unavailable: `{kind, scope, agentClientId, cause}`; for drift
 *   `cause: {kind: "authority-changed", changes: [{capability, change}]}`
 *   (authorityChangedError: `scope` is the first change's capability), for
 *   widening `cause: {kind: "capability-not-admitted"}` with `scope` the
 *   refused capability.
 * - GET /runs/:runId of that run: `data.status: "failed"`, `data.error.kind:
 *   "authority-unavailable"`, and a message naming every change as
 *   `<capability> (<change>)` (formatFrameworkError).
 */

import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { DAG_INPUT, createTransformNode, defineDag, ok, withHumanReview } from "@fuguejs/framework";
import type { RegisteredDag } from "../../domain/registry.js";
import type { AuthorityChange } from "../../domain/run-authority-contract.js";
import { delegableOf } from "../../domain/capability-catalog.js";
import type { CapabilityDefinitionInput } from "../../domain/capability-catalog.js";
import { createCapturingAuditSink } from "./support/capturing-sinks.js";
import type { IdentityRequests } from "./support/identity-transports.js";
import type { IssuedTokens } from "./support/entra-token-endpoint.js";
import type { InMemoryRedis } from "./support/in-memory-redis.js";
import type { CredentialLedger } from "./support/credential-sentinel.js";
import { custodyKindsOf } from "./support/custody-records.js";
import { AGENT_CLIENT, identityDeploymentOf, MAIL_SEND, SITES_READ } from "./support/acceptance-world.js";
import { APPROVER, startedRunId } from "./support/hitl-fixtures.js";
import { TEAM_A_GROUP, buildHitlWorld } from "./support/hitl-world.js";
import { buildUnbrokeredWorld } from "./support/unbrokered-world.js";
import { eventually, awaitReview, awaitStatus, statusOf } from "./support/hitl-waits.js";
import { custodyAtRest, storedRunRecord } from "./support/hitl-records.js";
import { capabilityNode, createNodeObservation, registeredDag } from "./support/hitl-dags.js";
import { parseOrFail } from "./support/parse.js";
import { useWorldScope } from "./support/world-scope.js";
import type { Exchange } from "./support/hitl-fixtures.js";
import type { NodeObservation } from "./support/hitl-dags.js";

// ── Deployment ───────────────────────────────────────────────────────────────

const TEST_TIMEOUT_MS = 30_000;
const DRIFT_DAG = "ct6-drift";

/** A capability in a namespace no host brokers until a catalog gives `crm` a key. */
const CRM_ACCOUNTS = "crm:accounts.read";
/** The key that makes `crm` a brokered namespace. */
const CRM_CONTACTS = "crm:contacts.read";
/** The framework's built-in HTTP capability: no namespace, never brokered. */
const HTTP = "http";

/**
 * One raw catalog entry: the production entry shape (an AuthorityMode and a
 * CapabilityResource, both required), so a fixture cannot name a mode or a
 * resource the production parser does not know.
 */
type CatalogEntry = CapabilityDefinitionInput;
/** A raw test catalog in the shape the code catalog is written in, parsed by each host with the production parseCapabilityCatalog. */
type RawCatalog = Readonly<Record<string, CatalogEntry>>;

const APP_GRAPH: CatalogEntry = { authority: "app", resource: "graph" };
/** A Graph capability delegated with its standard permissions (ADR-0109). */
const delegatedGraph = (capability: string): CatalogEntry => ({
  authority: "delegated",
  resource: "graph",
  permissions: [...(delegableOf(capability)?.standard ?? ["User.Read"])] as [string, ...string[]],
});
const APP_DYNAMICS: CatalogEntry = { authority: "app", resource: "dynamics" };

/** Both Graph capabilities under `app`. */
const APP_CATALOG: RawCatalog = { [MAIL_SEND]: APP_GRAPH, [SITES_READ]: APP_GRAPH };
/** sites.read delegated, mail.send app: the CT-3 catalog. */
const DELEGATING_CATALOG: RawCatalog = { [MAIL_SEND]: APP_GRAPH, [SITES_READ]: delegatedGraph(SITES_READ) };

/** The host env beyond the identity deployment: the owner team's Teams channel, and the agent's scopes (the host's catalog keys). */
const hostEnv = (catalog: RawCatalog): Readonly<Record<string, string>> => ({
  HITL_TEAM_CHANNELS: JSON.stringify({ [TEAM_A_GROUP]: "team-a" }),
  AGENT_CLIENT_SCOPES: JSON.stringify({ [AGENT_CLIENT]: Object.keys(catalog) }),
});

// ── Wire shapes, parsed (never cast) ─────────────────────────────────────────

/**
 * Every change kind of the production AuthorityChange union, each keyed by
 * itself. When the union gains a kind (a missing key) or loses one (an excess
 * key), this file fails to compile, so the drift rows are revisited with it.
 */
const AUTHORITY_CHANGE_KINDS = {
  "mode-changed": "mode-changed",
  removed: "removed",
  "newly-brokered": "newly-brokered",
  "resource-changed": "resource-changed",
  // Only a delegated capability drifts this way: hitl/adapters/__tests__/run-executor.test.ts covers it.
  "permissions-changed": "permissions-changed",
} as const satisfies { readonly [K in AuthorityChange["change"]]: K };

/** One change as the failed run record carries it (the framework's AuthorityChangedCapability: capability and kind only). */
const recordedChangeSchema = z.object({
  capability: z.string(),
  change: z.enum(AUTHORITY_CHANGE_KINDS),
});
type RecordedChange = z.infer<typeof recordedChangeSchema>;

const failedRecordSchema = z
  .object({ status: z.object({ kind: z.literal("failed"), error: z.record(z.string(), z.unknown()) }) })
  .passthrough();
const failedViewSchema = z.object({
  ok: z.literal(true),
  data: z
    .object({
      status: z.literal("failed"),
      error: z.object({ kind: z.literal("authority-unavailable"), message: z.string() }),
    })
    .passthrough(),
});

/** The framework error the run record's failed status carries, as the production decoder stored it. */
const failureOf = (host: Host, runId: string): Readonly<Record<string, unknown>> =>
  parseOrFail(failedRecordSchema, storedRunRecord(host, runId), "the failed run record").status.error;

/** The failure as GET /runs/:runId shows it. */
const failureViewOf = async (host: Host, runId: string) =>
  parseOrFail(failedViewSchema, (await host.getRun(runId)).json, "the failed run status").data.error;

// ── The DAG: real framework nodes ────────────────────────────────────────────

/** What each capability node of the DAG requires. */
type DagShape = { readonly draft: readonly string[]; readonly send: readonly string[]; readonly read: readonly string[] };

/** The requirements whose narrowed handle a node on a brokered host calls; every other requirement is passed through. */
const HANDLED: ReadonlySet<string> = new Set([MAIL_SEND, SITES_READ]);
const NOTHING_HANDLED: ReadonlySet<string> = new Set();

/**
 * The shared capability node (it counts its runs and calls the narrowed handle
 * of each requirement it is built with), built with only the handled
 * requirements and declaring every one: the rest are passed through.
 */
const driftNode = (observe: NodeObservation, id: string, requires: readonly string[], handled: ReadonlySet<string>) =>
  capabilityNode(
    observe,
    id,
    requires,
    requires.filter((r) => handled.has(r)),
  );

/** `draft` (gated) → `send` and `read` (one wave) → `done`: the same nodes and edges on every host, whatever they require. */
const driftDag = (observe: NodeObservation, shape: DagShape, handled: ReadonlySet<string>): RegisteredDag => {
  const draft = withHumanReview(driftNode(observe, "draft", shape.draft, handled), { prompt: "Send the drafted follow-up?" });
  const send = driftNode(observe, "send", shape.send, handled);
  const read = driftNode(observe, "read", shape.read, handled);
  const done = createTransformNode({ id: "done", inputSchema: z.unknown(), outputSchema: z.unknown(), transform: (input: unknown) => ok({ collected: input }) });
  const dag = defineDag({
    id: DRIFT_DAG,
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
  return registeredDag(DRIFT_DAG, dag, 10_000);
};

// ── Hosts ────────────────────────────────────────────────────────────────────

const scope = useWorldScope();

/** What a host redeployed over this one carries: its Redis, its credential ledger and its custody keyring. */
type Carried = {
  readonly storage: InMemoryRedis;
  readonly ledger: CredentialLedger;
  readonly issued?: IssuedTokens;
  readonly custodyKeys?: string | undefined;
};

type Host = {
  readonly storage: InMemoryRedis;
  readonly observe: NodeObservation;
  /** Every request the host's identity and resource transports received. */
  readonly egress: IdentityRequests;
  readonly carried: Carried;
  /** POST /dags/ct6-drift/run; `delegated` presents the initiator's Entra user token. Resolves to the run id after the 202. */
  readonly start: (presentation?: "delegated") => Promise<string>;
  /** Suspended at its gate, the review card delivered. */
  readonly awaitGate: (runId: string) => Promise<void>;
  readonly approve: (runId: string) => Promise<Exchange>;
  readonly getRun: (runId: string) => Promise<Exchange>;
  readonly close: () => Promise<void>;
};

/** A brokered host's boot (REALM_JWT_ISSUER set): the test catalog it parses and the DAG it registers. */
type BrokeredHostSpec = { readonly brokering: "brokered"; readonly catalog: RawCatalog; readonly dag: DagShape };
/** An unbrokered host's boot (no REALM_JWT_ISSUER): no test catalog, only the DAG it registers. */
type UnbrokeredHostSpec = { readonly brokering: "unbrokered"; readonly dag: DagShape };
type HostSpec = BrokeredHostSpec | UnbrokeredHostSpec;

/** A brokered host: the shared HITL world, every DAG mapped to AGENT_CLIENT; the initiator starts, APPROVER approves. */
const bootBrokeredHost = async (spec: BrokeredHostSpec, over: Carried | undefined, runIdPrefix: string): Promise<Host> => {
  const observe = createNodeObservation();
  const world = await buildHitlWorld(scope, {
    dags: [driftDag(observe, spec.dag, HANDLED)],
    catalog: spec.catalog,
    deployment: identityDeploymentOf({ mappedDags: [DRIFT_DAG] }),
    env: { ...hostEnv(spec.catalog), ...(over?.custodyKeys === undefined ? {} : { DELEGATED_CUSTODY_KEYS: over.custodyKeys }) },
    audit: createCapturingAuditSink().sink,
    storage: over?.storage,
    ledger: over?.ledger,
    issued: over?.issued,
    syncPath: "unreached",
    runIdPrefix,
  });
  return {
    storage: world.storage,
    observe,
    egress: world.fakes.requests,
    carried: { storage: world.storage, ledger: world.ledger, issued: world.issued, custodyKeys: world.env.DELEGATED_CUSTODY_KEYS },
    start: async (presentation) =>
      startedRunId(await world.startRun(DRIFT_DAG, presentation === "delegated" ? `Bearer ${await world.entraToken("entra-user-token")}` : undefined)),
    awaitGate: (runId) => awaitReview(world, runId),
    approve: (runId) => world.approve(runId, APPROVER),
    getRun: (runId) => world.getRun(runId),
    close: () => world.close(),
  };
};

/** An unbrokered host: every requirement passed through, the admin starts and approves. */
const bootUnbrokeredHost = async (spec: UnbrokeredHostSpec, over: Carried | undefined): Promise<Host> => {
  const observe = createNodeObservation();
  const world = await buildUnbrokeredWorld(scope, {
    dags: [driftDag(observe, spec.dag, NOTHING_HANDLED)],
    audit: createCapturingAuditSink().sink,
    storage: over?.storage,
    ledger: over?.ledger,
  });
  return {
    storage: world.storage,
    observe,
    egress: world.fakes.requests,
    carried: { storage: world.storage, ledger: world.ledger },
    start: async (presentation) => {
      if (presentation === "delegated") throw new Error("an unbrokered host admits no delegated run");
      return startedRunId(await world.startRun(DRIFT_DAG));
    },
    awaitGate: (runId) => awaitReview(world, runId),
    approve: world.approve,
    getRun: world.getRun,
    close: world.close,
  };
};

const bootHost = (spec: HostSpec, over: Carried | undefined, runIdPrefix: string): Promise<Host> =>
  spec.brokering === "brokered" ? bootBrokeredHost(spec, over, runIdPrefix) : bootUnbrokeredHost(spec, over);

// ── The redeployment ─────────────────────────────────────────────────────────

type Redeployment = {
  readonly first: HostSpec & { readonly presentation?: "delegated" };
  readonly second: HostSpec;
};

type Redeployed = {
  readonly runId: string;
  readonly first: Host;
  readonly second: Host;
  /** The run's custody record at rest when the first host closed. */
  readonly custodyAtSuspension: readonly { readonly key: string; readonly value: string }[];
};

/** Start on the first host, suspend at the gate, close it, boot the second over the same Redis, and approve there (200). */
const suspendThenRedeploy = async ({ first, second }: Redeployment): Promise<Redeployed> => {
  const firstHost = await bootHost(first, undefined, "ct6-drift-run");
  const runId = await firstHost.start(first.presentation);
  await firstHost.awaitGate(runId);
  const custodyAtSuspension = custodyAtRest(firstHost, runId);
  await firstHost.close();
  const secondHost = await bootHost(second, firstHost.carried, "ct6-drift-run-redeployed");
  const approved = await secondHost.approve(runId);
  expect(approved.status).toBe(200);
  return { runId, first: firstHost, second: secondHost, custodyAtSuspension };
};

const expectNoEgress = (egress: IdentityRequests): void => {
  expect(egress).toEqual({ realmToken: [], entraToken: [], entraJwks: [], graph: [] });
};

/** The slice failed authority-changed naming exactly `changes`, before any node ran, with no egress and custody released. */
const expectAuthorityChanged = async (redeployed: Redeployed, changes: readonly [RecordedChange, ...RecordedChange[]], agentClientId: unknown): Promise<void> => {
  const { runId, second } = redeployed;
  await awaitStatus(second, runId, "failed");
  expect(failureOf(second, runId)).toEqual({
    kind: "authority-unavailable",
    scope: changes[0].capability,
    agentClientId,
    cause: { kind: "authority-changed", changes: [...changes] },
  });
  const view = await failureViewOf(second, runId);
  for (const { capability, change } of changes) expect(view.message).toContain(`${capability} (${change})`);
  expect([...second.observe.nodeRuns.keys()]).toEqual([]);
  expectNoEgress(second.egress);
  await eventually(`run ${runId}'s custody is released`, () => custodyAtRest(second, runId).length === 0);
};

// ── Shapes and hosts per row ─────────────────────────────────────────────────

/** An app run touching both Graph capabilities. */
const GRAPH_DAG: DagShape = { draft: [MAIL_SEND], send: [MAIL_SEND], read: [SITES_READ] };
/** An app run whose `read` passes crm:accounts.read through. */
const CRM_DAG: DagShape = { draft: [MAIL_SEND], send: [MAIL_SEND], read: [CRM_ACCOUNTS] };
/** An app run touching both Graph capabilities and passing crm:accounts.read through. */
const MIXED_DAG: DagShape = { draft: [MAIL_SEND], send: [MAIL_SEND], read: [SITES_READ, CRM_ACCOUNTS] };
/** A delegated run: `draft` and `read` read the site on the initiator's behalf, `send` mails as the agent. */
const DELEGATED_DAG: DagShape = { draft: [SITES_READ], send: [MAIL_SEND], read: [SITES_READ] };
/** A run admitted unbrokered: every requirement passed through. */
const UNBROKERED_DAG: DagShape = { draft: [HTTP], send: [MAIL_SEND], read: [CRM_ACCOUNTS] };
/** An app run whose `read` requires nothing at admission. */
const NARROW_DAG: DagShape = { draft: [MAIL_SEND], send: [MAIL_SEND], read: [] };

const brokered = (catalog: RawCatalog, dag: DagShape): BrokeredHostSpec => ({ brokering: "brokered", catalog, dag });
const unbrokered = (dag: DagShape): UnbrokeredHostSpec => ({ brokering: "unbrokered", dag });

// ── Drift: the slice fails before any node runs ──────────────────────────────

describe("CT-6 drift at a resume slice", () => {
  test(
    "AS-042: a suspended app run whose capability the redeployed host's catalog made delegated fails authority-changed{mail.send mode-changed} before any node runs, with zero realm and Entra egress",
    async () => {
      const redeployed = await suspendThenRedeploy({
        first: brokered(APP_CATALOG, GRAPH_DAG),
        second: brokered({ [MAIL_SEND]: delegatedGraph(MAIL_SEND), [SITES_READ]: APP_GRAPH }, GRAPH_DAG),
      });
      await expectAuthorityChanged(redeployed, [{ capability: MAIL_SEND, change: "mode-changed" }], AGENT_CLIENT);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "AS-042: a suspended app run whose capability the redeployed host's catalog removed fails authority-changed{sites.read removed} before any node runs, with zero realm and Entra egress",
    async () => {
      const redeployed = await suspendThenRedeploy({
        first: brokered(APP_CATALOG, GRAPH_DAG),
        second: brokered({ [MAIL_SEND]: APP_GRAPH }, GRAPH_DAG),
      });
      await expectAuthorityChanged(redeployed, [{ capability: SITES_READ, change: "removed" }], AGENT_CLIENT);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "AS-042: a suspended app run that passed crm:accounts.read through fails authority-changed{crm:accounts.read newly-brokered} once the redeployed host brokers the crm namespace",
    async () => {
      const redeployed = await suspendThenRedeploy({
        first: brokered(APP_CATALOG, CRM_DAG),
        second: brokered({ ...APP_CATALOG, [CRM_CONTACTS]: APP_DYNAMICS }, CRM_DAG),
      });
      await expectAuthorityChanged(redeployed, [{ capability: CRM_ACCOUNTS, change: "newly-brokered" }], AGENT_CLIENT);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-026: a suspended app run whose capability's resource the redeployed host's catalog changed fails authority-changed{mail.send resource-changed} before any node runs",
    async () => {
      const redeployed = await suspendThenRedeploy({
        first: brokered(APP_CATALOG, GRAPH_DAG),
        second: brokered({ [MAIL_SEND]: APP_DYNAMICS, [SITES_READ]: APP_GRAPH }, GRAPH_DAG),
      });
      await expectAuthorityChanged(redeployed, [{ capability: MAIL_SEND, change: "resource-changed" }], AGENT_CLIENT);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-026: every change at once is named, exactly and sorted by capability: crm:accounts.read newly-brokered, mail.send mode-changed, sites.read removed",
    async () => {
      const redeployed = await suspendThenRedeploy({
        first: brokered(APP_CATALOG, MIXED_DAG),
        second: brokered({ [MAIL_SEND]: delegatedGraph(MAIL_SEND), [CRM_CONTACTS]: APP_DYNAMICS }, MIXED_DAG),
      });
      await expectAuthorityChanged(
        redeployed,
        [
          { capability: CRM_ACCOUNTS, change: "newly-brokered" },
          { capability: MAIL_SEND, change: "mode-changed" },
          { capability: SITES_READ, change: "removed" },
        ],
        AGENT_CLIENT,
      );
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-026: a suspended delegated run whose delegated capability the redeployed host made app fails authority-changed{sites.read mode-changed} with no custody redeem, and its custody is released",
    async () => {
      const redeployed = await suspendThenRedeploy({
        first: { ...brokered(DELEGATING_CATALOG, DELEGATED_DAG), presentation: "delegated" },
        second: brokered(APP_CATALOG, DELEGATED_DAG),
      });
      expect(custodyKindsOf(redeployed.custodyAtSuspension)).toEqual(["held"]);
      await expectAuthorityChanged(redeployed, [{ capability: SITES_READ, change: "mode-changed" }], AGENT_CLIENT);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-026: a run admitted unbrokered resumes on a host with REALM_JWT_ISSUER and fails authority-changed naming only its brokered-namespace requirement (mail.send newly-brokered; http and crm never reported)",
    async () => {
      const redeployed = await suspendThenRedeploy({
        first: unbrokered(UNBROKERED_DAG),
        second: brokered({ [MAIL_SEND]: APP_GRAPH }, UNBROKERED_DAG),
      });
      expectNoEgress(redeployed.first.egress);
      await expectAuthorityChanged(redeployed, [{ capability: MAIL_SEND, change: "newly-brokered" }], expect.any(String));
    },
    TEST_TIMEOUT_MS,
  );
});

// ── No drift: the slice resumes ──────────────────────────────────────────────

describe("CT-6 unchanged host", () => {
  test(
    "FR-026: a suspended app run resumed by an unchanged redeployed host completes, its remaining nodes minting there and draft not re-run",
    async () => {
      const { runId, second } = await suspendThenRedeploy({
        first: brokered(APP_CATALOG, GRAPH_DAG),
        second: brokered(APP_CATALOG, GRAPH_DAG),
      });
      await awaitStatus(second, runId, "completed");
      expect(Object.fromEntries(second.observe.nodeRuns)).toEqual({ send: 1, read: 1 });
      expect(second.egress.graph.filter((g) => g.method === "POST")).toHaveLength(1);
      expect(second.egress.graph.filter((g) => g.method === "GET" && g.url.includes("/sites/"))).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-026: a suspended delegated run resumed by an unchanged redeployed host completes, its custody redeemed once",
    async () => {
      const { runId, second, custodyAtSuspension } = await suspendThenRedeploy({
        first: { ...brokered(DELEGATING_CATALOG, DELEGATED_DAG), presentation: "delegated" },
        second: brokered(DELEGATING_CATALOG, DELEGATED_DAG),
      });
      expect(custodyKindsOf(custodyAtSuspension)).toEqual(["held"]);
      // Custody is read before the status on every poll: the executor persists completion
      // before the lifecycle releases, so custody gone while the run is not yet completed
      // is a release before completion.
      const releasedBeforeCompletion: string[] = [];
      await eventually(`run ${runId} is completed`, async () => {
        const held = custodyAtRest(second, runId).length > 0;
        const status = await statusOf(second, runId);
        if (!held && status !== "completed") releasedBeforeCompletion.push(status);
        return status === "completed";
      });
      expect(releasedBeforeCompletion).toEqual([]);
      expect(Object.fromEntries(second.observe.nodeRuns)).toEqual({ send: 1, read: 1 });
      expect(second.egress.entraToken.filter((r) => r.form.grant_type === "refresh_token")).toHaveLength(1);
      expect(second.egress.graph.filter((g) => g.method === "GET" && g.url.includes("/sites/"))).toHaveLength(1);
      await eventually(`run ${runId}'s custody is released`, () => custodyAtRest(second, runId).length === 0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-026: a run admitted unbrokered resumed by an unchanged unbrokered host completes, every requirement still passed through, with zero egress on either host",
    async () => {
      const { runId, first, second } = await suspendThenRedeploy({
        first: unbrokered(UNBROKERED_DAG),
        second: unbrokered(UNBROKERED_DAG),
      });
      await awaitStatus(second, runId, "completed");
      expect(Object.fromEntries(second.observe.nodeRuns)).toEqual({ send: 1, read: 1 });
      expectNoEgress(first.egress);
      expectNoEgress(second.egress);
    },
    TEST_TIMEOUT_MS,
  );
});

// ── Widening: a resumed slice cannot exceed the admitted authority ───────────

describe("CT-6 widening at a resume slice", () => {
  test(
    "FR-026: a resumed slice cannot widen the admitted authority: a node of a re-registered DAG (same nodes and edges) newly requiring a catalog capability the run was not admitted for fails authority-unavailable{capability-not-admitted} naming it and never runs, no Graph site is read, and no realm or Entra request names it",
    async () => {
      const { runId, second } = await suspendThenRedeploy({
        first: brokered(APP_CATALOG, NARROW_DAG),
        second: brokered(APP_CATALOG, { ...NARROW_DAG, read: [SITES_READ] }),
      });
      await awaitStatus(second, runId, "failed");
      expect(failureOf(second, runId)).toEqual({
        kind: "authority-unavailable",
        scope: SITES_READ,
        agentClientId: AGENT_CLIENT,
        cause: { kind: "capability-not-admitted" },
      });
      expect((await failureViewOf(second, runId)).message).toContain(SITES_READ);
      expect(second.observe.nodeRuns.get("read")).toBeUndefined();
      expect(second.egress.graph.filter((g) => g.method === "GET" && g.url.includes("/sites/"))).toEqual([]);
      expect(JSON.stringify([...second.egress.realmToken, ...second.egress.entraToken])).not.toContain(SITES_READ);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "FR-026: a resumed slice cannot widen the admitted authority: a node of a re-registered DAG (same nodes and edges) newly requiring the not-brokered http capability still runs, and the run completes",
    async () => {
      const { runId, second } = await suspendThenRedeploy({
        first: brokered(APP_CATALOG, NARROW_DAG),
        second: brokered(APP_CATALOG, { ...NARROW_DAG, read: [HTTP] }),
      });
      await awaitStatus(second, runId, "completed");
      expect(second.observe.nodeRuns.get("read")).toBe(1);
    },
    TEST_TIMEOUT_MS,
  );
});

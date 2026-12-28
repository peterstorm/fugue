/**
 * Issue #59 acceptance — what a failed run tells its caller, through the real
 * host path.
 *
 * Every run enters at POST /dags/:id/run through the shared HITL world
 * (support/hitl-world.ts): proxyToWorker, the worker's tenant-header check and
 * auth middleware, the production run route over the composed sync path
 * (createRunContextFactory, createDagExecutor) and the composed HITL run
 * service with its queue worker, approved over POST /runs/:runId/approve. Every
 * node runs in the real framework; the failing node returns the framework's
 * own error factory, as a DAG author writes it.
 *
 *   run     | failing node returns          | caller reads                                        | operator log
 *   --------+-------------------------------+-----------------------------------------------------+------------------------------
 *   sync    | frameworkError.requestRejected| 422 request-rejected, the DAG's message, details.field | no run-failed line
 *   sync    | frameworkError.nodeCrash      | 500 node-crash, the generic message, no details      | the detail, with the run id
 *   durable | requestRejected (after gate)  | GET /runs/:runId failed, message and details.field   | no run-failed line
 *   durable | nodeCrash (after gate)        | GET /runs/:runId failed, the generic message         | the detail, once, with the run id
 *   sync    | federation-rejected{aadsts}   | 502, the reason, never the AADSTS digits              | (curated: none)
 *   durable | federation-rejected{aadsts}   | GET /runs/:runId failed and a later approve's 409:    | (curated: none)
 *           |   (after gate)                |   the reason, never the digits, though the stored     |
 *           |                               |   failure keeps them (#73, ADR-0112)                  |
 *
 * The crash's message carries a canary and names an internal node: neither
 * may appear anywhere in what the caller reads. A federation rejection's AADSTS
 * code is the operator's: the persisted failure holds it, and no HTTP body that
 * renders that failure (the sync answer, the run view, a refused decision on
 * the failed run) shows its digits.
 */

import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { DAG_INPUT, createTransformNode, defineDag, err, federationRejectedCause, frameworkError, ok, parseAadstsCode, withHumanReview } from "@fuguejs/framework";
import type { FrameworkError } from "@fuguejs/framework";
import { GENERIC_SERVER_FAULT_MESSAGE } from "../../domain/host-error.js";
import type { RegisteredDag } from "../../domain/registry.js";
import { createCapturingAuditSink } from "./support/capturing-sinks.js";
import { identityDeploymentOf, GRAPH_CATALOG } from "./support/acceptance-world.js";
import { APPROVER, startedRunId } from "./support/hitl-fixtures.js";
import { TEAM_A_GROUP, buildHitlWorld } from "./support/hitl-world.js";
import { awaitStatus, eventually } from "./support/hitl-waits.js";
import { parseOrFail } from "./support/parse.js";
import { registeredDag } from "./support/hitl-dags.js";
import { storedRunRecord } from "./support/hitl-records.js";
import { useWorldScope } from "./support/world-scope.js";
import type { HitlWorld } from "./support/hitl-world.js";

/** Closes every world after its testcase (the shared world scope). */
const scope = useWorldScope();

/** The request field HitlWorld.startRun posts (`{ query }`), named by the rejection. */
const FIELD = "query";
const REJECTION = "No company matches the query";
const CANARY = "SECRET-CANARY-7f3a";
const INTERNAL_NODE = "internal-step";

/** The sync run route's and the HITL service's server-fault log lines. */
const SYNC_RUN_FAILED = "host: DAG run failed";
const DURABLE_RUN_FAILED = "hitl: run failed";

/** What a failing node returns: the caller's request refused on purpose, or a crash splicing internal state. */
const REJECTED: FrameworkError = frameworkError.requestRejected(INTERNAL_NODE, FIELD, REJECTION);
const CRASHED: FrameworkError = frameworkError.nodeCrash(INTERNAL_NODE, `upstream answered ${CANARY}`, { retriability: "non-retriable" });
/** Entra's code behind the rejection: the digits no caller-facing body may carry. */
const AADSTS = 700212;
/** What a delegated or app mint answers when Entra rejects the federated assertion: the cause carries Entra's code (#73). */
const FEDERATION_REJECTED: FrameworkError = {
  kind: "authority-unavailable",
  scope: "msgraph:sites.read",
  agentClientId: "fugue-agent-issue59",
  cause: federationRejectedCause("audience", parseAadstsCode(AADSTS)),
};

/** A node of the framework's own transform factory that fails with `error`. */
const failingNode = (error: FrameworkError) =>
  createTransformNode({ id: INTERNAL_NODE, inputSchema: z.unknown(), outputSchema: z.unknown(), transform: () => err(error) });

/** Sync: `$input` → the failing node. */
const syncDag = (id: string, error: FrameworkError): RegisteredDag =>
  registeredDag(
    id,
    defineDag({ id, nodes: { [INTERNAL_NODE]: failingNode(error) }, edges: [{ from: DAG_INPUT, to: INTERNAL_NODE }], outputNodeId: INTERNAL_NODE }),
    10_000,
  );

/** Durable: `$input` → review (gated) → the failing node, which runs only on the slice the approval resumes. */
const gatedDag = (id: string, error: FrameworkError): RegisteredDag => {
  const review = withHumanReview(
    createTransformNode({ id: "review", inputSchema: z.unknown(), outputSchema: z.unknown(), transform: (input: unknown) => ok(input) }),
    { prompt: "Approve the lookup?" },
  );
  const dag = defineDag({
    id,
    nodes: { review, [INTERNAL_NODE]: failingNode(error) },
    edges: [{ from: DAG_INPUT, to: "review" }, { from: "review", to: INTERNAL_NODE }],
    outputNodeId: INTERNAL_NODE,
  });
  return registeredDag(id, dag, 10_000);
};

const DAGS = {
  syncRejected: syncDag("issue59-sync-rejected", REJECTED),
  syncCrashed: syncDag("issue59-sync-crashed", CRASHED),
  durableRejected: gatedDag("issue59-durable-rejected", REJECTED),
  durableCrashed: gatedDag("issue59-durable-crashed", CRASHED),
  syncFederationRejected: syncDag("issue73-sync-federation-rejected", FEDERATION_REJECTED),
  durableFederationRejected: gatedDag("issue73-durable-federation-rejected", FEDERATION_REJECTED),
} as const;

const buildWorld = (): Promise<HitlWorld> =>
  buildHitlWorld(scope, {
    dags: Object.values(DAGS),
    catalog: GRAPH_CATALOG,
    deployment: identityDeploymentOf({ mappedDags: Object.values(DAGS).map((d) => d.id) }),
    env: { HITL_TEAM_CHANNELS: JSON.stringify({ [TEAM_A_GROUP]: "team-a" }) },
    audit: createCapturingAuditSink().sink,
    syncPath: "composed",
    runIdPrefix: "issue59-run",
  });

/** The worker's log lines carrying `msg`. */
const linesOf = (world: HitlWorld, msg: string) => world.logger.lines.filter((line) => line.msg === msg);

// ── Wire shapes, parsed (never cast) ─────────────────────────────────────────

/** A sync run's error body: no field beyond these. */
const syncErrorBody = z
  .object({ ok: z.literal(false), error: z.string(), message: z.string(), details: z.unknown().optional(), dagId: z.string(), runId: z.string() })
  .strict();

/** A failed run's view: its error block holds exactly a kind, a message and, for a settled answer, details. */
const failedView = z.object({
  ok: z.literal(true),
  data: z
    .object({ status: z.literal("failed"), error: z.object({ kind: z.string(), message: z.string(), details: z.unknown().optional() }).strict() })
    .passthrough(),
});

/** Start a durable run, approve it at its gate, and read its failed view once it settles: the run id, the body text and the error block. */
const approvedToFailure = async (world: HitlWorld, dag: RegisteredDag) => {
  const runId = startedRunId(await world.startRun(dag.id));
  await awaitStatus(world, runId, "suspended");
  expect((await world.approve(runId, APPROVER)).status).toBe(200);
  await awaitStatus(world, runId, "failed");
  const polled = await world.getRun(runId);
  return { runId, text: polled.text, error: parseOrFail(failedView, polled.json, `the failed view of run ${runId}`).data.error };
};

describe("issue #59: a failed run's disclosure through the real host path", () => {
  test(
    "a sync run whose node rejects the request answers 422 with the DAG's message and the field at fault, and logs no run failure",
    async () => {
      const world = await buildWorld();

      const answered = await world.startRun(DAGS.syncRejected.id);

      expect(answered.status).toBe(422);
      const body = parseOrFail(syncErrorBody, answered.json, "the 422 body");
      expect(body.error).toBe("request-rejected");
      expect(body.message).toBe(REJECTION);
      expect(body.details).toEqual({ field: FIELD });
      expect(linesOf(world, SYNC_RUN_FAILED)).toEqual([]);
    },
    60_000,
  );

  test(
    "a sync run whose node crashes answers 500 with the generic message and no details; the crash's detail reaches the operator log with the run id the body names",
    async () => {
      const world = await buildWorld();

      const answered = await world.startRun(DAGS.syncCrashed.id);

      expect(answered.status).toBe(500);
      const body = parseOrFail(syncErrorBody, answered.json, "the 500 body");
      expect(body).toEqual({ ok: false, error: "node-crash", message: GENERIC_SERVER_FAULT_MESSAGE, dagId: DAGS.syncCrashed.id, runId: body.runId });
      expect(answered.text).not.toContain(CANARY);
      expect(answered.text).not.toContain(INTERNAL_NODE);
      expect(linesOf(world, SYNC_RUN_FAILED)).toEqual([
        {
          level: "error",
          msg: SYNC_RUN_FAILED,
          data: { dagId: DAGS.syncCrashed.id, runId: body.runId, kind: "node-crash", detail: expect.stringContaining(CANARY) },
        },
      ]);
    },
    60_000,
  );

  test(
    "a durable run whose node rejects the request after approval polls failed with the DAG's message and the field at fault, and logs no run failure",
    async () => {
      const world = await buildWorld();

      const { error } = await approvedToFailure(world, DAGS.durableRejected);

      expect(error.kind).toBe("request-rejected");
      expect(error.message).toBe(REJECTION);
      expect(error.details).toEqual({ field: FIELD });
      expect(linesOf(world, DURABLE_RUN_FAILED)).toEqual([]);
    },
    60_000,
  );

  test(
    "a durable run whose node crashes after approval polls failed with the generic message; the crash's detail is logged once with the run id",
    async () => {
      const world = await buildWorld();

      const { runId, text, error } = await approvedToFailure(world, DAGS.durableCrashed);

      expect(error).toEqual({ kind: "node-crash", message: GENERIC_SERVER_FAULT_MESSAGE });
      expect(text).not.toContain(CANARY);
      expect(text).not.toContain(INTERNAL_NODE);
      expect(linesOf(world, DURABLE_RUN_FAILED)).toEqual([
        {
          level: "error",
          msg: DURABLE_RUN_FAILED,
          data: { runId, dagId: DAGS.durableCrashed.id, kind: "node-crash", detail: expect.stringContaining(CANARY) },
        },
      ]);
      // ADR-0131: whoever approved it hears that it failed, in the poll's words.
      await eventually("the failure notice is posted on every transport", async () => [world.bot.sent, world.webhook.posted].every((posts) => JSON.stringify(posts).includes("This run reached a review")));
      const told = world.notifications.filter((n) => n.kind === "run-failed");
      expect(told).toMatchObject([{ runId, dagId: DAGS.durableCrashed.id, ownerTeam: "team-a", error }]);
      expect(JSON.stringify([world.bot.sent, world.webhook.posted])).not.toContain(CANARY);
    },
    60_000,
  );

  test(
    "#73: a sync run failing federation-rejected with an AADSTS code answers 502 with the reason alone; the digits never reach the body",
    async () => {
      const world = await buildWorld();

      const answered = await world.startRun(DAGS.syncFederationRejected.id);

      expect(answered.status).toBe(502);
      const body = parseOrFail(syncErrorBody, answered.json, "the 502 body");
      expect(body.details).toEqual({ scope: "msgraph:sites.read", agentClientId: "fugue-agent-issue59", cause: { kind: "federation-rejected", reason: "audience" } });
      expect(answered.text).not.toContain(String(AADSTS));
    },
    60_000,
  );

  test(
    "#73: a durable run that failed federation-rejected keeps the AADSTS code in its stored failure, and no body that renders that failure (its view, a refused approve) shows the digits",
    async () => {
      const world = await buildWorld();

      const { runId, text, error } = await approvedToFailure(world, DAGS.durableFederationRejected);

      // The stored failure holds the code: the operator's, so the check below is not vacuous.
      expect(JSON.stringify(storedRunRecord(world, runId))).toContain(`"aadsts":${AADSTS}`);
      // GET /runs/:runId of the failed run: the reason, never the code.
      expect(error).toEqual({
        kind: "authority-unavailable",
        message: expect.stringContaining("the identity provider rejected the federation (audience)"),
        details: { scope: "msgraph:sites.read", agentClientId: "fugue-agent-issue59", cause: { kind: "federation-rejected", reason: "audience" } },
      });
      expect(text).not.toContain(String(AADSTS));
      // A decision posted to the failed run is refused naming its status only.
      const approved = await world.approve(runId, APPROVER);
      expect(approved.status).toBe(409);
      expect(approved.text).not.toContain(String(AADSTS));
    },
    60_000,
  );
});

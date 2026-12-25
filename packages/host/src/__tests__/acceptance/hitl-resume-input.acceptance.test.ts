/**
 * Issue #57 regression — a durable (HITL, queued) run keeps its DAG input on
 * every slice.
 *
 * The run enters at POST /dags/:id/run through the shared HITL world
 * (support/hitl-world.ts): proxyToWorker, the production run route, the
 * composed HITL run service and its queue worker, approved over
 * POST /runs/:runId/approve. The DAG reads `$input` under STRICT schemas at
 * both ends of the gate:
 *
 * - its ROOT is the gated node, so the first slice must hand it the posted
 *   body (a lost input fails the root with "input validation failed …
 *   expected object, received undefined", the symptom issue #57 reported);
 * - the node after the gate fans in `$input` and the gate's output, and runs
 *   only on the RESUMED slice (the gate suspends before it), so the resumed
 *   slice must hand it the same posted body.
 *
 * A durable run's input travels in the DAG machine context the run start
 * seeds (seedCheckpoint, under `$input`) and every slice re-persists and
 * resumes from; losing it at the seed or across a slice fails this test.
 * The completed run's output, read from GET /runs/:runId, echoes both reads.
 */

import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { DAG_INPUT, createTransformNode, defineDag, ok, withHumanReview } from "@fuguejs/framework";
import type { RegisteredDag } from "../../domain/registry.js";
import { createCapturingAuditSink } from "./support/capturing-sinks.js";
import { identityDeploymentOf, GRAPH_CATALOG } from "./support/acceptance-world.js";
import { APPROVER, startedRunId } from "./support/hitl-fixtures.js";
import { TEAM_A_GROUP, buildHitlWorld } from "./support/hitl-world.js";
import { eventually } from "./support/hitl-waits.js";
import { parseOrFail } from "./support/parse.js";
import { registeredDag } from "./support/hitl-dags.js";
import { useWorldScope } from "./support/world-scope.js";
import type { HitlWorld } from "./support/hitl-world.js";

/** Closes every world after its testcase (the shared world scope). */
const scope = useWorldScope();

const DAG_ID = "hitl-resume-input-dag";
const GATE = "review";
const AFTER_GATE = "echo";

/** The body HitlWorld.startRun posts for every run. */
const POSTED = { query: "acceptance" } as const;

/** The DAG input, strictly: undefined (or anything but the posted body's shape) fails the node's input validation. */
const queryInput = z.object({ query: z.string() }).strict();
const reviewedOutput = z.object({ reviewed: queryInput }).strict();

/** `$input` → review (gated, the root) → echo, with echo also fed `$input` directly: a keyed fan-in of both. */
const inputReadingDag = (): RegisteredDag => {
  const review = withHumanReview(
    createTransformNode({
      id: GATE,
      inputSchema: queryInput,
      outputSchema: reviewedOutput,
      transform: (input) => ok({ reviewed: input }),
    }),
    { prompt: "Approve the reviewed query?" },
  );
  const echo = createTransformNode({
    id: AFTER_GATE,
    inputSchema: z.object({ $input: queryInput, [GATE]: reviewedOutput }).strict(),
    outputSchema: z.object({ resumedWith: queryInput, reviewed: queryInput }).strict(),
    transform: (input) => ok({ resumedWith: input.$input, reviewed: input[GATE].reviewed }),
  });
  const dag = defineDag({
    id: DAG_ID,
    nodes: { [GATE]: review, [AFTER_GATE]: echo },
    edges: [
      { from: DAG_INPUT, to: GATE },
      { from: DAG_INPUT, to: AFTER_GATE },
      { from: GATE, to: AFTER_GATE },
    ],
    outputNodeId: AFTER_GATE,
  });
  return registeredDag(DAG_ID, dag, 10_000);
};

const buildWorld = (): Promise<HitlWorld> =>
  buildHitlWorld(scope, {
    dags: [inputReadingDag()],
    catalog: GRAPH_CATALOG,
    deployment: identityDeploymentOf({ mappedDags: [DAG_ID] }),
    env: { HITL_TEAM_CHANNELS: JSON.stringify({ [TEAM_A_GROUP]: "team-a" }) },
    audit: createCapturingAuditSink().sink,
    syncPath: "unreached",
    runIdPrefix: "issue57-run",
  });

// ── Wire shapes, parsed (never cast) ─────────────────────────────────────────

const runViewSchema = z.object({ ok: z.literal(true), data: z.object({ status: z.string() }).passthrough() });
const failedView = z.object({ status: z.literal("failed"), error: z.unknown() }).passthrough();
const suspendedView = z.object({ status: z.literal("suspended"), review: z.object({ nodeId: z.string() }).passthrough() }).passthrough();
const completedView = z.object({ status: z.literal("completed"), output: z.unknown() }).passthrough();

/**
 * Polls GET /runs/:runId until the run shows `status`, then parses that view
 * with `schema`. A run that fails instead fails the testcase at once, carrying
 * the run's error (issue #57's "input validation failed … received
 * undefined"), never after a timeout.
 */
const awaitView = async <V>(world: HitlWorld, runId: string, status: string, schema: z.ZodType<V>): Promise<V> => {
  let reached: V | undefined;
  await eventually(`run ${runId} is ${status}`, async () => {
    const polled = await world.getRun(runId);
    expect(polled.status).toBe(200);
    const view = parseOrFail(runViewSchema, polled.json, "the GET /runs/:runId view").data;
    const failed = failedView.safeParse(view);
    if (failed.success) throw new Error(`run ${runId} failed instead of reaching ${status}: ${JSON.stringify(failed.data.error)}`);
    if (view.status !== status) return false;
    reached = parseOrFail(schema, view, `the ${status} view of run ${runId}`);
    return true;
  });
  if (reached === undefined) throw new Error(`run ${runId} never reached ${status}`);
  return reached;
};

describe("issue #57: a durable run keeps its DAG input across slices", () => {
  test(
    "a gated ROOT reading $input strictly parks at its gate, and after an HTTP approval the node after the gate reads the same posted input on the resumed slice; the completed output echoes it exactly",
    async () => {
      const world = await buildWorld();
      const runId = startedRunId(await world.startRun(DAG_ID));

      const suspended = await awaitView(world, runId, "suspended", suspendedView);
      expect(suspended.review.nodeId).toBe(GATE);

      const approved = await world.approve(runId, APPROVER);
      expect(approved.status).toBe(200);

      const completed = await awaitView(world, runId, "completed", completedView);
      expect(completed.output).toEqual({ resumedWith: POSTED, reviewed: POSTED });
    },
    60_000,
  );
});

/** What a waiting run keeps in Redis outlives its review, through the composed host path (ADR-0137). */

import { expect, test } from "bun:test";
import { z } from "zod";
import { DAG_INPUT, createTransformNode, defineDag, ok, withHumanReview } from "@fuguejs/framework";
import { createCapturingAuditSink } from "./support/capturing-sinks.js";
import { identityDeploymentOf, GRAPH_CATALOG } from "./support/acceptance-world.js";
import { registeredDag } from "./support/hitl-dags.js";
import { startedRunId } from "./support/hitl-fixtures.js";
import { awaitStatus } from "./support/hitl-waits.js";
import { TEAM_A_GROUP, buildHitlWorld } from "./support/hitl-world.js";
import { useWorldScope } from "./support/world-scope.js";

const scope = useWorldScope();
const ID = "waits-for-review";
const REVIEW_WINDOW_SEC = 600;
const HALF_A_DAY_SEC = 43_200;

const dag = defineDag({
  id: ID,
  nodes: {
    review: withHumanReview(
      createTransformNode({ id: "review", inputSchema: z.unknown(), outputSchema: z.unknown(), transform: (input: unknown) => ok(input) }),
      { prompt: "Approve?" },
    ),
  },
  edges: [{ from: DAG_INPUT, to: "review" }],
  outputNodeId: "review",
});

test("a waiting run's record, checkpoint, open gate and card positions are kept long after its review closes", async () => {
  const world = await buildHitlWorld(scope, {
    dags: [registeredDag(ID, dag, 10_000)],
    catalog: GRAPH_CATALOG,
    deployment: identityDeploymentOf({ mappedDags: [ID] }),
    env: { HITL_TEAM_CHANNELS: JSON.stringify({ [TEAM_A_GROUP]: "team-a" }), HITL_RUN_TTL_SEC: String(REVIEW_WINDOW_SEC) },
    audit: createCapturingAuditSink().sink,
    syncPath: "composed",
    runIdPrefix: "expiry-run",
  });
  const runId = startedRunId(await world.startRun(ID));
  await awaitStatus(world, runId, "suspended");

  // The execution fence alone lives as long as one slice.
  const kept = world.storage.entries().map(({ key }) => key).filter((key) => key.includes(runId) && !key.includes(":hitl:exec:"));
  for (const kind of ["run", "ckpt", "pending", "bot:cards"]) expect(kept.some((key) => key.includes(`:hitl:${kind}:`))).toBe(true);
  for (const key of kept) expect([key, (world.storage.ttlSecOf(key) ?? 0) > REVIEW_WINDOW_SEC + HALF_A_DAY_SEC]).toEqual([key, true]);
}, 60_000);

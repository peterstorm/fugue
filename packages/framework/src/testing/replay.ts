// Replay a recorded run under a changed DAG (ADR-0121): the models are asked
// again where something changed, and nothing else outside is touched.

import "../checkpoint/capability.js";
import type { BackgroundResult } from "../dag-runtime/run-dag-stateful.js";
import type { HumanAction } from "../dag-runtime/types.js";
import { runDag } from "../executor/run-dag.js";
import { makeNodeContext } from "../shared/make-node-context.js";
import type { DagDef } from "../types/dag.js";
import { formatFrameworkError, type FrameworkError } from "../types/errors.js";
import { frameworkError } from "../types/error-factories.js";
import { runId, type NodeId } from "../types/ids.js";
import type { Logger, NodeContext, NodeContextInit } from "../types/node.js";
import type { NonEmptyString } from "../types/non-empty-string.js";
import { type Result, ok, err } from "../types/result.js";
import { inMemoryCheckpointer, replaceNodes, withNodes, type DagNode } from "./dag-under-test.js";
import { planReplay, sameValue, type NodePlan, type RecordedRun } from "./replay-plan.js";

export { parseRecordedRun, type RecordedRun } from "./replay-plan.js";

export interface ReplayScenario {
  readonly dag: DagDef;
  /**
   * What the nodes that run need: `llm`, and `prompts` for a registry prompt.
   * The kit provides `checkpointer`, and leaves out `cache`, which would answer
   * for the model.
   */
  readonly capabilities?: Omit<NonNullable<NodeContextInit["capabilities"]>, "checkpointer" | "cache">;
  /** Nodes to run for real whatever the recording says, with their tools, reads and effects. */
  readonly rerun?: readonly string[];
  /** The reviewer; approves everything by default. */
  readonly onHumanReview?: (req: {
    readonly nodeId: NodeId;
    readonly output: unknown;
    readonly prompt: NonEmptyString;
  }) => HumanAction | Promise<HumanAction>;
  /** Receives what the runtime and the nodes log. Silent by default. */
  readonly logger?: Logger;
}

/** One node of the replay; a mapped child's is `map.child`, for all items together. */
export interface ReplayedNode {
  readonly node: string;
  /** Its code ran, its model was asked, or the recorded output was used. */
  readonly answeredBy: "code" | "model" | "recording";
  /** Whether its input differs from the recorded run's; absent inside a map, whose items are not recorded. */
  readonly inputChanged?: boolean;
}

interface Replayed {
  /** Every node the replay reached and had an answer for, by name. */
  readonly nodes: readonly ReplayedNode[];
  /** Nodes whose recorded output was used although their input changed: it answers another question. */
  readonly outdated: readonly string[];
}

export type ReplayResult =
  | (Replayed & {
      readonly kind: "completed";
      readonly output: unknown;
      readonly recordedOutput: unknown;
      readonly sameOutput: boolean;
      /** What the DAG's own judges say of the new output; `null` when it has none. */
      readonly judgesPassed: boolean | null;
    })
  /** The replay needed an answer that the recording does not have. */
  | (Replayed & { readonly kind: "unrecorded"; readonly node: string; readonly reason: string })
  | (Replayed & { readonly kind: "failed"; readonly message: string });

type NodeRun = (input: unknown, ctx: NodeContext) => Promise<Result<unknown, FrameworkError>>;

/** What happened during one replay. */
const createLog = () => {
  const nodes = new Map<string, ReplayedNode>();
  const unanswered: { readonly node: string; readonly reason: string }[] = [];
  return {
    unanswered,
    /** A rerouted node or a map's child answers several times; one changed input or asked model decides. */
    note: (seen: ReplayedNode): void => {
      const before = nodes.get(seen.node);
      nodes.set(seen.node, {
        node: seen.node,
        answeredBy: before !== undefined && before.answeredBy !== "recording" ? before.answeredBy : seen.answeredBy,
        ...(seen.inputChanged === undefined ? {} : { inputChanged: seen.inputChanged || before?.inputChanged === true }),
      });
    },
    replayed: (): Replayed => {
      const all = [...nodes.values()].sort((a, b) => (a.node < b.node ? -1 : 1));
      return {
        nodes: all,
        outdated: all.filter(({ answeredBy, inputChanged }) => answeredBy === "recording" && inputChanged === true).map(({ node }) => node),
      };
    },
  };
};

type Log = ReturnType<typeof createLog>;

/** A node that runs, unless nothing about its model call changed. */
const askedNode = (node: Exclude<DagNode, { kind: "map" }>, plan: Extract<NodePlan, { mayRun: true }>, log: Log): DagNode => {
  const run = node.run as NodeRun;
  return {
    ...node,
    run: async (input: unknown, ctx: NodeContext) => {
      const kept = plan.kept(input);
      log.note({ node: node.id, answeredBy: kept === undefined ? plan.runsAs : "recording", inputChanged: plan.inputChanged(input) });
      return kept === undefined ? run(input, ctx) : ok(kept.output);
    },
  };
};

/** A stand-in for a node that may not run: it needs no capability and has no effect. */
const recordedNode = (node: DagNode, plan: Extract<NodePlan, { mayRun: false }>, log: Log): DagNode => ({
  id: node.id,
  kind: "fetch",
  inputSchema: node.inputSchema,
  outputSchema: node.outputSchema,
  requires: [],
  sideEffects: { kind: "none" },
  confidence: node.confidence,
  ...(node.humanReview === undefined ? {} : { humanReview: node.humanReview }),
  ...(node.kind !== "map" && node.isSource === true ? { isSource: true } : {}),
  run: async (input: unknown) => {
    const answer = plan.answer(input);
    if (answer.by === "nobody") {
      log.unanswered.push({ node: node.id, reason: answer.reason });
      return err(frameworkError.nodeCrash(node.id, `replay: ${answer.reason}`, { retriability: "non-retriable" }));
    }
    log.note({ node: node.id, answeredBy: "recording", inputChanged: plan.inputChanged(input) });
    return ok(answer.output);
  },
});

/** A map that runs, with each child's answers noted. */
const watchedChildren = (map: Extract<DagNode, { kind: "map" }>, log: Log): Result<DagNode, FrameworkError> => {
  const child = replaceNodes(map.mapping.child, (node) => {
    if (node.kind === "map") return node;
    const run = node.run as NodeRun;
    const answeredBy = node.llmBehaviour === undefined ? "code" : "model";
    return { ...node, run: (input: unknown, ctx: NodeContext) => {
      log.note({ node: `${map.id}.${node.id}`, answeredBy });
      return run(input, ctx);
    } };
  });
  return child.ok ? ok({ ...map, mapping: { ...map.mapping, child: child.value } }) : child;
};

const underPlan = (dag: DagDef, planOf: (node: DagNode) => NodePlan, log: Log): Result<DagDef, FrameworkError> => {
  const nodes: DagNode[] = [];
  for (const node of dag.nodes) {
    const plan = planOf(node);
    if (!plan.mayRun) {
      nodes.push(recordedNode(node, plan, log));
    } else if (node.kind !== "map") {
      nodes.push(askedNode(node, plan, log));
    } else {
      const watched = watchedChildren(node, log);
      if (!watched.ok) return watched;
      nodes.push(watched.value);
    }
  }
  return withNodes(dag, nodes);
};

/**
 * Run `recorded` again under a changed DAG and compare the outputs.
 *
 * Code runs again. A model is asked again when its settings, its prompt or its
 * input changed. Everything else that reaches outside, a read, a write or a tool
 * loop, answers from the recording and is never run, unless `rerun` names it.
 *
 * ```ts
 * const run = parseRecordedRun(readFileSync("runs/letter-1.json", "utf8"));
 * if (!run.ok) throw new Error(run.error);
 * const replay = await replayRun(run.value, { dag, capabilities: { llm, prompts } });
 * ```
 */
export const replayRun = async (recorded: RecordedRun, scenario: ReplayScenario): Promise<ReplayResult> => {
  const { dag, capabilities, rerun = [], onHumanReview: review = () => ({ kind: "approve" }) } = scenario;
  const log = createLog();
  const failed = (message: string): ReplayResult => ({ kind: "failed", message, ...log.replayed() });

  const unknown = rerun.filter((name) => !dag.nodes.some(({ id }) => id === name));
  if (unknown.length > 0) return failed(`rerun names no node of the DAG: ${unknown.join(", ")}`);
  const planned = underPlan(dag, planReplay(recorded, dag, capabilities?.prompts ?? null, new Set(rerun)), log);
  if (!planned.ok) return failed(formatFrameworkError(planned.error));

  const ctx = makeNodeContext({
    runId: runId("replay"),
    dagId: dag.id,
    logger: scenario.logger ?? { warn: () => {}, error: () => {} },
    capabilities: { ...capabilities, checkpointer: inMemoryCheckpointer() },
  });
  let judged: Promise<BackgroundResult> | undefined;
  const result = await runDag<unknown, unknown>(planned.value, recorded.input, ctx, {
    onHumanReview: async (req) => review(req),
    onBackground: (background) => { judged = background; },
    suppressRoutingWarnings: true,
  });

  const [missing] = log.unanswered;
  if (missing !== undefined) return { kind: "unrecorded", ...missing, ...log.replayed() };
  if (!result.ok) return failed(formatFrameworkError(result.error));
  const judges = (dag.evalJudges ?? []).length > 0 ? await judged : undefined;
  return {
    kind: "completed",
    output: result.value,
    recordedOutput: recorded.output,
    sameOutput: sameValue(result.value, recorded.output),
    judgesPassed: judges?.judgesPassed ?? null,
    ...log.replayed(),
  };
};

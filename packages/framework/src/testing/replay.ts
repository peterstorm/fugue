// Replay a recorded run under a changed DAG (ADR-0121): the models are asked
// again where something changed, and nothing else outside is touched.

import { match, P } from "ts-pattern";
import "../checkpoint/capability.js";
import type { BackgroundResult } from "../dag-runtime/run-dag-stateful.js";
import type { HumanAction } from "../dag-runtime/types.js";
import { runDag } from "../executor/run-dag.js";
import { makeNodeContext } from "../shared/make-node-context.js";
import type { DagDef } from "../types/dag.js";
import type { EvalJudgeResult } from "../types/eval-judge.js";
import { formatFrameworkError, type FrameworkError } from "../types/errors.js";
import { frameworkError } from "../types/error-factories.js";
import { safeErrorMessage } from "../types/safe-error.js";
import { resolveMappedItems } from "../types/map-width.js";
import { mapIndex } from "../types/map-index.js";
import { mappedChildNamespace } from "../shared/idempotency-key.js";
import { DAG_INPUT, runId, type NodeId } from "../types/ids.js";
import type { Logger, NodeContext, NodeContextInit } from "../types/node.js";
import type { NonEmptyString } from "../types/non-empty-string.js";
import { type Result, andThen, err, map as mapOk, ok, sequenceFirst } from "../types/result.js";
import { inMemoryCheckpointer, replaceNodes, withNodes, type DagNode } from "./dag-under-test.js";
import { planReplay, sameValue, type NodePlan, type RunRecording } from "./replay-plan.js";

export { parseRunRecording, type RunRecording } from "./replay-plan.js";

export interface ReplayScenario {
  readonly dag: DagDef;
  /**
   * What the nodes that run need: `llm`, and `prompts` for a registry prompt.
   * The kit provides `checkpointer`, and drops `cache`, which would answer for
   * the model.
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
  /** Every node the replay had an answer for or started, by name; the last to start may have failed. */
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
      /**
       * What the DAG's own judges say of the new output. `not-evaluated`: none
       * rejected it, but one could not judge it, and `judgeResults` says why.
       */
      readonly judges: "none" | "passed" | "failed" | "not-evaluated";
      readonly judgeResults: readonly EvalJudgeResult[];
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

type Planned<K extends NodePlan["kind"]> = Extract<NodePlan, { kind: K }>;

/** A node that runs, unless nothing about its model call changed. */
const askedNode = (plan: Planned<"run" | "ask">, log: Log): DagNode => {
  const { node } = plan;
  const run = node.run as NodeRun;
  return {
    ...node,
    run: async (input: unknown, ctx: NodeContext) => {
      const kept = plan.kind === "ask" ? plan.kept(input) : undefined;
      const runner = plan.kind === "ask" ? "model" : plan.runner;
      log.note({ node: node.id, answeredBy: kept === undefined ? runner : "recording", inputChanged: plan.inputChanged(input) });
      return kept === undefined ? run(input, ctx) : ok(kept.output);
    },
  };
};

/** A stand-in for a node that may not run: it needs no capability and has no effect. */
const recordedNode = ({ node, answer: answerFor, inputChanged }: Planned<"recorded">, log: Log): DagNode => ({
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
    const answer = answerFor(input);
    if (answer.by === "nobody") {
      log.unanswered.push({ node: node.id, reason: answer.reason });
      return err(frameworkError.nodeCrash(node.id, `replay: ${answer.reason}`, { retriability: "non-retriable" }));
    }
    log.note({ node: node.id, answeredBy: "recording", inputChanged: inputChanged(input) });
    return ok(answer.output);
  },
});

/** A map's child with each child node's answers noted. */
const watchedMapChild = (
  map: Planned<"run-items">["node"],
  runners: ReadonlyMap<string, "code" | "model">,
  log: Log,
): Result<DagDef, FrameworkError> =>
  replaceNodes(map.mapping.child, (node) => {
    const answeredBy = runners.get(node.id);
    if (node.kind === "map" || answeredBy === undefined) return node;
    const run = node.run as NodeRun;
    return { ...node, run: (input: unknown, ctx: NodeContext) => {
      log.note({ node: `${map.id}.${node.id}`, answeredBy });
      return run(input, ctx);
    } };
  });

/** A map that runs, with each child's answers noted. */
const watchedMap = ({ node: map, runners }: Planned<"run-items">, log: Log): Result<DagNode, FrameworkError> =>
  mapOk(watchedMapChild(map, runners, log), (child) => ({ ...map, mapping: { ...map.mapping, child } }));

/** Run one item of a pure-model map through its child DAG, with mapped identity. */
const runModelMapItem = async (
  plan: Planned<"map-model">,
  childDag: DagDef,
  index: number,
  item: unknown,
  ctx: NodeContext,
): Promise<Result<unknown, FrameworkError>> => {
  const { node: map } = plan;
  // Mirror a mapped run's child identity: its own DAG id and an item-scoped
  // namespace, so node/tool idempotency keys cannot collide across items.
  const childCtx: NodeContext = {
    ...ctx,
    dagId: childDag.id,
    idempotencyNamespace: mappedChildNamespace(
      { idempotencyNamespace: ctx.idempotencyNamespace, dagId: ctx.dagId },
      { mapNodeId: map.id, index: mapIndex(index) },
    ),
  };
  const childResult = await runDag<unknown, unknown>(childDag, item, childCtx, {
    suppressRoutingWarnings: true,
    onHumanReview: async () => ({ kind: "approve" as const }),
  });
  if (!childResult.ok) return childResult;
  const parsed = map.mapping.childOutputSchema.safeParse(childResult.value);
  if (!parsed.success) {
    return err(frameworkError.validation(
      map.id,
      `fan index ${index} produced an output the child schema rejects: ${parsed.error.message}`,
    ));
  }
  return ok(parsed.data);
};

/**
 * A pure-model map: keep the recorded answer when nothing changed, otherwise
 * run every item's child DAG so its models are asked again and noted.
 */
const modelMapNode = (plan: Planned<"map-model">, log: Log): Result<DagNode, FrameworkError> => {
  const { node: map } = plan;
  const child = watchedMapChild(map, plan.runners, log);
  if (!child.ok) return child;
  const childDag = child.value;
  return ok({
    id: map.id,
    kind: "fetch",
    inputSchema: map.inputSchema,
    outputSchema: map.outputSchema,
    requires: [],
    sideEffects: { kind: "none" },
    confidence: map.confidence,
    ...(map.humanReview === undefined ? {} : { humanReview: map.humanReview }),
    run: async (input: unknown, ctx: NodeContext) => {
      const kept = plan.kept(input);
      if (kept !== undefined) {
        log.note({ node: map.id, answeredBy: "recording", inputChanged: plan.inputChanged(input) });
        return ok(kept.output);
      }
      const resolved = resolveMappedItems(map.id, input, map.mapping.widthFrom, map.mapping.maxWidth);
      if (!resolved.ok) return resolved;
      const results: unknown[] = [];
      for (const [index, item] of resolved.value.items.entries()) {
        const itemResult = await runModelMapItem(plan, childDag, index, item, ctx);
        if (!itemResult.ok) return itemResult;
        results.push(itemResult.value);
      }
      try {
        return map.mapping.reduce(results);
      } catch (cause) {
        return err(frameworkError.nodeCrash(map.id, `map reducer threw: ${safeErrorMessage(cause)}`, {
          retriability: "non-retriable",
        }));
      }
    },
  });
};

const nodeUnderPlan = (plan: NodePlan, log: Log): Result<DagNode, FrameworkError> => match(plan)
  .returnType<Result<DagNode, FrameworkError>>()
  .with({ kind: P.union("run", "ask") }, (asked) => ok(askedNode(asked, log)))
  .with({ kind: "run-items" }, (items) => watchedMap(items, log))
  .with({ kind: "map-model" }, (model) => modelMapNode(model, log))
  .with({ kind: "recorded" }, (recorded) => ok(recordedNode(recorded, log)))
  .exhaustive();

/** The verdict of the judges that ran, a rejection first. */
const verdictOf = (dag: DagDef, background: BackgroundResult | undefined): "none" | "passed" | "failed" | "not-evaluated" => {
  if ((dag.evalJudges ?? []).length === 0) return "none";
  if (background?.judgesPassed === true) return "passed";
  return background?.meta.evalJudgeResults?.some(({ outcome }) => outcome === "failed") === true ? "failed" : "not-evaluated";
};

/**
 * Run `recording` again under a changed DAG and compare the outputs.
 *
 * Code runs again. A model is asked again when its settings, its prompt or its
 * input changed. Everything else that reaches outside, a read, a write or a tool
 * loop, answers from the recording and is never run, unless `rerun` names it.
 *
 * ```ts
 * const run = parseRunRecording(readFileSync("runs/letter-1.json", "utf8"));
 * if (!run.ok) throw new Error(run.error);
 * const replay = await replayRun(run.value, { dag, capabilities: { llm, prompts } });
 * ```
 */
export const replayRun = async (recording: RunRecording, scenario: ReplayScenario): Promise<ReplayResult> => {
  const { dag, capabilities, rerun = [], onHumanReview: review = () => ({ kind: "approve" }) } = scenario;
  const log = createLog();
  const failed = (message: string): ReplayResult => ({ kind: "failed", message, ...log.replayed() });

  const unknown = rerun.filter((name) => !dag.nodes.some(({ id }) => id === name));
  if (unknown.length > 0) return failed(`rerun names no node of the DAG: ${unknown.join(", ")}`);
  const planOf = planReplay(recording, dag, capabilities?.prompts ?? null, new Set(rerun));
  const planned = andThen(sequenceFirst(dag.nodes.map((node) => nodeUnderPlan(planOf(node), log))), (nodes) => withNodes(dag, nodes));
  if (!planned.ok) return failed(formatFrameworkError(planned.error));

  const ctx = makeNodeContext({
    runId: runId("replay"),
    dagId: dag.id,
    logger: scenario.logger ?? { warn: () => {}, error: () => {} },
    // A bag held in a variable type-checks with a cache in it.
    capabilities: { ...capabilities, cache: null, checkpointer: inMemoryCheckpointer() },
  });
  let judged: Promise<BackgroundResult> | undefined;
  const result = await runDag<unknown, unknown>(planned.value, recording.outputs.get(DAG_INPUT), ctx, {
    onHumanReview: async (req) => review(req),
    onBackground: (background) => { judged = background; },
    suppressRoutingWarnings: true,
  });

  const [missing] = log.unanswered;
  if (missing !== undefined) return { kind: "unrecorded", ...missing, ...log.replayed() };
  if (!result.ok) return failed(formatFrameworkError(result.error));
  const background = await judged;
  return {
    kind: "completed",
    output: result.value,
    recordedOutput: recording.output,
    sameOutput: sameValue(result.value, recording.output),
    judges: verdictOf(dag, background),
    judgeResults: background?.meta.evalJudgeResults ?? [],
    ...log.replayed(),
  };
};

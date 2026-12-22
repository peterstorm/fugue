// Who answers each node of a replay: its own code, its model, or the recording
// (ADR-0121). Pure: `replay.ts` runs the DAG with these answers.

import { behaviourManifest, llmByNode, type BehaviourManifest } from "../checkpoint/behaviour-manifest.js";
import { readStoredCheckpoint } from "../file/stored-checkpoint.js";
import { buildNodeInput } from "../shared/build-input.js";
import { computeIncomingByNode } from "../shared/topology.js";
import { deepJsonEqual, serializeValue } from "../state-machine/serialize.js";
import type { DagDef } from "../types/dag.js";
import type { LlmBehaviour } from "../types/llm-behaviour.js";
import type { PromptAccess } from "../types/node.js";
import { type Result, ok, err } from "../types/result.js";
import type { DagNode } from "./dag-under-test.js";

/** A completed run, read back from its checkpoint. */
export interface RecordedRun {
  readonly input: unknown;
  readonly output: unknown;
  /** Every node's output, and the run's input as `$input`. */
  readonly outputs: ReadonlyMap<string, unknown>;
  /** What the run last ran under; absent when the checkpoint has no comparable manifest. */
  readonly manifest: BehaviourManifest | undefined;
  /** Nodes whose settings changed while the run was parked, so which ones gave the output is not known. */
  readonly changedMidRun: ReadonlySet<string>;
}

/**
 * Read a completed run from its stored checkpoint: the `checkpoint.json` of the
 * file runtime, or the value the host keeps in Redis.
 */
export const parseRecordedRun = (text: string): Result<RecordedRun, string> => {
  const checkpoint = readStoredCheckpoint(text);
  if (!checkpoint.ok) return checkpoint;
  const { state, context } = checkpoint.value;
  if (state.kind !== "succeeded") return err(`is of a run that did not complete: it is ${state.kind}`);
  return ok({
    input: context.initialInput,
    output: state.output,
    outputs: context.outputs,
    manifest: context.__behaviourManifest,
    changedMidRun: new Set((context.__behaviourChanges ?? []).map(({ nodeId }) => nodeId)),
  });
};

/** What a node's own `run` reaches: nothing, a model, a model that can call tools, or something else outside. */
type Reach = "nothing" | "model" | "tools" | "outside";

const reachOf = (node: DagNode): Reach => {
  if (node.kind === "map") {
    const inside = node.mapping.child.nodes.map(reachOf);
    if (inside.some((reach) => reach === "tools" || reach === "outside")) return "outside";
    return inside.includes("model") ? "model" : "nothing";
  }
  if (node.llmBehaviour !== undefined) return node.llmBehaviour.settings().tools === "none" ? "model" : "tools";
  return node.sideEffects.kind === "none" ? "nothing" : "outside";
};

/** The recorded output, or why it cannot stand in. */
export type RecordedAnswer =
  | { readonly by: "recording"; readonly output: unknown }
  | { readonly by: "nobody"; readonly reason: string };

/** Who gives a node's output in the replay. */
export type NodePlan = {
  /** Whether `input` differs from what the recorded run gave the node. */
  readonly inputChanged: (input: unknown) => boolean;
} & (
  | {
      readonly mayRun: true;
      readonly runsAs: "code" | "model";
      /** The recorded output, when nothing about the model call changed. */
      readonly kept: (input: unknown) => { readonly output: unknown } | undefined;
    }
  | { readonly mayRun: false; readonly answer: (input: unknown) => RecordedAnswer }
);

export const sameValue = (a: unknown, b: unknown): boolean => deepJsonEqual(serializeValue(a), serializeValue(b));

/** An unknown setting is not the same as anything: the model is asked. */
const sameBehaviour = (recorded: LlmBehaviour | null | undefined, live: LlmBehaviour): boolean =>
  recorded != null && live.prompt !== null && sameValue(recorded, live);

/** The recorded output of a node that reaches outside belongs to what it reached then. */
const sameResource = (recorded: BehaviourManifest, live: BehaviourManifest, id: string): boolean => {
  const [was, is] = [recorded, live].map(({ nodes }) => nodes.find((node) => node.id === id));
  return was?.sideEffect === is?.sideEffect && was?.externalResource === is?.externalResource;
};

/**
 * Plan a replay of `recorded` under `dag`. A node in `rerun` runs whatever the
 * recording says.
 */
export const planReplay = (
  recorded: RecordedRun,
  dag: DagDef,
  prompts: PromptAccess | null,
  rerun: ReadonlySet<string>,
): ((node: DagNode) => NodePlan) => {
  const live = behaviourManifest(dag, prompts);
  const recordedLlm = new Map(recorded.manifest === undefined ? [] : llmByNode(recorded.manifest));
  const incoming = computeIncomingByNode(dag);

  /** Whether the node, a map's children included, asks its models what it asked them then. */
  const asksTheSame = ({ id }: DagNode): boolean =>
    !recorded.changedMidRun.has(id)
    && llmByNode({ ...live, nodes: live.nodes.filter((node) => node.id === id) })
      .every(([name, llm]) => llm === null || sameBehaviour(recordedLlm.get(name), llm));

  const inputChangedFor = (node: DagNode) => (input: unknown): boolean => {
    const then = buildNodeInput(recorded.outputs, incoming.get(node.id) ?? { required: [], optional: [] }, node.id);
    const parsed = then.ok ? node.inputSchema.safeParse(then.value) : undefined;
    return !sameValue(parsed?.data, input);
  };

  const outsideAnswer = (node: DagNode): RecordedAnswer => {
    if (!recorded.outputs.has(node.id)) return { by: "nobody", reason: "the recorded run did not run it" };
    if (recorded.manifest !== undefined && !sameResource(recorded.manifest, live, node.id)) {
      return { by: "nobody", reason: "it reaches another resource than in the recorded run" };
    }
    return asksTheSame(node)
      ? { by: "recording", output: recorded.outputs.get(node.id) }
      : { by: "nobody", reason: "a model in it changed, and running it again would repeat its tools, reads or effects" };
  };

  return (node) => {
    const reach = reachOf(node);
    const inputChanged = inputChangedFor(node);
    const recordedOutput = { output: recorded.outputs.get(node.id) };
    const askedBefore = recorded.outputs.has(node.id) && asksTheSame(node);
    const kept = (input: unknown) => (askedBefore && !inputChanged(input) ? recordedOutput : undefined);
    const runsAs = reach === "model" || reach === "tools" ? "model" : "code";
    if (rerun.has(node.id) || reach === "nothing") return { mayRun: true, inputChanged, runsAs, kept: () => undefined };
    if (reach === "model") return { mayRun: true, inputChanged, runsAs, kept };
    return {
      mayRun: false,
      inputChanged,
      answer: reach === "outside" ? () => outsideAnswer(node) : (input) => {
        const found = kept(input);
        return found === undefined
          ? { by: "nobody", reason: "its model or input changed, and asking the model again can call its tools for real" }
          : { by: "recording", ...found };
      },
    };
  };
};

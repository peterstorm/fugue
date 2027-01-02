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
import type { DagNode, LeafNode, MapNode } from "./dag-under-test.js";

/** A completed run, read back from its checkpoint. */
export interface RunRecording {
  readonly output: unknown;
  /** Every node's output, and the run's input as `$input`. */
  readonly outputs: ReadonlyMap<string, unknown>;
  /** What the run last ran under; absent when the checkpoint has no comparable manifest. */
  readonly manifest: BehaviourManifest | undefined;
  /** Nodes that changed while the run was parked, so it is not known whether the old or the new settings gave their output. */
  readonly changedMidRun: ReadonlySet<string>;
}

/**
 * Read a completed run from its stored checkpoint: the `checkpoint.json` of the
 * file runtime, or the value the host keeps in Redis.
 */
export const parseRunRecording = (text: string): Result<RunRecording, string> => {
  const checkpoint = readStoredCheckpoint(text);
  if (!checkpoint.ok) return checkpoint;
  const { state, context } = checkpoint.value;
  if (state.kind !== "succeeded") return err(`is of a run that did not complete: it is ${state.kind}`);
  return ok({
    output: state.output,
    outputs: context.outputs,
    manifest: context.__behaviourManifest,
    changedMidRun: new Set((context.__behaviourChanges ?? []).map(({ nodeId }) => nodeId)),
  });
};

/** What a node's own `run` reaches: nothing, a model, a model that can call tools, or something else outside. */
type Reach = "nothing" | "model" | "tools" | "outside";

/**
 * A declared read or write is outside even when the node also asks a model. An
 * external call that declares its model is taken to be that call.
 */
const reachOf = (node: DagNode): Reach => {
  if (node.kind === "map") {
    const inside = node.mapping.child.nodes.map(reachOf);
    if (inside.some((reach) => reach === "tools" || reach === "outside")) return "outside";
    return inside.includes("model") ? "model" : "nothing";
  }
  const { sideEffects, llmBehaviour } = node;
  if (sideEffects.kind === "reads" || sideEffects.kind === "writes") return "outside";
  if (llmBehaviour !== undefined) return llmBehaviour.settings().tools === "none" ? "model" : "tools";
  return sideEffects.kind === "none" ? "nothing" : "outside";
};

/** Who answers when a node's own `run` is called. */
type Runner = "code" | "model";

const runnerOf = (node: DagNode): Runner => (node.kind !== "map" && node.llmBehaviour !== undefined ? "model" : "code");

/** The recorded output, or why it cannot stand in. */
export type RecordedAnswer =
  | { readonly by: "recording"; readonly output: unknown }
  | { readonly by: "nobody"; readonly reason: string };

/** Whether `input` differs from what the recorded run gave the node. */
type InputChanged = (input: unknown) => boolean;

/** Who gives a node's output in the replay. Each plan holds the node it can be carried out on. */
export type NodePlan =
  | { readonly kind: "run"; readonly node: LeafNode; readonly runner: Runner; readonly inputChanged: InputChanged }
  /** The model is asked, unless `kept` has the recorded output of the same call. */
  | { readonly kind: "ask"; readonly node: LeafNode; readonly kept: (input: unknown) => { readonly output: unknown } | undefined; readonly inputChanged: InputChanged }
  /** A map whose child only asks models: kept when unchanged, otherwise its models run again. */
  | {
      readonly kind: "map-model";
      readonly node: MapNode;
      readonly kept: (input: unknown) => { readonly output: unknown } | undefined;
      readonly inputChanged: InputChanged;
      readonly runners: ReadonlyMap<string, Runner>;
    }
  /** A map runs its child for every item: the items are not recorded. */
  | { readonly kind: "run-items"; readonly node: MapNode; readonly runners: ReadonlyMap<string, Runner> }
  /** The node's own `run` is never called. */
  | { readonly kind: "recorded"; readonly node: DagNode; readonly answer: (input: unknown) => RecordedAnswer; readonly inputChanged: InputChanged };

export const sameValue = (a: unknown, b: unknown): boolean => deepJsonEqual(serializeValue(a), serializeValue(b));

/** An unknown setting is not the same as anything: the model is asked. */
const sameBehaviour = (recorded: LlmBehaviour | null | undefined, live: LlmBehaviour): boolean =>
  recorded != null && live.prompt !== null && sameValue(recorded, live);

/**
 * What a recorded output of a node that reaches outside belongs to: what it
 * reached, and for a map every step of its child. The width limit only caps a fan.
 */
const reachedBy = ({ nodes }: BehaviourManifest, id: string) => {
  const node = nodes.find((candidate) => candidate.id === id);
  if (node === undefined) return null;
  const { sideEffect, externalResource, map } = node;
  return { sideEffect, externalResource, map: map === null ? null : { ...map, maxWidth: 0 } };
};

/** What `dag` would do differently from the recorded run, node by node. */
const compareWith = (recording: RunRecording, dag: DagDef, prompts: PromptAccess | null) => {
  const { outputs, manifest, changedMidRun } = recording;
  const live = behaviourManifest(dag, prompts);
  const recordedLlm = new Map(manifest === undefined ? [] : llmByNode(manifest));
  const incoming = computeIncomingByNode(dag);

  /** Whether the node, a map's children included, asks its models what it asked them then. */
  const asksTheSame = ({ id }: DagNode): boolean =>
    llmByNode({ ...live, nodes: live.nodes.filter((node) => node.id === id) })
      .every(([name, llm]) => llm === null || sameBehaviour(recordedLlm.get(name), llm));

  const inputChangedFor = (node: DagNode): InputChanged => (input) => {
    const then = buildNodeInput(outputs, incoming.get(node.id) ?? { required: [], optional: [] }, node.id);
    if (!then.ok) {
      void then.error;
      return true;
    }
    const parsed = node.inputSchema.safeParse(then.value);
    // A recorded input the current schema refuses is not known to equal `input`;
    // two `undefined` values must not report unchanged just because the parse failed.
    if (!parsed.success) {
      void parsed.error;
      return true;
    }
    return !sameValue(parsed.data, input);
  };

  /** Why the recorded output of a node that reaches outside cannot stand in, if it cannot. */
  const outsideProblem = (node: DagNode): string | undefined => {
    if (!outputs.has(node.id)) return "the recorded run did not run it";
    if (changedMidRun.has(node.id)) return "it changed while the recorded run was parked";
    if (manifest === undefined) return "the recording does not say what it reached";
    if (!sameValue(reachedBy(manifest, node.id), reachedBy(live, node.id))) {
      return node.kind === "map" ? "a step inside the map changed, and its items are not recorded" : "it reaches another resource than in the recorded run";
    }
    return asksTheSame(node) ? undefined : "its model changed, and running it again would repeat its reads or effects";
  };

  /** The recorded output of a model call that is the same now. */
  const keptFor = (node: DagNode, inputChanged: InputChanged) => {
    const askedBefore = outputs.has(node.id) && !changedMidRun.has(node.id) && asksTheSame(node);
    return (input: unknown) => (askedBefore && !inputChanged(input) ? { output: outputs.get(node.id) } : undefined);
  };

  return { inputChangedFor, outsideProblem, keptFor };
};

/**
 * Plan a replay of `recording` under `dag`. A node in `rerun` runs whatever the
 * recording says.
 */
export const planReplay = (
  recording: RunRecording,
  dag: DagDef,
  prompts: PromptAccess | null,
  rerun: ReadonlySet<string>,
): ((node: DagNode) => NodePlan) => {
  const { inputChangedFor, outsideProblem, keptFor } = compareWith(recording, dag, prompts);

  const outsideAnswer = (node: DagNode) => (): RecordedAnswer => {
    const reason = outsideProblem(node);
    return reason === undefined ? { by: "recording", output: recording.outputs.get(node.id) } : { by: "nobody", reason };
  };

  const toolsAnswer = (node: DagNode, inputChanged: InputChanged) => {
    const kept = keptFor(node, inputChanged);
    return (input: unknown): RecordedAnswer => {
      const found = kept(input);
      return found === undefined
        ? { by: "nobody", reason: "its model or input changed, and asking the model again can call its tools for real" }
        : { by: "recording", ...found };
    };
  };

  return (node) => {
    const reach = rerun.has(node.id) ? "nothing" : reachOf(node);
    const inputChanged = inputChangedFor(node);
    if (reach === "outside") return { kind: "recorded", node, inputChanged, answer: outsideAnswer(node) };
    if (reach === "tools") return { kind: "recorded", node, inputChanged, answer: toolsAnswer(node, inputChanged) };
    if (node.kind === "map") {
      const runners = new Map(node.mapping.child.nodes.map((child) => [child.id, runnerOf(child)]));
      return reach === "model"
        ? { kind: "map-model", node, inputChanged, kept: keptFor(node, inputChanged), runners }
        : { kind: "run-items", node, runners };
    }
    return reach === "model"
      ? { kind: "ask", node, inputChanged, kept: keptFor(node, inputChanged) }
      : { kind: "run", node, inputChanged, runner: runnerOf(node) };
  };
};

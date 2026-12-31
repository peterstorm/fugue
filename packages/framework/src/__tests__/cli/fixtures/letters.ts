// Fixture: one DAG in many versions, for `fugue diff`. draft (gated) -> polish (LLM), or the gate on polish.

import { z } from "zod";
import { DAG_INPUT, createLlmNode, createTransformNode, defineDagFromArray, ok, withHumanReview } from "../../../index.js";
import type { DagDef } from "../../../index.js";

const text = z.object({ text: z.string() });

export interface LettersVersion {
  readonly id?: string;
  readonly model?: string;
  readonly question?: string;
  readonly gated?: boolean;
  readonly gate?: "draft" | "polish";
  readonly minLength?: number;
  readonly description?: string;
  readonly audited?: boolean;
  readonly retries?: number;
}

export const letters = (version: LettersVersion = {}): DagDef => {
  const { id = "letters", model = "m1", question = "Send it?", gated = true, gate = "draft", minLength = 0, description = "The text", audited = false, retries } = version;
  const draft = createTransformNode({
    id: "draft", inputSchema: text, outputSchema: z.object({ text: z.string().min(minLength) }), transform: (v) => ok(v),
  });
  const polish = createLlmNode({
    id: "polish", inputSchema: text, promptName: "polish", model, buildInput: () => ({}),
    outputSchema: z.object({ text: z.string().describe(description) }),
  });
  const reviewed = (node: unknown) => withHumanReview(node as DagDef["nodes"][number], { prompt: question });
  return defineDagFromArray({
    id,
    nodes: [
      gated && gate === "draft" ? reviewed(draft) : draft,
      gated && gate === "polish" ? reviewed(polish) : polish,
      ...(audited ? [createTransformNode({ id: "audit", inputSchema: text, outputSchema: text, transform: (v) => ok(v) })] : []),
    ] as never,
    edges: [{ from: DAG_INPUT, to: "draft" }, { from: "draft", to: "polish" }, ...(audited ? [{ from: "polish", to: "audit" }] : [])],
    outputNodeId: "polish",
    ...(retries === undefined ? {} : { retryLimits: { draft: retries } }),
  });
};

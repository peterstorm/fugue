// Observability smoke DAG — one real LLM call, so a run produces the spans and
// domain events worth looking at in MLflow and Azure AI Foundry.
//
// Topology (linear): classify[llm] → route[transform]
//   - `classify` asks the model to triage a support message (an LLM span with
//                `gen_ai.*` token usage and `ai.llm.cost_usd`).
//   - `route`    maps the triage onto a queue (a plain chain span).
// See ../../../README.md.

import { z } from "zod";
import { createLlmNode, createTransformNode, defineLinearDag, ok } from "@fuguejs/framework";
import type { DagRegistration } from "@fuguejs/host/contract";

const InputSchema = z.object({ message: z.string().min(1) });

const TriageSchema = z.object({
  category: z.enum(["billing", "technical", "account", "other"]),
  urgency: z.enum(["low", "medium", "high"]),
  summary: z.string(),
});

const RoutedSchema = TriageSchema.extend({ queue: z.string() });

const classify = createLlmNode({
  id: "classify",
  inputSchema: InputSchema,
  outputSchema: TriageSchema,
  promptName: "triage",
  model: "gpt-4o-mini",
  buildInput: (input) => ({ message: input.message }),
});

const route = createTransformNode({
  id: "route",
  inputSchema: TriageSchema,
  outputSchema: RoutedSchema,
  transform: (triage) =>
    ok({ ...triage, queue: triage.urgency === "high" ? `${triage.category}-priority` : triage.category }),
});

const dag = defineLinearDag({ id: "observability-triage", nodes: [classify, route] });

const registration: DagRegistration = {
  dag,
  inputSchema: InputSchema,
  meta: { description: "Triage a support message with one LLM call, for observability checks.", version: "1.0.0" },
};

export default registration;

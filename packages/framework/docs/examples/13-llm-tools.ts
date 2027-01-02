// Example: an LLM tool that acts outside declares its side effects and key.
//
// A tool loop is one node: if the loop is retried, everything its tools did is
// done again. A tool with an effect therefore declares `sideEffects` just like
// a node. `tool()` gives its `run` the scoped `ctx.idempotencyKey`; forward it
// to the provider (for example as an `Idempotency-Key` header) so a repeat is
// deduplicated. Leave free text out of the key — the model can reword it.

import { z } from "zod";
import {
  createLlmWithToolsNode,
  defineLinearDag,
  resourceName,
  tool,
} from "@fuguejs/framework";
import type { DagRegistration } from "@fuguejs/host/contract";

const InputSchema = z.object({ orderId: z.string(), reason: z.string() });
const RefundSchema = z.object({ refundId: z.string() });

const refundOrder = tool({
  name: "refund_order",
  description: "Refund an order in full. Call once per order; the provider deduplicates on the key.",
  inputSchema: z.object({ orderId: z.string() }),
  outputSchema: z.object({ refundId: z.string() }),
  sideEffects: {
    kind: "external-call",
    resource: resourceName("psp:refunds"),
    idempotencyKey: ({ orderId }) => orderId,
  },
  run: async ({ orderId }, ctx) => {
    // Replace with your payment provider call, sending ctx.idempotencyKey.
    return { refundId: `${orderId}:${ctx.idempotencyKey.slice(0, 8)}` };
  },
});

const refundNode = createLlmWithToolsNode({
  id: "refund-with-tools",
  inputSchema: InputSchema,
  outputSchema: RefundSchema,
  model: "claude-sonnet-4-6",
  tools: [refundOrder],
  buildUser: (input) => `Refund order ${input.orderId} because: ${input.reason}`,
});

const dag = defineLinearDag({
  id: "llm-tools-refund",
  nodes: [refundNode],
});

const registration: DagRegistration = {
  dag,
  inputSchema: InputSchema,
  meta: {
    description: "LLM tool loop: the model calls a tool whose external effect carries an idempotency key.",
    version: "1.0.0",
  },
};

export default registration;

// Example: an effect that may run twice declares an idempotency key.
//
// A node with `writes` or `external-call` side effects must say what a repeat
// does: either give `safeToRepeat` or provide `idempotencyKey`. The framework
// derives `ctx.idempotencyKey` from that function, scoped to the tenant, DAG,
// node and map item, and passes it to the node. Send it to the receiving system
// so a retry or crash-resume deduplicates on the same key.

import { z } from "zod";
import {
  createFetchNode,
  defineLinearDag,
  resourceName,
} from "@fuguejs/framework";
import type { DagRegistration } from "@fuguejs/host/contract";

const InputSchema = z.object({
  invoiceId: z.string(),
  amountCents: z.number().int().nonnegative(),
});
const ReceiptSchema = z.object({ chargeId: z.string() });

const chargeCustomer = createFetchNode({
  id: "charge-customer",
  inputSchema: InputSchema,
  outputSchema: ReceiptSchema,
  requires: ["http"] as const,
  sideEffects: {
    kind: "external-call",
    resource: resourceName("payments:charges"),
    // Name the command, not the attempt: no clock and no random value.
    idempotencyKey: (input) => `charge:${input.invoiceId}`,
  },
  fetch: async (input, ctx) =>
    ctx.http.post(
      "https://payments.example.com/charges",
      { invoiceId: input.invoiceId, amountCents: input.amountCents },
      {
        schema: ReceiptSchema,
        headers: { "Idempotency-Key": ctx.idempotencyKey },
        timeoutMs: 5_000,
      },
    ),
});

const dag = defineLinearDag({
  id: "charge-invoice",
  nodes: [chargeCustomer],
});

const registration: DagRegistration = {
  dag,
  inputSchema: InputSchema,
  meta: {
    description: "Effect: charge an invoice over HTTP, forwarding the scoped idempotency key.",
    version: "1.0.0",
  },
};

export default registration;

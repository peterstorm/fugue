// The guide's crash-matrix example, run as it is printed: a reader copies it, so
// it has to fail for the faults the guide says it finds.

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { createFetchNode, defineLinearDag, ok, resourceName } from "../index.js";
import * as testing from "../testing.js";
import type { DagDef } from "../types/dag.js";

const guide = readFileSync(join(__dirname, "../../docs/llm-dag-authoring.md"), "utf8");
const example = /```ts\n(import \{ expect, it \} from "bun:test";\n[^]*?)```/.exec(guide)?.[1];

/** Run the example's one test against `dag`. */
const runExample = async (dag: DagDef): Promise<void> => {
  if (example === undefined) throw new Error("the guide has no crash-matrix example");
  const code = new Bun.Transpiler({ loader: "ts" }).transformSync(example.replace(/^import .*$/gm, ""));
  let body: (() => Promise<void>) | undefined;
  const names = { expect, it: (_name: string, run: () => Promise<void>) => { body = run; }, ok, dag, ...testing };
  new Function(...Object.keys(names), code)(...Object.values(names));
  if (body === undefined) throw new Error("the example registers no test");
  await body();
};

const Receipt = z.object({ receiptId: z.string() });
type Effect = { readonly idempotencyKey: (input: { invoiceId: string }) => string } | { readonly safeToRepeat: string };

const charging = (effect: Effect, headers: (key: string | undefined) => Record<string, string>): DagDef => defineLinearDag({
  id: "bill",
  nodes: [createFetchNode({
    id: "charge-customer", inputSchema: z.object({ invoiceId: z.string(), amount: z.number() }), outputSchema: Receipt,
    requires: ["http"] as const,
    sideEffects: { kind: "external-call", resource: resourceName("payments:charges"), ...effect },
    fetch: async (input, ctx) => ctx.http.post("https://payments.example.com/charges", { amount: input.amount }, {
      schema: Receipt, headers: headers((ctx as { idempotencyKey?: string }).idempotencyKey),
    }),
  })],
});
const byInvoice: Effect = { idempotencyKey: ({ invoiceId }) => `charge:${invoiceId}` };

describe("the crash-matrix example in the guide", () => {
  it("passes for a node that sends its key", async () => {
    await runExample(charging(byInvoice, (key) => ({ "Idempotency-Key": key! })));
  });

  it.each([
    ["reads its key and does not send it", charging(byInvoice, () => ({}))],
    ["is wrongly declared safe to repeat", charging({ safeToRepeat: "it is only a charge" }, () => ({}))],
  ])("fails for a node that %s", async (_fault, dag) => {
    await expect(runExample(dag)).rejects.toThrow("check-failed");
  });
});

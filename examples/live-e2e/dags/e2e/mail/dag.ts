// Live e2e DAG: one node sends a mail through the brokered `msgraph:mail.send`
// capability, as the mail agent's own Entra identity. A tenant without Exchange
// answers the send with a Graph refusal; the acquisition before it is what the
// test proves.

import { z } from "zod";
import { createFetchNode, defineLinearDag, err, nodeId } from "@fuguejs/framework";
import type { DagRegistration } from "@fuguejs/host/contract";
import { operationOf } from "../../../capability-handle.js";

const InputSchema = z.object({ from: z.string().min(1), to: z.string().min(1) });
const ReceiptSchema = z.object({ messageId: z.string() });

type Message = { readonly from: string; readonly to: string; readonly subject: string; readonly body: string };

const sendMail = createFetchNode({
  id: "send-mail",
  inputSchema: InputSchema,
  outputSchema: ReceiptSchema,
  requires: ["msgraph:mail.send"] as const,
  fetch: async (input, ctx) => {
    const send = operationOf<Message, z.infer<typeof ReceiptSchema>>(ctx, "msgraph:mail.send", "sendMail");
    if (send === undefined) return err({ kind: "validation", nodeId: nodeId("send-mail"), message: "no msgraph:mail.send handle in the node context" });
    return send({ from: input.from, to: input.to, subject: "fugue live e2e", body: "Sent by the fugue live e2e mail agent." });
  },
});

const registration: DagRegistration = {
  dag: defineLinearDag({ id: "e2e-mail", nodes: [sendMail] }),
  inputSchema: InputSchema,
  meta: { description: "Live e2e: send a mail through msgraph:mail.send.", version: "1.0.0" },
};

export default registration;

// A review with a deadline of its own (ADR-0144): nobody decides within three seconds, so the run ends.

import { z } from "zod";
import { createHumanReviewNode, defineLinearDag } from "@fuguejs/framework";
import type { DagRegistration } from "@fuguejs/host/contract";

const OfferSchema = z.object({ offer: z.string() });

const registration: DagRegistration = {
  dag: defineLinearDag({
    id: "hurried-demo",
    nodes: [createHumanReviewNode({ id: "review", schema: OfferSchema, prompt: "Take this offer? It is gone in three seconds.", decideWithinMs: 3_000 })],
  }),
  inputSchema: OfferSchema,
  meta: { description: "A review that ends its run when nobody decides within three seconds (ADR-0144).", version: "1.0.0" },
};

export default registration;

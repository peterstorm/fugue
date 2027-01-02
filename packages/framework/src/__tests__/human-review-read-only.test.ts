// Read-only output fields on a human-review gate (#239): approve-with-edit may
// edit the output but must not change a field the DAG declared immutable.

import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { defineDag } from "../executor/define-dag.js";
import { runDag } from "../executor/run-dag.js";
import { withHumanReview } from "../nodes/human-review.js";
import { createTransformNode } from "../nodes/transform.js";
import { ok } from "../types/result.js";
import { DAG_INPUT } from "../types/ids.js";
import { nonEmptyString } from "../types/non-empty-string.js";
import { testNodeContext } from "./_context-factories.js";

const CallSchema = z.object({
  accountManager: z.string(),
  callDate: z.string(),
  notShown: z.boolean(),
  summary: z.string(),
});

const callDag = (readOnlyFields?: readonly string[]) => {
  const base = createTransformNode({
    id: "call",
    inputSchema: z.unknown(),
    outputSchema: CallSchema,
    transform: () => ok({ accountManager: "alice", callDate: "2027-01-02", notShown: false, summary: "draft" }),
  });
  const call = readOnlyFields === undefined
    ? { ...base, humanReview: { prompt: nonEmptyString("Review the call") } }
    : withHumanReview(base, { prompt: "Review the call", readOnlyFields });
  const sink = createTransformNode({
    id: "sink",
    inputSchema: CallSchema,
    outputSchema: CallSchema,
    transform: (input) => ok(input),
  });
  return defineDag({
    id: "call-list",
    nodes: { call, sink },
    edges: [{ from: DAG_INPUT, to: "call" }, { from: "call", to: "sink" }],
    outputNodeId: "sink",
  });
};

const edit = (newOutput: unknown) =>
  runDag(callDag(["accountManager", "callDate", "notShown"]), null, testNodeContext(), {
    onHumanReview: async () => ({ kind: "approve-with-edit", newOutput }),
  });

describe("human-review readOnlyFields", () => {
  it("accepts an edit that changes only a writable field", async () => {
    const result = await edit({ accountManager: "alice", callDate: "2027-01-02", notShown: false, summary: "polished" });
    expect(result.ok).toBe(true);
    if (result.ok) expect((result.value as { summary: string }).summary).toBe("polished");
  });

  it.each(["accountManager", "callDate", "notShown"] as const)("refuses an edit that changes %s", async (field) => {
    const changed = {
      accountManager: "alice",
      callDate: "2027-01-02",
      notShown: false,
      summary: "polished",
      [field]: field === "notShown" ? true : "tampered",
    };
    const result = await edit(changed);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatchObject({
        kind: "validation",
        nodeId: "call",
        message: expect.stringContaining(`read-only field '${field}'`),
      });
    }
  });

  it("allows the edit when no readOnlyFields are declared", async () => {
    const result = await runDag(callDag(), null, testNodeContext(), {
      onHumanReview: async () => ({
        kind: "approve-with-edit",
        newOutput: { accountManager: "bob", callDate: "2027-01-02", notShown: true, summary: "changed" },
      }),
    });
    expect(result.ok).toBe(true);
  });

  it("refuses a non-array or blank readOnlyFields at construction", () => {
    const node = createTransformNode({
      id: "call",
      inputSchema: z.unknown(),
      outputSchema: CallSchema,
      transform: () => ok({ accountManager: "alice", callDate: "2027-01-02", notShown: false, summary: "draft" }),
    });
    expect(() => withHumanReview(node, { prompt: "Review", readOnlyFields: "accountManager" as unknown as readonly string[] })).toThrow(/array/);
    expect(() => withHumanReview(node, { prompt: "Review", readOnlyFields: [""] })).toThrow(/non-empty/);
  });

  it("trims and deduplicates declared field names", async () => {
    const result = await runDag(callDag([" summary ", "notShown", "summary"]), null, testNodeContext(), {
      onHumanReview: async () => ({ kind: "approve-with-edit", newOutput: { accountManager: "alice", callDate: "2027-01-02", notShown: false, summary: "changed" } }),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatchObject({ kind: "validation", message: expect.stringContaining("read-only field 'summary'") });
  });
});

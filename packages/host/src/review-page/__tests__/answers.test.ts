import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { outputTextOf, rejectionOf, reviewOf, typedReasonOf } from "../answers.js";

describe("outputTextOf", () => {
  it("shows text as written and anything else as indented JSON", () => {
    expect(outputTextOf("Hi,\n\nbye")).toBe("Hi,\n\nbye");
    expect(outputTextOf({ a: [1] })).toBe('{\n  "a": [\n    1\n  ]\n}');
    expect(outputTextOf(null)).toBe("null");
  });
});

describe("rejectionOf", () => {
  it.each(["", " ", "\n\t "])("nothing typed (%j) is no rejection", (typed) => {
    expect(rejectionOf(typed)).toBeUndefined();
  });

  it("property: a rejection's reason is what was typed, without the space around it, and parses to itself", async () => {
    await fc.assert(fc.property(fc.string(), (typed) => {
      const rejection = rejectionOf(typed);
      fc.pre(rejection !== undefined);
      expect(typed).toContain(typedReasonOf(rejection));
      expect(rejectionOf(typedReasonOf(rejection))).toEqual(rejection);
    }));
  });

  it("an approval has no typed reason", () => {
    expect(typedReasonOf({ kind: "approve" })).toBe("");
  });
});

describe("reviewOf", () => {
  const REVIEW = { runId: "run-1", dagId: "d", nodeId: "n", opening: "o", prompt: "ok?", openUntil: 9, actsAs: "Acts as x.", output: null };
  const read = (data: unknown) => reviewOf({ kind: "answered", status: 200, body: { ok: true, data } });

  it("a whole answer is shown, an output of null included", () => {
    expect(read(REVIEW)).toEqual({ kind: "shown", review: REVIEW });
  });

  it("the DAG's review text is shown beside the whole output when the host sends it", () => {
    expect(read({ ...REVIEW, text: "Readable review" })).toEqual({ kind: "shown", review: { ...REVIEW, text: "Readable review" } });
  });

  it.each([
    ...["runId", "dagId", "nodeId", "opening", "prompt", "actsAs"].map((field) => [field, 7] as const),
    ["openUntil", "soon"] as const,
    ["text", 7] as const,
  ])("an answer whose %s is of another type is not shown", (field, value) => {
    expect(read({ ...REVIEW, [field]: value })).toEqual({ kind: "failed", detail: "The host's answer could not be read." });
  });
});

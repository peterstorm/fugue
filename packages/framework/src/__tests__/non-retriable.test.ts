import { describe, expect, it } from "bun:test";
import { isNonRetriable, type FrameworkError } from "../index.js";
import { nodeId } from "../types/ids.js";
import { nonRetriable } from "./_non-retriable.js";

const crash = (retriability: "retriable" | "non-retriable"): FrameworkError =>
  ({ kind: "node-crash", nodeId: nodeId("n"), message: "m", retriability });
const transient: FrameworkError = { kind: "transient", nodeId: nodeId("n"), message: "m" };

describe("isNonRetriable", () => {
  it("holds for an error replay cannot clear, and for no other", () => {
    expect(isNonRetriable(crash("non-retriable"))).toBe(true);
    expect(isNonRetriable(crash("retriable"))).toBe(false);
    expect(isNonRetriable(transient)).toBe(false);
  });

  it("the fixture helper returns the error it narrows and refuses a retriable one", () => {
    const error = crash("non-retriable");
    expect<FrameworkError>(nonRetriable(error)).toBe(error);
    expect(() => nonRetriable(transient)).toThrow("fixture error is retriable: transient");
  });
});

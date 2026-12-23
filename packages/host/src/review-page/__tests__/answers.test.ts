import { describe, expect, it } from "bun:test";
import { outputTextOf } from "../answers.js";

describe("outputTextOf", () => {
  it("shows text as written and anything else as indented JSON", () => {
    expect(outputTextOf("Hi,\n\nbye")).toBe("Hi,\n\nbye");
    expect(outputTextOf({ a: [1] })).toBe('{\n  "a": [\n    1\n  ]\n}');
    expect(outputTextOf(null)).toBe("null");
  });
});

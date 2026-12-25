/** The domain's string order: by code unit, one answer per branch. */

import { describe, expect, test } from "bun:test";
import { byCodeUnit } from "../code-unit-order.js";

describe("byCodeUnit", () => {
  test("orders the smaller string first, the greater last, and equal strings together", () => {
    expect(byCodeUnit("a", "b")).toBe(-1);
    expect(byCodeUnit("b", "a")).toBe(1);
    expect(byCodeUnit("a", "a")).toBe(0);
  });

  test("compares code units, not a locale's alphabet: every capital sorts before any small letter", () => {
    expect(["b", "a", "B", "é", "Z"].sort(byCodeUnit)).toEqual(["B", "Z", "a", "b", "é"]);
  });
});

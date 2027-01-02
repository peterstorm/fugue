import { describe, expect, test } from "bun:test";
import { DEFAULT_MAX_ENTRY_BYTES } from "../zip.js";

describe("xlsx resource bounds", () => {
  test("the per-entry inflate cap is at most 64 MiB", () => {
    expect(DEFAULT_MAX_ENTRY_BYTES).toBe(64 * 1024 * 1024);
  });
});

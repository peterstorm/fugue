// verify.test.ts — the pure header parsing of the Bot Framework token verifier
// (ADR-0060). Error classification is in adapters/__tests__/jose-fault.test.ts;
// verify-orchestration.test.ts drives the whole verifier.

import { describe, it, expect } from "bun:test";
import { bearer } from "../verify.js";

describe("bearer", () => {
  it("returns null for a missing or non-Bearer header", () => {
    expect(bearer(undefined)).toBe(null);
    expect(bearer("")).toBe(null);
    expect(bearer("Token abc")).toBe(null);
    expect(bearer("Basic abc")).toBe(null);
  });

  it("extracts the token, case-insensitively, trimming surrounding whitespace", () => {
    expect(bearer("Bearer abc.def.ghi")).toBe("abc.def.ghi");
    expect(bearer("bearer abc.def.ghi")).toBe("abc.def.ghi");
    expect(bearer("  Bearer abc.def.ghi  ")).toBe("abc.def.ghi");
  });
});

// Direct unit + property tests for the kernel's default dedup key
// (state-machine/dedup-key.ts). The file journal's dedup-key grammar demands a
// bounded, charset-safe key, and the transition ordinal must be part of the
// digest input, or a resumed slice could re-derive an earlier slice's key.

import { describe, it, expect } from "bun:test";
import { createHash } from "node:crypto";
import * as fc from "fast-check";
import { sha256DedupKey } from "../state-machine/dedup-key.js";
import { transitionDedupPreimage } from "../state-machine/transition-ordinal.js";
import { isDedupKey } from "../file.js";
import { T } from "./_transition-helpers.js";

const ordinalArb = fc.nat({ max: Number.MAX_SAFE_INTEGER }).map(T);
const eventArb = fc.oneof(
  fc.record({ type: fc.string() }),
  fc.constant({}),
  fc.constant(null),
  fc.string(),
);

describe("sha256DedupKey — output grammar", () => {
  it("is exactly 16 lowercase hex chars, a key the file journal accepts", async () => {
    await fc.assert(
      fc.property(ordinalArb, fc.string(), eventArb, (ordinal, stateKey, event) => {
        const key = sha256DedupKey(ordinal, stateKey, event);
        expect(key).toMatch(/^[0-9a-f]{16}$/);
        expect(isDedupKey(key)).toBe(true);
      }),
    );
  });

  it("is the first 16 hex chars of the SHA-256 of the kernel preimage", () => {
    const preimage = transitionDedupPreimage(T(3), "running:a", { type: "NODE_DONE" });
    const expected = createHash("sha256").update(preimage).digest("hex").slice(0, 16);
    expect(sha256DedupKey(T(3), "running:a", { type: "NODE_DONE" })).toBe(expected);
  });
});

describe("sha256DedupKey — determinism and ordinal dependence", () => {
  it("re-derives the same key for the same transition (the crash-window dedup)", async () => {
    await fc.assert(
      fc.property(ordinalArb, fc.string(), eventArb, (ordinal, stateKey, event) => {
        expect(sha256DedupKey(ordinal, stateKey, event)).toBe(sha256DedupKey(ordinal, stateKey, event));
      }),
    );
  });

  it("derives a different key at a different ordinal for the same state key and event type", async () => {
    await fc.assert(
      fc.property(ordinalArb, ordinalArb, fc.string(), fc.string(), (a, b, stateKey, type) => {
        fc.pre(a !== b);
        expect(sha256DedupKey(a, stateKey, { type })).not.toBe(sha256DedupKey(b, stateKey, { type }));
      }),
    );
  });

  it("separates adjacent ordinals of a walk that repeats the same (state, event) transition", () => {
    const keys = [0, 1, 2, 3].map((n) => sha256DedupKey(T(n), "awaiting:review", { type: "RESUME" }));
    expect(new Set(keys).size).toBe(keys.length);
  });
});

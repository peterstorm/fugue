// Unit + property tests for the kernel's job seed (state-machine/job-seed.ts):
// the ONE rule every JobLike adapter (file, in-memory) seeds its first
// checkpoint by. A fresh run starts at the genesis transition ordinal; a
// resumed run carries its checkpoint's own ordinal, which is required —
// never silently defaulted to genesis.

import { describe, it, expect } from "bun:test";
import * as fc from "fast-check";
import { parseJobSeed, type JobSeed } from "../state-machine/job-seed.js";
import { GENESIS_TRANSITIONS, type TransitionOrdinal } from "../state-machine/transition-ordinal.js";
import type { KernelCheckpoint } from "../state-machine/types.js";
import { T } from "./_transition-helpers.js";

const ordinalArb = fc.nat({ max: Number.MAX_SAFE_INTEGER }).map(T);

describe("parseJobSeed — fresh runs", () => {
  it("starts every fresh seed at the genesis ordinal, keeping its state and context", async () => {
    await fc.assert(
      fc.property(fc.jsonValue(), fc.jsonValue(), (state, context) => {
        const parsed = parseJobSeed<unknown, unknown>({ state, context });
        expect(parsed).toEqual({ ok: true, value: { state, context, transitions: GENESIS_TRANSITIONS } });
      }),
    );
  });

  it("refuses a fresh seed carrying an ordinal instead of silently resetting it to genesis", () => {
    const parsed = parseJobSeed({ state: "s", context: null, transitions: 5 } as unknown as JobSeed<string, null>);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.kind).toBe("fresh-with-ordinal");
      expect(parsed.error.message).toContain("{ resumed: checkpoint }");
    }
  });

  it("refuses an own transitions field even when it is undefined", () => {
    const parsed = parseJobSeed({ state: "s", context: null, transitions: undefined } as unknown as JobSeed<string, null>);
    expect(parsed.ok).toBe(false);
  });
});

describe("parseJobSeed — resumed runs", () => {
  it("carries the resumed checkpoint's own ordinal, whatever it is", async () => {
    await fc.assert(
      fc.property(fc.jsonValue(), fc.jsonValue(), ordinalArb, (state, context, transitions) => {
        const parsed = parseJobSeed<unknown, unknown>({ resumed: { state, context, transitions } });
        expect(parsed).toEqual({ ok: true, value: { state, context, transitions } });
      }),
    );
  });

  it("refuses a resumed checkpoint without its ordinal (no genesis default)", () => {
    const parsed = parseJobSeed({ resumed: { state: "s", context: null } } as unknown as JobSeed<string, null>);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.kind).toBe("invalid-transition-ordinal");
      expect(parsed.error.message).toContain("resumed checkpoint: transitions must be a non-negative safe integer");
    }
  });

  it.each([
    ["negative", -1],
    ["fractional", 2.5],
    ["string", "3"],
    ["undefined", undefined],
  ] as const)("refuses a resumed checkpoint with a %s ordinal", (_label, transitions) => {
    const parsed = parseJobSeed({ resumed: { state: "s", context: null, transitions } } as unknown as JobSeed<string, null>);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.kind).toBe("invalid-transition-ordinal");
      expect(parsed.error.message).toContain("resumed checkpoint: transitions must be a non-negative safe integer");
    }
  });

  it("refuses an ambiguous seed that is both fresh and resumed", () => {
    const parsed = parseJobSeed({
      state: "s",
      context: null,
      resumed: { state: "s", context: null, transitions: T(1) },
    } as unknown as JobSeed<string, null>);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error.kind).toBe("fresh-and-resumed");
  });

  it.each([
    ["null", null],
    ["array", [1]],
    ["string", "checkpoint"],
  ] as const)("refuses a %s resumed checkpoint", (_label, resumed) => {
    const parsed = parseJobSeed({ resumed } as unknown as JobSeed<string, null>);
    expect(parsed).toMatchObject({ ok: false, error: { kind: "not-a-checkpoint" } });
  });
});

describe("parseJobSeed — non-object seeds", () => {
  it.each([
    ["undefined", undefined],
    ["null", null],
    ["array", []],
    ["number", 7],
  ] as const)("refuses a %s seed", (_label, seed) => {
    const parsed = parseJobSeed(seed as unknown as JobSeed<string, null>);
    expect(parsed).toMatchObject({ ok: false, error: { kind: "not-a-seed" } });
  });
});

describe("JobSeed — the resume obligation is visible in the type", () => {
  it("does not accept a whole checkpoint as a fresh seed", () => {
    const checkpoint: KernelCheckpoint<string, null> = { state: "s", context: null, transitions: T(3) };
    // @ts-expect-error a checkpoint must be seeded as { resumed: checkpoint }, never as a fresh seed
    const wrong: JobSeed<string, null> = checkpoint;
    const right: JobSeed<string, null> = { resumed: checkpoint };
    expect<unknown>(wrong).toBe(checkpoint);
    expect(right.resumed?.transitions).toBe(T(3));
  });

  it("does not accept a fresh seed literal with an ordinal", () => {
    const transitions: TransitionOrdinal = T(2);
    // @ts-expect-error a fresh seed starts at genesis and carries no ordinal
    const wrong: JobSeed<string, null> = { state: "s", context: null, transitions };
    expect(wrong.state).toBe("s");
  });
});

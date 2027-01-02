/**
 * Unit and property tests for CLI LLM target parsing, formatting, fallback
 * list validation, and attempt-chain planning (domain/cli-llm-target.ts).
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import {
  CLI_LLM_BACKENDS,
  MAX_CLI_LLM_FALLBACK,
  PI_THINKING_LEVELS,
  buildAttemptChain,
  formatCliLlmTarget,
  parseCliLlmFallbackList,
  parseCliLlmTarget,
  parseExplicitCliLlmTarget,
  type CliLlmBackend,
  type CliLlmTarget,
  type PiThinkingLevel,
} from "../cli-llm-target.js";

const SAFE_START_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._";
const SAFE_BODY_CHARS = `${SAFE_START_CHARS}-`;

const safeSegmentArb = (minLen = 1, maxLen = 18): fc.Arbitrary<string> =>
  fc
    .tuple(
      fc.constantFrom(...SAFE_START_CHARS),
      fc.array(fc.constantFrom(...SAFE_BODY_CHARS), { minLength: Math.max(0, minLen - 1), maxLength: maxLen - 1 }),
    )
    .map(([head, tail]) => `${head}${tail.join("")}`);

const piThinkingArb: fc.Arbitrary<PiThinkingLevel> = fc.constantFrom(...PI_THINKING_LEVELS);
const backendArb: fc.Arbitrary<CliLlmBackend> = fc.constantFrom(...CLI_LLM_BACKENDS);

const cliLlmTargetArb: fc.Arbitrary<CliLlmTarget> = fc.oneof(
  safeSegmentArb().map((model): CliLlmTarget => ({ backend: "claude", model })),
  safeSegmentArb().map((model): CliLlmTarget => ({ backend: "agy", model })),
  fc
    .record({
      provider: fc.option(safeSegmentArb(), { nil: undefined }),
      model: safeSegmentArb(),
      thinking: fc.option(piThinkingArb, { nil: undefined }),
    })
    .map(
      ({ provider, model, thinking }): CliLlmTarget => ({
        backend: "pi",
        ...(provider === undefined ? {} : { provider }),
        model,
        ...(thinking === undefined ? {} : { thinking }),
      }),
    ),
);

describe("parseCliLlmTarget — prefix & bare routing", () => {
  it.each([
    ["claude:sonnet", "agy", { backend: "claude", model: "sonnet" }],
    ["agy:gemini-2.5-pro", "claude", { backend: "agy", model: "gemini-2.5-pro" }],
    ["pi:openai/gpt-4o:high", "claude", { backend: "pi", provider: "openai", model: "gpt-4o", thinking: "high" }],
    ["pi:gpt-4o", "claude", { backend: "pi", model: "gpt-4o" }],
    ["pi:gpt-4o:high", "agy", { backend: "pi", model: "gpt-4o", thinking: "high" }],
    ["pi:anthropic/claude-sonnet-4-5", "claude", { backend: "pi", provider: "anthropic", model: "claude-sonnet-4-5" }],
    [
      "pi:openrouter/anthropic/claude-sonnet:high",
      "claude",
      { backend: "pi", provider: "openrouter", model: "anthropic/claude-sonnet", thinking: "high" },
    ],
  ] as const)("parses explicit target %s regardless of defaultBackend=%s", (raw, defaultBackend, expected) => {
    expect(parseCliLlmTarget(raw, defaultBackend)).toEqual({ ok: true, value: expected });
  });

  it("routes bare targets through defaultBackend", () => {
    expect(parseCliLlmTarget("sonnet", "claude")).toEqual({
      ok: true,
      value: { backend: "claude", model: "sonnet" },
    });
    expect(parseCliLlmTarget("gemini-2.5-pro", "agy")).toEqual({
      ok: true,
      value: { backend: "agy", model: "gemini-2.5-pro" },
    });
    expect(parseCliLlmTarget("openai/gpt-4o", "pi")).toEqual({
      ok: true,
      value: { backend: "pi", provider: "openai", model: "gpt-4o" },
    });
    expect(parseCliLlmTarget("openai/gpt-4o:medium", "pi")).toEqual({
      ok: true,
      value: { backend: "pi", provider: "openai", model: "gpt-4o", thinking: "medium" },
    });
    expect(parseCliLlmTarget("gpt-4o:low", "pi")).toEqual({
      ok: true,
      value: { backend: "pi", model: "gpt-4o", thinking: "low" },
    });
  });

  it("accepts every declared pi thinking level", () => {
    for (const level of PI_THINKING_LEVELS) {
      expect(parseExplicitCliLlmTarget(`pi:openai/gpt-4o:${level}`)).toEqual({
        ok: true,
        value: { backend: "pi", provider: "openai", model: "gpt-4o", thinking: level },
      });
    }
  });
});

describe("parseExplicitCliLlmTarget — prefix enforcement", () => {
  it.each([
    "sonnet",
    "gemini-2.5-pro",
    "claud:sonnet",
    "CLAUDE:sonnet",
    "openai:gpt-4o",
    "agy",
    "pi",
  ])("rejects bare or mistyped target %p", (raw) => {
    const res = parseExplicitCliLlmTarget(raw);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("must start with one of");
  });
});

describe("input hygiene & flag injection resistance", () => {
  it.each([
    ["empty string", ""],
    ["whitespace only", "   "],
    ["leading space", " claude:sonnet"],
    ["trailing space", "claude:sonnet "],
    ["NUL control char", "claude:son\x00net"],
    ["newline control char", "claude:son\nnet"],
    ["CR control char", "agy:pro\r"],
    ["DEL control char", "pi:gpt\x7f4o"],
    ["tab control char", "claude:\tsonnet"],
    ["embedded space", "claude:son net"],
    ["bare flag --evil", "--evil"],
    ["bare short flag -p", "-p"],
    ["prefixed flag claude:--evil", "claude:--evil"],
    ["prefixed flag agy:-p", "agy:-p"],
    ["pi provider flag injection", "pi:-bad/model"],
    ["pi model flag injection", "pi:openai/-model"],
    ["pi bare model flag injection", "pi:-model"],
    ["empty claude model", "claude:"],
    ["empty agy model", "agy:"],
    ["empty pi body", "pi:"],
    ["empty pi provider", "pi:/gpt-4o"],
    ["invalid pi provider chars", "pi:bad$prov/gpt-4o"],
    ["empty pi model before thinking", "pi::high"],
    ["empty pi model after provider", "pi:openai/:high"],
    ["trailing colon empty pi thinking", "pi:openai/gpt-4o:"],
    ["invalid pi thinking level", "pi:openai/gpt-4o:turbo"],
  ])("rejects %s (%p)", (_label, raw) => {
    expect(parseCliLlmTarget(raw, "claude").ok).toBe(false);
    expect(parseCliLlmTarget(raw, "pi").ok).toBe(false);
    expect(parseExplicitCliLlmTarget(raw).ok).toBe(false);
  });
});

describe("parseCliLlmFallbackList", () => {
  it("returns a frozen empty list for undefined, empty, or blank input", () => {
    for (const blank of [undefined, "", "   "]) {
      const res = parseCliLlmFallbackList(blank);
      expect(res).toEqual({ ok: true, value: [] });
      if (res.ok) expect(Object.isFrozen(res.value)).toBe(true);
    }
  });

  it("accepts up to MAX_CLI_LLM_FALLBACK entries and rejects lists exceeding it", () => {
    const atCap = Array.from({ length: MAX_CLI_LLM_FALLBACK }, (_, i) => `claude:m${i}`).join(",");
    const okCap = parseCliLlmFallbackList(atCap);
    expect(okCap.ok).toBe(true);
    if (okCap.ok) expect(okCap.value).toHaveLength(MAX_CLI_LLM_FALLBACK);

    const overCap = Array.from({ length: MAX_CLI_LLM_FALLBACK + 1 }, (_, i) => `claude:m${i}`).join(",");
    const errCap = parseCliLlmFallbackList(overCap);
    expect(errCap.ok).toBe(false);
    if (!errCap.ok) expect(errCap.error).toContain(`at most ${MAX_CLI_LLM_FALLBACK}`);
  });

  it("parses a valid comma-separated list into a frozen array", () => {
    const res = parseCliLlmFallbackList("agy:gemini-2.5-pro, pi:openai/gpt-4o:low , claude:haiku");
    expect(res).toEqual({
      ok: true,
      value: [
        { backend: "agy", model: "gemini-2.5-pro" },
        { backend: "pi", provider: "openai", model: "gpt-4o", thinking: "low" },
        { backend: "claude", model: "haiku" },
      ],
    });
    if (res.ok) expect(Object.isFrozen(res.value)).toBe(true);
  });

  it.each([
    ["trailing comma", "claude:sonnet,", "empty entries"],
    ["leading comma", ",claude:sonnet", "empty entries"],
    ["blank middle entry", "claude:sonnet, ,agy:pro", "empty entries"],
    ["unknown prefix", "claud:sonnet", "must start with one of"],
    ["bare entry", "sonnet", "must start with one of"],
    ["duplicate targets", "claude:sonnet, agy:pro, claude:sonnet", "duplicate target"],
    ["invalid thinking level", "pi:openai/gpt-4o:extreme", "pi thinking level"],
  ])("rejects %s", (_label, raw, expectedMessage) => {
    const res = parseCliLlmFallbackList(raw);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain(expectedMessage);
  });
});

describe("property tests — target codec & buildAttemptChain", () => {
  it("parseExplicitCliLlmTarget(formatCliLlmTarget(t)) round-trips every valid target", async () => {
    await fc.assert(
      fc.property(cliLlmTargetArb, backendArb, (target, defaultBackend) => {
        const formatted = formatCliLlmTarget(target);
        expect(parseExplicitCliLlmTarget(formatted)).toEqual({ ok: true, value: target });
        expect(parseCliLlmTarget(formatted, defaultBackend)).toEqual({ ok: true, value: target });
      }),
    );
  });

  it("buildAttemptChain starts with primary, deduplicates by canonical target, and preserves first-seen order", async () => {
    await fc.assert(
      fc.property(
        cliLlmTargetArb,
        fc.array(cliLlmTargetArb, { maxLength: 12 }),
        (primary, fallback) => {
          const chain = buildAttemptChain(primary, fallback);
          const keys = chain.map(formatCliLlmTarget);
          expect(chain[0]).toEqual(primary);
          expect(new Set(keys).size).toBe(keys.length);

          const expectedKeys = [formatCliLlmTarget(primary)];
          for (const candidate of fallback) {
            const key = formatCliLlmTarget(candidate);
            if (!expectedKeys.includes(key)) expectedKeys.push(key);
          }
          expect(keys).toEqual(expectedKeys);
        },
      ),
    );
  });
});

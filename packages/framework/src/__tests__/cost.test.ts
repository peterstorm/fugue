import { describe, it, expect } from "bun:test";
import { addUsage, tokensOnly } from "../types/token-usage.js";
import { computeCostUsd, isPricedModel, PRICE_TABLE, spendOfCall, spendOfUnknownCall } from "../llm/cost.js";
import * as fc from "fast-check";

describe("computeCostUsd", () => {
  it("returns correct cost for a known model", () => {
    const cost = computeCostUsd("gpt-4o", tokensOnly(1_000_000,1_000_000));
    expect(cost).toBe(2.5 + 10.0);
  });

  it("returns correct cost for fractional tokens", () => {
    const cost = computeCostUsd("gpt-4o", tokensOnly(1000,500));
    expect(cost).toBeCloseTo((1000 * 2.5 + 500 * 10.0) / 1_000_000);
  });

  it("returns 0 for zero tokens", () => {
    expect(computeCostUsd("gpt-4o", tokensOnly(0,0))).toBe(0);
  });

  it("returns 0 and logs warning for unknown model", () => {
    const cost = computeCostUsd("unknown-model-xyz", tokensOnly(1000,1000));
    expect(cost).toBe(0);
  });

  it("covers all Anthropic models in the price table", () => {
    const anthropicModels = Object.keys(PRICE_TABLE).filter((m) => m.startsWith("claude"));
    expect(anthropicModels.length).toBeGreaterThan(0);
    for (const model of anthropicModels) {
      const cost = computeCostUsd(model, tokensOnly(1000,1000));
      expect(cost).toBeGreaterThan(0);
    }
  });

  it("covers all OpenAI models in the price table", () => {
    const openaiModels = Object.keys(PRICE_TABLE).filter(
      (m) => m.startsWith("gpt") || m.startsWith("o3") || m.startsWith("o4"),
    );
    expect(openaiModels.length).toBeGreaterThan(0);
    for (const model of openaiModels) {
      const cost = computeCostUsd(model, tokensOnly(1000,1000));
      expect(cost).toBeGreaterThan(0);
    }
  });

  // Per million tokens: input, cached input and output, from the providers' price lists.
  const PRICES = [
    ["claude-fable-5-2", 8, 0.2, 40],
    ["claude-mythos-5-2", 8, 0.2, 40],
    ["claude-fable-5-1", 10, 0.25, 50],
    ["claude-mythos-5-1", 10, 0.25, 50],
    ["claude-fable-5", 10, 1, 50],
    ["claude-mythos-5", 10, 1, 50],
    ["claude-opus-5-6", 4, 0.2, 20],
    ["claude-opus-5-5", 4, 0.2, 20],
    ["claude-opus-5", 5, 0.5, 25],
    ["claude-opus-4-8", 5, 0.5, 25],
    ["claude-opus-4-7", 5, 0.5, 25],
    ["claude-opus-4-6", 5, 0.5, 25],
    ["claude-opus-4-5", 5, 0.5, 25],
    ["claude-opus-4-5-20251101", 5, 0.5, 25],
    ["claude-sonnet-5-6", 2, 0.1, 10],
    ["claude-sonnet-5-5", 2, 0.1, 10],
    ["claude-sonnet-5", 2, 0.2, 10],
    ["claude-sonnet-4-6", 3, 0.3, 15],
    ["claude-haiku-5-5", 0.1, 0.01, 0.5],
    ["claude-haiku-4-5", 1, 0.1, 5],
    ["claude-haiku-4-5-20251001", 1, 0.1, 5],
    ["claude-sonnet-4-20250514", 3, 0.3, 15],
    ["claude-haiku-4-20250514", 0.8, 0.08, 4],
    ["claude-3-5-sonnet-20241022", 3, 0.3, 15],
    ["claude-3-5-haiku-20241022", 0.8, 0.08, 4],
    ["claude-3-opus-20240229", 15, 1.5, 75],
    ["claude-3-sonnet-20240229", 3, 0.3, 15],
    ["claude-3-haiku-20240307", 0.25, 0.03, 1.25],
    ["gpt-4o", 2.5, 1.25, 10],
    ["gpt-4o-2024-11-20", 2.5, 1.25, 10],
    ["gpt-4o-mini", 0.15, 0.075, 0.6],
    ["gpt-4-turbo", 10, 10, 30],
    ["o3-mini", 1.1, 0.55, 4.4],
    ["o4-mini", 1.1, 0.275, 4.4],
    ["gpt-5-mini", 0.25, 0.025, 2],
  ] as const;

  it.each(PRICES)("prices %s at %p in, %p cached and %p out", (model, input, cached, output) => {
    // Short of the long-prompt tier, which has its own test.
    const tokens = 100_000;
    expect(10 * computeCostUsd(model, tokensOnly(tokens, 0))).toBeCloseTo(input, 10);
    expect(10 * computeCostUsd(model, { ...tokensOnly(tokens, 0), cacheReadTokens: tokens })).toBeCloseTo(cached, 10);
    expect(10 * computeCostUsd(model, tokensOnly(0, tokens))).toBeCloseTo(output, 10);
  });

  it("has no model whose price is not pinned above", () => {
    expect(Object.keys(PRICE_TABLE).toSorted()).toEqual(PRICES.map(([model]) => model).toSorted());
  });

  it("prices the whole request higher once its prompt is long, cached tokens included", () => {
    const cost = (tokensIn: number, cacheReadTokens = 0) =>
      computeCostUsd("claude-haiku-5-5", { ...tokensOnly(tokensIn, 1_000), cacheReadTokens });
    expect(cost(100_000)).toBeCloseTo((100_000 * 0.1 + 1_000 * 0.5) / 1_000_000, 12);
    expect(cost(100_001)).toBeCloseTo((100_001 * 0.5 + 1_000 * 2.5) / 1_000_000, 12);
    expect(cost(200_000, 150_000)).toBeCloseTo((50_000 * 0.5 + 150_000 * 0.05 + 1_000 * 2.5) / 1_000_000, 12);
  });

  it.each([["5m", 1.25], ["1h", 2]] as const)("prices a %s cache write of a long prompt at the long-prompt rate", (ttl, premium) => {
    const usage = { ...tokensOnly(200_000, 0), cacheWriteTokens: 150_000 };
    expect(computeCostUsd("claude-haiku-5-5", usage, ttl)).toBeCloseTo((50_000 * 0.5 + 150_000 * 0.5 * premium) / 1_000_000, 12);
  });

  it("never charges less per token for a longer prompt, so a summed usage is an upper bound", async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom(...Object.keys(PRICE_TABLE)),
        fc.array(fc.record({ uncached: fc.nat(150_000), cached: fc.nat(150_000), out: fc.nat(10_000) }), { minLength: 1, maxLength: 5 }),
        (model, turns) => {
          const usages = turns.map(({ uncached, cached, out }) => ({ ...tokensOnly(uncached + cached, out), cacheReadTokens: cached }));
          const apart = usages.reduce((sum, usage) => sum + computeCostUsd(model, usage), 0);
          expect(computeCostUsd(model, usages.reduce(addUsage))).toBeGreaterThanOrEqual(apart - 1e-9);
        },
      ),
    );
  });

  it("never charges more for a cached token than for an uncached one, for any model", async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...Object.keys(PRICE_TABLE)), fc.integer({ min: 1, max: 2_000_000 }), (model, tokens) => {
        const cached = computeCostUsd(model, { ...tokensOnly(tokens, 0), cacheReadTokens: tokens });
        expect(cached).toBeGreaterThan(0);
        expect(cached).toBeLessThanOrEqual(computeCostUsd(model, tokensOnly(tokens, 0)));
      }),
    );
  });

  it("cost is always non-negative for valid inputs", () => {
    for (const model of Object.keys(PRICE_TABLE)) {
      const cost = computeCostUsd(model, tokensOnly(0,0));
      expect(cost).toBeGreaterThanOrEqual(0);
    }
  });

  it("deeply freezes the shared pricing authority against tenant/DAG mutation", () => {
    const original = PRICE_TABLE["gpt-4o"];
    if (original === undefined) throw new Error("expected gpt-4o pricing");
    const before = spendOfCall("gpt-4o", tokensOnly(1_000_000, 0));

    expect(Object.isFrozen(PRICE_TABLE)).toBe(true);
    expect(Object.isFrozen(original)).toBe(true);
    for (const entry of Object.values(PRICE_TABLE)) {
      expect([entry, entry.longPrompt, entry.longPrompt?.rates].every(Object.isFrozen)).toBe(true);
    }
    expect(Reflect.set(PRICE_TABLE, "gpt-4o", { inputPer1M: 0, outputPer1M: 0 })).toBe(false);
    expect(Reflect.set(original, "inputPer1M", 0)).toBe(false);
    expect(Reflect.deleteProperty(PRICE_TABLE, "gpt-4o")).toBe(false);
    expect(Reflect.set(PRICE_TABLE, "attacker-model", { inputPer1M: 0, outputPer1M: 0 })).toBe(false);

    expect(PRICE_TABLE["gpt-4o"]).toBe(original);
    expect(PRICE_TABLE["attacker-model"]).toBeUndefined();
    expect(spendOfCall("gpt-4o", tokensOnly(1_000_000, 0))).toEqual(before);
  });
});

// ── Fail-closed classification of a call with untrustworthy usage ────────────
// When a provider does not report usable usage, the call axis stays exact but
// token and USD admission must fail closed. Whether that closure is `priced
// NO_MICROS` (a known model whose cost we simply could not read) or `unpriced`
// (a model we could never have costed) is the decision these two make, and it
// is what stops an unpriceable model from being free.

describe("isPricedModel", () => {
  it("is true for every model in the price table", () => {
    for (const model of Object.keys(PRICE_TABLE)) {
      expect(isPricedModel(model)).toBe(true);
    }
  });

  it("is false for a model with no price-table entry", () => {
    expect(isPricedModel("unknown-model-xyz")).toBe(false);
  });

  it("does not treat inherited Object properties as priced models", () => {
    // A prototype-chain lookup would make "toString"/"constructor" free.
    for (const key of ["toString", "constructor", "hasOwnProperty", "__proto__"]) {
      expect(isPricedModel(key)).toBe(false);
    }
  });

  it("is false for any string the price table does not own", async () => {
    await fc.assert(
      fc.property(fc.string(), (model) => {
        expect(isPricedModel(model)).toBe(
          Object.prototype.hasOwnProperty.call(PRICE_TABLE, model),
        );
      }),
    );
  });
});

describe("spendOfUnknownCall", () => {
  it("counts exactly one call and no tokens", () => {
    const spend = spendOfUnknownCall("gpt-4o");
    expect(spend.calls).toBe(1);
    expect(spend.tokens).toBe(0);
  });

  it("marks the usage unknown so ceiling evaluation fails closed", () => {
    expect(spendOfUnknownCall("gpt-4o").usage).toBe("unknown");
    expect(spendOfUnknownCall("unknown-model-xyz").usage).toBe("unknown");
  });

  it("reports a priced model's unreadable cost as priced-zero, not unpriced", () => {
    // The model IS costable; only this call's usage was unusable. The `unknown`
    // usage flag — not an unpriced marker — is what fails the token/USD axes.
    const spend = spendOfUnknownCall("gpt-4o");
    expect(spend.usd.kind).toBe("priced");
    if (spend.usd.kind === "priced") expect(spend.usd.micros as number).toBe(0);
  });

  it("reports an unpriceable model as unpriced, naming the model", () => {
    const spend = spendOfUnknownCall("unknown-model-xyz");
    expect(spend.usd.kind).toBe("unpriced");
    if (spend.usd.kind === "unpriced") {
      expect([...spend.usd.models]).toEqual(["unknown-model-xyz"]);
      expect(spend.usd.knownMicros as number).toBe(0);
    }
  });

  it("names any unpriceable model it is handed", async () => {
    await fc.assert(
      fc.property(
        fc.string({ minLength: 1 }).filter((m) => !isPricedModel(m)),
        (model) => {
          const spend = spendOfUnknownCall(model);
          expect(spend.usd.kind).toBe("unpriced");
          if (spend.usd.kind === "unpriced") expect([...spend.usd.models]).toContain(model);
        },
      ),
    );
  });

  it("never reports a positive cost — an unread usage must not look expensive OR free-with-headroom", async () => {
    await fc.assert(
      fc.property(fc.string(), (model) => {
        const spend = spendOfUnknownCall(model);
        expect(spend.usage).toBe("unknown");
        expect(
          (spend.usd.kind === "priced" ? spend.usd.micros : spend.usd.knownMicros) as number,
        ).toBe(0);
      }),
    );
  });
});

// budget — what limits a run's `Spend`, and what it means to have reached it.
// Pure. Budgets import spend; spend knows nothing about budgets.

import { match, P } from "ts-pattern";
import type { MicroUsd, Spend, UnpricedModels } from "./spend.js";
import { costFloor, microUsd, microsToUsd } from "./spend.js";
import { sanitizeCount } from "./token-usage.js";


/** Limit on every token that crosses the wire, in either direction. */
export interface TokensCeiling {
  readonly kind: "tokens";
  readonly limit: number;
}

/**
 * Limit on delegated LLM attempts settled by the run authority, failures
 * included: the circuit-breaker for retry amplification. A whole
 * `sendWithTools` loop is one call; bound its turns with `maxIterations`.
 */
export interface CallsCeiling {
  readonly kind: "calls";
  readonly limit: number;
}

/** Limit on money. */
export interface UsdCeiling {
  readonly kind: "usd";
  readonly limit: MicroUsd;
}

export type Ceiling = TokensCeiling | CallsCeiling | UsdCeiling;

export type CeilingKind = Ceiling["kind"];

/**
 * A run's declared limits: non-empty ("no budget" is `undefined`, FR-106), at
 * most one per kind, canonically ordered so the reported ceiling is stable.
 * Branded: only `ceilings()` produces it.
 */
declare const ceilingsBrand: unique symbol;

export type Ceilings = readonly [Ceiling, ...Ceiling[]] & {
  readonly [ceilingsBrand]: void;
};

// Report order when several ceilings breach at once. `usd` leads: only it can
// fail for a reason the operator must fix (an unpriced model).
const KIND_ORDER: readonly CeilingKind[] = ["usd", "tokens", "calls"];

const limitOf = (c: Ceiling): number => c.limit;

const withLimit = (c: Ceiling, limit: number): Ceiling =>
  match(c)
    .returnType<Ceiling>()
    .with({ kind: "usd" }, () => ({ kind: "usd", limit: microUsd(limit) }))
    .with({ kind: "tokens" }, () => ({ kind: "tokens", limit }))
    .with({ kind: "calls" }, () => ({ kind: "calls", limit }))
    .exhaustive();

/**
 * The constructor for `Ceilings`; `undefined` for no limits. Duplicate kinds
 * collapse to their minimum, so composing DAG and request ceilings
 * (`ceilings([...dag, ...request])`) can only tighten a limit.
 */
export const ceilings = (declared: readonly Ceiling[]): Ceilings | undefined => {
  const tightest = new Map<CeilingKind, Ceiling>();
  for (const raw of declared) {
    // A non-finite limit would fail the budget open; clamping to zero fails it closed.
    const c = withLimit(raw, sanitizeCount(raw.limit));
    const seen = tightest.get(c.kind);
    if (seen === undefined || limitOf(c) < limitOf(seen)) tightest.set(c.kind, c);
  }
  const ordered = KIND_ORDER.flatMap((kind) => {
    const c = tightest.get(kind);
    return c === undefined ? [] : [c];
  });
  const [head, ...rest] = ordered;
  return head === undefined ? undefined : ([head, ...rest] as unknown as Ceilings);
};

/**
 * Which spend figure drove a refusal: `settled` (reported by the provider) or
 * `projected` (settled plus the reservation for in-flight calls).
 */
export type Basis = "settled" | "projected";

/**
 * Why a run may not make another call. `unpriced` means the budget could not
 * be evaluated (a model has no price-table entry), which the operator must fix.
 */
export type Breach =
  | {
      readonly kind: "reached";
      readonly ceiling: TokensCeiling | CallsCeiling;
      readonly basis: Basis;
      readonly observed: number;
    }
  | {
      readonly kind: "reached";
      readonly ceiling: UsdCeiling;
      readonly basis: Basis;
      readonly observed: MicroUsd;
    }
  | {
      readonly kind: "unpriced";
      readonly ceiling: UsdCeiling;
      readonly basis: Basis;
      /** Models in use with no price-table entry. */
      readonly models: UnpricedModels;
      /** Cost of the calls that WERE priced — a genuine lower bound. */
      readonly observedAtLeast: MicroUsd;
    }
  | {
      readonly kind: "unknown-usage";
      readonly ceiling: TokensCeiling;
      readonly basis: Basis;
      readonly observedAtLeast: number;
    }
  | {
      readonly kind: "unknown-usage";
      readonly ceiling: UsdCeiling;
      readonly basis: Basis;
      readonly observedAtLeast: MicroUsd;
    };

/**
 * Compare one figure against one limit, refusing if either is non-finite:
 * `observed >= limit` is false against `NaN`, and a `Ceiling` need not have
 * passed through `ceilings`.
 */
const reachedBy = (observed: number, limit: number): boolean =>
  !Number.isFinite(observed) || !Number.isFinite(limit) || observed >= limit;

/**
 * Whether `spend` has reached `ceiling`, and if so, why. A `usd` ceiling
 * against unpriced spend always breaches (fail-closed).
 */
export const breachOf = (spend: Spend, ceiling: Ceiling, basis: Basis): Breach | undefined =>
  match(ceiling)
    .returnType<Breach | undefined>()
    .with({ kind: "tokens" }, (c) => {
      if (spend.usage === "unknown") {
        return { kind: "unknown-usage", ceiling: c, basis, observedAtLeast: spend.tokens };
      }
      return reachedBy(spend.tokens, c.limit)
        ? { kind: "reached", ceiling: c, basis, observed: spend.tokens }
        : undefined;
    })
    .with({ kind: "calls" }, (c) =>
      reachedBy(spend.calls, c.limit)
        ? { kind: "reached", ceiling: c, basis, observed: spend.calls }
        : undefined,
    )
    .with({ kind: "usd" }, (c) => {
      if (spend.usage === "unknown") {
        return {
          kind: "unknown-usage",
          ceiling: c,
          basis,
          observedAtLeast: costFloor(spend.usd),
        };
      }
      return match(spend.usd)
        .returnType<Breach | undefined>()
        .with({ kind: "unpriced" }, (u) => ({
          kind: "unpriced",
          ceiling: c,
          basis,
          models: u.models,
          observedAtLeast: u.knownMicros,
        }))
        .with({ kind: "priced" }, (p) =>
          reachedBy(p.micros, c.limit)
            ? { kind: "reached", ceiling: c, basis, observed: p.micros }
            : undefined,
        )
        .exhaustive();
    })
    .exhaustive();

/** The first breach among a run's ceilings in canonical order, or `undefined` within all of them. */
export const firstBreach = (
  spend: Spend,
  limits: Ceilings,
  basis: Basis,
): Breach | undefined => {
  for (const ceiling of limits) {
    const breach = breachOf(spend, ceiling, basis);
    if (breach !== undefined) return breach;
  }
  return undefined;
};

const dollars = (micros: MicroUsd): string => `$${microsToUsd(micros).toFixed(6)}`;

/** Human-readable one-liner for a breach — for logs and error messages. */
export const formatBreach = (b: Breach): string =>
  match(b)
    .with({ kind: "reached", ceiling: { kind: "usd" } }, (x) =>
      `${x.basis} spend ${dollars(x.observed)} reached the ${dollars(x.ceiling.limit)} budget`,
    )
    .with({ kind: "reached", ceiling: { kind: P.union("tokens", "calls") } }, (x) =>
      `${x.basis} ${x.ceiling.kind} ${x.observed} reached the ${x.ceiling.limit} budget`,
    )
    .with({ kind: "unpriced" }, (x) =>
      `cost cannot be evaluated against a ${dollars(x.ceiling.limit)} budget: ` +
      `no price-table entry for ${x.models.join(", ")} ` +
      `(priced calls so far: ${dollars(x.observedAtLeast)})`,
    )
    .with({ kind: "unknown-usage", ceiling: { kind: "tokens" } }, (x) =>
      `token usage is unknown against the ${x.ceiling.limit} budget ` +
      `(trustworthy tokens observed before uncertainty: ${x.observedAtLeast})`,
    )
    .with({ kind: "unknown-usage", ceiling: { kind: "usd" } }, (x) =>
      `cost is unknown against the ${dollars(x.ceiling.limit)} budget ` +
      `(priced lower bound before uncertainty: ${dollars(x.observedAtLeast)})`,
    )
    .exhaustive();

/** The figure a breach compared (exact `observed` or lower-bound `observedAtLeast`), in the ceiling's unit. */

export const observedOf = (b: Breach): number =>
  b.kind === "reached" ? b.observed : b.observedAtLeast;

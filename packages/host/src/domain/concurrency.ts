/**
 * Pure concurrency limiter: immutable state transitions for global + per-DAG limits.
 * The clock is injected as `now` for deterministic tests.
 *
 * Performance: acquire/release copy the Map per call (~0.5μs for 10 entries), negligible at
 * MAX_GLOBAL_CONCURRENCY=50. Beyond 200+ concurrent, consider a mutable approach.
 *
 * FR-050: Host MUST enforce a global max concurrent execution limit (default: 50)
 * FR-051: Host MUST enforce a per-DAG max concurrent execution limit (default: 10, overridable)
 */

import type { DagId } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { ok, err } from "@fuguejs/framework";

/**
 * Per-key concurrency counters.
 *
 * Invariant: `0 <= current`. `current <= max` holds in steady state but may be transiently
 * exceeded when a reconfigure lowers `max` below the in-flight `current`; the window drains
 * as work completes. Upheld by the transitions (`acquire` gates, `release` clamps at 0), not
 * a smart constructor, since rejecting `current > max` would contradict that window.
 */
export interface DagConcurrency {
  readonly current: number;
  readonly max: number;
}

/**
 * Limiter state, generic over its per-key type `K` (e.g. `ConcurrencyState<TenantId>` for
 * per-tenant admission in `supervisor/admission.ts`). `global` has the same invariant as
 * `DagConcurrency`.
 */
export interface ConcurrencyState<K = DagId> {
  readonly global: { readonly current: number; readonly max: number };
  readonly perDag: ReadonlyMap<K, DagConcurrency>;
  readonly defaultDagMax: number;
}

declare const __acquireTokenBrand: unique symbol;

export interface AcquireToken<K = DagId> {
  readonly dagId: K;
  readonly acquiredAt: number;
  /** Only `acquire()` can produce a valid token. */
  readonly [__acquireTokenBrand]: void;
}

export type ConcurrencyError<K = DagId> =
  | { readonly kind: "global-at-capacity"; readonly current: number; readonly max: number }
  | { readonly kind: "dag-at-capacity"; readonly dagId: K; readonly current: number; readonly max: number };

export const initConcurrency = <K = DagId>(
  globalMax: number = 50,
  defaultDagMax: number = 10,
): ConcurrencyState<K> => ({
  global: { current: 0, max: globalMax },
  perDag: new Map<K, DagConcurrency>(),
  defaultDagMax,
});

/** Set a DAG's limit (overrides defaultDagMax), keeping its in-flight count. */
export const withDagLimit = <K = DagId>(
  state: ConcurrencyState<K>,
  dagId: K,
  max: number,
): ConcurrencyState<K> => {
  const existing = state.perDag.get(dagId);
  const newPerDag = new Map(state.perDag);
  newPerDag.set(dagId, { current: existing?.current ?? 0, max });
  return { ...state, perDag: newPerDag };
};

/**
 * Drop one key's entry (e.g. a tenant's final removal), but only when it has no in-flight
 * work, so a pending `release()` still finds its slot. Returns the same state when the key is
 * absent or still live.
 */
export const forgetDagLimit = <K = DagId>(
  state: ConcurrencyState<K>,
  dagId: K,
): ConcurrencyState<K> => {
  const existing = state.perDag.get(dagId);
  if (existing === undefined || existing.current > 0) return state;
  const newPerDag = new Map(state.perDag);
  newPerDag.delete(dagId);
  return { ...state, perDag: newPerDag };
};

/**
 * Rebuild `perDag` from a registry snapshot (at boot and on every git sync), preserving
 * in-flight counts. DAGs absent from `limits` are dropped unless they still have in-flight
 * work; those are kept at their old max so a later `release()` decrements them and the global
 * counter stays equal to the per-DAG sum. Lowering a max below in-flight leaves a transient
 * `current > max` (see `DagConcurrency`).
 *
 * @satisfies FR-051 — per-DAG max concurrent limit enforced at runtime, overridable.
 */
export const reconcileDagLimits = <K = DagId>(
  state: ConcurrencyState<K>,
  limits: ReadonlyArray<{ readonly dagId: K; readonly max: number }>,
): ConcurrencyState<K> => {
  const newPerDag = new Map<K, DagConcurrency>();
  const provided = new Set<K>();
  for (const { dagId, max } of limits) {
    const existing = state.perDag.get(dagId);
    newPerDag.set(dagId, { current: existing?.current ?? 0, max });
    provided.add(dagId);
  }
  for (const [id, dagState] of state.perDag) {
    if (!provided.has(id) && dagState.current > 0) {
      newPerDag.set(id, dagState);
    }
  }
  return { ...state, perDag: newPerDag };
};

export const acquire = <K = DagId>(
  state: ConcurrencyState<K>,
  dagId: K,
  now: number,
): Result<{ state: ConcurrencyState<K>; token: AcquireToken<K> }, ConcurrencyError<K>> => {
  if (state.global.current >= state.global.max) {
    return err({ kind: "global-at-capacity", current: state.global.current, max: state.global.max });
  }

  const dagState = state.perDag.get(dagId) ?? { current: 0, max: state.defaultDagMax };
  if (dagState.current >= dagState.max) {
    return err({ kind: "dag-at-capacity", dagId, current: dagState.current, max: dagState.max });
  }

  const newPerDag = new Map(state.perDag);
  newPerDag.set(dagId, { current: dagState.current + 1, max: dagState.max });

  const newState: ConcurrencyState<K> = {
    ...state,
    global: { ...state.global, current: state.global.current + 1 },
    perDag: newPerDag,
  };

  // Sole mint of the branded token, which makes it an unforgeable proof of acquisition.
  // `as unknown as` is needed because the literal cannot supply the brand symbol property.
  // Test forging lives in src/__tests__/fixtures/concurrency-token.ts, never in production.
  const token = { dagId, acquiredAt: now } as unknown as AcquireToken<K>;

  return ok({ state: newState, token });
};

/** Release a slot. Always succeeds; counts clamp at 0. */
export const release = <K = DagId>(
  state: ConcurrencyState<K>,
  token: AcquireToken<K>,
): ConcurrencyState<K> => {
  const dagState = state.perDag.get(token.dagId);

  const newGlobalCurrent = Math.max(0, state.global.current - 1);
  const newPerDag = new Map(state.perDag);

  if (dagState) {
    newPerDag.set(token.dagId, {
      current: Math.max(0, dagState.current - 1),
      max: dagState.max,
    });
  }

  return {
    ...state,
    global: { ...state.global, current: newGlobalCurrent },
    perDag: newPerDag,
  };
};

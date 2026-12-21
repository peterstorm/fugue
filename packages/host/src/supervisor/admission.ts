/**
 * Per-tenant admission: a pure extension of the `domain/concurrency.ts`
 * `ConcurrencyState` ADT with a per-tenant concurrency axis. The inner state is
 * composed, not forked; each tenant gets its own `{current,max}` so one tenant
 * saturating its ceiling can never consume another tenant's slots.
 *
 * The live-worker bound (multi-tenant spec FR-033) is enforced solely by the
 * worker-lifecycle manager's `liveWorkerCount()`; admission does not mirror it.
 * The per-tenant memory ceiling (multi-tenant spec FR-034) is the per-worker heap
 * flag at spawn (AD-9).
 *
 * @satisfies multi-tenant spec FR-032 — per-tenant resource admission replaces the single global limit.
 * @satisfies multi-tenant spec FR-038 — over-quota → 429 + Retry-After, scoped to the offending tenant.
 * @satisfies multi-tenant spec SC-011 / US8 — anti-starvation: a heavy tenant cannot reject others.
 */

import type { Result } from "@fuguejs/framework";
import { ok, err } from "@fuguejs/framework";
import type { TenantId } from "../domain/tenant.js";
import type { HostError, RetryAfterSeconds } from "../domain/host-error.js";
import {
  tenantOverQuota,
  internalInvariantViolated,
  retryAfterSeconds,
} from "../domain/host-error.js";
import {
  type ConcurrencyState,
  type AcquireToken,
  acquire as acquireInner,
  release as releaseInner,
  withDagLimit,
  forgetDagLimit,
  initConcurrency,
} from "../domain/concurrency.js";

declare const __tenantConcurrencyLimitBrand: unique symbol;
export type TenantConcurrencyLimit = number & {
  readonly [__tenantConcurrencyLimitBrand]: "TenantConcurrencyLimit";
};

/** Parse the non-negative safe-integer ceiling before it can enter admission state. */
export const tenantConcurrencyLimit = (value: number): TenantConcurrencyLimit => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("tenant concurrency limit must be a non-negative safe integer");
  }
  return value as TenantConcurrencyLimit;
};

/**
 * Invariant: `0 <= current`. `current <= max` may be transiently exceeded when
 * `withTenantLimit` lowers `max` below the in-flight count; the window drains as
 * runs release. Upheld by the transition functions, not a smart constructor
 * (mirrors `DagConcurrency`).
 */
interface TenantConcurrency {
  readonly current: number;
  readonly max: TenantConcurrencyLimit;
}

/**
 * The inner `ConcurrencyState` is embedded rather than spread so its invariants
 * stay owned by `domain/concurrency.ts`.
 */
export interface TenantConcurrencyState {
  readonly inner: ConcurrencyState<TenantId>;
  readonly perTenant: ReadonlyMap<TenantId, TenantConcurrency>;
  readonly defaultTenantMax: TenantConcurrencyLimit;
  /** Surfaced on the `tenant-over-quota` error so HTTP never hardcodes the header. */
  readonly retryAfterSeconds: RetryAfterSeconds;
}

declare const __admitTokenBrand: unique symbol;

/**
 * Opaque proof of a slot acquired through `admitTenant`; one release reverses
 * both the inner slot and the per-tenant counter. The test-only forger lives
 * under `__tests__`, so no production code can mint one.
 */
export interface AdmitToken {
  readonly tenant: TenantId;
  readonly innerToken: AcquireToken<TenantId>;
  /** Injected clock at admission; no current reader (parity with `AcquireToken.acquiredAt`). */
  readonly admittedAt: number;
  readonly [__admitTokenBrand]: void;
}

interface AdmissionConfig {
  readonly defaultTenantMax?: number;
  readonly retryAfterSeconds?: number;
}

/**
 * The inner global limit must never bind before the per-tenant ceilings: FR-032
 * replaces the global limit with per-tenant quotas, and a binding inner global
 * would let a heavy tenant starve others (SC-011). The box-wide cap is the
 * lifecycle manager's live-worker bound.
 *
 * Precondition: the sum of per-tenant ceilings stays well under this value (the
 * unreachable 500 in `admitTenant` rests on it).
 */
const INNER_GLOBAL_HEADROOM = 1_000_000;

export const initTenantConcurrency = (
  config: AdmissionConfig = {},
): TenantConcurrencyState => {
  const defaultTenantMax = tenantConcurrencyLimit(config.defaultTenantMax ?? 10);
  return {
    inner: initConcurrency<TenantId>(INNER_GLOBAL_HEADROOM, defaultTenantMax),
    perTenant: new Map(),
    defaultTenantMax,
    retryAfterSeconds: retryAfterSeconds(config.retryAfterSeconds ?? 5),
  };
};

/**
 * Set a tenant's explicit ceiling. Idempotent; preserves the in-flight count and
 * folds the ceiling into the inner per-key limit so both counters move in lockstep.
 */
export const withTenantLimit = (
  state: TenantConcurrencyState,
  tenant: TenantId,
  max: number,
): TenantConcurrencyState => {
  const limit = tenantConcurrencyLimit(max);
  const existing = state.perTenant.get(tenant);
  const perTenant = new Map(state.perTenant);
  perTenant.set(tenant, { current: existing?.current ?? 0, max: limit });
  return { ...state, perTenant, inner: withDagLimit(state.inner, tenant, limit) };
};

/**
 * Reclaim a tenant's admission state on its final (post-grace) removal, so
 * `perTenant` does not leak one entry per tenant ever admitted. A tenant with
 * in-flight runs is kept so a pending `releaseTenant` still finds its counter.
 * Returns the same reference when there is nothing to reclaim.
 */
export const forgetTenant = (
  state: TenantConcurrencyState,
  tenant: TenantId,
): TenantConcurrencyState => {
  const existing = state.perTenant.get(tenant);
  if (existing !== undefined && existing.current > 0) return state; // preserve drain-down
  const inner = forgetDagLimit(state.inner, tenant);
  if (existing === undefined && inner === state.inner) return state; // nothing to reclaim
  const perTenant = new Map(state.perTenant);
  perTenant.delete(tenant);
  return { ...state, perTenant, inner };
};

/**
 * Admit a tenant for a new run. The per-tenant ceiling is checked first and is
 * scoped to the caller's own counters, so another tenant's load cannot trigger it.
 *
 * @param now injected clock, stamped onto the token.
 */
export const admitTenant = (
  state: TenantConcurrencyState,
  tenant: TenantId,
  now: number,
): Result<{ state: TenantConcurrencyState; token: AdmitToken }, HostError> => {
  const tenantState =
    state.perTenant.get(tenant) ?? { current: 0, max: state.defaultTenantMax };

  if (tenantState.current >= tenantState.max) {
    return err(tenantOverQuota(tenant, state.retryAfterSeconds));
  }

  // Unreachable: the inner per-key max equals the tenant ceiling checked above and
  // the inner global never binds (INNER_GLOBAL_HEADROOM). Surface the impossibility
  // as a 500 carrying the inner error rather than mislabelling it as over-quota.
  const innerResult = acquireInner(state.inner, tenant, now);
  if (!innerResult.ok) {
    return err(
      internalInvariantViolated(
        "admission inner acquire rejected despite per-tenant ceiling and INNER_GLOBAL_HEADROOM guards",
        { tenant, innerError: innerResult.error },
      ),
    );
  }

  const perTenant = new Map(state.perTenant);
  perTenant.set(tenant, { current: tenantState.current + 1, max: tenantState.max });

  const newState: TenantConcurrencyState = {
    ...state,
    inner: innerResult.value.state,
    perTenant,
  };

  const token: AdmitToken = {
    tenant,
    innerToken: innerResult.value.token,
    admittedAt: now,
  } as unknown as AdmitToken;

  return ok({ state: newState, token });
};

/** Release an admitted slot. A repeated release clamps at 0 rather than going negative. */
export const releaseTenant = (
  state: TenantConcurrencyState,
  token: AdmitToken,
): TenantConcurrencyState => {
  const innerState = releaseInner(state.inner, token.innerToken);

  const tenantState = state.perTenant.get(token.tenant);
  const perTenant = new Map(state.perTenant);
  if (tenantState) {
    perTenant.set(token.tenant, {
      current: Math.max(0, tenantState.current - 1),
      max: tenantState.max,
    });
  }

  return { ...state, inner: innerState, perTenant };
};

/** The per-tenant queue-depth policy of durable runs (ADR-0074): parsed once at construction, decided per start. */

import { err, ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { retryAfterSeconds, tenantOverQuota } from "../domain/host-error.js";
import type { HostError, RetryAfterSeconds } from "../domain/host-error.js";
import type { TenantId } from "../domain/tenant.js";

declare const __maxQueuedRunsBrand: unique symbol;
/** A queue-depth ceiling: a non-negative safe integer (`0` refuses every durable start). */
export type MaxQueuedRuns = number & {
  readonly [__maxQueuedRunsBrand]: "MaxQueuedRuns";
};

/** A negative, fractional or non-finite ceiling throws `RangeError`. */
export const maxQueuedRuns = (value: number): MaxQueuedRuns => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("maxQueuedRuns must be a non-negative safe integer");
  }
  return value as MaxQueuedRuns;
};

/** The queue-depth admission policy (ADR-0074), resolved once at construction; `unlimited` never reads the active-run count. */
export type QueuedRunAdmission =
  | { readonly kind: "unlimited" }
  | {
      readonly kind: "bounded";
      readonly tenant: TenantId;
      readonly maxQueuedRuns: MaxQueuedRuns;
      readonly retryAfterSeconds: RetryAfterSeconds;
    };

/** Retry-After (seconds) advertised on `tenant-over-quota` when none is configured. */
export const DEFAULT_QUEUED_RUN_RETRY_AFTER_SECONDS = 5;

/** Parses here, so a malformed ceiling or Retry-After throws `RangeError` at composition, not at the first start. */
export const queuedRunAdmission = (
  deps: { readonly tenant: TenantId; readonly maxQueuedRuns?: number; readonly retryAfterSeconds?: number },
): QueuedRunAdmission =>
  deps.maxQueuedRuns === undefined
    ? { kind: "unlimited" }
    : {
        kind: "bounded",
        tenant: deps.tenant,
        maxQueuedRuns: maxQueuedRuns(deps.maxQueuedRuns),
        retryAfterSeconds: retryAfterSeconds(deps.retryAfterSeconds ?? DEFAULT_QUEUED_RUN_RETRY_AFTER_SECONDS),
      };

/** Admit while the tenant's outstanding run count is below its ceiling. */
export const decideQueuedRunAdmission = (
  policy: Extract<QueuedRunAdmission, { readonly kind: "bounded" }>,
  activeRuns: number,
): Result<void, HostError> =>
  activeRuns >= policy.maxQueuedRuns
    ? err(tenantOverQuota(policy.tenant, policy.retryAfterSeconds))
    : ok(undefined);

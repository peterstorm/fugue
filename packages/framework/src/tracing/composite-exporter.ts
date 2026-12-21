/**
 * CompositeSpanExporter — fan-out span export to N child SpanExporters (FR-002,
 * FR-011): the same span instances reach every backend, so run/DAG/node
 * identities stay consistent, and one backend failing or hanging never affects
 * another (FR-025, FR-026, SC-009).
 *
 * Fault-isolation policy (ADR-0045):
 * - `export()` fans out concurrently; a child's sync throw, error result, or
 *   missed settle deadline is logged (rate-limited) and counted, never rethrown.
 * - The aggregate is SUCCESS if any child succeeded, FAILED only if every child
 *   failed, so one dead backend does not inflate `exportFailed` while a total
 *   outage still surfaces.
 * - `shutdown()`/`forceFlush()` never reject; a total outage is additionally
 *   logged once at `error` so it is distinguishable from full success.
 *
 * Vendor-neutral: span transformation lives in the per-vendor child exporters.
 */
import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-base";
import { fwLogger } from "../logger.js";
import { safeErrorMessage } from "../types/safe-error.js";

/** Per-child cumulative export-failure count, exposed for health checks. */
export interface ChildFailureCount {
  readonly index: number;
  readonly failures: number;
}

/**
 * Per-child settle deadline. A callback-based child whose callback never fires
 * (hung socket, DNS black-hole) would otherwise wedge the flush/shutdown
 * boundary; after this it counts as that child's failure. 30s tolerates a slow
 * but working backend — export is off the run's critical path.
 */
const EXPORT_SETTLE_TIMEOUT_MS = 30_000;

const logFrameworkWithoutThrowing = (
  level: "warn" | "error",
  message: string,
): void => {
  try {
    fwLogger()[level](message);
  } catch {
    // Export settlement and lifecycle outcomes remain authoritative.
  }
};

/** Rate-limited: logs at true powers of ten (occurrences 1, 10, 100, …). */
const logChildFailure = (
  counter: { count: number },
  index: number,
  reason: string,
): void => {
  counter.count++;
  const c = counter.count;
  const shouldLog = c === 1 || c === Math.pow(10, Math.floor(Math.log10(c)));
  if (shouldLog) {
    logFrameworkWithoutThrowing(
      "warn",
      `[CompositeSpanExporter] child #${index} export failed (occurrence ${c}): ${reason}`,
    );
  }
};

/** A timer that does not keep the event loop alive. */
const unrefTimeout = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
  const timer = setTimeout(fn, ms);
  (timer as { unref?: () => void }).unref?.();
  return timer;
};

export class CompositeSpanExporter implements SpanExporter {
  private readonly children: readonly SpanExporter[];
  /** One mutable failure counter per child, index-aligned with `children`. */
  private readonly failureCounters: ReadonlyArray<{ count: number }>;
  private readonly settleTimeoutMs: number;

  /**
   * @param children Non-empty tuple, so `[]` is a compile error at literal call
   *   sites. The runtime check guards the dynamic-config boundary
   *   ({@link normalizeExporter}), which re-narrows a wide array with a cast.
   * @param settleTimeoutMs Per-child settle deadline; lowered in tests.
   */
  constructor(
    children: readonly [SpanExporter, ...SpanExporter[]],
    settleTimeoutMs: number = EXPORT_SETTLE_TIMEOUT_MS,
  ) {
    if (children.length === 0) {
      throw new Error(
        "CompositeSpanExporter requires at least one child exporter (got empty list)",
      );
    }
    this.children = [...children];
    this.failureCounters = this.children.map(() => ({ count: 0 }));
    this.settleTimeoutMs = settleTimeoutMs;
  }

  /** Cumulative per-child export failures (a thrown export or a non-SUCCESS result). */
  get childFailureCounts(): ReadonlyArray<ChildFailureCount> {
    return this.failureCounters.map((c, index) => ({ index, failures: c.count }));
  }

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    const total = this.children.length;
    let settled = 0;
    let anySuccess = false;
    const errors: Error[] = [];

    /** Record one child's outcome: `undefined` for success, else the failure. */
    const record = (index: number, failure: Error | undefined): void => {
      if (failure === undefined) {
        anySuccess = true;
      } else {
        logChildFailure(this.failureCounters[index]!, index, failure.message);
        errors.push(failure);
      }
      settled++;
      if (settled < total) return;
      if (anySuccess) {
        resultCallback({ code: ExportResultCode.SUCCESS });
        return;
      }
      const aggregated = new Error(
        `CompositeSpanExporter: all ${total} child exporter(s) failed: ` +
          errors.map((e) => safeErrorMessage(e)).join("; "),
      );
      resultCallback({ code: ExportResultCode.FAILED, error: aggregated });
    };

    this.children.forEach((child, index) => {
      // One fire-once latch across the callback, the sync-throw path and the
      // deadline timer, so a child settles exactly once (FR-025/FR-026/SC-009).
      let childSettled = false;
      const settleChild = (failure: Error | undefined): void => {
        childSettled = true;
        clearTimeout(timer);
        record(index, failure);
      };

      const timer = unrefTimeout(() => {
        if (childSettled) return;
        settleChild(new Error(`export did not settle within ${this.settleTimeoutMs}ms`));
      }, this.settleTimeoutMs);

      try {
        child.export(spans, (result) => {
          // A child may invoke its callback twice, or after the deadline counted it.
          if (childSettled) return;
          settleChild(result.code === ExportResultCode.SUCCESS
            ? undefined
            : new Error(result.error === undefined ? "unknown error" : safeErrorMessage(result.error)));
        });
      } catch (err) {
        if (!childSettled) {
          settleChild(new Error(safeErrorMessage(err)));
          return;
        }
        // Not double-counted, but anomalous enough to surface.
        logFrameworkWithoutThrowing(
          "warn",
          `[CompositeSpanExporter] child #${index} threw AFTER it already settled (ignored): ${safeErrorMessage(err)}`,
        );
      }
    });
  }

  /**
   * Race a child lifecycle promise against the settle deadline, so a hung
   * forceFlush()/shutdown() cannot wedge Promise.allSettled.
   */
  private withSettleDeadline(op: () => Promise<void>, label: string): Promise<void> {
    return new Promise<void>((resolveOp, rejectOp) => {
      let settled = false;
      const settle = (complete: () => void): void => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        complete();
      };
      const timer = unrefTimeout(() => {
        settle(() => rejectOp(new Error(`${label} did not settle within ${this.settleTimeoutMs}ms`)));
      }, this.settleTimeoutMs);
      op().then(
        () => settle(resolveOp),
        (e) => settle(() => rejectOp(new Error(safeErrorMessage(e)))),
      );
    });
  }

  /** Never rejects: one slow/broken backend must not wedge the flush boundary (FR-025). */
  async forceFlush(): Promise<void> {
    await this.fanOutLifecycle("forceFlush");
  }

  async shutdown(): Promise<void> {
    await this.fanOutLifecycle("shutdown");
  }

  private async fanOutLifecycle(op: "forceFlush" | "shutdown"): Promise<void> {
    const results = await Promise.allSettled(
      this.children.map((child, index) => {
        const method = (child as { [K in typeof op]?: () => Promise<void> })[op];
        if (!method) return Promise.resolve();
        return this.withSettleDeadline(
          () => Promise.resolve(method.call(child)),
          `child #${index} ${op}`,
        );
      }),
    );
    this.logRejections(results, op);
  }

  /** Per-child `warn`; a total outage is also logged once at `error`. */
  private logRejections(results: PromiseSettledResult<void>[], op: string): void {
    const reasons: string[] = [];
    results.forEach((r, index) => {
      if (r.status === "rejected") {
        const reason = safeErrorMessage(r.reason);
        reasons.push(`#${index}: ${reason}`);
        logFrameworkWithoutThrowing(
          "warn",
          `[CompositeSpanExporter] child #${index} ${op}() failed: ${reason}`,
        );
      }
    });
    if (reasons.length > 0 && reasons.length === results.length) {
      logFrameworkWithoutThrowing(
        "error",
        `[CompositeSpanExporter] ${op}() — ALL ${results.length} child exporter(s) failed: ` +
          reasons.join("; "),
      );
    }
  }
}

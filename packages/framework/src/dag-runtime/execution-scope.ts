import type { BudgetCapability } from "../types/budget-capability.js";
import type { FanConcurrencyCap } from "../types/fan-scheduling.js";
import type { MappedChildScope } from "../types/mapped-child-scope.js";
import type { Logger } from "../types/node.js";
import type { Result } from "../types/result.js";
import type { FrameworkError } from "../types/errors.js";

/** The root binds this runner only to children included in its preparation. */
export type ExecuteMappedChild = (
  input: unknown,
  scope: MappedChildScope,
) => Promise<Result<unknown, FrameworkError>>;

/**
 * Root-owned fan resources (AD-7, ADR-0086), built once per root run:
 *   - `budget` is read only: snapshots feed projection, spend authority stays
 *     with the root (FR-012); `null` projects as unbudgeted.
 *   - `cap` is the host FAN_CHILD_CONCURRENCY_MAX (FR-030).
 *   - `logger` carries the visible clamp warning (FR-033).
 *   - `tagSpan` is a best-effort telemetry port for the map node's span
 *     (FR-060), so the fan shell imports no OpenTelemetry (SC-006).
 * Budget is lent by the root, not demanded: a map's `requires` stays `["checkpointer"]`.
 */
export type FanRuntime = Readonly<{
  budget: BudgetCapability | null;
  cap: FanConcurrencyCap;
  logger: Logger;
  tagSpan: FanSpanTagger;
}>;

/** Set primitive attributes on the currently active node span. */
export type FanSpanTagger = (attributes: Readonly<Record<string, number | boolean>>) => void;

/** Root owns fan dispatch; a child owns only its scoped output address. */
export type ExecutionScope =
  | Readonly<{ kind: "root"; executeMappedChild: ExecuteMappedChild; fan: FanRuntime }>
  | Readonly<{ kind: "mapped-child"; scope: MappedChildScope }>;

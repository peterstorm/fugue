// Scheduler types. Must not import bullmq or ioredis (check-imports.ts).

export interface TaskConfig {
  readonly id: string;
  /** Cron expression (parsed by cron-parser) */
  readonly cron: string;
  /** How long (ms) after a scheduled fire the task is still valid to enqueue */
  readonly validForMs: number;
  /** IDs of tasks this task depends on (dependents run after this task completes) */
  readonly dependsOn?: readonly string[] | undefined;
}

/** All known tasks, by id. */
export type TaskRegistry = ReadonlyMap<string, TaskConfig>;

/**
 * Shared task registry for cross-process dependent resolution, when the
 * scheduler and workers run in separate processes. Omitted, the scheduler uses
 * its process-local registry from `reconcile()`.
 */
export interface TaskRegistryStore {
  get(taskId: string): Promise<TaskConfig | null>;
  getAll(): Promise<TaskRegistry>;
}

/** Result of diffing two registries — three disjoint lists (FR-062) */
export interface RegistryDiff {
  /** Tasks present in desired but not active — must be armed */
  readonly add: readonly TaskConfig[];
  /** Task ids present in active but not desired — must be disarmed */
  readonly remove: readonly string[];
  /** Tasks present in both but with changed config — must be re-armed */
  readonly update: readonly TaskConfig[];
}

/** Post-restart catch-up decision — FR-063. */
export type CatchUpDecision =
  | { kind: "skip"; reason: string }
  | { kind: "enqueue-standalone" }
  | { kind: "enqueue-dependents"; dependentIds: readonly string[] };

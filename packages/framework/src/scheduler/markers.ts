// What the scheduler remembers about a task in the marker store, and for how long.

import type { TaskConfig } from "./types.js";

export const markerFiredKey = (taskId: string): string => `scheduler:${taskId}:fired`;

export const markerCompletedKey = (taskId: string): string => `scheduler:${taskId}:completed`;

/** A marker outlives the task's validity window by a 60s grace period. */
export const markerTtlSeconds = (task: TaskConfig): number => Math.ceil(task.validForMs / 1000) + 60;

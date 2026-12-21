// Cycle detection over the task registry (pure)

import type { TaskRegistry } from "./types.js";

/**
 * Whether a dependency cycle is reachable from `startId` (FR-061). A task with
 * no registry entry is a leaf.
 */
export function hasCycle(startId: string, registry: TaskRegistry): boolean {
  const visited = new Set<string>();
  const onStack = new Set<string>();

  function dfs(id: string): boolean {
    if (onStack.has(id)) return true;
    if (visited.has(id)) return false;

    visited.add(id);
    onStack.add(id);

    const task = registry.get(id);
    if (task?.dependsOn) {
      for (const dep of task.dependsOn) {
        if (dfs(dep)) return true;
      }
    }

    onStack.delete(id);
    return false;
  }

  return dfs(startId);
}

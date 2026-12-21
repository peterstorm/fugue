// Registry diff — added/removed/changed tasks (pure)

import type { TaskConfig, TaskRegistry, RegistryDiff } from "./types.js";

/** A minimal diff from `active` to `desired`: three disjoint lists (FR-062). */
export function diffRegistry(
  active: TaskRegistry,
  desired: TaskRegistry,
): RegistryDiff {
  const add: TaskConfig[] = [];
  const remove: string[] = [];
  const update: TaskConfig[] = [];

  for (const [id, config] of desired) {
    const activeConfig = active.get(id);
    if (activeConfig === undefined) add.push(config);
    else if (!configsEqual(activeConfig, config)) update.push(config);
  }

  for (const id of active.keys()) {
    if (!desired.has(id)) {
      remove.push(id);
    }
  }

  return { add, remove, update };
}

function configsEqual(a: TaskConfig, b: TaskConfig): boolean {
  if (a.id !== b.id) return false;
  if (a.cron !== b.cron) return false;
  if (a.validForMs !== b.validForMs) return false;
  return dependsOnEqual(a.dependsOn, b.dependsOn);
}

function dependsOnEqual(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  if (a.length !== b.length) return false;
  // Order-insensitive: ["A","B"] and ["B","A"] express the same prerequisite set
  const bSet = new Set(b);
  return a.every((id) => bSet.has(id));
}

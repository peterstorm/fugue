/**
 * DAG Diff — pure comparison of two registry snapshots into added, removed,
 * changed (different SHA or path) and unchanged DAGs, so the sync cycle can
 * deregister removed DAGs.
 * @satisfies FR-007 — Track DAG versions by git commit SHA
 */

import type { DagId, GitSha } from "@fuguejs/framework";

export interface DagSnapshot {
  readonly id: DagId;
  readonly path: string;
  readonly sha: GitSha;
}

interface DagDiff {
  readonly added: readonly DagSnapshot[];
  readonly removed: readonly DagSnapshot[];
  readonly changed: readonly DagSnapshot[];
  readonly unchanged: readonly DagSnapshot[];
}

export const diffDags = (
  previous: readonly DagSnapshot[],
  current: readonly DagSnapshot[],
): DagDiff => {
  const prevMap = new Map(previous.map((dag) => [dag.id, dag]));
  const currIds = new Set(current.map((dag) => dag.id));

  const added: DagSnapshot[] = [];
  const changed: DagSnapshot[] = [];
  const unchanged: DagSnapshot[] = [];

  for (const curr of current) {
    const prev = prevMap.get(curr.id);
    if (!prev) {
      added.push(curr);
    } else if (prev.sha !== curr.sha || prev.path !== curr.path) {
      changed.push(curr);
    } else {
      unchanged.push(curr);
    }
  }

  const removed = previous.filter((prev) => !currIds.has(prev.id));
  return { added, removed, changed, unchanged };
};

/** A human-readable summary of a diff for logging. */
export const diffSummary = (diff: DagDiff): string => {
  const parts: string[] = [];
  if (diff.added.length > 0) parts.push(`+${diff.added.length} added`);
  if (diff.removed.length > 0) parts.push(`-${diff.removed.length} removed`);
  if (diff.changed.length > 0) parts.push(`~${diff.changed.length} changed`);
  if (diff.unchanged.length > 0) parts.push(`=${diff.unchanged.length} unchanged`);
  return parts.join(", ") || "no DAGs";
};

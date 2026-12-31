// The report behind `fugue diff`: what a new version of a DAG means for the runs
// and the Response Cache entries of the old one. Pure: `diff.ts` reads the files.

import { diffBehaviour, llmByNode, NOTHING_SETTLED, unresolvedPrompts, type BehaviourDiff, type BehaviourManifest, type SettledNodes } from "../checkpoint/behaviour-manifest.js";
import { checkResume, type DagStamp, type ResumeCheck, type StoredStamp } from "../checkpoint/dag-stamp.js";
import type { DagPhase } from "../dag-runtime/types.js";
import type { BehaviourChange } from "../types/behaviour-change.js";
import type { LlmBehaviour } from "../types/llm-behaviour.js";

/** One version of a DAG, read from its module or from a snapshot of it. */
export interface DagVersion {
  readonly dagId: string;
  readonly stamp: DagStamp;
}

/** What a run's checkpoint says about it. */
export interface StoredCheckpoint {
  readonly phase: DagPhase["kind"];
  readonly stamp: StoredStamp;
  readonly settled: SettledNodes;
}

export interface StoredRuns {
  readonly runs: readonly (StoredCheckpoint & { readonly run: string })[];
  readonly unreadable: readonly { readonly run: string; readonly problem: string }[];
  /** Entries of the directory that hold no checkpoint. */
  readonly ignored: readonly string[];
}

type RunVerdict = {
  readonly run: string;
  /** Where it stopped. No checkpoint is written for a failure, so a failed run shows the phase before it. */
  readonly phase: DagPhase["kind"];
  /** Whether the run has the topology of either version; if not, it is from an older one, of another DAG, or unstamped. */
  readonly recognised: boolean;
} & (
  | { readonly verdict: "refused"; readonly changes: readonly BehaviourChange[] }
  | { readonly verdict: "continues"; readonly against: "manifest"; readonly changes: readonly BehaviourChange[] }
  | { readonly verdict: "continues"; readonly against: Exclude<ResumeCheck["against"], "manifest">; readonly changes: readonly [] }
);

interface RunsReport extends Pick<StoredRuns, "unreadable" | "ignored"> {
  /** Every run that has not finished. */
  readonly checked: readonly RunVerdict[];
  /** How many runs reached their end, and so are not affected. */
  readonly finished: number;
}

interface CacheReport {
  /** LLM nodes that no longer find their stored answers, and the settings that changed. */
  readonly missed: readonly { readonly node: string; readonly fields: readonly string[] }[];
  /** LLM nodes for which one version leaves a setting unknown, so this cannot be told. */
  readonly unknown: readonly string[];
}

interface VersionSummary {
  readonly dagId: string;
  readonly unresolvedPrompts: readonly string[];
}

export interface VersionDiff {
  readonly before: VersionSummary;
  readonly after: VersionSummary;
  /** No stored run is refused or unreadable, and the directory did not hold only other things; without stored runs, a run parked under `before` continues. */
  readonly safe: boolean;
  /** What happens to a run parked under `before` that may still read everything. One that is past a changed schema can continue: see `runs`. */
  readonly parkedRun: "refused" | "continues";
  readonly changes: BehaviourDiff;
  readonly cache: CacheReport;
  /** `null` when no stored runs were given. */
  readonly runs: RunsReport | null;
}

const changedSettings = (before: LlmBehaviour, after: LlmBehaviour): readonly string[] =>
  (Object.keys(before) as (keyof LlmBehaviour)[])
    .filter((field) => before[field] !== null && after[field] !== null && before[field] !== after[field])
    .sort();

/**
 * The Response Cache key ends in a hash of the node's LLM behaviour, so any
 * changed setting misses every entry the node has stored.
 */
const cacheReport = (before: BehaviourManifest, after: BehaviourManifest): CacheReport => {
  const live = new Map(llmByNode(after));
  const nodes = llmByNode(before).flatMap(([node, was]) => {
    const is = live.get(node);
    if (is === undefined || (was === null && is === null)) return [];
    const fields = was === null || is === null ? [] : changedSettings(was, is);
    return [{ node, fields, known: was !== null && is !== null && was.prompt !== null && is.prompt !== null }];
  });
  return {
    missed: nodes.filter(({ fields }) => fields.length > 0).map(({ node, fields }) => ({ node, fields })),
    unknown: nodes.filter(({ fields, known }) => fields.length === 0 && !known).map(({ node }) => node),
  };
};

const isFinished = ({ phase }: StoredCheckpoint): boolean => phase === "succeeded" || phase === "failed";

const runsReport = ({ runs, unreadable, ignored }: StoredRuns, before: DagStamp, after: DagStamp): RunsReport => {
  const known: readonly (string | undefined)[] = [before.__dagFingerprint, after.__dagFingerprint];
  const unfinished = runs.filter((run) => !isFinished(run));
  return {
    checked: unfinished.map(({ run, phase, stamp, settled }): RunVerdict => {
      const seen = { run, phase, recognised: known.includes(stamp.__dagFingerprint) };
      const resumed = checkResume(stamp, after, settled);
      if (!resumed.ok) return { ...seen, verdict: "refused", changes: resumed.error.changes };
      const check = resumed.value;
      return check.against === "manifest"
        ? { ...seen, verdict: "continues", against: check.against, changes: check.changes }
        : { ...seen, verdict: "continues", against: check.against, changes: [] };
    }),
    finished: runs.length - unfinished.length,
    unreadable,
    ignored,
  };
};

/** An empty directory means no parked run; one that holds only other things is most likely the wrong one. */
const allContinue = ({ checked, finished, unreadable, ignored }: RunsReport): boolean =>
  unreadable.length === 0
  && checked.every(({ verdict }) => verdict === "continues")
  && (checked.length + finished > 0 || ignored.length === 0);

const summaryOf = ({ dagId, stamp }: DagVersion): VersionSummary =>
  ({ dagId, unresolvedPrompts: unresolvedPrompts(stamp.__behaviourManifest) });

/** Compare two versions, and hold every stored run to the new one as its resume would. */
export const diffVersions = (before: DagVersion, after: DagVersion, stored: StoredRuns | null): VersionDiff => {
  const continues = checkResume(before.stamp, after.stamp, NOTHING_SETTLED).ok;
  const runs = stored === null ? null : runsReport(stored, before.stamp, after.stamp);
  const manifests = [before.stamp.__behaviourManifest, after.stamp.__behaviourManifest] as const;
  return {
    before: summaryOf(before),
    after: summaryOf(after),
    safe: runs === null ? continues : allContinue(runs),
    parkedRun: continues ? "continues" : "refused",
    changes: diffBehaviour(...manifests),
    cache: cacheReport(...manifests),
    runs,
  };
};

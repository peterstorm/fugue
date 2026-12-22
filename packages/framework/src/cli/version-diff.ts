// The report behind `fugue diff`: what a new version of a DAG means for the runs
// and the Response Cache entries of the old one. Pure: `diff.ts` reads the files.

import { diffBehaviour, unresolvedPrompts, type BehaviourDiff, type BehaviourManifest } from "../checkpoint/behaviour-manifest.js";
import { checkResume, type DagStamp, type ResumeCheck } from "../checkpoint/dag-stamp.js";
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
  /** Empty for a run that was never stamped; without a manifest when written before ADR-0116. */
  readonly stamp: Partial<DagStamp>;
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
  /** Whether the run has the topology of either version; if not, it is from an older one, or of another DAG. */
  readonly recognised: boolean;
  readonly changes: readonly BehaviourChange[];
} & (
  | { readonly verdict: "refused" }
  | { readonly verdict: "continues"; readonly against: ResumeCheck["against"] }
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
  /** No stored run is refused; without stored runs, a run parked under `before` would not be. */
  readonly safe: boolean;
  /** What happens to a run parked under `before`. */
  readonly parkedRun: "refused" | "continues";
  readonly changes: BehaviourDiff;
  readonly cache: CacheReport;
  /** `null` when no stored runs were given. */
  readonly runs: RunsReport | null;
}

/** What each node declares about its LLM call, a map's children as `map.child`. */
const llmByNode = (manifest: BehaviourManifest): ReadonlyMap<string, LlmBehaviour | null> =>
  new Map(manifest.nodes.flatMap(({ id, llm, map }): readonly (readonly [string, LlmBehaviour | null])[] => [
    [id, llm],
    ...(map?.nodes ?? []).map((child) => [`${id}.${child.id}`, child.llm] as const),
  ]));

const changedSettings = (before: LlmBehaviour, after: LlmBehaviour): readonly string[] =>
  (Object.keys(before) as (keyof LlmBehaviour)[])
    .filter((field) => before[field] !== null && after[field] !== null && before[field] !== after[field])
    .sort();

/**
 * The Response Cache key ends in a hash of the node's LLM behaviour, so any
 * changed setting misses every entry the node has stored.
 */
const cacheReport = (before: BehaviourManifest, after: BehaviourManifest): CacheReport => {
  const live = llmByNode(after);
  const nodes = [...llmByNode(before)].flatMap(([node, was]) => {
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
    checked: unfinished.map(({ run, phase, stamp }): RunVerdict => {
      const seen = { run, phase, recognised: known.includes(stamp.__dagFingerprint) };
      const resumed = checkResume(stamp, after);
      if (!resumed.ok) return { ...seen, verdict: "refused", changes: resumed.error.changes };
      const { against } = resumed.value;
      return { ...seen, verdict: "continues", against, changes: against === "manifest" ? resumed.value.changes : [] };
    }),
    finished: runs.length - unfinished.length,
    unreadable,
    ignored,
  };
};

const allContinue = ({ checked, unreadable }: RunsReport): boolean =>
  unreadable.length === 0 && checked.every(({ verdict }) => verdict === "continues");

const summaryOf = ({ dagId, stamp }: DagVersion): VersionSummary =>
  ({ dagId, unresolvedPrompts: unresolvedPrompts(stamp.__behaviourManifest) });

/** Compare two versions, and hold every stored run to the new one as its resume would. */
export const diffVersions = (before: DagVersion, after: DagVersion, stored: StoredRuns | null): VersionDiff => {
  const continues = checkResume(before.stamp, after.stamp).ok;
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

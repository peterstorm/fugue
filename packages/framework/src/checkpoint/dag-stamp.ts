// The stamp a checkpoint carries: which DAG wrote it, and whether another DAG
// may resume it (ADR-0116). Pure. A resume and `fugue diff` both decide here,
// so the check before a deploy cannot disagree with the resume after it.

import type { BehaviourChange } from "../types/behaviour-change.js";
import type { DagDef } from "../types/dag.js";
import type { PromptAccess } from "../types/node.js";
import { type Result, ok, err } from "../types/result.js";
import {
  behaviourManifest,
  diffBehaviour,
  manifestContractHash,
  unresolvedPrompts,
  type BehaviourManifest,
  type SettledNodes,
} from "./behaviour-manifest.js";
import { dagFingerprint } from "./fingerprint.js";

/** The identity of the DAG a checkpoint is written under. */
export interface DagStamp {
  readonly __dagFingerprint: string;
  readonly __behaviourManifest: BehaviourManifest;
}

/**
 * The stamp read back from a checkpoint: none for a run that was never stamped,
 * and no manifest for one from before ADR-0116 or of another manifest version.
 */
export type StoredStamp =
  | DagStamp
  | { readonly __dagFingerprint: string; readonly __behaviourManifest?: undefined }
  | { readonly __dagFingerprint?: undefined; readonly __behaviourManifest?: undefined };

/** Only the stamp of a checkpoint's parsed context, which also holds everything the run produced. */
export const storedStampOf = ({ __dagFingerprint, __behaviourManifest }: Partial<DagStamp>): StoredStamp => {
  if (__dagFingerprint === undefined) return {};
  return __behaviourManifest === undefined ? { __dagFingerprint } : { __dagFingerprint, __behaviourManifest };
};

/** `prompts` resolves registry prompts; `null` leaves them unknown. */
export const dagStampOf = (dag: DagDef, prompts: PromptAccess | null): DagStamp => ({
  __dagFingerprint: dagFingerprint(dag),
  __behaviourManifest: behaviourManifest(dag, prompts),
});

/** What a stored checkpoint was held to before its run may continue. */
export type ResumeCheck =
  /** Unstamped: a fresh job. */
  | { readonly against: "nothing" }
  /** No comparable manifest. */
  | { readonly against: "topology" }
  | {
      readonly against: "manifest";
      /** The changes the run continues across. */
      readonly changes: readonly BehaviourChange[];
      /** The nodes whose prompt could not be resolved, and so was not compared. */
      readonly unresolvedPrompts: readonly string[];
    };

/** Why a checkpoint may not resume: the two hashes that differ, and the changes when a manifest names them. */
export interface ResumeRefusal {
  readonly expected: string;
  readonly actual: string;
  readonly changes: readonly BehaviourChange[];
}

/** Decide whether a stored checkpoint may resume under the live DAG. `settled` is how far its run came. */
export const checkResume = (
  { __dagFingerprint: actual, __behaviourManifest: manifest }: StoredStamp,
  live: DagStamp,
  settled: SettledNodes,
): Result<ResumeCheck, ResumeRefusal> => {
  if (actual === undefined) return ok({ against: "nothing" });
  const { refused, recorded } = manifest === undefined
    ? { refused: [], recorded: [] }
    : diffBehaviour(manifest, live.__behaviourManifest, settled);
  if (actual !== live.__dagFingerprint) return err({ expected: live.__dagFingerprint, actual, changes: refused });
  if (manifest === undefined) return ok({ against: "topology" });
  return refused.length > 0
    ? err({ expected: manifestContractHash(live.__behaviourManifest), actual: manifestContractHash(manifest), changes: refused })
    : ok({ against: "manifest", changes: recorded, unresolvedPrompts: unresolvedPrompts(live.__behaviourManifest) });
};

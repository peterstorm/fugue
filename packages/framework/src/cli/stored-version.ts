// The files `fugue diff` reads back: a snapshot of a DAG version, and a stored
// run's checkpoint. Pure: text in, parsed value out.

import { z } from "zod";
import { BEHAVIOUR_MANIFEST_VERSION, parseBehaviourManifest } from "../checkpoint/behaviour-manifest.js";
import { storedStampOf } from "../checkpoint/dag-stamp.js";
import { isDagFingerprint } from "../checkpoint/fingerprint.js";
import { settledNodesOf } from "../dag-runtime/settled-nodes.js";
import { readStoredCheckpoint } from "../file/stored-checkpoint.js";
import { tryFromJson } from "../state-machine/serialize.js";
import { type Result, ok, err, map } from "../types/result.js";
import type { DagVersion, StoredCheckpoint } from "./version-diff.js";

const SNAPSHOT_KIND = "fugue-snapshot";

/** What `fugue snapshot` prints. No path or time, so an unchanged DAG prints the same bytes everywhere. */
export const snapshotOf = ({ dagId, stamp }: DagVersion) => ({
  ok: true,
  kind: SNAPSHOT_KIND,
  dagId,
  fingerprint: stamp.__dagFingerprint,
  manifest: stamp.__behaviourManifest,
}) as const;

const snapshotSchema = z.object({
  kind: z.literal(SNAPSHOT_KIND),
  dagId: z.string(),
  fingerprint: z.custom<string>(isDagFingerprint),
  manifest: z.unknown(),
});

export const parseSnapshot = (text: string): Result<DagVersion, string> => {
  const raw = tryFromJson(text);
  if (!raw.ok) return err("is not JSON");
  const snapshot = snapshotSchema.safeParse(raw.value);
  if (!snapshot.success) return err("is not a snapshot: save one with `fugue snapshot <dag.ts>`");
  const manifest = parseBehaviourManifest(snapshot.data.manifest);
  if (!manifest.ok) return err(`manifest ${manifest.error}`);
  if (manifest.value === undefined) {
    return err(`was saved by a framework with another manifest version than ${BEHAVIOUR_MANIFEST_VERSION}: save it again from the old DAG with this framework`);
  }
  const { dagId, fingerprint } = snapshot.data;
  return ok({ dagId, stamp: { __dagFingerprint: fingerprint, __behaviourManifest: manifest.value } });
};

/** Only the phase, the stamp and the node ids are kept, so the run's data does not stay in memory. */
export const parseStoredCheckpoint = (text: string): Result<StoredCheckpoint, string> =>
  map(readStoredCheckpoint(text), ({ state, context }) => ({ phase: state.kind, stamp: storedStampOf(context), settled: settledNodesOf(state, context) }));

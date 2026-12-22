// The files `fugue diff` reads back: a snapshot of a DAG version, and a stored
// run's checkpoint. Pure: text in, parsed value out. A problem never quotes the
// text, since a checkpoint holds the run's data and a JSON error can repeat it.

import { z } from "zod";
import { BEHAVIOUR_MANIFEST_VERSION, parseBehaviourManifest } from "../checkpoint/behaviour-manifest.js";
import { parsePersistedDagContext } from "../dag-runtime/persistence.js";
import { isDagPhaseKind } from "../dag-runtime/types.js";
import { tryFromJson } from "../state-machine/serialize.js";
import { type Result, ok, err } from "../types/result.js";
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
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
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

/** The file runtime's checkpoint.json. */
const fileCheckpointSchema = z.object({ schemaVersion: z.literal(1), data: z.unknown() });
/** The host's Redis value: a checkpoint in its own encoding, beside the run's approvals. */
const hostCheckpointSchema = z.object({ checkpoint: z.string() });
const kernelCheckpointSchema = z.object({ state: z.object({ kind: z.string() }), context: z.unknown() });

const checkpointIn = (raw: unknown): Result<unknown, string> => {
  const file = fileCheckpointSchema.safeParse(raw);
  if (file.success) return ok(file.data.data);
  const host = hostCheckpointSchema.safeParse(raw);
  if (!host.success) return err("is neither a file runtime checkpoint nor a host checkpoint");
  const inner = tryFromJson(host.data.checkpoint);
  return inner.ok ? inner : err("holds a checkpoint that is not JSON");
};

/** Read a run's checkpoint as a resume would, so one a resume calls corrupt is a problem here too. */
export const parseStoredCheckpoint = (text: string): Result<StoredCheckpoint, string> => {
  const raw = tryFromJson(text);
  if (!raw.ok) return err("is not JSON");
  const found = checkpointIn(raw.value);
  if (!found.ok) return found;
  const checkpoint = kernelCheckpointSchema.safeParse(found.value);
  if (!checkpoint.success || !isDagPhaseKind(checkpoint.data.state.kind)) return err("is not the checkpoint of a DAG run");
  const context = parsePersistedDagContext(checkpoint.data.context);
  return context.ok ? ok({ phase: checkpoint.data.state.kind, stamp: context.value }) : err(context.error);
};

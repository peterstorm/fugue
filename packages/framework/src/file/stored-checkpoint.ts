// A stored run's checkpoint, from the text its store keeps. Pure. A problem never
// quotes the text, since a checkpoint holds the run's data and a JSON error can
// repeat it.

import { z } from "zod";
import { JOURNAL_SCHEMA_VERSION } from "./layout.js";
import { tryFromJson } from "../state-machine/serialize.js";
import type { KernelCheckpoint } from "../state-machine/types.js";
import { type Result, ok, err } from "../types/result.js";
import { parseDagCheckpoint } from "../dag-runtime/checkpoint-envelope.js";
import type { PersistedDagContext } from "../dag-runtime/persistence.js";
import type { DagPhase } from "../dag-runtime/types.js";

/** The file runtime's checkpoint.json. */
const fileCheckpointSchema = z.object({ schemaVersion: z.literal(JOURNAL_SCHEMA_VERSION), data: z.unknown() });
/** The host's Redis value: a checkpoint in its own encoding, beside the run's approvals. */
const hostCheckpointSchema = z.object({ checkpoint: z.string() });

const checkpointIn = (raw: unknown): Result<unknown, string> => {
  const file = fileCheckpointSchema.safeParse(raw);
  if (file.success) return ok(file.data.data);
  const host = hostCheckpointSchema.safeParse(raw);
  if (!host.success) return err("is neither a file runtime checkpoint nor a host checkpoint");
  const inner = tryFromJson(host.data.checkpoint);
  return inner.ok ? inner : err("holds a checkpoint that is not JSON");
};

/** Read a stored checkpoint, of the file runtime or the host, with the parser a host resume uses. */
export const readStoredCheckpoint = (text: string): Result<KernelCheckpoint<DagPhase, PersistedDagContext>, string> => {
  const raw = tryFromJson(text);
  if (!raw.ok) return err("is not JSON");
  const found = checkpointIn(raw.value);
  if (!found.ok) return found;
  const checkpoint = parseDagCheckpoint(found.value);
  return checkpoint.ok ? checkpoint : err(`is not a readable DAG checkpoint: invalid ${checkpoint.error}`);
};

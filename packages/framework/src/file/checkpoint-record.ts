// Pure checkpoint smart constructor for the file journal.
//
// A checkpoint commit is an opaque capability over validated, lossless JSON
// bytes for `{ schemaVersion: 1, data }`; the snapshot rebuilt from those bytes
// stays module-private (`checkpointDataOf`, used by `file/job.ts`).
// `FileJournal.writeCheckpoint` accepts only values minted here: the nominal
// type stops TypeScript callers and the module-private WeakSet stops forgery.
//
// The ordinal is required on write, so a caller can never commit genesis over
// a later ordinal; absent-means-genesis is a read rule for legacy bytes only
// (`parseCheckpointTransitions`).
//
// The WeakSet is module-instance-scoped: a commit from a duplicated copy of
// this module fails `isFileCheckpointCommit`. That fails closed; suspect two
// live copies before suspecting corruption.

import { deepJsonEqual, serializeValue } from "../state-machine/serialize.js";
import { parseTransitionOrdinal, TRANSITIONS_FIELD } from "../state-machine/transition-ordinal.js";
import type { KernelCheckpoint } from "../state-machine/types.js";
import { safeDiagnosticRender } from "../types/safe-error.js";
import { fileOperationError, fileThrownValueMessage } from "./boundary-error.js";
import { assertLosslessEvent, losslessRoundTrip } from "./event-record.js";
import { JOURNAL_SCHEMA_VERSION } from "./layout.js";

const CHECKPOINT_DATA_FIELDS: readonly string[] = ["state", "context", TRANSITIONS_FIELD];

/** Runtime brand on every issued commit; the WeakSet is the real gate. */
const FILE_CHECKPOINT_COMMIT: unique symbol = Symbol("FILE_CHECKPOINT_COMMIT");
declare const FILE_CHECKPOINT_DATA_TYPE: unique symbol;

/** Opaque, losslessness-proved checkpoint bytes. Decoded data is not public. */
export interface FileCheckpointCommit<S, C> {
  readonly json: string;
  readonly [FILE_CHECKPOINT_COMMIT]: true;
  /** Compile-time-only invariant carried by the private module symbol. */
  readonly [FILE_CHECKPOINT_DATA_TYPE]?: KernelCheckpoint<S, C>;
}

const issuedCommits = new WeakSet<object>();
const issuedCommitData = new WeakMap<object, KernelCheckpoint<unknown, unknown>>();

const checkpointDataKind = (data: unknown): string => {
  if (data === null) return "null";
  if (Array.isArray(data)) return "Array";
  return typeof data;
};

const hasExactCheckpointDataKeys = (data: object): boolean => {
  const keys = Object.keys(data);
  return keys.length === CHECKPOINT_DATA_FIELDS.length && CHECKPOINT_DATA_FIELDS.every((field) => keys.includes(field));
};

/** Runtime capability check used by the throwing journal boundary. */
export const isFileCheckpointCommit = (
  value: unknown,
): value is FileCheckpointCommit<unknown, unknown> =>
  typeof value === "object" && value !== null && issuedCommits.has(value);

/** Package-internal accessor for `file/job.ts`; omitted from the public barrel. */
export const checkpointDataOf = <S, C>(
  commit: FileCheckpointCommit<S, C>,
): KernelCheckpoint<S, C> => {
  const data = issuedCommitData.get(commit);
  if (data === undefined) throw new TypeError("checkpoint commit was not minted by this module instance");
  return data as KernelCheckpoint<S, C>;
};

/**
 * Mint a commit: pre-scan the envelope (FR-009), serialize once, round-trip
 * verify, and rebuild the snapshot from those exact bytes so in-memory state
 * can never diverge from `checkpoint.json`.
 */
const serializeFileCheckpointUnchecked = <S, C>(
  data: KernelCheckpoint<S, C>,
): FileCheckpointCommit<S, C> => {
  // Shape gate: a non-object `data` is lossless, so without this it would
  // fail only late, at the caller's decode on resume.
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error(
      `serializeFileCheckpoint: data must be a plain object (the { state, context, transitions } envelope), got ${checkpointDataKind(data)}: ${safeDiagnosticRender(data)} (FR-009)`,
    );
  }
  if (!hasExactCheckpointDataKeys(data)) {
    throw new Error(
      `serializeFileCheckpoint: data must contain exactly the own enumerable fields { state, context, transitions }, got ${safeDiagnosticRender(Object.keys(data))} (FR-009)`,
    );
  }
  // Parse the ordinal; never trust the brand from an untyped caller.
  const transitions = parseTransitionOrdinal(data.transitions);
  if (!transitions.ok) {
    throw new Error(`serializeFileCheckpoint: ${transitions.error.message} (FR-009)`);
  }
  const kernelData: KernelCheckpoint<S, C> = {
    state: data.state,
    context: data.context,
    transitions: transitions.value,
  };

  const payload = { schemaVersion: JOURNAL_SCHEMA_VERSION, data: kernelData };
  try {
    assertLosslessEvent(payload, {
      operation: "serializeFileCheckpoint",
      root: "data",
    });
  } catch (error) {
    throw new Error(
      `checkpoint payload is not losslessly serializable — ${fileThrownValueMessage(error)} (FR-009)`,
    );
  }

  // The message tails are this codec's pinned inventory.
  const { json, parsed } = losslessRoundTrip(
    payload,
    {
      unserializable: (inner) =>
        `checkpoint payload is not toJson-serializable — ${inner} (FR-009)`,
      notAString: (rendered) =>
        `serialized checkpoint did not produce a JSON string (${rendered}) (FR-009)`,
      parseBackFailed: (inner) =>
        `serialized checkpoint failed to parse back — ${inner} (FR-009)`,
      verdictExcepted: (inner) =>
        `serialized checkpoint failed the losslessness round-trip verification — ${inner} (FR-009)`,
      verdictFailed:
        "checkpoint data is not lossless through toJson — JSON silently drops or mutates non-JSON values (for example, non-finite numbers become null); refusing to persist bytes that diverge from caller state (FR-009)",
    },
    (parsedValue) => {
      if (
        typeof parsedValue !== "object" || parsedValue === null ||
        Array.isArray(parsedValue) ||
        !Object.prototype.hasOwnProperty.call(parsedValue, "data")
      ) {
        throw new Error("serialized checkpoint did not round-trip to the required data envelope (FR-009)");
      }
    },
    (parsedValue) => {
      const detached = (parsedValue as { readonly data: KernelCheckpoint<S, C> }).data;
      return deepJsonEqual(serializeValue(detached), serializeValue(kernelData));
    },
  );

  // The restored value is what the caller's parseCheckpoint would receive.
  const restored = (parsed as { readonly data: KernelCheckpoint<S, C> }).data;
  const detached: KernelCheckpoint<S, C> = {
    state: restored.state,
    context: restored.context,
    transitions: transitions.value,
  };

  const commit = Object.freeze({
    json,
    [FILE_CHECKPOINT_COMMIT]: true as const,
  }) as FileCheckpointCommit<S, C>;
  issuedCommits.add(commit);
  issuedCommitData.set(commit, detached as KernelCheckpoint<unknown, unknown>);
  return commit;
};

/** Parse caller checkpoint data into an opaque commit; throws only typed errors. */
export const serializeFileCheckpoint = <S, C>(
  data: KernelCheckpoint<S, C>,
): FileCheckpointCommit<S, C> => {
  try {
    return serializeFileCheckpointUnchecked(data);
  } catch (error) {
    // Deterministic for the same payload, so `retriabilityOf` fast-fails it.
    throw fileOperationError("serializeFileCheckpoint", "checkpoint data", error, "permanent");
  }
};

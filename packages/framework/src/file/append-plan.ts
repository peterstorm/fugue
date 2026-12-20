// The pure decision core of a journal append: what `appendEvent` (`journal.ts`)
// decides once it holds the lock and the listing. Gives the SC-003 convergence,
// FR-015 dedup and sequence-ceiling rules a test surface with no temp directory.
//
// Imports no Node built-ins (FR-041).

import {
  EVENTS_DIR,
  MAX_LEXICOGRAPHIC_SEQUENCE,
  keyDigest,
  eventFileName,
  eventDigestOf,
} from "./layout.js";
import {
  parseJournalSequence,
  parseRecordedAtMs,
  serializeFileEventRecord,
} from "./event-record.js";
import type { DedupKey, RecordedAtMs } from "./event-record.js";
import type { FrameworkError } from "../types/errors.js";
import { err, type Result } from "../types/result.js";
import { fileCacheError, fileThrownValueMessage, type FileOperation } from "./boundary-error.js";

/**
 * The ADR-0080 typed failure for the journal's capacity ceiling. Exported so
 * it can be tested without a 1,000,000-record directory.
 */
export const journalCapacityError = (
  operation: Extract<FileOperation, "appendEvent">,
  directory: string,
  sequence: number,
): FrameworkError =>
  fileCacheError(
    operation,
    `${operation} failed for run directory ${directory}: sequence ${sequence} exceeds the 6-digit lexicographic ceiling ${MAX_LEXICOGRAPHIC_SEQUENCE} (${EVENTS_DIR} listing) — journal capacity exhausted`,
    "permanent",
  );

/**
 * Has this keyed append already been committed? The filename digest suffix is
 * the durable fact, so a retry converges on exactly one record (SC-003). The
 * listing must already be verified as regular, name-valid files. Separate from
 * `planAppend` so a deduped append never reads the clock.
 */
export const isAlreadyCommitted = (
  existing: readonly string[],
  dedupKey: DedupKey,
): boolean => {
  if (dedupKey === "") return false;
  const digest = keyDigest(dedupKey);
  return existing.some((name) => name.endsWith(`-${digest}.json`));
};

/**
 * Read the injected clock once and mint `recordedAtMs` through
 * `parseRecordedAtMs`. Total: a throwing or non-finite clock is an `err`
 * naming the clock. The reading is used verbatim (no rounding or clamping).
 */
export const stampRecordedAt = (now: () => unknown): Result<RecordedAtMs, string> => {
  const failed = (detail: string): Result<RecordedAtMs, string> =>
    err(`clock failed while stamping the append: ${detail}`);
  let reading: unknown;
  try {
    reading = now();
  } catch (error) {
    return failed(fileThrownValueMessage(error));
  }
  const parsed = parseRecordedAtMs(reading);
  return parsed.ok ? parsed : failed(parsed.error);
};

/** The bytes and the durable name a planned append commits. */
export interface AppendPlan {
  /** File name (not path) under the run's events directory. */
  readonly fileName: string;
  /** Round-trip-verified canonical record bytes. */
  readonly json: string;
}

/** The `event` member of bytes `serializeFileEventRecord` just produced. */
const canonicalEventOf = (json: string): unknown => {
  const record: unknown = JSON.parse(json);
  if (typeof record !== "object" || record === null) {
    throw new Error("serializeFileEventRecord produced a non-object record");
  }
  return "event" in record ? record.event : undefined;
};

/**
 * Decide the record an append commits: sequence, canonical bytes and file
 * name. Throws typed failures only. Call `isAlreadyCommitted` first.
 */
export const planAppend = (args: {
  readonly existing: readonly string[];
  readonly dedupKey: DedupKey;
  readonly recordedAtMs: RecordedAtMs;
  readonly event: unknown;
  /** Diagnostics only — named in the capacity failure. */
  readonly directory: string;
}): AppendPlan => {
  const { existing, dedupKey, recordedAtMs, event, directory } = args;

  const parsedSequence = parseJournalSequence(existing.length);
  if (!parsedSequence.ok) {
    // An array length can fail only on the ceiling.
    throw journalCapacityError("appendEvent", directory, existing.length);
  }

  const sequence = parsedSequence.value;
  const json = serializeFileEventRecord(sequence, dedupKey, recordedAtMs, event);

  // Digest the persisted bytes, never the caller's event again: a stateful
  // proxy could serialize one value and digest another (FR-009).
  const canonicalEvent = canonicalEventOf(json);

  return {
    fileName: eventFileName(sequence, eventDigestOf({ dedupKey, sequence, event: canonicalEvent })),
    json,
  };
};

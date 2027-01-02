// Strict read side of the file event log (FR-008/FR-009, ADR-0076).
//
// `readFileEventRecords` / `readFileEvents` rebuild the journal from the sorted
// listing of `<directory>/events/*.json`. Every record crosses the strict codec
// (`parseStoredEventRecord`), and the filename is verified against the content:
//
//   1. prefix ↔ content sequence (via `parseEventFileName`, whose 6-digit shape
//      also bounds the sequence at the ceiling)
//   2. strict contiguity — the i-th record must carry `sequence === i`
//   3. filename digest ↔ `eventDigestOf(record)` — a tamper/tear check
//
// Any violation returns `err` naming the file: the log is authoritative, so a
// corrupt entry is never silently dropped (FR-009). The reader returns
// `cache-error`; the resume layer re-tags corruption as `checkpoint-corrupt`.
//
// No lock: records are immutable and committed by rename, and lock and `.tmp.`
// entries never match `*.json` (ADR-0078).
//
// INV-1: `node:fs`, `node:path` only among node built-ins.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { EVENTS_DIR, CHECKPOINT_FILE, eventDigestOf, eventFileName, parseEventFileName } from "./layout.js";
import { parseStoredEventRecord } from "./event-record.js";
import type { FileEventRecord } from "./event-record.js";
import { deepFreeze } from "./deep-freeze.js";
import type { Result } from "../types/result.js";
import { ok, err } from "../types/result.js";
import type { FrameworkError } from "../types/errors.js";
import {
  fileCacheError,
  fileOperationError,
  type FileOperation,
} from "./boundary-error.js";
import {
  probeErrorCode,
  safeErrorMessage,
  safeErrorMessageWithCodeProbe,
  isMissingPathProbe,
  isMissingPathError,
} from "../types/safe-error.js";
import type { RecordedEvent } from "../state-machine/types.js";
import { recordedEvent } from "../state-machine/recorded-event.js";

type StrictReadFailure = Readonly<{
  readonly message: string;
  /** Set only for deterministic on-disk conditions; fs I/O failures leave it absent. */
  readonly permanent?: true;
}>;

type StrictResult = Result<readonly FileEventRecord[], StrictReadFailure>;

/**
 * The durable event listing (`*.json` names, sorted), shared by the writer and
 * the reader. Raw-throwing: each caller maps errors for its own surface.
 */
export const listJsonFileNames = (dir: string): string[] =>
  readdirSync(dir).filter((name) => name.endsWith(".json")).sort();

// ENOENT = no events dir yet = empty journal.
const listEventNames = (eventsDir: string): Result<readonly string[], StrictReadFailure> => {
  try {
    return ok(listJsonFileNames(eventsDir));
  } catch (error) {
    const codeProbe = probeErrorCode(error);
    if (isMissingPathProbe(codeProbe)) return ok([]);
    return err({
      message: `read ${eventsDir}: ${safeErrorMessageWithCodeProbe(error, codeProbe)}`,
    });
  }
};

const readEventFileText = (source: string): Result<string, StrictReadFailure> => {
  try {
    return ok(readFileSync(source, "utf-8"));
  } catch (error) {
    // A directory squatting a record name (EISDIR) only clears by manual
    // removal, so it is permanent; every other errno is environment class.
    const codeProbe = probeErrorCode(error);
    const squattingEntry = codeProbe.kind === "code" && codeProbe.code === "EISDIR";
    return err({
      message: `${source}: read failed: ${safeErrorMessage(error)} (FR-009)`,
      ...(squattingEntry ? { permanent: true } : {}),
    });
  }
};

// The three filename ↔ content checks (FR-009), in order. `position` is the
// number of records already accepted, i.e. the sequence this record must carry.
const verifyRecordAgainstName = (
  name: string,
  source: string,
  record: FileEventRecord,
  position: number,
): StrictReadFailure | null => {
  // 1. Filename prefix ↔ content sequence.
  const parsedName = parseEventFileName(name);
  if (parsedName === null || parsedName.sequence !== record.sequence) {
    return {
      message: `${source}: filename prefix "${name.slice(0, 6)}" does not match record sequence ${record.sequence} (FR-009)`,
      permanent: true,
    };
  }

  // 2. Strict contiguity: a gap or duplicate is corruption, never a silent drop.
  if (record.sequence !== position) {
    return {
      message: `${source}: sequence ${record.sequence} breaks strict contiguity — expected ${position} (FR-009)`,
      permanent: true,
    };
  }

  // 3. Filename digest ↔ content recompute (ADR-0076 tamper/tear check).
  // `eventFileName` re-validates both sides, so this equality is exact.
  const expected = eventFileName(record.sequence, eventDigestOf(record));
  if (name !== expected) {
    return {
      message: `${source}: filename digest does not match the recomputed content digest (expected ${expected}, FR-009)`,
      permanent: true,
    };
  }
  return null;
};

// One listed file → one verified record. Parse failures are permanent.
const readVerifiedRecord = (
  eventsDir: string,
  name: string,
  position: number,
): Result<FileEventRecord, StrictReadFailure> => {
  const source = join(eventsDir, name);
  const contents = readEventFileText(source);
  if (!contents.ok) return contents;
  const parsed = parseStoredEventRecord(contents.value, source);
  if (!parsed.ok) return err({ message: parsed.error, permanent: true });
  const violation = verifyRecordAgainstName(name, source, parsed.value, position);
  return violation === null ? ok(parsed.value) : err(violation);
};

/** The strict read path shared by both public readers; no events dir ⇒ `ok([])`. */
const readStrict = (directory: string): StrictResult => {
  const eventsDir = join(directory, EVENTS_DIR);
  const names = listEventNames(eventsDir);
  if (!names.ok) return names;

  const records: FileEventRecord[] = [];
  for (const name of names.value) {
    const record = readVerifiedRecord(eventsDir, name, records.length);
    if (!record.ok) return record;
    // Frozen so a consumer cannot corrupt the load-bearing append order.
    records.push(deepFreeze(record.value));
  }
  return ok(deepFreeze(records));
};

/** Tag a strict-read failure with the entry-point operation (ADR-0080). */
const failure = (operation: FileOperation, reason: StrictReadFailure): FrameworkError =>
  fileCacheError(operation, reason.message, reason.permanent === true ? "permanent" : undefined);

/** Unvalidated `checkpoint.json` bytes, branded so the strict-parse obligation is in the type. */
export type RawCheckpointJson = string & {
  readonly __rawCheckpointJson: unique symbol;
};

/** Mint the brand at the byte-read boundary. Not a validation gate. */
export const rawCheckpointJson = (value: string): RawCheckpointJson =>
  value as RawCheckpointJson;

/**
 * Raw read of `<directory>/checkpoint.json`, shared by the journal and the
 * resume proof: `null` only on ENOENT, any other failure throws a typed
 * `cache-error(readCheckpoint)` (FR-009/ADR-0080).
 */
export const readCheckpointFile = (directory: string): RawCheckpointJson | null => {
  try {
    return rawCheckpointJson(readFileSync(join(directory, CHECKPOINT_FILE), "utf-8"));
  } catch (error) {
    // ENOENT only: EACCES/ENOTDIR must not read as "no checkpoint".
    if (isMissingPathError(error)) return null;
    throw fileOperationError("readCheckpoint", `run directory ${directory}`, error);
  }
};

/**
 * Strictly read every validated `FileEventRecord` of the journal, in append
 * order. Fails closed on ANY corrupt record, sequence break, or filename
 * mismatch, naming the offending file. Missing events directory ⇒ `ok([])`.
 */
export const readFileEventRecords = (directory: string): Result<readonly FileEventRecord[], FrameworkError> => {
  try {
    const result = readStrict(directory);
    return result.ok ? ok(result.value) : err(failure("readFileEventRecords", result.error));
  } catch (error) {
    return err(fileOperationError("readFileEventRecords", "event-log directory", error));
  }
};

/**
 * Strictly read the journal as kernel `RecordedEvent` envelopes
 * (`{ recordedAtMs, event }`, FR-008) — directly replayable through the pure
 * `replayEvents` fold. Same strictness and failure mode as
 * `readFileEventRecords` (FR-009); envelopes preserve append order.
 */
export const readFileEvents = (directory: string): Result<readonly RecordedEvent<unknown>[], FrameworkError> => {
  try {
    const result = readStrict(directory);
    if (!result.ok) return err(failure("readFileEvents", result.error));
    const envelopes = result.value.map((r) => recordedEvent(r.recordedAtMs, r.event));
    return ok(deepFreeze(envelopes));
  } catch (error) {
    return err(fileOperationError("readFileEvents", "event-log directory", error));
  }
};

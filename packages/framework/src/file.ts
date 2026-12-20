/**
 * @fuguejs/framework/file — filesystem-backed durable-runtime subpath (FR-042).
 * Zero new package dependencies (FR-041) and no broker imports (FR-043, enforced
 * by `check-imports.ts`); `src/file/` uses only `node:fs`, `node:crypto` and
 * `node:path`. Result-bearing ports return `Result<_, FrameworkError>`; the
 * throwing surfaces throw only typed `FrameworkError` values (ADR-0080).
 * `parseStoredEventRecord` is the text entry point; `parseFileEventRecord` is
 * the deserialized-input stage.
 */

// Durable journal, strict event-log reader, and JobLike adapter.
export { createFileJournal, rawCheckpointJson } from "./file/journal.js";
export type {
  FileJournal,
  FileJournalOptions,
  RawCheckpointJson,
} from "./file/journal.js";
export { serializeFileCheckpoint } from "./file/checkpoint-record.js";
export { isFileCheckpointCommit } from "./file/checkpoint-record.js";
export type { FileCheckpointCommit } from "./file/checkpoint-record.js";
export { readFileEvents, readFileEventRecords } from "./file/event-log.js";
export { createFileJob, readFileJobSnapshot } from "./file/job.js";
export type {
  CreateFileJobArgs,
  FileJob,
  FileJobSnapshot,
} from "./file/job.js";
// Log-authoritative resume with the checkpoint agreement proof (ADR-0077).
export { resumeFileJob } from "./file/resume.js";
export type { ResumeFileJobArgs } from "./file/resume.js";
// Strict codec for journal event records.
export {
  assertExactRoundTrip,
  assertLosslessEvent,
  isDedupKey,
  parseFileEventRecord,
  parseStoredEventRecord,
  serializeFileEventRecord,
} from "./file/event-record.js";
export type { FileEventRecord } from "./file/event-record.js";
// Durable Checkpointer over per-run meta.json + nodes/<digest>.json.
export { createFileCheckpointer } from "./file/checkpointer.js";
export type { FileCheckpointerOptions } from "./file/checkpointer.js";
export { META_RECORD_NODE_ID } from "./file/checkpointer-codec.js";
// Durable FreshnessIndex with one digest-addressed atomic latest-write
// singleton per resource and lazy TTL (ADR-0079).
export { createFileFreshnessIndex } from "./file/freshness-index.js";
export type { FileFreshnessIndexOptions } from "./file/freshness-index.js";
// Atomic spend snapshots for host ledger adapters.
export { createFileSpendStore } from "./file/spend-store.js";
export type { FileSpendStore } from "./file/spend-store.js";
// Kernel envelope type consumed by `readFileEvents` / `replayEvents`.
export type { RecordedEvent } from "./state-machine/types.js";

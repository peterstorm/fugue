import { fwLogger } from "../logger.js";
import type { FrameworkError } from "../types/errors.js";
import { formatFrameworkError, isFrameworkError } from "../types/errors.js";
import { frameworkError as publicFrameworkError } from "../types/error-factories.js";
import { safeDiagnosticRender, safeErrorMessage } from "../types/safe-error.js";

/**
 * Total diagnostic rendering for a value thrown at a file-backend boundary.
 * A genuine framework value keeps its structured human rendering; malformed
 * lookalikes and hostile proxies fall back to the independently total caught-
 * value formatter. Diagnostics must never replace the failure being handled.
 */
export const fileThrownValueMessage = (value: unknown): string => {
  try {
    return isFrameworkError(value)
      ? formatFrameworkError(value)
      : safeErrorMessage(value);
  } catch {
    return safeErrorMessage(value);
  }
};

/** Closed operation vocabulary for file errors (`cache-error.operation` stays `string` publicly). */
export type FileOperation =
  | "acquireFileLock"
  | "appendEvent"
  | "assertExactRoundTrip"
  | "assertLosslessEvent"
  | "atomicWriteFile"
  | "createFileCheckpointer"
  | "createFileFreshnessIndex"
  | "createFileJob"
  | "createFileJournal"
  | "spendStore:create"
  | "spendStore:read"
  | "spendStore:add"
  | "data"
  | "eventDigestOf"
  | "eventFileName"
  | "freshness:findConflict"
  | "freshness:hasRecordedWrite"
  | "freshness:recordWrite"
  | "keyDigest"
  | "load"
  | "readCheckpoint"
  | "readFileEventRecords"
  | "readFileEvents"
  | "releaseFileLock"
  | "resumeFileJob"
  | "saveNode"
  | "serializeFileCheckpoint"
  | "serializeFileEventRecord"
  | "setMeta"
  | "stealStaleFileLock"
  | "updateData"
  | "updateProgress"
  | "withFileLock"
  | "writeCheckpoint"
  | "writeProgress";

/**
 * The lock protocol's internal operations (atomic.ts). A public boundary
 * re-tags them to its own operation, keeping the lock detail in the
 * diagnostic chain (ADR-0080).
 */
export const LOCK_PROTOCOL_OPERATIONS: ReadonlySet<FileOperation> = new Set<FileOperation>([
  "acquireFileLock",
  "withFileLock",
  "releaseFileLock",
  "stealStaleFileLock",
]);

/** `frameworkError.cacheError` with `operation` narrowed to `FileOperation`. */
export const fileCacheError = (
  operation: FileOperation,
  message: string,
  failureClass?: "transient" | "permanent",
): FrameworkError =>
  publicFrameworkError.cacheError(operation, message, failureClass);

/**
 * The typed failure every file operation throws. Deterministic failures are
 * `"permanent"` so `retriabilityOf` fast-fails them; when omitted, the class is
 * inherited from a wrapped cache-error so wrapping never erases it.
 */
export const fileOperationError = (
  operation: FileOperation,
  location: unknown,
  reason: unknown,
  failureClass?: "transient" | "permanent",
): FrameworkError => {
  const inferred = failureClass ??
    (isFrameworkError(reason) && reason.kind === "cache-error"
      ? reason.failureClass
      : undefined);
  return fileCacheError(
    operation,
    `${operation} failed at ${
      typeof location === "string" ? location : safeDiagnosticRender(location)
    }: ${fileThrownValueMessage(reason)}`,
    inferred,
  );
};

/**
 * Path-string gate for every file-backend entry point (ADR-0080): a non-string,
 * empty or NUL-bearing path fails closed before reaching `join`/fs.
 */
export const isFileBackendPathString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && !value.includes("\u0000");

/**
 * Best-effort diagnostics for low-level cleanup paths. Logger behavior is
 * untrusted too: a host logger must never replace the primary filesystem
 * failure or break lock release with a raw throw.
 */
export const warnWithoutThrowing = (
  message: string,
  writeFallback: (diagnostic: string) => unknown = (diagnostic) => process.stderr.write(diagnostic),
): void => {
  try {
    fwLogger().warn(message);
  } catch {
    // Preserve the primary filesystem outcome, but make one last guarded
    // attempt when the configured logger itself is broken.
    try {
      writeFallback(`[file-backend warning fallback] ${message}\n`);
    } catch {
      // Cleanup and lock correctness still take precedence over diagnostics.
    }
  }
};

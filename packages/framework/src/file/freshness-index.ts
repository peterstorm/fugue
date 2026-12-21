// Durable filesystem FreshnessIndex (FR-030..FR-032, ADR-0079/ADR-0080).
//
// One bounded latest-write singleton per resource:
//
//   <directory>/<sha256hex(resource)>.json
//   { writtenAtMs, runId, nodeId, executionEpoch, newWitness, succeededAtMs,
//     acknowledgedWriteKeys }
//
// Conflict history belongs to the event log; the TTL-bounded acknowledgement
// key set only keeps a committed write recognizable after a newer one
// supersedes it. Writes per digest are locked, compared (`selectLatestWrite`:
// a lower succeededAtMs cannot overwrite a live singleton; equal scores use
// Redis's member ordering) and atomically replaced. Every successful
// recordWrite refreshes writtenAtMs (Redis EXPIRE parity), even a losing one.
// Expiry is lazy.
//
// Only the resource's digest reaches the filename. A corrupt singleton fails
// all three port methods closed with a permanent `cache-error` (parity with
// the Redis twin, ADR-0025); no raw exception crosses the port.
//
// Symlink policy — a deliberate divergence from the file checkpointer: reads
// use plain `readFileSync`, which follows symlinks. The filename is a digest,
// not caller-controlled path material, so the operator-owned `directory` is
// the only trust boundary. `atomicWriteFile`'s rename replaces a symlink at the
// digest path rather than writing through it.

import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { atomicWriteFile, withFileLock } from "./atomic.js";
import type { AtomicWriteFileTestHooks } from "./atomic.js";
import { keyDigest } from "./layout.js";
import {
  decideConflict,
  isExpired,
  isFiniteNumber,
  parseConditionedOn,
  prepareFreshnessWrite,
  prepareFreshnessWriteIdentity,
  parseStoredFreshnessEntry,
  selectLatestWrite,
  serializeRedisFreshnessMember,
  serializeStoredFreshnessEntry,
} from "./freshness-codec.js";
import type { StoredFreshnessEntry } from "./freshness-codec.js";
import type { WriteAttemptedEvent } from "../types/events.js";
import type {
  FreshnessIndex,
  FreshnessWriteIdentity,
  Witness,
  WriteEntry,
} from "../types/freshness.js";
import { parseFileFactoryClock } from "./options.js";
import { isFrameworkError, type FrameworkError } from "../types/errors.js";
import { __brandNodeId, __brandRunId } from "../types/ids.js";
import type { Result } from "../types/result.js";
import { err, ok } from "../types/result.js";
import {
  isMissingPathError,
  isMissingPathProbe,
  probeErrorCode,
  safeDiagnosticRender,
  safeErrorMessage,
  safeErrorMessageWithCodeProbe,
  type ErrorCodeProbe,
} from "../types/safe-error.js";
import {
  fileCacheError,
  fileOperationError,
  fileThrownValueMessage,
  isFileBackendPathString,
  LOCK_PROTOCOL_OPERATIONS,
  type FileOperation,
} from "./boundary-error.js";

type FreshnessOperation = Extract<
  FileOperation,
  | "freshness:recordWrite"
  | "freshness:hasRecordedWrite"
  | "freshness:findConflict"
>;

const cacheFailure = (
  operation: FreshnessOperation,
  digest: string | null,
  error: unknown,
  codeProbe?: ErrorCodeProbe,
  failureClass?: "transient" | "permanent",
): FrameworkError =>
  fileCacheError(
    operation,
    `${digest === null ? "resource digest unavailable" : `resource digest ${digest}`}: ${
      codeProbe === undefined
        ? safeErrorMessage(error)
        : safeErrorMessageWithCodeProbe(error, codeProbe)
    }`,
    failureClass,
  );

/**
 * The public surface for a failure (ADR-0080, as the journal's `appendEvent`):
 * a lock-protocol failure is re-tagged to this port operation (keeping its
 * class and nested diagnostic), any other typed failure rides through, and
 * anything untyped is wrapped.
 */
const surfaceFailure = (
  operation: FreshnessOperation,
  digest: string | null,
  error: unknown,
): FrameworkError => {
  if (
    isFrameworkError(error) &&
    error.kind === "cache-error" &&
    // `cache-error.operation` is `string` for adapter compatibility.
    LOCK_PROTOCOL_OPERATIONS.has(error.operation as FileOperation)
  ) {
    return fileOperationError(
      operation,
      digest === null ? "resource digest unavailable" : `resource digest ${digest}`,
      error,
    );
  }
  if (isFrameworkError(error)) return error;
  return cacheFailure(operation, digest, error);
};

const corruptRecordContext = (
  directory: string,
  recordPath: string,
  digest: string,
  reason: string,
): string =>
  `directory=${JSON.stringify(resolve(directory))} recordPath=${JSON.stringify(resolve(recordPath))} digest=${digest} reason=${reason}`;

/**
 * Read the stored singleton under the lock: `null` only on ENOENT. Failures are
 * thrown so `withFileLock` keeps them primary over a release failure.
 */
const readCurrentFreshnessEntry = (
  directory: string,
  recordPath: string,
  resource: string,
  resourceDigest: string,
): StoredFreshnessEntry | null => {
  try {
    const text = readFileSync(recordPath, "utf-8");
    const parsed = parseStoredFreshnessEntry(text, resource);
    if (!parsed.ok) {
      // Deterministic fail-closed (ADR-0079): retrying cannot clear corrupt bytes.
      throw cacheFailure(
        "freshness:recordWrite",
        resourceDigest,
        `stored freshness record is corrupt ${corruptRecordContext(directory, recordPath, resourceDigest, parsed.error)}`,
        undefined,
        "permanent",
      );
    }
    return parsed.value;
  } catch (error) {
    if (isFrameworkError(error)) throw error;
    const codeProbe = probeErrorCode(error);
    if (!isMissingPathProbe(codeProbe)) {
      throw cacheFailure("freshness:recordWrite", resourceDigest, error, codeProbe);
    }
    return null;
  }
};

/**
 * Factory options. A corrupt singleton fails `findConflict` closed
 * (ADR-0079/ADR-0025): "cannot read the latest write" must never read as
 * "verified no conflict".
 */
export interface FileFreshnessIndexOptions {
  /** Clock stamping writes and evaluating the lazy 24h TTL. */
  readonly now?: () => number;
}

/** Implementation-module-only options for deterministic failure injection. */
export interface FileFreshnessIndexTestOptions extends FileFreshnessIndexOptions {
  readonly atomicWriteFileHooks?: AtomicWriteFileTestHooks;
}

const createFileFreshnessIndexUnchecked = (
  directory: string,
  opts: FileFreshnessIndexTestOptions = {},
  allowTestHooks = false,
): FreshnessIndex => {
  if (!isFileBackendPathString(directory)) {
    throw new TypeError(`directory must be a non-empty NUL-free string, got ${safeDiagnosticRender(directory)}`);
  }
  // The public grammar is clock-only; only the test factory admits the hook.
  const now = parseFileFactoryClock(opts, allowTestHooks ? ["atomicWriteFileHooks"] : []);

  /** Guarded clock read; a throwing or non-finite clock is deterministic, so "permanent". */
  const readClock = (
    operation:
      | "freshness:recordWrite"
      | "freshness:hasRecordedWrite"
      | "freshness:findConflict",
    digest: string,
    clockFailedContext: "stamping the write" | "evaluating the freshness TTL",
  ): Result<number, FrameworkError> => {
    try {
      const nowMs = now();
      if (!isFiniteNumber(nowMs)) {
        return err(
          cacheFailure(
            operation,
            digest,
            "clock must return a finite timestamp",
            undefined,
            "permanent",
          ),
        );
      }
      return ok(nowMs);
    } catch (error) {
      return err(
        cacheFailure(
          operation,
          digest,
          `clock failed while ${clockFailedContext}: ${fileThrownValueMessage(error)}`,
          undefined,
          "permanent",
        ),
      );
    }
  };

  return {
    async recordWrite(event: WriteAttemptedEvent): Promise<Result<void, FrameworkError>> {
      let digest: string | null = null;
      try {
        const prepared = prepareFreshnessWrite(event);
        if (!prepared.ok) {
          // Deterministic: the same invalid event fails identically on retry.
          return err(cacheFailure("freshness:recordWrite", null, prepared.error, undefined, "permanent"));
        }

        const resourceDigest = keyDigest(prepared.value.resource);
        digest = resourceDigest;
        mkdirSync(directory, { recursive: true });
        const recordPath = join(directory, `${resourceDigest}.json`);
        const lockPath = join(directory, `${resourceDigest}.lock`);

        return await withFileLock(lockPath, () => {
          const clocked = readClock("freshness:recordWrite", resourceDigest, "stamping the write");
          if (!clocked.ok) throw clocked.error;
          const nowMs = clocked.value;

          const current = readCurrentFreshnessEntry(directory, recordPath, prepared.value.resource, resourceDigest);
          const next = selectLatestWrite(current, prepared.value, nowMs);
          atomicWriteFile(recordPath, serializeStoredFreshnessEntry(next), opts.atomicWriteFileHooks);
          return ok(undefined);
        });
      } catch (error) {
        return err(surfaceFailure("freshness:recordWrite", digest, error));
      }
    },

    async hasRecordedWrite(
      identity: FreshnessWriteIdentity,
    ): Promise<Result<boolean, FrameworkError>> {
      let digest: string | null = null;
      try {
        const parsedIdentity = prepareFreshnessWriteIdentity(identity);
        if (!parsedIdentity.ok) {
          return err(
            cacheFailure(
              "freshness:hasRecordedWrite",
              null,
              parsedIdentity.error,
              undefined,
              "permanent",
            ),
          );
        }
        digest = keyDigest(parsedIdentity.value.newWitness.resource);
        const recordPath = join(directory, `${digest}.json`);
        let text: string;
        try {
          text = readFileSync(recordPath, "utf-8");
        } catch (error) {
          if (isMissingPathError(error)) return ok(false);
          return err(
            cacheFailure(
              "freshness:hasRecordedWrite",
              digest,
              error,
              probeErrorCode(error),
            ),
          );
        }
        const parsed = parseStoredFreshnessEntry(
          text,
          parsedIdentity.value.newWitness.resource,
        );
        if (!parsed.ok) {
          return err(
            cacheFailure(
              "freshness:hasRecordedWrite",
              digest,
              `stored freshness record is corrupt ${corruptRecordContext(directory, recordPath, digest, parsed.error)} — acknowledgement verdict withheld (fail closed)`,
              undefined,
              "permanent",
            ),
          );
        }
        const clocked = readClock(
          "freshness:hasRecordedWrite",
          digest,
          "evaluating the freshness TTL",
        );
        if (!clocked.ok) return clocked;
        return ok(
          !isExpired(parsed.value.writtenAtMs, clocked.value) &&
          parsed.value.acknowledgedWriteKeys.includes(parsedIdentity.value.writeKey),
        );
      } catch (error) {
        return err(surfaceFailure("freshness:hasRecordedWrite", digest, error));
      }
    },

    async findConflict(
      conditionedOn: Witness,
      sinceMs: number,
    ): Promise<Result<WriteEntry | null, FrameworkError>> {
      let digest: string | null = null;
      try {
        const parsedWitness = parseConditionedOn(conditionedOn);
        if (!parsedWitness.ok) {
          return err(cacheFailure("freshness:findConflict", null, parsedWitness.error, undefined, "permanent"));
        }
        if (!isFiniteNumber(sinceMs)) {
          return err(cacheFailure("freshness:findConflict", null, "sinceMs must be finite", undefined, "permanent"));
        }

        digest = keyDigest(parsedWitness.value.resource);
        const recordPath = join(directory, `${digest}.json`);
        let text: string;
        try {
          text = readFileSync(recordPath, "utf-8");
        } catch (error) {
          if (isMissingPathError(error)) return ok(null);
          const codeProbe = probeErrorCode(error);
          return err(cacheFailure("freshness:findConflict", digest, error, codeProbe));
        }

        const parsed = parseStoredFreshnessEntry(text, parsedWitness.value.resource);
        if (!parsed.ok) {
          return err(
            cacheFailure(
              "freshness:findConflict",
              digest,
              `stored freshness record is corrupt ${corruptRecordContext(directory, recordPath, digest, parsed.error)} — conflict verdict withheld (fail closed)`,
              undefined,
              "permanent",
            ),
          );
        }

        const clocked = readClock("freshness:findConflict", digest, "evaluating the freshness TTL");
        if (!clocked.ok) return clocked;
        const nowMs = clocked.value;
        return ok(
          decideConflict(
            parsed.value,
            parsedWitness.value.value,
            sinceMs,
            nowMs,
          ),
        );
      } catch (error) {
        return err(surfaceFailure("freshness:findConflict", digest, error));
      }
    },
  };
};

const createFileFreshnessIndexBoundary = (
  directory: string,
  opts: FileFreshnessIndexTestOptions,
  allowTestHooks: boolean,
): FreshnessIndex => {
  try {
    return createFileFreshnessIndexUnchecked(directory, opts, allowTestHooks);
  } catch (error) {
    throw fileOperationError(
      "createFileFreshnessIndex",
      "factory configuration",
      error,
    );
  }
};

/** Typed factory shell: invalid configuration cannot leak a runtime throw. */
export const createFileFreshnessIndex = (
  directory: string,
  opts: FileFreshnessIndexOptions = {},
): FreshnessIndex => createFileFreshnessIndexBoundary(directory, opts, false);

/** Focused-test factory; intentionally omitted from `@fuguejs/framework/file`. */
export const createFileFreshnessIndexForTesting = (
  directory: string,
  opts: FileFreshnessIndexTestOptions,
): FreshnessIndex => createFileFreshnessIndexBoundary(directory, opts, true);

// Exported only for equal-score parity tests; omitted from the file barrel.
export {
  serializeRedisFreshnessMember as __testSerializeRedisFreshnessMember,
};

// `Checkpointer` backend over the filesystem (FR-020..FR-029, ADR-0075/ADR-0076/ADR-0080).
//
//   <directory>/<runId>/meta.json                         per-run metadata
//   <directory>/<runId>/nodes/<sha256hex(nodeKey)>.json   one file per node entry
//
// Both commit through `atomicWriteFile`, so a reader sees the prior or the new
// complete snapshot (FR-029); `.tmp.` litter is ignored because the reader only
// considers `*.json`. Node files are named by `keyDigest(nodeKey)` because a
// composite key can exceed NAME_MAX (ADR-0076), and every read verifies the
// digest against the `nodeKey` inside the file.
//
// Load order matches Redis (FR-025..FR-028), so a backend swap observes the
// same error for the same durable state:
//
//   meta absent                                   ⇒ ok(null)
//   meta unparseable / schema-violating           ⇒ checkpoint-corrupt
//   stored frameworkVersion ≠ FRAMEWORK_VERSION   ⇒ checkpoint-version-mismatch (ADR-0017)
//   expectedDagFingerprint supplied and ≠ stored  ⇒ checkpoint-version-mismatch
//   createdAt older than TTL_SECONDS (24h)        ⇒ checkpoint-expired (lazy; no sweeper)
//   per-node entry corrupt                        ⇒ dropped + reported in corruptNodeAddresses
//
// Boundary (FR-016/FR-029): every identifier is re-validated before any `join`,
// since a brand can be bypassed, so `..`, `/` or NUL never reach a path.
// Backend-managed directories and record files are verified as non-symlinks
// under a canonical anchor (`verified-directory.ts`); portable Node APIs have
// no openat, so this narrows check/use races without claiming to close them.
// Pure codecs live in `checkpointer-codec.ts`.
//
// Failure surface (ADR-0080/FR-040): nothing throws across the port. Invalid
// write values are `checkpoint-write-failed`, filesystem and clock failures
// `cache-error`, durable-state verdicts their own kinds.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "./atomic.js";
import { META_FILE, NODES_DIR, findUnsupportedKey, isBoundaryId, keyDigest } from "./layout.js";
import {
  corruptCheckpointAddressValue,
  evaluateCheckpointLoadGates,
  guardedCheckpointClockRead,
  reportCorruptCheckpointEntry,
} from "../checkpoint/checkpointer.js";
import {
  isPlainObject,
  parseLoadOpts,
  parseNodeFile,
  parseStoredMeta,
  parseSaveNodeBoundary,
  serializeMeta,
  serializeNode,
  snapshotMeta,
  snapshotNodeState,
  snapshotSaveNodeOpts,
  writeFailed,
  type NodeEntryVerdict,
  type RawMetaSnapshot,
  type RawNodeSnapshot,
  type RawSaveNodeOptsSnapshot,
} from "./checkpointer-codec.js";
import {
  assertDirectoryIdentity,
  verifyDirectory,
  verifyExistingFile,
  type VerifiedDirectory,
} from "./verified-directory.js";
import type {
  Checkpointer,
  CheckpointerLoadOpts,
  CorruptCheckpointAddress,
  NodeState,
  RunMeta,
  RunState,
  SaveNodeOpts,
} from "../checkpoint/checkpointer.js";
import { compositeNodeKey } from "../shared/composite-node-key.js";
import type { FrameworkError } from "../types/errors.js";
import type { RunId } from "../types/ids.js";
import { ID_PATTERN, __brandRunId } from "../types/ids.js";
import type { Result } from "../types/result.js";
import { err, ok } from "../types/result.js";
import { CHECKPOINT_INVALID_NODE_ID, frameworkError } from "../types/error-factories.js";
import { fwLogger } from "../logger.js";
import {
  isMissingPathProbe,
  probeErrorCode,
  safeDiagnosticRender,
  safeErrorMessage,
  safeErrorMessageWithCodeProbe,
} from "../types/safe-error.js";
import {
  fileCacheError,
  fileOperationError,
  isFileBackendPathString,
  type FileOperation,
} from "./boundary-error.js";

const render = safeDiagnosticRender;
const messageOf = safeErrorMessage;

type FileCheckpointerCacheOperation = Extract<
  FileOperation,
  "load" | "saveNode" | "setMeta"
>;

const checkpointerCacheError = (
  operation: FileCheckpointerCacheOperation,
  message: string,
  failureClass?: "transient" | "permanent",
): FrameworkError => fileCacheError(operation, message, failureClass);

export interface FileCheckpointerOptions {
  /** Stamps `createdAt` on `setMeta` and evaluates FR-027 expiry; defaults to `Date.now`. */
  readonly now?: () => number;
}

const FILE_CHECKPOINTER_OPTION_FIELDS: ReadonlySet<string> = new Set(["now"]);

/**
 * Parse factory options into one clock reference, inspecting the bag once (one
 * `ownKeys` snapshot, one descriptor read). The grammar is closed over every
 * own key, so a typo can never silently select `Date.now`.
 */
const parseFileCheckpointerClock = (opts: unknown): (() => number) => {
  if (opts === undefined) return Date.now;

  let source: Record<string, unknown> | undefined;
  try {
    if (isPlainObject(opts)) source = opts;
  } catch (error) {
    throw new TypeError(
      `createFileCheckpointer could not inspect options object: ${messageOf(error)}`,
    );
  }
  if (source === undefined) {
    throw new TypeError(
      `createFileCheckpointer options must be a plain object when present, got ${render(opts)}`,
    );
  }

  let ownKeys: readonly PropertyKey[];
  try {
    ownKeys = Object.freeze([...Reflect.ownKeys(source)]);
  } catch (error) {
    throw new TypeError(
      `createFileCheckpointer could not inspect options own keys: ${messageOf(error)}`,
    );
  }
  const unsupportedKey = findUnsupportedKey(ownKeys, FILE_CHECKPOINTER_OPTION_FIELDS);
  if (unsupportedKey !== undefined) {
    throw new TypeError(
      `createFileCheckpointer options contain unsupported own key ${render(unsupportedKey)}; supported key is now`,
    );
  }
  if (!ownKeys.some((key) => key === "now")) return Date.now;

  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(source, "now");
  } catch (error) {
    throw new TypeError(
      `createFileCheckpointer could not inspect options.now descriptor: ${messageOf(error)}`,
    );
  }
  if (descriptor === undefined) {
    throw new TypeError(
      "createFileCheckpointer options.now disappeared during configuration inspection",
    );
  }

  let configuredNow: unknown;
  if ("value" in descriptor) {
    configuredNow = descriptor.value;
  } else if (descriptor.get === undefined) {
    configuredNow = undefined;
  } else {
    try {
      configuredNow = Reflect.apply(descriptor.get, source, []);
    } catch (error) {
      throw new TypeError(
        `createFileCheckpointer could not read options.now: ${messageOf(error)}`,
      );
    }
  }
  if (configuredNow !== undefined && typeof configuredNow !== "function") {
    throw new TypeError(
      `createFileCheckpointer options.now must be a function when present, got ${render(configuredNow)}`,
    );
  }
  return configuredNow === undefined ? Date.now : configuredNow as () => number;
};

/**
 * Create a `Checkpointer` backed by `directory` (created on demand; never a
 * symlink). Configuration is parsed eagerly and throws raw `TypeError`s that
 * `createFileCheckpointer` converts to typed errors.
 *
 * Single writer per directory: each commit is atomic for readers, but
 * concurrent writers are not coordinated.
 */
const createFileCheckpointerUnchecked = (
  directory: string,
  opts?: FileCheckpointerOptions,
): Checkpointer => {
  if (!isFileBackendPathString(directory)) {
    throw new TypeError(
      `createFileCheckpointer directory must be a non-empty NUL-free string, got ${render(directory)}`,
    );
  }
  const now = parseFileCheckpointerClock(opts);

  // Callers must have passed `isBoundaryId`. A creating call returns or throws.
  function runDirectoryOf(validRunId: string, create: true): VerifiedDirectory;
  function runDirectoryOf(validRunId: string, create: false): VerifiedDirectory | null;
  function runDirectoryOf(validRunId: string, create: boolean): VerifiedDirectory | null {
    const base = verifyDirectory(directory, null, create);
    if (base === null) return null;
    return verifyDirectory(join(base.path, validRunId), base.path, create);
  }

  // The shared guarded clock read, with this backend's directory-qualified message.
  const readClock = (
    operation: "setMeta" | "load",
    runId: RunId,
  ): Result<number, FrameworkError> =>
    guardedCheckpointClockRead({
      operation,
      runId,
      now,
      render,
      cacheError: (op, message) => checkpointerCacheError(op, message, "permanent"),
      throwMessage: (error) =>
        `${operation} clock failed for run ${render(runId)} under ${render(directory)}: ${messageOf(error)}`,
    });

  // Everything `setMeta` can reject before touching the filesystem.
  const prepareMetaWrite = (runId: RunId, meta: RunMeta): Result<string, FrameworkError> => {
    let rawMeta: RawMetaSnapshot;
    try {
      rawMeta = snapshotMeta(meta);
    } catch (error) {
      return err(
        writeFailed(
          runId,
          undefined,
          `setMeta rejected unreadable metadata for run ${render(runId)}: ${messageOf(error)}`,
        ),
      );
    }
    if (!isBoundaryId(runId)) {
      return err(
        writeFailed(
          runId,
          undefined,
          `setMeta rejected: runId ${render(runId)} does not match ${ID_PATTERN.source} — refusing to address a path outside ${render(directory)}`,
        ),
      );
    }
    const createdAtClock = readClock("setMeta", runId);
    if (!createdAtClock.ok) return err(createdAtClock.error);
    const createdAtMs = createdAtClock.value;

    let json: string;
    try {
      json = serializeMeta(rawMeta, createdAtMs);
    } catch (error) {
      return err(
        writeFailed(
          runId,
          undefined,
          `setMeta rejected invalid metadata for run ${render(runId)}: ${messageOf(error)}`,
        ),
      );
    }
    return ok(json);
  };

  return {
    async setMeta(runId: RunId, meta: RunMeta): Promise<Result<void, FrameworkError>> {
      const prepared = prepareMetaWrite(runId, meta);
      if (!prepared.ok) return prepared;
      const json = prepared.value;

      try {
        const runDirectory = runDirectoryOf(runId, true);
        assertDirectoryIdentity(runDirectory);
        atomicWriteFile(join(runDirectory.path, META_FILE), json);
        assertDirectoryIdentity(runDirectory);
        return ok(undefined);
      } catch (error) {
        return err(
          checkpointerCacheError(
            "setMeta",
            `setMeta filesystem failure for run ${render(runId)} under ${render(directory)}: ${messageOf(error)}`,
          ),
        );
      }
    },

    async saveNode(
      runId: RunId,
      state: NodeState,
      saveOpts?: SaveNodeOpts,
    ): Promise<Result<void, FrameworkError>> {
      let rawState: RawNodeSnapshot;
      let rawSaveOpts: RawSaveNodeOptsSnapshot | undefined;
      let rawNodeId: unknown = CHECKPOINT_INVALID_NODE_ID;
      try {
        // Snapshot every caller-owned bag first; nothing below reads them again.
        rawState = snapshotNodeState(state);
        rawNodeId = rawState.nodeId;
        rawSaveOpts = snapshotSaveNodeOpts(saveOpts);
      } catch (error) {
        return err(
          writeFailed(
            runId,
            rawNodeId,
            `saveNode rejected an unreadable boundary value: ${messageOf(error)}`,
          ),
        );
      }

      const parsedBoundary = parseSaveNodeBoundary(runId, rawState, rawSaveOpts);
      if (!parsedBoundary.ok) {
        return err(writeFailed(runId, rawState.nodeId, `saveNode rejected: ${parsedBoundary.error}`));
      }
      const { nodeId, saveOpts: parsedSaveOpts } = parsedBoundary.value;
      let nodeKey: string;
      let json: string;
      try {
        nodeKey = compositeNodeKey(nodeId, parsedSaveOpts);
        json = serializeNode(nodeKey, rawState);
      } catch (error) {
        return err(
          writeFailed(
            runId,
            nodeId,
            `saveNode rejected invalid state for run ${render(runId)}: ${messageOf(error)}`,
          ),
        );
      }

      try {
        const runDirectory = runDirectoryOf(runId, true);
        const nodesDirectory = verifyDirectory(
          join(runDirectory.path, NODES_DIR),
          runDirectory.path,
          true,
        );
        assertDirectoryIdentity(runDirectory);
        assertDirectoryIdentity(nodesDirectory);
        atomicWriteFile(join(nodesDirectory.path, `${keyDigest(nodeKey)}.json`), json);
        assertDirectoryIdentity(nodesDirectory);
        assertDirectoryIdentity(runDirectory);
        return ok(undefined);
      } catch (error) {
        return err(
          checkpointerCacheError(
            "saveNode",
            `saveNode filesystem failure for run ${render(runId)} under ${render(directory)}: ${messageOf(error)}`,
          ),
        );
      }
    },

    async load(
      runId: RunId,
      loadOpts?: CheckpointerLoadOpts,
    ): Promise<Result<RunState | null, FrameworkError>> {
      // No checkpoint exists to call corrupt, so this is a `cache-error`.
      if (!isBoundaryId(runId)) {
        return err(
          checkpointerCacheError(
            "load",
            `load rejected: runId ${render(runId)} does not match ${ID_PATTERN.source} — refusing to address a path outside ${render(directory)}`,
          ),
        );
      }
      let parsedLoadOpts: Result<CheckpointerLoadOpts | undefined, string>;
      try {
        parsedLoadOpts = parseLoadOpts(loadOpts);
      } catch (error) {
        return err(
          checkpointerCacheError("load", `load could not inspect options: ${messageOf(error)}`),
        );
      }
      if (!parsedLoadOpts.ok) {
        return err(checkpointerCacheError("load", `load rejected: ${parsedLoadOpts.error}`));
      }
      const expectedDagFingerprint = parsedLoadOpts.value?.expectedDagFingerprint;

      const run = __brandRunId(runId);
      let runDirectory: VerifiedDirectory;
      let rawMeta: string;
      try {
        const verifiedRun = runDirectoryOf(runId, false);
        if (verifiedRun === null) return ok(null);
        runDirectory = verifiedRun;
        rawMeta = readFileSync(verifyExistingFile(runDirectory, META_FILE), "utf-8");
        assertDirectoryIdentity(runDirectory);
      } catch (error) {
        // Unknown run ⇒ `null` (US2); any other failure must not masquerade
        // as "no checkpoint".
        const codeProbe = probeErrorCode(error);
        if (isMissingPathProbe(codeProbe)) return ok(null);
        return err(
          checkpointerCacheError(
            "load",
            `load failed to read ${META_FILE} for run ${render(runId)} under ${render(directory)}: ${safeErrorMessageWithCodeProbe(error, codeProbe)}`,
          ),
        );
      }

      const parsedMeta = parseStoredMeta(rawMeta);
      if (!parsedMeta.ok) {
        return err(
          frameworkError.checkpointCorrupt(run, `meta deserialize failed: ${parsedMeta.error}`),
        );
      }
      const { meta, createdAt } = parsedMeta.value;

      const gates = evaluateCheckpointLoadGates(
        {
          runId: run,
          frameworkVersion: meta.frameworkVersion,
          dagFingerprint: meta.dagFingerprint,
          expectedDagFingerprint,
          createdAt,
        },
        () => readClock("load", runId),
      );
      if (!gates.ok) return gates;

      let nodesDirectory: VerifiedDirectory | null = null;
      let fileNames: readonly string[];
      try {
        nodesDirectory = verifyDirectory(
          join(runDirectory.path, NODES_DIR),
          runDirectory.path,
          false,
        );
        fileNames = nodesDirectory === null ? [] : readdirSync(nodesDirectory.path);
      } catch (error) {
        // No `nodes/` yet is the normal state right after `setMeta`.
        const codeProbe = probeErrorCode(error);
        if (isMissingPathProbe(codeProbe)) {
          fileNames = [];
        } else {
          return err(
            checkpointerCacheError(
              "load",
              `load failed to list ${NODES_DIR}/ for run ${render(runId)} under ${render(directory)}: ${safeErrorMessageWithCodeProbe(error, codeProbe)}`,
            ),
          );
        }
      }

      const collected = collectNodeEntries({
        runId,
        directory,
        runDirectory,
        nodesDirectory,
        fileNames,
      });
      if (!collected.ok) return collected;
      const { nodes, corruptNodeAddresses } = collected.value;

      return ok({ meta, nodes, corruptNodeAddresses });
    },
  };
};

/**
 * Read, verify and parse every node entry under a run's `nodes/` directory.
 * Three distinct failure channels:
 *   - an unreadable path is an I/O failure and fails the load (it is not
 *     evidence of malformed bytes, so it is never dropped as corrupt);
 *   - a parser throw is a defect and also fails the load;
 *   - a `corrupt` verdict is warned, recorded and skipped, so one bad entry
 *     cannot hide the rest.
 */
const collectNodeEntries = (args: {
  readonly runId: string;
  readonly directory: string;
  readonly runDirectory: VerifiedDirectory;
  readonly nodesDirectory: VerifiedDirectory | null;
  readonly fileNames: readonly string[];
}): Result<
  {
    readonly nodes: Record<string, NodeState>;
    readonly corruptNodeAddresses: readonly CorruptCheckpointAddress[];
  },
  FrameworkError
> => {
  const { runId, directory, runDirectory, nodesDirectory, fileNames } = args;
  if (nodesDirectory === null) {
    return ok({ nodes: {}, corruptNodeAddresses: [] });
  }

  const nodes: Record<string, NodeState> = {};
  const corruptNodeAddresses: CorruptCheckpointAddress[] = [];
  // Sorted: readdir order is unspecified.
  for (const fileName of [...fileNames].sort()) {
    // Crash litter is invisible to the reader (FR-029), not a dropped entry.
    if (!fileName.endsWith(".json")) continue;

    let nodeText: string;
    try {
      nodeText = readFileSync(verifyExistingFile(nodesDirectory, fileName), "utf-8");
      assertDirectoryIdentity(nodesDirectory);
      assertDirectoryIdentity(runDirectory);
    } catch (error) {
      return err(
        checkpointerCacheError(
          "load",
          `load failed to read node entry ${render(fileName)} for run ${render(runId)} under ${render(directory)}: ${messageOf(error)}`,
        ),
      );
    }

    let verdict: NodeEntryVerdict;
    try {
      verdict = parseNodeFile(fileName, nodeText);
    } catch (error) {
      return err(
        checkpointerCacheError(
          "load",
          `load hit an unexpected node parser failure for ${render(fileName)} in run ${render(runId)}: ${messageOf(error)}`,
        ),
      );
    }

    if (verdict.kind === "corrupt") {
      const address = corruptCheckpointAddressValue(verdict.address);
      const report = reportCorruptCheckpointEntry({
        warning: `[FileCheckpointer] Dropping corrupt checkpoint entry runId=${runId} address=${address}: ${verdict.message}`,
        warn: (warning) => fwLogger().warn(warning),
        loggerFailure: (message) => checkpointerCacheError("load", message),
      });
      if (!report.ok) return report;
      corruptNodeAddresses.push(verdict.address);
      continue;
    }
    // `defineProperty`, not assignment: `__proto__` is a valid nodeId, and
    // assignment would hit the prototype setter and silently lose the entry.
    Object.defineProperty(nodes, verdict.nodeKey, {
      value: verdict.state,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  return ok({ nodes, corruptNodeAddresses });
};

/**
 * @throws {FrameworkError} `cache-error(createFileCheckpointer)` when
 * `directory` or the options cannot be parsed.
 */
export const createFileCheckpointer = (
  directory: string,
  opts?: FileCheckpointerOptions,
): Checkpointer => {
  try {
    return createFileCheckpointerUnchecked(directory, opts);
  } catch (error) {
    throw fileOperationError(
      "createFileCheckpointer",
      "factory configuration",
      error,
    );
  }
};

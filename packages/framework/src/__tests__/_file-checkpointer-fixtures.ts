/**
 * Shared fixtures for the split `src/file/checkpointer.ts` test suites.
 *
 * The temp-directory tracker is per-suite so parallel or sequential files never
 * clean up each other's directories.
 */

import { expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { META_FILE, NODES_DIR } from "../file/layout.js";
import { FRAMEWORK_VERSION } from "../checkpoint/fingerprint.js";
import { corruptCheckpointAddressValue } from "../checkpoint/checkpointer.js";
import type { CorruptCheckpointAddress, NodeState, RunMeta } from "../checkpoint/checkpointer.js";
import { D } from "./_id-helpers.js";
import type { DagId, RunId } from "../types/ids.js";
import { __brandDagIdUnchecked, __brandNodeIdUnchecked, __brandRunIdUnchecked } from "../types/ids.js";
import type { FrameworkError } from "../types/errors.js";
import { isFrameworkError } from "../types/errors.js";

/** Per-suite temp-directory lifecycle. */
export const createTempDirectoryTracker = (): {
  readonly freshDirectory: () => string;
  readonly cleanup: () => void;
} => {
  const created: string[] = [];
  const freshDirectory = (): string => {
    const directory = mkdtempSync(join(tmpdir(), "fugue-file-checkpointer-"));
    created.push(directory);
    return directory;
  };
  const cleanup = (): void => {
    for (const directory of created) rmSync(directory, { recursive: true, force: true });
  };
  return { freshDirectory, cleanup };
};


/**
 * Brand a HOSTILE string as a `RunId` without validating it — `R()` (and the
 * framework's smart constructors) reject these by design, which is exactly
 * why they cannot build the fixture. This simulates the real threat: a
 * bypassed brand reaching the persistence boundary, where the backend's own
 * re-validation (FR-016) must catch it.
 */
export const hostileRunId = (raw: string): RunId => __brandRunIdUnchecked(raw);

/** Brand a HOSTILE string as a `DagId` without validating it (domain re-validation is under test). */
export const hostileDagId = (raw: string): DagId => __brandDagIdUnchecked(raw);

export const expectFactoryFailure = (construct: () => unknown, message: RegExp): void => {
  let failure: unknown;
  try {
    construct();
  } catch (error) {
    failure = error;
  }
  expect(isFrameworkError(failure)).toBe(true);
  if (!isFrameworkError(failure) || failure.kind !== "cache-error") {
    throw new Error("expected typed cache-error from createFileCheckpointer");
  }
  const typed: Extract<FrameworkError, { readonly kind: "cache-error" }> = failure;
  expect(typed.kind).toBe("cache-error");
  expect(typed.operation).toBe("createFileCheckpointer");
  expect(typed.message).toMatch(message);
};

export const META = (overrides?: Partial<RunMeta>): RunMeta => ({
  dagId: D("d"),
  startedAt: new Date("2025-01-01T00:00:00Z"),
  nodeCount: 1,
  ...overrides,
});

export const node = (nodeId: string, output: unknown): NodeState => ({
  // Brand UNCHECKED: the hostile-totality tests deliberately feed out-of-domain
  // values (`"../escape"`, …) through the port — the port boundary is exactly
  // where such values must be refused, and a validating brand here would throw
  // in the fixture before the port ever saw the value.
  nodeId: __brandNodeIdUnchecked(nodeId),
  output,
  completedAt: new Date("2025-06-01T12:00:00Z"),
});

/** Fresh instances are required because a revoked Proxy cannot be cloned or
 * safely labelled. Every value is legal to throw in JavaScript and hostile to
 * at least one ordinary error-formatting fallback. */
export const hostileErrorCorpus = (): readonly unknown[] => {
  const throwingMessage = new Error("hidden");
  Object.defineProperty(throwingMessage, "message", {
    configurable: true,
    get: () => { throw new Error("message getter must stay contained"); },
  });

  const throwingToString = Object.defineProperties({}, {
    toString: {
      get: () => { throw new Error("toString getter must stay contained"); },
    },
    [Symbol.toPrimitive]: {
      get: () => { throw new Error("Symbol.toPrimitive getter must stay contained"); },
    },
  });
  const throwingPrototype = new Proxy({}, {
    getPrototypeOf: () => { throw new Error("getPrototypeOf trap must stay contained"); },
  });
  const throwingOwnKeys = new Proxy({}, {
    ownKeys: () => { throw new Error("ownKeys trap must stay contained"); },
  });
  const throwingCoercion = new Proxy({}, {
    get: (_target, key) => {
      if (key === "toString" || key === Symbol.toPrimitive || key === Symbol.toStringTag) {
        throw new Error("coercion trap must stay contained");
      }
      return undefined;
    },
  });
  const revokedPair = Proxy.revocable({}, {});
  revokedPair.revoke();
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;

  return [
    throwingPrototype,
    throwingOwnKeys,
    throwingToString,
    throwingCoercion,
    throwingMessage,
    revokedPair.proxy,
    cyclic,
  ];
};

export const nodesDirOf = (directory: string, runId: string): string =>
  join(directory, runId, NODES_DIR);

export const corruptAddressValues = (addresses: readonly CorruptCheckpointAddress[]): readonly string[] =>
  addresses.map(corruptCheckpointAddressValue);

/** Write a raw `meta.json` straight to disk, bypassing `setMeta` — the file
 * backend's equivalent of the Redis suite's raw `redis.set`. */
export const writeRawMeta = (directory: string, runId: string, contents: string): void => {
  mkdirSync(join(directory, runId), { recursive: true });
  writeFileSync(join(directory, runId, META_FILE), contents);
};

/** Write a raw node entry, addressed by an EXPLICIT filename so tests can
 * deliberately break the ADR-0076 filename↔content digest agreement. */
export const writeRawNode = (directory: string, runId: string, fileName: string, contents: string): void => {
  const nodes = nodesDirOf(directory, runId);
  mkdirSync(nodes, { recursive: true });
  writeFileSync(join(nodes, fileName), contents);
};

/** Build raw node bytes while leaving outputJson untouched, so adversarial
 * serializer-tag and pollution-key payloads are not normalized by the test
 * fixture's own serializer before reaching the checkpointer. */
export const rawNodeWithOutput = (nodeKey: string, outputJson: string): string =>
  `{"nodeKey":${JSON.stringify(nodeKey)},"nodeId":${JSON.stringify(nodeKey)},"output":${outputJson},"completedAt":"2025-06-01T12:00:00.000Z"}`;

/**
 * The canonical on-disk `meta.json` payload, as RAW bytes.
 *
 * Written by hand at four call sites in this file's clock tests, so a change to
 * the record's required fields meant editing four literals that all had to stay
 * in agreement with each other AND with the codec. Overrides cover the cases
 * that genuinely differ (a specific `startedAt`, an extra forward-compat field).
 */
export const rawCanonicalMetaJson = (overrides: Record<string, unknown> = {}): string =>
  JSON.stringify({
    dagId: D("d"),
    startedAt: "2025-01-01T00:00:00.000Z",
    nodeCount: 1,
    createdAt: new Date().toISOString(),
    frameworkVersion: FRAMEWORK_VERSION,
    ...overrides,
  });


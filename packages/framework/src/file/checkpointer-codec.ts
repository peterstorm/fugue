// Pure meta/node/options codecs for the file `Checkpointer` backend
// (FR-016/FR-020..FR-029, ADR-0075/ADR-0076/ADR-0080): the functional core of
// the adapter. Strict serialize/parse for `meta.json` (unknown additive fields
// tolerated) and `nodes/<digest>.json` (unknown fields rejected), the
// canonical output grammar (`materializeCanonicalOutput`), and snapshot-once
// parsers for the `saveNode` and `load` options. No I/O, no clock reads, no
// Node built-ins (INV-1). The filesystem shell is `checkpointer.ts`.

import { findUnsupportedKey, isBoundaryId, isBoundaryIdString, isPlainRecord, keyDigest } from "./layout.js";
import {
  parseNodeStateRecord,
  parseRunMetaRecord,
  type CheckpointerLoadOpts,
  type CorruptCheckpointAddress,
  type NodeState,
  type RunMeta,
  type SaveNodeOpts,
} from "../checkpoint/checkpointer.js";
import {
  isNonNegativeSafeInteger,
  parseCompositeNodeKey,
} from "../shared/composite-node-key.js";
import { FRAMEWORK_VERSION } from "../checkpoint/fingerprint.js";
import {
  deserializeValue,
  validateSerializedValueGrammar,
  POLLUTION_KEYS,
  RESERVED_TAG_KEYS,
  serializedPath as outputPath,
  MAX_SAFE_RECORD_DEPTH,
} from "../state-machine/serialize.js";
import { ID_PATTERN, __brandNodeId, tryDagId, type NodeId } from "../types/ids.js";
import { isRepresentableTimestampMs } from "../types/clock.js";
import type { Result } from "../types/result.js";
import { err, ok } from "../types/result.js";
import { safeDiagnosticRender, safeErrorMessage } from "../types/safe-error.js";

// `checkpoint-write-failed` construction (ADR-0080) has one encoding in
// `types/checkpoint-address.ts`; re-exported under the name the shell uses.
export {
  META_RECORD_NODE_ID,
  buildCheckpointWriteFailed as writeFailed,
} from "../types/error-factories.js";

const render = safeDiagnosticRender;
const messageOf = safeErrorMessage;

/** On-disk shape of `<runId>/meta.json`. Shares the Redis adapter's logical
 * fields, not its wire format. Unknown additive fields are ignored on read
 * (forward-compatible), so this is not a closed schema. */
interface StoredMeta {
  readonly dagId: string;
  readonly startedAt: string;
  readonly nodeCount: number;
  readonly createdAt: string;
  readonly subject?: string;
  readonly dagFingerprint?: string;
  readonly frameworkVersion?: string;
}

/** On-disk shape of `<runId>/nodes/<digest>.json`. `nodeKey` (canonical
 * nodeId or composite key) must digest to the filename (ADR-0075). */
interface StoredNode {
  readonly nodeKey: string;
  readonly nodeId: string;
  readonly output: unknown;
  readonly completedAt: string;
}

/** Immutable snapshots of caller-owned write inputs: accessors run only while
 * snapshotting, so validation and serialization see the same values. */
export interface RawMetaSnapshot {
  readonly plainRecord: boolean;
  readonly dagId: unknown;
  readonly startedAt: unknown;
  readonly nodeCount: unknown;
  readonly subject: unknown;
  readonly dagFingerprint: unknown;
  readonly frameworkVersion: unknown;
}

export interface RawNodeSnapshot {
  readonly plainRecord: boolean;
  readonly nodeId: unknown;
  readonly output: unknown;
  readonly completedAt: unknown;
}

export interface RawSaveNodeOptsSnapshot {
  readonly plainObject: boolean;
  readonly ownKeys: readonly PropertyKey[];
  readonly namespace: unknown;
  readonly index: unknown;
  readonly attempt: unknown;
}

/** A plain or null-prototype record; class instances are rejected. */
export const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (!isPlainRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const isValidDate = (value: unknown): value is Date =>
  value instanceof Date && !Number.isNaN(value.getTime());

/** Snapshot every public `RunMeta` field with exactly one property read, so a
 * stateful accessor cannot show validation one value and the bytes another. */
export const snapshotMeta = (meta: unknown): RawMetaSnapshot => {
  const source = meta as Record<string, unknown>;
  const dagId = source.dagId;
  const startedAt = source.startedAt;
  const nodeCount = source.nodeCount;
  const subject = source.subject;
  const dagFingerprint = source.dagFingerprint;
  const frameworkVersion = source.frameworkVersion;
  return Object.freeze({
    plainRecord: isPlainRecord(meta),
    dagId,
    startedAt,
    nodeCount,
    subject,
    dagFingerprint,
    frameworkVersion,
  });
};

const assertOptionalMetaString = (field: string, value: unknown): string | undefined => {
  if (value !== undefined && typeof value !== "string") {
    throw new Error(`meta.${field} must be a string when present, got ${render(value)}`);
  }
  return value;
};

/** A meta snapshot whose every known field has passed its write-side gate. */
interface SerializableMeta {
  readonly dagId: string;
  readonly startedAt: Date;
  readonly nodeCount: number;
  readonly subject: string | undefined;
  readonly dagFingerprint: string | undefined;
  readonly frameworkVersion: string | undefined;
}

// Field gates in the order the contract reports them (first failure wins).
const parseSerializableMeta = (meta: RawMetaSnapshot): SerializableMeta => {
  const { plainRecord, dagId, startedAt, nodeCount } = meta;
  if (!plainRecord) {
    throw new Error("meta must be an object");
  }
  if (typeof dagId !== "string") {
    throw new Error(`meta.dagId must be a string, got ${render(dagId)}`);
  }
  // Same DagId domain as the load gate (`parseRunMetaRecord`): never persist
  // bytes that load would reject as `checkpoint-corrupt`.
  const parsedDagId = tryDagId(dagId);
  if (!parsedDagId.ok) {
    throw new Error(`meta.dagId is outside the DagId domain: ${parsedDagId.error}`);
  }
  if (!isValidDate(startedAt)) {
    throw new Error(`meta.startedAt must be a valid Date, got ${render(startedAt)}`);
  }
  if (!isNonNegativeSafeInteger(nodeCount)) {
    throw new Error(
      `meta.nodeCount must be a non-negative safe integer, got ${render(nodeCount)}`,
    );
  }
  return {
    dagId,
    startedAt,
    nodeCount,
    subject: assertOptionalMetaString("subject", meta.subject),
    dagFingerprint: assertOptionalMetaString("dagFingerprint", meta.dagFingerprint),
    frameworkVersion: assertOptionalMetaString("frameworkVersion", meta.frameworkVersion),
  };
};

/**
 * Serialize a meta snapshot for disk; throws on an unrepresentable value
 * (`setMeta` maps it to `checkpoint-write-failed`). `createdAt` comes from the
 * injected clock; `frameworkVersion` defaults to `FRAMEWORK_VERSION`.
 */
export const serializeMeta = (meta: RawMetaSnapshot, createdAtMs: number): string => {
  const { dagId, startedAt, nodeCount, subject, dagFingerprint, frameworkVersion } =
    parseSerializableMeta(meta);
  if (!isRepresentableTimestampMs(createdAtMs)) {
    throw new Error(`clock produced a non-representable timestamp: ${render(createdAtMs)}`);
  }
  const createdAt = new Date(createdAtMs);
  const stored: StoredMeta = Object.freeze({
    dagId,
    startedAt: Date.prototype.toISOString.call(startedAt),
    nodeCount,
    createdAt: createdAt.toISOString(),
    ...(subject !== undefined ? { subject } : {}),
    ...(dagFingerprint !== undefined ? { dagFingerprint } : {}),
    frameworkVersion: frameworkVersion ?? FRAMEWORK_VERSION,
  });
  return JSON.stringify(stored);
};

/**
 * Strict parse of `meta.json`; the caller maps `err` to `checkpoint-corrupt`.
 * Unknown additive fields are ignored. `frameworkVersion` is optional so a
 * meta written before the field existed reaches the ADR-0017 check as a
 * version mismatch, not as corruption.
 */
export const parseStoredMeta = (
  text: string,
): Result<{ readonly meta: RunMeta; readonly createdAt: Date }, string> => {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return err(`not valid JSON: ${messageOf(error)}`);
  }
  if (!isPlainRecord(raw)) {
    return err(`meta must be a JSON object, got ${render(raw)}`);
  }
  // Field grammar is shared with the Redis backend.
  const parsed = parseRunMetaRecord(raw);
  if (!parsed.ok) return err(parsed.error);
  return ok(parsed.value);
};

type CanonicalSerializedValue =
  | null
  | boolean
  | number
  | string
  | readonly CanonicalSerializedValue[]
  | { readonly [key: string]: CanonicalSerializedValue };

const canonicalRecord = (
  entries: readonly (readonly [string, CanonicalSerializedValue])[],
): { readonly [key: string]: CanonicalSerializedValue } => {
  const record = Object.create(null) as Record<string, CanonicalSerializedValue>;
  for (const [key, value] of entries) {
    Object.defineProperty(record, key, {
      value,
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  return Object.freeze(record);
};

/** Recursive entry point handed to the per-shape materializers. */
type MaterializeWalk = (value: unknown, path: string, depth: number) => CanonicalSerializedValue;

const materializeLeaf = (value: unknown, path: string): CanonicalSerializedValue => {
  if (value === null) return null;
  if (value === undefined) return canonicalRecord([["__undefined__", true]]);
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`${path} contains non-finite number ${render(value)}; JSON would coerce it to null`);
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") {
    throw new Error(`${path} is a ${typeof value}; JSON cannot represent it losslessly`);
  }
  throw new Error(`${path} has unsupported type ${typeof value}`);
};

// Read one own property from its data descriptor only: no getter ever runs and
// nothing JSON would omit is silently dropped.
const readOwnDataValue = (value: object, key: string, location: string): unknown => {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined) {
    throw new Error(`${location} disappeared between ownKeys and descriptor materialization`);
  }
  if (!("value" in descriptor)) {
    throw new Error(`${location} is an accessor; node output getters are rejected`);
  }
  if (!descriptor.enumerable) {
    throw new Error(`${location} is non-enumerable and would be omitted by JSON`);
  }
  return descriptor.value;
};

const captureArrayElements = (value: readonly unknown[], path: string): readonly unknown[] => {
  const keys = Reflect.ownKeys(value);
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
  if (
    lengthDescriptor === undefined ||
    !("value" in lengthDescriptor) ||
    typeof lengthDescriptor.value !== "number" ||
    !Number.isSafeInteger(lengthDescriptor.value) ||
    lengthDescriptor.value < 0
  ) {
    throw new Error(`${path}.length has a malformed data descriptor`);
  }
  const length = lengthDescriptor.value;
  const indexed: Array<readonly [number, unknown]> = [];
  for (const key of keys) {
    if (key === "length") continue;
    if (typeof key !== "string" || !/^(0|[1-9]\d*)$/.test(key)) {
      throw new Error(`${path} has unsupported array property ${render(key)}`);
    }
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index >= length) {
      throw new Error(`${path} has out-of-range array index ${render(key)}`);
    }
    indexed.push([index, readOwnDataValue(value, key, outputPath(path, index))]);
  }
  if (indexed.length !== length) {
    throw new Error(`${path} is sparse; JSON would replace missing array elements with null`);
  }
  indexed.sort(([left], [right]) => left - right);
  return indexed.map(([, entry]) => entry);
};

const materializeArray = (
  value: readonly unknown[],
  prototype: object | null,
  path: string,
  depth: number,
  walk: MaterializeWalk,
): CanonicalSerializedValue => {
  if (prototype !== Array.prototype) {
    throw new Error(`${path} has an unsupported array prototype`);
  }
  const elements = captureArrayElements(value, path);
  const canonical = elements.map((entry, index) => walk(entry, outputPath(path, index), depth + 1));
  return Object.freeze(canonical);
};

const materializeDate = (value: object, ownKeys: readonly PropertyKey[], path: string): CanonicalSerializedValue => {
  if (ownKeys.length !== 0) {
    throw new Error(`${path} is a Date with own properties that its serialized instant would omit`);
  }
  const instant = Date.prototype.getTime.call(value);
  if (!Number.isFinite(instant)) throw new Error(`${path} is an invalid Date`);
  return canonicalRecord([["__date__", new Date(instant).toISOString()]]);
};

const materializeMap = (
  value: object,
  ownKeys: readonly PropertyKey[],
  path: string,
  depth: number,
  walk: MaterializeWalk,
): CanonicalSerializedValue => {
  if (ownKeys.length !== 0) {
    throw new Error(`${path} is a Map with own properties that serialization would omit`);
  }
  const entries = Array.from(Map.prototype.entries.call(value) as MapIterator<[unknown, unknown]>);
  const canonicalEntries = entries.map(([key, entry], index) => Object.freeze([
    walk(key, `${path}[map entry #${index} key]`, depth + 1),
    walk(entry, `${path}[map entry #${index} value]`, depth + 1),
  ] as const));
  return canonicalRecord([["__map__", Object.freeze(canonicalEntries)]]);
};

const materializeSet = (
  value: object,
  ownKeys: readonly PropertyKey[],
  path: string,
  depth: number,
  walk: MaterializeWalk,
): CanonicalSerializedValue => {
  if (ownKeys.length !== 0) {
    throw new Error(`${path} is a Set with own properties that serialization would omit`);
  }
  const entries = Array.from(Set.prototype.values.call(value) as SetIterator<unknown>);
  const canonicalEntries = entries.map((entry, index) =>
    walk(entry, `${path}[set item #${index}]`, depth + 1));
  return canonicalRecord([["__set__", Object.freeze(canonicalEntries)]]);
};

const materializePlainObject = (
  value: object,
  ownKeys: readonly PropertyKey[],
  path: string,
  depth: number,
  walk: MaterializeWalk,
): CanonicalSerializedValue => {
  const captured: Array<readonly [string, unknown]> = [];
  for (const key of ownKeys) {
    if (typeof key !== "string") {
      throw new Error(`${path} has a symbol-keyed property that JSON would omit`);
    }
    if (POLLUTION_KEYS.has(key)) {
      throw new Error(`${outputPath(path, key)} is filtered as a prototype-pollution key`);
    }
    if (RESERVED_TAG_KEYS.has(key)) {
      throw new Error(`${outputPath(path, key)} is a reserved serializer tag in a plain object`);
    }
    captured.push([key, readOwnDataValue(value, key, outputPath(path, key))]);
  }
  return canonicalRecord(captured.map(([key, entry]) => [
    key,
    walk(entry, outputPath(path, key), depth + 1),
  ] as const));
};

const materializeByShape = (
  value: object,
  path: string,
  depth: number,
  walk: MaterializeWalk,
): CanonicalSerializedValue => {
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (Array.isArray(value)) return materializeArray(value, prototype, path, depth, walk);

  const ownKeys = Reflect.ownKeys(value);
  if (prototype === Date.prototype) return materializeDate(value, ownKeys, path);
  if (prototype === Map.prototype) return materializeMap(value, ownKeys, path, depth, walk);
  if (prototype === Set.prototype) return materializeSet(value, ownKeys, path, depth, walk);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error(`${path} has unsupported prototype ${render(value)}`);
  }
  return materializePlainObject(value, ownKeys, path, depth, walk);
};

/**
 * Materialize one immutable, serializer-ready snapshot of a node output. Every
 * property is read once from its own data descriptor (getters never run, so a
 * Proxy is committed by its descriptor view), and the result is already the
 * canonical raw grammar `deserializeValue` consumes: tag records for
 * Map/Set/Date/undefined, frozen containers, `-0` → `0`. Anything that could
 * not cross JSON and the strict node parser unchanged throws; `saveNode` maps
 * it to `checkpoint-write-failed`.
 */
export const materializeCanonicalOutput = (output: unknown): CanonicalSerializedValue => {
  const active = new Map<object, string>();

  const walk: MaterializeWalk = (value, path, depth) => {
    if (typeof value !== "object" || value === null) return materializeLeaf(value, path);
    if (depth > MAX_SAFE_RECORD_DEPTH) {
      throw new Error(
        `node output nesting exceeds the safe depth ceiling ${MAX_SAFE_RECORD_DEPTH} at ${path} (depth ${depth})`,
      );
    }

    const priorPath = active.get(value);
    if (priorPath !== undefined) {
      throw new Error(`node output contains a cycle at ${path}; ${priorPath} is an ancestor`);
    }
    active.set(value, path);
    try {
      return materializeByShape(value, path, depth, walk);
    } finally {
      active.delete(value);
    }
  };

  return walk(output, "output", 1);
};

/** Snapshot each public `NodeState` field with exactly one property read. */
export const snapshotNodeState = (state: unknown): RawNodeSnapshot => {
  const source = state as Record<string, unknown>;
  const nodeId = source.nodeId;
  const output = source.output;
  const completedAt = source.completedAt;
  return Object.freeze({
    plainRecord: isPlainRecord(state),
    nodeId,
    output,
    completedAt,
  });
};

/** Serialize one canonical node envelope once, then validate those exact
 * bytes through the strict read-side parser. */
export const serializeNode = (nodeKey: string, state: RawNodeSnapshot): string => {
  const { nodeId, output, completedAt } = state;
  if (!isBoundaryIdString(nodeId)) {
    throw new Error(`state.nodeId ${render(nodeId)} does not match ${ID_PATTERN.source}`);
  }
  const completedAtMs = completedAt instanceof Date
    ? Date.prototype.getTime.call(completedAt)
    : Number.NaN;
  if (!isRepresentableTimestampMs(completedAtMs)) {
    throw new Error(`state.completedAt must be a valid Date, got ${render(completedAt)}`);
  }

  const canonicalOutput = materializeCanonicalOutput(output);
  const stored: StoredNode = Object.freeze({
    nodeKey,
    nodeId,
    output: canonicalOutput,
    completedAt: new Date(completedAtMs).toISOString(),
  });
  const json = JSON.stringify(stored);
  const fileName = `${keyDigest(nodeKey)}.json`;
  const validation = parseNodeFile(fileName, json);
  if (validation.kind === "corrupt") {
    throw new Error(`canonical node envelope failed strict validation: ${validation.message}`);
  }
  return json;
};

/** Node-entry filename contract (ADR-0076): `<sha256hex(nodeKey)>.json`. */
const NODE_FILE_NAME_PATTERN = /^([0-9a-f]{64})\.json$/;

/**
 * Verdict for one file in `nodes/`: a usable entry, or a corrupt one `load`
 * drops and reports in `corruptNodeAddresses`. `address` keeps a recovered
 * `nodeKey` even when the digest disagrees, so callers can re-execute it.
 */
export type NodeEntryVerdict =
  | { readonly kind: "entry"; readonly nodeKey: string; readonly state: NodeState }
  | { readonly kind: "corrupt"; readonly address: CorruptCheckpointAddress; readonly message: string };

const digestFilenameAddress = (fileName: string): CorruptCheckpointAddress => ({
  kind: "digest-filename",
  fileName,
});

const nodeKeyAddress = (nodeKey: string): CorruptCheckpointAddress => ({
  kind: "node-key",
  nodeKey,
});

/**
 * Validate a node output's raw JSON against the canonical serializer grammar
 * before `deserializeValue` can reinterpret or truncate an ambiguous object
 * such as `{__map__: [...], extra: 1}`.
 */
const validateRawSerializedOutput = (rawOutput: unknown): Result<void, string> =>
  validateSerializedValueGrammar(rawOutput, {
    rootPath: "output",
    maxDepth: MAX_SAFE_RECORD_DEPTH,
    initialDepth: 1,
  });

const STORED_NODE_FIELDS: ReadonlySet<string> = new Set([
  "nodeKey",
  "nodeId",
  "output",
  "completedAt",
]);

type CorruptNodeVerdict = Extract<NodeEntryVerdict, { readonly kind: "corrupt" }>;

const corruptNode = (address: CorruptCheckpointAddress, message: string): CorruptNodeVerdict => ({
  kind: "corrupt",
  address,
  message,
});

// First gate. Until `nodeKey` is read, the only address is the filename.
const parseNodeEnvelope = (
  fileName: string,
  text: string,
):
  | {
      readonly ok: true;
      readonly raw: Record<string, unknown>;
      readonly nodeKey: string;
      readonly nodeIdOfKey: string;
    }
  | { readonly ok: false; readonly verdict: CorruptNodeVerdict } => {
  const fileAddress = digestFilenameAddress(fileName);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { ok: false, verdict: corruptNode(fileAddress, `not valid JSON: ${messageOf(error)}`) };
  }
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      verdict: corruptNode(fileAddress, `node entry must be a JSON object, got ${render(raw)}`),
    };
  }

  const nodeKey = raw.nodeKey;
  const parsedNodeKey = typeof nodeKey === "string" ? parseCompositeNodeKey(nodeKey) : null;
  if (typeof nodeKey !== "string" || parsedNodeKey === null) {
    return {
      ok: false,
      verdict: corruptNode(
        fileAddress,
        `nodeKey ${render(nodeKey)} is not a well-formed canonical or composite node key`,
      ),
    };
  }
  return { ok: true, raw, nodeKey, nodeIdOfKey: parsedNodeKey.nodeId };
};

// The envelope is EXACTLY { nodeKey, nodeId, output, completedAt }.
const checkEnvelopeFields = (raw: Record<string, unknown>, nodeKey: string): CorruptNodeVerdict | null => {
  const unknownField = Object.keys(raw).find((key) => !STORED_NODE_FIELDS.has(key));
  if (unknownField !== undefined) {
    return corruptNode(
      nodeKeyAddress(nodeKey),
      `unknown node-envelope field ${render(unknownField)}; expected exactly { nodeKey, nodeId, output, completedAt }`,
    );
  }
  const missingField = [...STORED_NODE_FIELDS].find(
    (key) => !Object.prototype.hasOwnProperty.call(raw, key),
  );
  if (missingField !== undefined) {
    return corruptNode(
      nodeKeyAddress(nodeKey),
      `missing node-envelope field ${render(missingField)}; expected exactly { nodeKey, nodeId, output, completedAt }`,
    );
  }
  return null;
};

// The entry must own the address it sits at (FR-028).
const checkNodeFileAddress = (fileName: string, nodeKey: string): CorruptNodeVerdict | null => {
  const nameMatch = NODE_FILE_NAME_PATTERN.exec(fileName);
  if (nameMatch === null) {
    return corruptNode(
      nodeKeyAddress(nodeKey),
      `filename does not match the node-entry contract <sha256hex(nodeKey)>.json`,
    );
  }
  const digest = nameMatch[1];
  if (keyDigest(nodeKey) !== digest) {
    return corruptNode(
      nodeKeyAddress(nodeKey),
      `nodeKey ${render(nodeKey)} digests to ${keyDigest(nodeKey)} but was read from ${fileName} — the entry does not own this address`,
    );
  }
  return null;
};

/**
 * Strict parse of one node file's bytes: JSON, exact envelope, then canonical
 * grammar of `output`. Only then may `deserializeValue` run, so the permissive
 * decoder cannot turn corrupt bytes into a valid node.
 */
export const parseNodeFile = (fileName: string, text: string): NodeEntryVerdict => {
  const envelope = parseNodeEnvelope(fileName, text);
  if (!envelope.ok) return envelope.verdict;
  const { raw, nodeKey } = envelope;

  const fieldsVerdict = checkEnvelopeFields(raw, nodeKey);
  if (fieldsVerdict !== null) return fieldsVerdict;
  const addressVerdict = checkNodeFileAddress(fileName, nodeKey);
  if (addressVerdict !== null) return addressVerdict;

  const parsedNodeFields = parseNodeStateRecord(raw);
  if (!parsedNodeFields.ok) {
    return corruptNode(nodeKeyAddress(nodeKey), parsedNodeFields.error);
  }
  // `output` is still the stored (serializer-tagged) form.
  const { nodeId, completedAt, output: rawOutput } = parsedNodeFields.value;
  if (envelope.nodeIdOfKey !== nodeId) {
    return corruptNode(
      nodeKeyAddress(nodeKey),
      `nodeKey names nodeId ${render(envelope.nodeIdOfKey)} but entry contains ${render(nodeId)}`,
    );
  }

  const outputValidation = validateRawSerializedOutput(rawOutput);
  if (!outputValidation.ok) {
    return corruptNode(
      nodeKeyAddress(nodeKey),
      `serialized output is not canonical: ${outputValidation.error}`,
    );
  }
  // A throw past these gates is a defect, not corrupt data: the shell maps it
  // to `cache-error(load)` rather than dropping the entry.
  const output = deserializeValue(rawOutput);

  return {
    kind: "entry",
    nodeKey,
    state: { nodeId, output, completedAt },
  };
};

const SAVE_NODE_OPTION_FIELDS: ReadonlySet<string> = new Set([
  "namespace",
  "index",
  "attempt",
]);

/**
 * Snapshot the `saveNode` options once (own keys, each supported own field read
 * at most once); `parseSaveNodeBoundary` validates the snapshot (FR-016).
 */
export const snapshotSaveNodeOpts = (opts: unknown): RawSaveNodeOptsSnapshot | undefined => {
  if (opts === undefined) return undefined;
  const source = opts as Record<string, unknown>;
  const ownKeys = Object.freeze([...Reflect.ownKeys(source)]);
  const owns = (field: string): boolean => ownKeys.some((key) => key === field);
  const namespace = owns("namespace") ? source.namespace : undefined;
  const index = owns("index") ? source.index : undefined;
  const attempt = owns("attempt") ? source.attempt : undefined;
  return Object.freeze({
    plainObject: isPlainObject(opts),
    ownKeys,
    namespace,
    index,
    attempt,
  });
};

export interface ParsedSaveNodeBoundary {
  readonly nodeId: NodeId;
  readonly saveOpts: SaveNodeOpts | undefined;
}

/** Parse the snapshotted boundary into one canonical node address;
 * `state.nodeId` is the sole node identity. */
export const parseSaveNodeBoundary = (
  runId: unknown,
  state: RawNodeSnapshot,
  opts: RawSaveNodeOptsSnapshot | undefined,
): Result<ParsedSaveNodeBoundary, string> => {
  if (!isBoundaryId(runId)) {
    return err(`runId ${render(runId)} does not match ${ID_PATTERN.source} — refusing to address a path outside the run directory`);
  }
  if (!state.plainRecord) {
    return err("node state must be an object");
  }
  if (!isBoundaryIdString(state.nodeId)) {
    return err(`state.nodeId ${render(state.nodeId)} does not match ${ID_PATTERN.source}`);
  }

  const nodeId = __brandNodeId(state.nodeId);
  if (opts === undefined) return ok({ nodeId, saveOpts: undefined });
  if (!opts.plainObject) {
    return err("saveNode options must be a plain object when present");
  }

  const unsupportedKey = findUnsupportedKey(opts.ownKeys, SAVE_NODE_OPTION_FIELDS);
  if (unsupportedKey !== undefined) {
    return err(
      `saveNode options contain unsupported field ${render(unsupportedKey)}; supported fields are namespace, index, attempt`,
    );
  }

  const { namespace, index, attempt } = opts;
  if (namespace !== undefined && !isBoundaryIdString(namespace)) {
    return err(`namespace ${render(namespace)} does not match ${ID_PATTERN.source} — refusing to address a path outside the run directory`);
  }
  if (index !== undefined && !isNonNegativeSafeInteger(index)) {
    return err(`index must be a non-negative safe integer, got ${render(index)}`);
  }
  if (attempt !== undefined && !isNonNegativeSafeInteger(attempt)) {
    return err(`attempt must be a non-negative safe integer, got ${render(attempt)}`);
  }

  // Per-case construction keeps each `SaveNodeOpts` variant's required field
  // type-exact; a single all-optional spread would need an unsound cast.
  if (namespace !== undefined && index === undefined && attempt === undefined) {
    return err("namespace without index/attempt is ambiguous; supply index and/or attempt");
  }
  if (index !== undefined) {
    const saveOpts: SaveNodeOpts = Object.freeze({
      ...(namespace !== undefined ? { namespace } : {}),
      index,
      ...(attempt !== undefined ? { attempt } : {}),
    });
    return ok({ nodeId, saveOpts });
  }
  if (attempt !== undefined) {
    const saveOpts: SaveNodeOpts = Object.freeze({
      ...(namespace !== undefined ? { namespace } : {}),
      attempt,
    });
    return ok({ nodeId, saveOpts });
  }
  return ok({ nodeId, saveOpts: Object.freeze({}) });
};

const LOAD_OPTION_FIELDS: ReadonlySet<string> = new Set(["expectedDagFingerprint"]);

/** Strict parser for the load options; returns a fresh frozen object. */
export const parseLoadOpts = (
  loadOpts: unknown,
): Result<CheckpointerLoadOpts | undefined, string> => {
  if (loadOpts === undefined) return ok(undefined);
  if (!isPlainObject(loadOpts)) {
    return err(`load options must be a plain object when present, got ${render(loadOpts)}`);
  }

  const ownKeys = Reflect.ownKeys(loadOpts);
  const unsupportedKey = findUnsupportedKey(ownKeys, LOAD_OPTION_FIELDS);
  if (unsupportedKey !== undefined) {
    return err(
      `load options contain unsupported field ${render(unsupportedKey)}; supported field is expectedDagFingerprint`,
    );
  }

  // The key gate proved the only possible key, so one read is the presence
  // check (absent and explicit `undefined` both mean no fingerprint).
  const expectedDagFingerprint = loadOpts.expectedDagFingerprint;
  if (expectedDagFingerprint !== undefined && typeof expectedDagFingerprint !== "string") {
    return err(
      `expectedDagFingerprint must be a string when present, got ${render(expectedDagFingerprint)}`,
    );
  }
  return ok(Object.freeze(
    expectedDagFingerprint === undefined ? {} : { expectedDagFingerprint },
  ));
};

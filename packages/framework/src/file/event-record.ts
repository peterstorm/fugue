// Strict file event-record codec (`@fuguejs/framework/file`).
//
// `FileEventRecord` is the byte-level schema of every journal record file
// (`events/<NNNNNN>-<digest>.json`, ADR-0076): `{ schemaVersion: 1, sequence,
// dedupKey, recordedAtMs, event }`. Records are written with `toJson` so
// Map/Set/Date survive; the read pipeline is `tryParseEventRecordJson`
// (JSON.parse + canonical serializer-grammar validation + `deserializeValue`)
// followed by `parseFileEventRecord`. Every walk is bounded by
// `MAX_SAFE_RECORD_DEPTH`; the read-side scans are iterative, so hostile
// nesting fails closed with an FR-009 error instead of a RangeError.
//
// Write side (FR-009): `assertLosslessEvent` runs first in
// `serializeFileEventRecord` and is the single canonical inventory of what
// the serializer cannot represent losslessly. Those losses are invisible to a
// round-trip comparison (`serializeValue` drops identically on both sides),
// so the pre-scan is what makes silent loss unrepresentable. A round-trip
// check then backstops non-finite numbers (JSON writes `null`). The one
// accepted coercion is `-0` → `0`: the deep-equal compares with `===`.
//
// Read side (FR-009): every record crosses `parseFileEventRecord`, which
// returns `err` naming the source file; the event log is authoritative, so the
// caller decides how to fail closed. The schema is closed to unknown
// top-level fields so a writer emitting a new field fails the reader loudly.
//
// FR-015 dedupKey: `^[A-Za-z0-9:_-]{1,256}$`, or "" for keyless. `layout.ts`
// `isBoundaryId` is not reused: its `{1,128}` quantifier would reject
// spec-valid keys. `|` is rejected explicitly (ADR-0076 disjointness): the
// keyless digest input is `${sequence}|${toJson(event)}` (`eventDigestOf`), so
// a keyed key like `"5|{\"a\":1}"` would collide with the keyless record
// `(5, {a:1})`. `dedupKeyError` is the one encoding of the rule.
//
// Pure module — no I/O (INV-1).

import {
  JOURNAL_SCHEMA_VERSION,
  MAX_LEXICOGRAPHIC_SEQUENCE,
  sequenceDomainError,
} from "./layout.js";
// The reserved-tag and pollution-key sets are the serializer's own, so the
// pre-scan guards cannot drift from the behavior they protect. A plain object
// carrying a reserved tag key (`{__map__: [[1,2]]}`) would read back as a
// different type; a pollution key would be silently filtered.
import {
  toJson,
  serializeValue,
  tryFromJson,
  deserializeValue,
  deepJsonEqual,
  validateSerializedValueGrammar,
  POLLUTION_KEYS,
  RESERVED_TAG_KEYS,
  MAX_SAFE_RECORD_DEPTH,
} from "../state-machine/serialize.js";
import { match } from "ts-pattern";
import type { Result } from "../types/result.js";
import { ok, err, tryCatch } from "../types/result.js";
import { safeDiagnosticRender, safeDiagnosticString, safeErrorMessage } from "../types/safe-error.js";
import { fileOperationError } from "./boundary-error.js";

declare const journalSequenceBrand: unique symbol;
declare const dedupKeyBrand: unique symbol;
declare const recordedAtMsBrand: unique symbol;

/** Validated position in the durable journal's six-digit sequence domain. */
export type JournalSequence = number & {
  readonly [journalSequenceBrand]: "JournalSequence";
};

/** Validated keyed dedup identity, or the explicit keyless empty sentinel. */
export type DedupKey = string & {
  readonly [dedupKeyBrand]: "DedupKey";
};

/**
 * Wall-clock milliseconds of a journal append. The clause is finiteness, not
 * sign: pre-epoch values are accepted. Distinct from the checkpointer's
 * `isRepresentableTimestampMs` domain (D6), which also bounds values for its
 * TTL math.
 */
export type RecordedAtMs = number & {
  readonly [recordedAtMsBrand]: "RecordedAtMs";
};

/** One immutable event record as stored in the journal (ADR-0076 schema). */
export interface FileEventRecord {
  readonly schemaVersion: typeof JOURNAL_SCHEMA_VERSION;
  /**
   * At most `MAX_LEXICOGRAPHIC_SEQUENCE` (999999): the codec and
   * `eventFileName` share one sequence domain, so a 7-digit sequence can
   * never sort before a 6-digit one in a listing.
   */
  readonly sequence: JournalSequence;
  /** "" (keyless) or an FR-015 key: `^[A-Za-z0-9:_-]{1,256}$`, no "|". */
  readonly dedupKey: DedupKey;
  readonly recordedAtMs: RecordedAtMs;
  /**
   * Any value `assertLosslessEvent` accepts, except top-level `undefined`
   * (the read path treats it as missing).
   */
  readonly event: unknown;
}

/** FR-015 keyed dedupKey charset (`|` is also rejected explicitly in `dedupKeyError`). */
export const DEDUP_KEY_PATTERN = /^[A-Za-z0-9:_-]{1,256}$/;

const render = safeDiagnosticRender;

/** FR-015/ADR-0076 violation message for a dedupKey value, or null when valid. */
const dedupKeyError = (value: unknown): string | null => {
  if (typeof value !== "string") {
    // Never render a non-string: a Proxy or boxed value could run traps,
    // getters, `toJSON` or `Symbol.toPrimitive`.
    const runtimeType = value === null ? "null" : typeof value;
    return `dedupKey must be a string, got runtime type ${runtimeType} (FR-015)`;
  }
  if (value.includes("|")) {
    return `dedupKey ${render(value)} contains "|" — forbidden: "|" is the keyless digest field separator (ADR-0076), so keyed and keyless digest domains must stay disjoint (FR-015); runStateMachine's default fallback keyer emits "|", so file-backed callers must inject an FR-015-safe computeDedupKey`;
  }
  if (value !== "" && !DEDUP_KEY_PATTERN.test(value)) {
    return `dedupKey ${render(value)} does not match ${DEDUP_KEY_PATTERN.source} (FR-015)`;
  }
  return null;
};

/** FR-015/ADR-0076 guard: `""` (keyless) or a charset-valid key. */
export const isDedupKey = (value: unknown): value is DedupKey =>
  dedupKeyError(value) === null;

/** Parse a hostile runtime value into the journal's durable sequence type. */
export const parseJournalSequence = (
  value: unknown,
): Result<JournalSequence, string> => {
  const violation = sequenceDomainError(value);
  if (violation !== null) {
    return violation.clause === "not-a-safe-integer"
      ? err(`sequence must be a non-negative safe integer, got ${violation.rendered} (FR-009)`)
      : err(
          `sequence ${violation.rendered} exceeds the 6-digit lexicographic ceiling ${MAX_LEXICOGRAPHIC_SEQUENCE} — the codec and naming layer share one sequence domain (FR-009)`,
        );
  }
  return ok(value as JournalSequence);
};

/** Parse a hostile runtime value into the journal's durable dedup-key type. */
export const parseDedupKey = (value: unknown): Result<DedupKey, string> => {
  const failure = dedupKeyError(value);
  return failure === null ? ok(value as DedupKey) : err(failure);
};

/** Parse a hostile runtime value into `RecordedAtMs` (shared by the write and read sides). */
export const parseRecordedAtMs = (value: unknown): Result<RecordedAtMs, string> => {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return err(`recordedAtMs must be a finite number, got ${render(value)} (FR-009)`);
  }
  return ok(value as RecordedAtMs);
};

/**
 * Parse the optional append-boundary value. Only `undefined` means keyless;
 * runtime `null` is data and fails FR-015.
 */
export const parseOptionalDedupKey = (
  value: unknown,
): Result<DedupKey, string> =>
  parseDedupKey(value === undefined ? "" : value);

/** Human kind of a rejected value — constructor name, else toString tag. */
export const kindName = (value: object): string => {
  const proto = Object.getPrototypeOf(value);
  const ctorName =
    proto !== null && typeof (proto as { constructor?: unknown }).constructor === "function"
      ? ((proto as { constructor: { name?: unknown } }).constructor.name)
      : undefined;
  if (typeof ctorName === "string" && ctorName !== "") return ctorName;
  return Object.prototype.toString.call(value).slice(8, -1); // "[object WeakMap]" → "WeakMap"
};

/** Render a property key as a path segment: `.name` for identifier keys,
 * `[3]` for index keys, `["weird key"]` otherwise, `[Symbol(desc)]` for
 * symbols. */
export const renderPathSegment = (key: PropertyKey): string => {
  if (typeof key === "symbol") return `[Symbol(${key.description ?? ""})]`;
  if (typeof key === "number") return `[${key}]`;
  if (/^(0|[1-9]\d*)$/.test(key)) return `[${key}]`;
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) return `.${key}`;
  return `[${JSON.stringify(key)}]`;
};

export { MAX_SAFE_RECORD_DEPTH } from "../state-machine/serialize.js";

/** A lazily rendered path chain for the iterative walk: rendering per level
 * would be O(depth²) on a hostile deep record. */
type PathLink = {
  readonly text: string;
  readonly parent: PathLink | null;
};

/** Render a path chain as `root` + segments, truncated so a hostile record
 * cannot inflate the error message. */
const renderChain = (chain: PathLink | null, root: string): string => {
  const MAX_SHOWN = 16;
  const parts: string[] = [];
  let link: PathLink | null = chain;
  for (let i = 0; i < MAX_SHOWN && link !== null; i++) {
    parts.push(link.text);
    link = link.parent;
  }
  let hidden = 0;
  while (link !== null) {
    hidden++;
    link = link.parent;
  }
  const path = root + parts.reverse().join("");
  return hidden > 0 ? `${path}…(+${hidden} more levels)` : path;
};

/** Verdict of the read-side reserved-tag scan (`findReservedTagKey`). */
type ScanVerdict =
  | { readonly kind: "hit"; readonly key: string; readonly path: string }
  | { readonly kind: "too-deep"; readonly depth: number; readonly path: string }
  | { readonly kind: "clean" };

/** Read an own property value without invoking getters or the `__proto__` accessor. */
export const ownValue = (obj: object, key: string): unknown =>
  Object.getOwnPropertyDescriptor(obj, key)?.value;

/** The write refusal for a JS value kind JSON has no representation for. */
export const unrepresentableKind = (operation: string, path: string, kind: string): Error =>
  new Error(
    `${operation}: ${path} is a ${kind} — JSON has no ${kind} representation; refusing to persist a value that would diverge from the caller's event (FR-009)`,
  );

type UnrepresentableKind = "BigInt" | "symbol" | "function";

type TypeofResult = "string" | "number" | "bigint" | "boolean" | "symbol" | "undefined" | "object" | "function";

/**
 * The JSON gap of each `typeof` result, or null when JSON holds it. A table,
 * not a `match` chain: it is looked up for every scalar and must allocate
 * nothing per value.
 */
const JSON_GAP_OF_TYPEOF = {
  string: null,
  number: null,
  boolean: null,
  undefined: null,
  object: null,
  bigint: "BigInt",
  symbol: "symbol",
  function: "function",
} as const satisfies Readonly<Record<TypeofResult, UnrepresentableKind | null>>;

/** How one path segment renders. Its key sits beside it and is rendered only for a message. */
type SegmentKind = "key" | "index" | "map-key" | "map-value" | "set-item";

/**
 * The state of one pre-scan. The walk visits every value of a checkpoint, so
 * it allocates nothing per value: the path is two stacks of existing keys and
 * indices, rendered only when a rejection names it, and `active` maps each
 * ancestor to its stack height, so a cycle message renders the ancestor's path
 * from the same stacks.
 */
interface PreScan {
  readonly operation: string;
  readonly root: string;
  /** Also refuse what JSON restores as a different value (see `assertExactRoundTrip`). */
  readonly exact: boolean;
  readonly kinds: SegmentKind[];
  readonly keys: (string | number)[];
  readonly active: Map<object, number>;
}

const renderSegment = (kind: SegmentKind, key: string | number): string =>
  match(kind)
    .with("key", () => renderPathSegment(key))
    .with("index", () => `[${key}]`)
    .with("map-key", () => `[map entry #${key} key]`)
    .with("map-value", () => `[map entry #${key} value]`)
    .with("set-item", () => `[set item #${key}]`)
    .exhaustive();

/** The path of the first `height` segments. */
const pathAt = (scan: PreScan, height: number): string => {
  let path = scan.root;
  for (let i = 0; i < height; i++) path += renderSegment(scan.kinds[i]!, scan.keys[i]!);
  return path;
};

const pathOf = (scan: PreScan): string => pathAt(scan, scan.kinds.length);

const refuse = (scan: PreScan, detail: string): Error =>
  new Error(`${scan.operation}: ${pathOf(scan)} ${detail}`);

const descend = (scan: PreScan, value: unknown, kind: SegmentKind, key: string | number, depth: number): void => {
  scan.kinds.push(kind);
  scan.keys.push(key);
  scanValue(scan, value, depth);
  scan.kinds.pop();
  scan.keys.pop();
};

const isPropertyEnumerable = Object.prototype.propertyIsEnumerable;
const hasOwn = (value: object, key: PropertyKey): boolean => Object.prototype.hasOwnProperty.call(value, key);
// Annex B lookups: own data shadows the chain and nothing is invoked or allocated.
const legacyLookups = Object.prototype as unknown as {
  readonly __lookupGetter__: (this: object, key: PropertyKey) => unknown;
  readonly __lookupSetter__: (this: object, key: PropertyKey) => unknown;
};

/**
 * Whether `key` is an OWN accessor of `value` — what `"get" in descriptor`
 * answers, without allocating a descriptor per property. An accessor with
 * neither get nor set reads as undefined, as an undefined data value does, so
 * only that case falls back to the descriptor.
 */
const isOwnAccessor = (value: object, key: PropertyKey): boolean => {
  if (!hasOwn(value, key)) return false;
  if (legacyLookups.__lookupGetter__.call(value, key) !== undefined) return true;
  if (legacyLookups.__lookupSetter__.call(value, key) !== undefined) return true;
  return (value as Record<PropertyKey, unknown>)[key] === undefined &&
    "get" in (Object.getOwnPropertyDescriptor(value, key) ?? {});
};

/** A scalar: the kinds JSON cannot hold, and in exact mode the numbers it cannot restore. */
const scanScalar = (scan: PreScan, candidate: unknown): void => {
  const jsonGap = JSON_GAP_OF_TYPEOF[typeof candidate];
  if (jsonGap !== null) throw unrepresentableKind(scan.operation, pathOf(scan), jsonGap);
  if (!scan.exact || typeof candidate !== "number") return;
  if (!Number.isFinite(candidate)) {
    throw refuse(scan, `is the non-finite number ${String(candidate)} — JSON writes it as null, so the value cannot be restored exactly (FR-009)`);
  }
  if (Object.is(candidate, -0)) {
    throw refuse(scan, "is -0 — JSON writes it as 0, so the value cannot be restored exactly (FR-009)");
  }
};

/** Date/Map/Set carry no own properties of their own: only the instant, entries or items persist. */
const refuseOwnProperties = (scan: PreScan, value: object, noun: string, persisted: string): void => {
  const own = Reflect.ownKeys(value);
  if (own.length > 0) {
    throw refuse(scan, `is a ${noun} with own property ${renderPathSegment(own[0] as PropertyKey)} — toJson persists only the ${persisted}; the property would be silently dropped (FR-009)`);
  }
};

const refuseSubclass = (scan: PreScan, value: object, proto: unknown, standard: object, noun: string): void => {
  if (proto !== standard) {
    throw refuse(scan, `is a ${kindName(value)} — a subclassed ${noun} would round-trip as a plain ${noun}; toJson cannot preserve the class (FR-009)`);
  }
};

const scanDate = (scan: PreScan, value: Date, proto: unknown): void => {
  refuseSubclass(scan, value, proto, Date.prototype, "Date");
  refuseOwnProperties(scan, value, "Date", "instant");
  if (Number.isNaN(value.getTime())) {
    throw refuse(scan, "is an invalid Date (NaN instant) — it has no ISO-8601 representation (FR-009)");
  }
};

const scanMap = (scan: PreScan, value: Map<unknown, unknown>, proto: unknown, depth: number): void => {
  refuseSubclass(scan, value, proto, Map.prototype, "Map");
  refuseOwnProperties(scan, value, "Map", "entries");
  let index = 0;
  for (const [k, v] of value.entries()) {
    descend(scan, k, "map-key", index, depth + 1);
    descend(scan, v, "map-value", index, depth + 1);
    index++;
  }
};

const scanSet = (scan: PreScan, value: Set<unknown>, proto: unknown, depth: number): void => {
  refuseSubclass(scan, value, proto, Set.prototype, "Set");
  refuseOwnProperties(scan, value, "Set", "items");
  let index = 0;
  for (const item of value.values()) descend(scan, item, "set-item", index++, depth + 1);
};

const scanArray = (scan: PreScan, value: readonly unknown[], proto: unknown, depth: number): void => {
  if (proto !== Array.prototype) {
    throw refuse(scan, `is a ${kindName(value)} — a subclassed or foreign-realm array would round-trip as a plain array; toJson cannot preserve the class (FR-009)`);
  }
  // JSON arrays persist only their indices (0..length-1): symbol keys,
  // non-enumerable keys, and extra string keys (arr.foo = 1) are all dropped.
  for (const key of Reflect.ownKeys(value)) {
    if (key === "length") continue;
    const isIndex = typeof key === "string" && /^(0|[1-9]\d*)$/.test(key) && Number(key) < value.length;
    if (!isIndex) {
      throw refuse(scan, `is an array with own property ${renderPathSegment(key)} — JSON arrays persist only their indices (0..length-1); this property would be silently dropped (FR-009)`);
    }
  }
  for (let i = 0; i < value.length; i++) {
    if (scan.exact && !hasOwn(value, i)) {
      throw new Error(`${scan.operation}: ${pathOf(scan)}[${i}] is an array hole — JSON writes it as null, so the array cannot be restored exactly (FR-009)`);
    }
    // Index accessors are refused by inspection: the pre-scan never invokes getters.
    if (isOwnAccessor(value, i)) {
      throw new Error(`${scan.operation}: ${pathOf(scan)}[${i}] is an array-index accessor — the losslessness pre-scan never invokes getters, and toJson would; the element's losslessness cannot be verified (FR-009)`);
    }
    descend(scan, value[i], "index", i, depth + 1);
  }
};

/**
 * Custom `toJSON`, read without invoking anything: an own accessor is refused
 * outright, an own data `toJSON` when callable, and an inherited one only via
 * Object.prototype's descriptor (null-proto objects inherit nothing).
 * `typeof obj.toJSON` would invoke a throwing accessor.
 */
const refuseCustomToJson = (scan: PreScan, obj: object, proto: unknown): void => {
  const own = Object.getOwnPropertyDescriptor(obj, "toJSON");
  if (own !== undefined && "get" in own) {
    throw refuse(scan, "has a custom toJSON accessor — JSON.stringify would invoke it and persist its return value instead of the object itself; the losslessness pre-scan never invokes getters, so the object cannot be verified (FR-009)");
  }
  // An own descriptor whose `.value` is undefined still wins: deliberately not `??`.
  const inherited = proto === Object.prototype
    ? Object.getOwnPropertyDescriptor(Object.prototype, "toJSON")?.value
    : undefined;
  if (typeof (own !== undefined ? own.value : inherited) === "function") {
    throw refuse(scan, "has a custom toJSON method — JSON.stringify would persist the method's return value instead of the object itself (FR-009)");
  }
};

/** Every own key a string, enumerable, not filtered or reserved, and a data property. */
const refuseHiddenOrUnsafeKeys = (scan: PreScan, obj: object, own: readonly PropertyKey[]): void => {
  // Symbol and non-enumerable keys are invisible to Object.entries AND JSON.stringify.
  for (const key of own) {
    if (typeof key === "symbol") {
      throw refuse(scan, `has symbol-keyed own property ${renderPathSegment(key)} — Object.entries/JSON.stringify never visit symbol keys; it would be silently dropped (FR-009)`);
    }
    if (!isPropertyEnumerable.call(obj, key)) {
      throw refuse(scan, `has non-enumerable own property ${renderPathSegment(key)} — JSON persists only enumerable own properties; it would be silently dropped (FR-009)`);
    }
  }
  for (const key of own as readonly string[]) {
    if (POLLUTION_KEYS.has(key)) {
      throw refuse(scan, `has key ${JSON.stringify(key)} — toJson filters it as a prototype-pollution vector, so it would be silently dropped from the persisted record (FR-009)`);
    }
    if (RESERVED_TAG_KEYS.has(key)) {
      throw refuse(scan, `has literal reserved tag key ${JSON.stringify(key)} — it is unambiguous only as serialize.ts's internal marker; in a plain event object it would round-trip as a different type or vanish (FR-009)`);
    }
    // Refused by inspection, never by invoking the getter: its value is unverifiable.
    if (isOwnAccessor(obj, key)) {
      throw refuse(scan, `has accessor property ${renderPathSegment(key)} — a getter's value is only observable by invoking it, which the losslessness pre-scan refuses to do; toJson would invoke it, so the property's losslessness cannot be verified (FR-009)`);
    }
  }
};

const scanPlainObject = (scan: PreScan, value: object, proto: unknown, depth: number): void => {
  // WeakMap, WeakSet, RegExp, Promise, class instances, typed arrays, boxed
  // primitives, cross-realm Date/Map/Set/array: Object.entries funnels them to `{}`.
  if (proto !== Object.prototype && proto !== null) {
    throw refuse(scan, `has kind ${kindName(value)} — only primitives, plain objects, arrays, and Date/Map/Set instances with their standard prototypes are representable losslessly (FR-009)`);
  }
  if (scan.exact && proto === null) {
    throw refuse(scan, "is a null-prototype object — it is restored as a plain object, so it cannot be restored exactly (FR-009)");
  }
  refuseCustomToJson(scan, value, proto);
  // Order-equal to Object.keys once refuseHiddenOrUnsafeKeys has passed.
  const own = Reflect.ownKeys(value) as readonly string[];
  refuseHiddenOrUnsafeKeys(scan, value, own);
  // Every key is now an own enumerable data property: reading it invokes nothing.
  for (const key of own) descend(scan, (value as Record<string, unknown>)[key], "key", key, depth + 1);
};

/** Cycle and depth guards, then dispatch on the container's kind. */
const scanValue = (scan: PreScan, candidate: unknown, depth: number): void => {
  if (typeof candidate !== "object" || candidate === null) return scanScalar(scan, candidate);
  // A node revisited through its own descendants is a cycle. Sibling sharing
  // is not (JSON duplicates shared subtrees), so the entry leaves with the subtree.
  const ancestor = scan.active.get(candidate);
  if (ancestor !== undefined) {
    const path = pathOf(scan);
    throw new Error(`${scan.operation}: circular reference at ${path} — ${pathAt(scan, ancestor)} is an ancestor of ${path}; JSON cannot represent object cycles (FR-009)`);
  }
  // Depth counts from the record root exactly like the read side (the event
  // value sits at depth 1), and the ceiling sits far below the engine's
  // call-stack overflow threshold, so this recursion is always safe.
  if (depth > MAX_SAFE_RECORD_DEPTH) {
    throw new Error(`${scan.operation}: ${scan.root} nesting exceeds the safe depth ceiling ${MAX_SAFE_RECORD_DEPTH} at ${pathOf(scan)} (depth ${depth}) — deeper values would overflow the serializer's recursive walks; refusing to persist a value the write boundary cannot safely verify (FR-009)`);
  }
  scan.active.set(candidate, scan.kinds.length);
  try {
    const proto: unknown = Object.getPrototypeOf(candidate);
    if (candidate instanceof Date) return scanDate(scan, candidate, proto);
    if (candidate instanceof Map) return scanMap(scan, candidate, proto, depth);
    if (candidate instanceof Set) return scanSet(scan, candidate, proto, depth);
    if (Array.isArray(candidate)) return scanArray(scan, candidate, proto, depth);
    return scanPlainObject(scan, candidate, proto, depth);
  } finally {
    scan.active.delete(candidate);
  }
};

type PreScanLabels = { readonly operation: string; readonly root: string };

const EVENT_LABELS: PreScanLabels = { operation: "serializeFileEventRecord", root: "event" };

const preScan = (value: unknown, labels: PreScanLabels, exact: boolean): void => {
  const scan: PreScan = { ...labels, exact, kinds: [], keys: [], active: new Map() };
  // Depth 1 = the `event` field's own position in the record tree, exactly
  // where the read side's raw scan starts counting.
  scanValue(scan, value, 1);
};

/**
 * FR-009 write-boundary pre-scan: verify that `event` is representable
 * losslessly by `toJson`, before any JSON is produced. This is the canonical
 * rejection inventory; the error names the offending kind and path:
 *
 *   a. symbol-keyed own properties, at any depth;
 *   b. non-enumerable own properties, plus any own property on Date/Map/Set
 *      (only the instant/entries/items persist);
 *   c. keys `__proto__`/`constructor`/`prototype` on plain objects
 *      (`serializeValue` filters them as prototype-pollution vectors);
 *   d. literal reserved tag keys `__map__`/`__set__`/`__date__`/
 *      `__undefined__` on plain objects (they would round-trip as a
 *      different type or vanish);
 *   e. anything but primitives, plain objects, arrays, and Date/Map/Set with
 *      their standard prototypes — WeakMap, RegExp, class instances, typed
 *      arrays, boxed primitives, symbols, functions, BigInt, invalid Dates;
 *   f. a custom `toJSON` method or accessor (detected via descriptors);
 *   g. circular references (sibling sharing is not a cycle);
 *   h. own accessor properties at any depth. Getters are never invoked (they
 *      may throw, have side effects, or answer `toJson` differently), so an
 *      accessor is refused by inspection even when it would return safe data;
 *   i. nesting past `MAX_SAFE_RECORD_DEPTH`. Depth counts from the record root
 *      (the event sits at depth 1) exactly like the read side, so the writer
 *      never emits a record the reader rejects on depth, and every later
 *      recursion (serializeValue, deepJsonEqual, deserializeValue) stays far
 *      below the call-stack limit.
 *
 * Non-finite numbers are deferred to the round-trip check. The walk allocates
 * nothing per accepted value (ADR-0091). `labels` lets the checkpoint codec
 * reuse the walk under its own operation name.
 */
const assertLosslessEventUnchecked = (event: unknown, labels: PreScanLabels = EVENT_LABELS): void =>
  preScan(event, labels, false);

/** Public typed throwing shell for the losslessness pre-scan. */
export const assertLosslessEvent = (
  event: unknown,
  labels?: { operation: string; root: string },
): void => {
  try {
    assertLosslessEventUnchecked(event, labels);
  } catch (error) {
    // Deterministic: re-running the pre-scan on the same value reproduces it.
    throw fileOperationError("assertLosslessEvent", "event payload", error, "permanent");
  }
};

/**
 * Verify, in one walk and without serializing, that `fromJson(toJson(value))`
 * is deep-strictly-equal to `value`: the `assertLosslessEvent` inventory plus
 * the values JSON restores differently — non-finite numbers, `-0`, array
 * holes and null-prototype objects (ADR-0091).
 * `file-lossless-prescan-parity.test.ts` holds the equivalence.
 */
export const assertExactRoundTrip = (
  value: unknown,
  labels: { operation: string; root: string } = { operation: "assertExactRoundTrip", root: "value" },
): void => {
  try {
    preScan(value, labels, true);
  } catch (error) {
    // Deterministic: the same value fails identically on every retry.
    throw fileOperationError("assertExactRoundTrip", "value", error, "permanent");
  }
};

/**
 * Raw-JSON entry of the read pipeline (used by `readStrict`): `JSON.parse` →
 * canonical serializer-grammar validation → `deserializeValue`. Validation
 * must precede deserialization: the permissive decoder would otherwise
 * reinterpret malformed tags or erase siblings and pollution keys.
 */
export const tryParseEventRecordJson = (
  json: string,
  source: string,
): Result<unknown, string> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    return err(
      `${source}: not valid JSON: ${safeErrorMessage(error)} (FR-009)`,
    );
  }
  const grammar = validateSerializedValueGrammar(parsed, {
    rootPath: "record",
    maxDepth: MAX_SAFE_RECORD_DEPTH,
  });
  if (!grammar.ok) {
    return err(
      `${source}: serialized record is not canonical: ${grammar.error}; the record is corrupt or hostile and the reader fails closed (FR-009)`,
    );
  }

  const deserialized = tryCatch(() => deserializeValue(parsed));
  if (!deserialized.ok) {
    return err(
      `${source}: not valid JSON: ${deserialized.error.message} (FR-009)`,
    );
  }
  return ok(deserialized.value);
};

/** Throws on a field the strict reader would refuse. */
const assertRecordFields = (
  sequence: number,
  dedupKey: string,
  recordedAtMs: number,
  event: unknown,
): void => {
  const violation = sequenceDomainError(sequence);
  if (violation !== null) {
    throw new Error(
      violation.clause === "not-a-safe-integer"
        ? `serializeFileEventRecord: sequence must be a non-negative safe integer, got ${violation.rendered}`
        : `serializeFileEventRecord: sequence ${violation.rendered} exceeds the 6-digit lexicographic ceiling ${MAX_LEXICOGRAPHIC_SEQUENCE} — a 7-digit prefix would sort before "999999-" and break sorted-listing = append order (ADR-0076, FR-009)`,
    );
  }
  const keyError = dedupKeyError(dedupKey);
  if (keyError !== null) {
    throw new Error(`serializeFileEventRecord: ${keyError}`);
  }
  const parsedRecordedAtMs = parseRecordedAtMs(recordedAtMs);
  if (!parsedRecordedAtMs.ok) {
    throw new Error(`serializeFileEventRecord: ${parsedRecordedAtMs.error}`);
  }
  if (event === undefined) {
    throw new Error(
      "serializeFileEventRecord: event must not be undefined — the strict reader treats an undefined event as missing (FR-009)",
    );
  }
};

/**
 * Serialize a record to its on-disk JSON. Throws on anything the strict
 * reader would reject; the event is pre-scanned first (`assertLosslessEvent`)
 * and the JSON is then round-trip-verified to catch non-finite numbers.
 */
const serializeFileEventRecordUnchecked = (
  sequence: number,
  dedupKey: string,
  recordedAtMs: number,
  event: unknown,
): string => {
  assertLosslessEventUnchecked(event);
  assertRecordFields(sequence, dedupKey, recordedAtMs, event);

  // The message tails are this codec's pinned inventory.
  return losslessRoundTrip(
    {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      sequence,
      dedupKey,
      recordedAtMs,
      event,
    },
    {
      unserializable: (inner) =>
        `serializeFileEventRecord: event is not toJson-serializable — ${inner} (FR-009)`,
      notAString: (rendered) =>
        `serializeFileEventRecord: event serialized to no JSON (${rendered}) — a top-level symbol/function value has no JSON representation (FR-009)`,
      parseBackFailed: (inner) =>
        `serializeFileEventRecord: serialized record failed to parse back — ${inner} (FR-009)`,
      verdictExcepted: (inner) =>
        `serializeFileEventRecord: event value failed the losslessness round-trip verification — ${inner} (FR-009)`,
      verdictFailed:
        "serializeFileEventRecord: event value is not lossless through toJson — JSON.stringify silently drops or mutates non-JSON values (symbol/function properties, non-finite numbers) or the event deserializes to a missing event; refusing to persist a record that diverges from the caller's event (FR-009)",
    },
    undefined,
    (parsed) => {
      const parsedEvent = (parsed as Record<string, unknown>).event;
      const canonicalEvent = serializeValue(event);
      return (
        parsedEvent !== undefined &&
        deepJsonEqual(serializeValue(parsedEvent), canonicalEvent)
      );
    },
  ).json;
};

/**
 * The FR-009 round-trip pipeline shared by the event and checkpoint codecs:
 * serialize → parse back → optional `validate` → `compare`, each failure
 * translated through the caller's message `tails` (pinned by the
 * hostile-corpus tests). Returns the json and the restored parsed value.
 */
const losslessRoundTrip = (
  payload: unknown,
  tails: {
    readonly unserializable: (inner: string) => string;
    readonly notAString: (rendered: string) => string;
    readonly parseBackFailed: (inner: string) => string;
    readonly verdictExcepted: (inner: string) => string;
    readonly verdictFailed: string;
  },
  validate: ((parsed: unknown) => void) | undefined,
  compare: (parsed: unknown) => boolean,
): { readonly json: string; readonly parsed: unknown } => {
  const serialized = tryCatch(() => toJson(payload));
  if (!serialized.ok) throw new Error(tails.unserializable(serialized.error.message));
  const json = serialized.value;
  if (typeof json !== "string") throw new Error(tails.notAString(String(json)));
  const roundTrip = tryFromJson(json);
  if (!roundTrip.ok) throw new Error(tails.parseBackFailed(roundTrip.error.message));
  if (validate !== undefined) validate(roundTrip.value);
  // Defense in depth: an engine error in the verdict still surfaces as this
  // codec's FR-009 error.
  const lossless = tryCatch(() => compare(roundTrip.value));
  if (!lossless.ok) throw new Error(tails.verdictExcepted(lossless.error.message));
  if (!lossless.value) throw new Error(tails.verdictFailed);
  return { json, parsed: roundTrip.value };
};

export { losslessRoundTrip };

/** Typed throwing shell: every failure is a permanent `FrameworkError`. */
export const serializeFileEventRecord = (
  sequence: number,
  dedupKey: string,
  recordedAtMs: number,
  event: unknown,
): string => {
  try {
    return serializeFileEventRecordUnchecked(sequence, dedupKey, recordedAtMs, event);
  } catch (error) {
    // Deterministic: the same record fails identically on every retry.
    throw fileOperationError("serializeFileEventRecord", "event record", error, "permanent");
  }
};

/** Why a deserialized event is refused for its nesting or a literal reserved tag key, or `null`. */
const reservedTagError = (event: unknown): string | null => {
  const reserved = findReservedTagKey(event);
  if (reserved.kind === "clean") return null;
  return reserved.kind === "too-deep"
    ? `event nesting exceeds the safe depth ceiling ${MAX_SAFE_RECORD_DEPTH} at ${reserved.path} (depth ${reserved.depth}) — deeper values would overflow the reader's recursive walks; the record is corrupt or hostile and the reader fails closed (FR-009)`
    : `event contains literal reserved serializer tag key ${JSON.stringify(reserved.key)} at ${reserved.path} — the write boundary pre-scan forbids literal tag keys in plain objects (they exist only as toJson's own markers), so this record is corrupt or hostile (FR-009)`;
};

/**
 * Strict-parse a deserialized record (FR-009); any violation returns `err`
 * naming `source`. A literal reserved tag key in a plain object can only be a
 * malformed tag encoding (well-formed ones deserialize to Map/Set/Date/
 * undefined) and the writer forbids them, so such a record is corrupt.
 */
const parseFileEventRecordUnchecked = (
  raw: unknown,
  source: string,
): Result<FileEventRecord, string> => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return err(`${source}: event record must be a JSON object, got ${render(raw)}`);
  }

  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "schemaVersion" && key !== "sequence" && key !== "dedupKey" && key !== "recordedAtMs" && key !== "event") {
      return err(
        `${source}: unknown top-level field ${render(key)} — the strict record schema is { schemaVersion, sequence, dedupKey, recordedAtMs, event } and rejects unknown fields (FR-009)`,
      );
    }
  }

  const { schemaVersion, sequence, dedupKey, recordedAtMs, event } = record;

  if (schemaVersion !== JOURNAL_SCHEMA_VERSION) {
    return err(
      `${source}: unsupported schemaVersion ${render(schemaVersion)} — expected ${JOURNAL_SCHEMA_VERSION} (FR-009)`,
    );
  }

  const parsedSequence = parseJournalSequence(sequence);
  if (!parsedSequence.ok) return err(`${source}: ${parsedSequence.error}`);

  const parsedDedupKey = parseDedupKey(dedupKey);
  if (!parsedDedupKey.ok) return err(`${source}: ${parsedDedupKey.error}`);

  const parsedRecordedAtMs = parseRecordedAtMs(recordedAtMs);
  if (!parsedRecordedAtMs.ok) return err(`${source}: ${parsedRecordedAtMs.error}`);

  if (event === undefined) {
    return err(`${source}: missing event field (FR-009)`);
  }

  const tagError = reservedTagError(event);
  if (tagError !== null) return err(`${source}: ${tagError}`);

  return ok({
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    sequence: parsedSequence.value,
    dedupKey: parsedDedupKey.value,
    recordedAtMs: parsedRecordedAtMs.value,
    event,
  });
};

/**
 * Strict record parser for deserialized input. Precondition: `raw` passed
 * `tryParseEventRecordJson`; raw `JSON.parse` output would trip spurious
 * reserved-tag verdicts and skip the pollution-key check. Hosts parsing
 * record file text use `parseStoredEventRecord`. Never throws.
 */
export const parseFileEventRecord = (
  raw: unknown,
  source: string,
): Result<FileEventRecord, string> => {
  try {
    return parseFileEventRecordUnchecked(raw, source);
  } catch (error) {
    return err(
      `${safeDiagnosticString(source)}: event-record inspection failed: ${safeErrorMessage(error)} (FR-040)`,
    );
  }
};

/**
 * Text entry point for the forensic read path: the exact per-file composition
 * `readStrict` performs (`tryParseEventRecordJson` then `parseFileEventRecord`).
 */
export const parseStoredEventRecord = (
  text: string,
  source: string,
): Result<FileEventRecord, string> => {
  const raw = tryParseEventRecordJson(text, source);
  if (!raw.ok) return raw;
  return parseFileEventRecord(raw.value, source);
};

type ScanFrame = {
  readonly value: unknown;
  readonly depth: number;
  readonly chain: PathLink | null;
};

/** The frame for one child of `parent`, one hop deeper, reached via `text`. */
const childFrame = (parent: ScanFrame, value: unknown, text: string): ScanFrame => ({
  value,
  depth: parent.depth + 1,
  chain: { text, parent: parent.chain },
});

/** Child frames in push order (the last is visited first), or a verdict. */
type ScanExpansion =
  | { readonly kind: "children"; readonly frames: readonly ScanFrame[] }
  | { readonly kind: "verdict"; readonly verdict: ScanVerdict };

const childrenOf = (frames: readonly ScanFrame[]): ScanExpansion => ({ kind: "children", frames });

/** Reversed, so that the frames pop in DFS order: each key, then its value. */
const mapFrames = (value: ReadonlyMap<unknown, unknown>, frame: ScanFrame): ScanFrame[] =>
  [...value.entries()].flatMap(([k, v], i) => [
    childFrame(frame, k, `[map entry #${i} key]`),
    childFrame(frame, v, `[map entry #${i} value]`),
  ]).toReversed();

const setFrames = (value: ReadonlySet<unknown>, frame: ScanFrame): ScanFrame[] => {
  const items = [...value.values()];
  const frames: ScanFrame[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    frames.push(childFrame(frame, items[i], `[set item #${i}]`));
  }
  return frames;
};

const arrayFrames = (value: readonly unknown[], frame: ScanFrame): ScanFrame[] => {
  const frames: ScanFrame[] = [];
  for (let i = value.length - 1; i >= 0; i--) {
    frames.push(childFrame(frame, value[i], renderPathSegment(i)));
  }
  return frames;
};

/** Plain object: a literal tag key is the corrupt form; values are walked. */
const plainObjectExpansion = (value: object, frame: ScanFrame): ScanExpansion => {
  const keys = Object.keys(value);
  for (const key of keys) {
    if (RESERVED_TAG_KEYS.has(key)) {
      return {
        kind: "verdict",
        verdict: {
          kind: "hit",
          key,
          path: renderChain({ text: renderPathSegment(key), parent: frame.chain }, ""),
        },
      };
    }
  }
  const frames: ScanFrame[] = [];
  for (const key of keys.toReversed()) {
    frames.push(childFrame(frame, ownValue(value, key), renderPathSegment(key)));
  }
  return childrenOf(frames);
};

const expandScanFrame = (value: object, frame: ScanFrame): ScanExpansion => {
  if (value instanceof Map) return childrenOf(mapFrames(value, frame));
  if (value instanceof Set) return childrenOf(setFrames(value, frame));
  if (value instanceof Date) return childrenOf([]);
  if (Array.isArray(value)) return childrenOf(arrayFrames(value, frame));
  return plainObjectExpansion(value, frame);
};

/**
 * Read-side companion of the pre-scan's reserved-tag rejection: the first
 * plain object carrying a literal reserved tag key, a `too-deep` violation,
 * or `clean`. Tag-looking keys inside Map/Set entries are legitimate.
 * Iterative, so it cannot overflow; depth counts like the write side (the
 * event at depth 1).
 */
const findReservedTagKey = (event: unknown): ScanVerdict => {
  const stack: ScanFrame[] = [{ value: event, depth: 1, chain: { text: "event", parent: null } }];
  const seen = new Set<object>();
  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) break;
    const value = frame.value;
    if (value === null || typeof value !== "object") continue;
    // Shared nodes (hand-built raw only) are scanned once; checked before the
    // depth gate so a node seen shallow is never re-flagged via a deeper chain.
    if (seen.has(value)) continue;
    if (frame.depth > MAX_SAFE_RECORD_DEPTH) {
      return { kind: "too-deep", depth: frame.depth, path: renderChain(frame.chain, "") };
    }
    seen.add(value);
    const expansion = expandScanFrame(value, frame);
    if (expansion.kind === "verdict") return expansion.verdict;
    for (const child of expansion.frames) stack.push(child);
  }
  return { kind: "clean" };
};

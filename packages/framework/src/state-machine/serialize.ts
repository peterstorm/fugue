// Lossless JSON serialization for checkpoint state (Map/Set/Date/undefined).

import type { Result } from "../types/result.js";
import { err, ok, tryCatch } from "../types/result.js";

const MAP_TAG = "__map__";
const SET_TAG = "__set__";
const DATE_TAG = "__date__";
const UNDEFINED_TAG = "__undefined__";

type SerializedMap = { __map__: Array<[unknown, unknown]> };
type SerializedSet = { __set__: unknown[] };
type SerializedDate = { __date__: string };
type SerializedUndefined = { __undefined__: true };

const RESERVED_TAGS = [MAP_TAG, SET_TAG, DATE_TAG, UNDEFINED_TAG] as const;
type ReservedTag = (typeof RESERVED_TAGS)[number];

/** The reserved tag keys, shared with the file FR-009 pre-scans so they cannot desync. */
export const RESERVED_TAG_KEYS: ReadonlySet<string> = new Set(RESERVED_TAGS);

/** Prototype-pollution keys `serializeValue` drops; the file pre-scans reject them instead. */
export const POLLUTION_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/**
 * Maximum nesting depth of a value tree: the ceiling of every walk in this
 * grammar and of the file-layer pre-scans that enforce it before the grammar
 * recurses. Depth counts container hops from the scan root (a checkpoint
 * envelope is scanned at `initialDepth: 1`). Exceeding it fails closed
 * (FR-009). 512 is far below the ~20k–50k-frame stack overflow in V8/bun and
 * far above legitimate nesting. Write and read boundaries count identically,
 * so a writer cannot emit a record the strict reader rejects on depth.
 */
export const MAX_SAFE_RECORD_DEPTH = 512;

const isReservedTag = (key: string): key is ReservedTag =>
  RESERVED_TAG_KEYS.has(key);

/** A key that can be written as `.key` rather than `["key"]`. */
const identifierLike = (key: string): boolean => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key);

/** Diagnostic path renderer shared with `checkpointer-codec.ts`. */
export const serializedPath = (parent: string, key: string | number): string => {
  if (typeof key === "number") return `${parent}[${key}]`;
  return identifierLike(key) ? `${parent}.${key}` : `${parent}[${JSON.stringify(key)}]`;
};

/** SameValueZero identity for primitives after deserialization. Objects return
 * null because distinct object identities may have byte-identical serialized
 * shapes while remaining distinct Map keys or Set values. */
const primitiveSameValueZeroIdentity = (value: unknown): string | null => {
  if (value === null) return "null";
  if (typeof value === "string") return `string:${JSON.stringify(value)}`;
  if (typeof value === "boolean") return `boolean:${value}`;
  if (typeof value === "number") return `number:${Object.is(value, -0) ? 0 : value}`;
  if (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === 1 &&
    (value as Record<string, unknown>)[UNDEFINED_TAG] === true
  ) {
    return "undefined";
  }
  return null;
};

interface SerializedGrammarOptions {
  /** Diagnostic root, for example `record` or `output`. */
  readonly rootPath: string;
  /** Maximum property/tag hops admitted before recursive deserialization. */
  readonly maxDepth: number;
  /** Root depth in the caller's containing envelope. Defaults to zero. */
  readonly initialDepth?: number;
}

/**
 * Validate a raw JSON value against the exact canonical grammar `serializeValue`
 * emits, before `deserializeValue` may reinterpret tags or erase pollution
 * keys. Iterative; failures are strings for adapters to map to their own
 * corruption errors.
 */
export const validateSerializedValueGrammar = (
  value: unknown,
  options: SerializedGrammarOptions,
): Result<void, string> => {
  const initialDepth = options.initialDepth ?? 0;
  if (!Number.isSafeInteger(options.maxDepth) || options.maxDepth < 0) {
    return err(`maxDepth must be a non-negative safe integer, got ${String(options.maxDepth)}`);
  }
  if (!Number.isSafeInteger(initialDepth) || initialDepth < 0) {
    return err(`initialDepth must be a non-negative safe integer, got ${String(initialDepth)}`);
  }

  const stack: Array<{
    readonly value: unknown;
    readonly path: string;
    readonly depth: number;
  }> = [{ value, path: options.rootPath, depth: initialDepth }];

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) break;
    if (frame.value === undefined) {
      return err(`${frame.path} is raw undefined; canonical serialization requires {${UNDEFINED_TAG}:true}`);
    }
    if (typeof frame.value === "number") {
      if (!Number.isFinite(frame.value)) {
        return err(`${frame.path} is a non-finite number that canonical JSON serialization never emits`);
      }
      if (Object.is(frame.value, -0)) {
        return err(`${frame.path} is -0; canonical serialization normalizes -0 to 0`);
      }
      continue;
    }
    if (
      frame.value === null ||
      typeof frame.value === "string" ||
      typeof frame.value === "boolean"
    ) {
      continue;
    }
    if (typeof frame.value !== "object") {
      return err(`${frame.path} has non-JSON type ${typeof frame.value}`);
    }
    // Only containers cost a hop, matching serializeValue's recursion.
    if (frame.depth > options.maxDepth) {
      return err(
        `${options.rootPath} nesting exceeds the safe depth ceiling ${options.maxDepth} at ${frame.path} (depth ${frame.depth})`,
      );
    }

    if (Array.isArray(frame.value)) {
      for (let index = frame.value.length - 1; index >= 0; index--) {
        stack.push({
          value: frame.value[index],
          path: serializedPath(frame.path, index),
          depth: frame.depth + 1,
        });
      }
      continue;
    }

    const record = frame.value as Record<string, unknown>;
    const keys = Object.keys(record);
    const pollutionKey = keys.find((key) => POLLUTION_KEYS.has(key));
    if (pollutionKey !== undefined) {
      return err(
        `${serializedPath(frame.path, pollutionKey)} contains prototype-pollution-filtered key ${JSON.stringify(pollutionKey)}; deserialization would silently erase it`,
      );
    }

    const tags = keys.filter(isReservedTag);
    if (tags.length === 0) {
      for (let index = keys.length - 1; index >= 0; index--) {
        const key = keys[index];
        stack.push({
          value: record[key],
          path: serializedPath(frame.path, key),
          depth: frame.depth + 1,
        });
      }
      continue;
    }
    if (tags.length !== 1 || keys.length !== 1) {
      return err(
        `${frame.path} is an ambiguous serializer-tag object: reserved tag objects must contain exactly one canonical tag field, got ${keys.map((key) => JSON.stringify(key)).join(", ")}`,
      );
    }

    const tag = tags[0];
    const payload = record[tag];
    if (tag === UNDEFINED_TAG) {
      if (payload !== true) {
        return err(`${frame.path}.${UNDEFINED_TAG} must be exactly true`);
      }
      continue;
    }
    if (tag === DATE_TAG) {
      if (typeof payload !== "string") {
        return err(`${frame.path}.${DATE_TAG} must be an ISO string`);
      }
      const date = new Date(payload);
      if (!Number.isFinite(date.getTime()) || date.toISOString() !== payload) {
        return err(
          `${frame.path}.${DATE_TAG} must be the canonical ISO timestamp emitted by Date#toISOString, got ${JSON.stringify(payload)}`,
        );
      }
      continue;
    }
    if (!Array.isArray(payload)) {
      return err(`${frame.path}.${tag} must be an array`);
    }

    if (tag === SET_TAG) {
      const primitiveValues = new Set<string>();
      for (let index = payload.length - 1; index >= 0; index--) {
        const rawValue = payload[index];
        const identity = primitiveSameValueZeroIdentity(rawValue);
        if (identity !== null) {
          if (primitiveValues.has(identity)) {
            return err(
              `${frame.path}.${SET_TAG}[${index}] duplicates a primitive Set value; canonical Set serialization cannot contain duplicate primitive values`,
            );
          }
          primitiveValues.add(identity);
        }
        stack.push({
          value: rawValue,
          path: `${frame.path}.${SET_TAG}[${index}]`,
          depth: frame.depth + 1,
        });
      }
      continue;
    }

    const primitiveKeys = new Set<string>();
    for (let index = payload.length - 1; index >= 0; index--) {
      const entry = payload[index];
      if (!Array.isArray(entry) || entry.length !== 2) {
        return err(
          `${frame.path}.${MAP_TAG}[${index}] must be an exact two-element [key, value] tuple`,
        );
      }
      const rawKey = entry[0];
      const identity = primitiveSameValueZeroIdentity(rawKey);
      if (identity !== null) {
        if (primitiveKeys.has(identity)) {
          return err(
            `${frame.path}.${MAP_TAG}[${index}][0] duplicates a primitive Map key; canonical Map serialization cannot contain duplicate primitive keys`,
          );
        }
        primitiveKeys.add(identity);
      }
      stack.push({
        value: entry[1],
        path: `${frame.path}.${MAP_TAG}[${index}][1]`,
        depth: frame.depth + 1,
      });
      stack.push({
        value: rawKey,
        path: `${frame.path}.${MAP_TAG}[${index}][0]`,
        depth: frame.depth + 1,
      });
    }
  }

  return ok(undefined);
};

/**
 * Fail-closed depth backstop inside the recursive walks: the `queue-bullmq/*`
 * layer hands Redis payloads straight to them without a pre-scan, so a hostile
 * deep payload would otherwise blow the stack. Rooted at 0, it is never tighter
 * than a file-layer pre-scan.
 */
const depthExceeded = (walk: string, depth: number): never => {
  throw new Error(
    `${walk}: value nesting exceeds the safe depth ceiling ${MAX_SAFE_RECORD_DEPTH} (depth ${depth}) — deeper values overflow this recursive walk; refusing to recurse (FR-009)`,
  );
};

/**
 * Descend into a container: enforce the ceiling and return the child depth.
 * Called per container branch, not before the dispatch, so primitive leaves
 * cost no hop (matching `validateSerializedValueGrammar`).
 */
const descend = (walk: string, depth: number): number => {
  if (depth > MAX_SAFE_RECORD_DEPTH) depthExceeded(walk, depth);
  return depth + 1;
};

const serializeAt = (value: unknown, depth: number): unknown => {
  if (value === undefined) {
    return { [UNDEFINED_TAG]: true } satisfies SerializedUndefined;
  }

  if (value instanceof Date) {
    descend("serializeValue", depth);
    return { [DATE_TAG]: value.toISOString() } satisfies SerializedDate;
  }

  if (value instanceof Map) {
    const next = descend("serializeValue", depth);
    const entries: Array<[unknown, unknown]> = [];
    for (const [k, v] of value.entries()) {
      entries.push([serializeAt(k, next), serializeAt(v, next)]);
    }
    return { [MAP_TAG]: entries } satisfies SerializedMap;
  }

  if (value instanceof Set) {
    const next = descend("serializeValue", depth);
    const items: unknown[] = [];
    for (const item of value.values()) {
      items.push(serializeAt(item, next));
    }
    return { [SET_TAG]: items } satisfies SerializedSet;
  }

  if (Array.isArray(value)) {
    const next = descend("serializeValue", depth);
    return value.map((item) => serializeAt(item, next));
  }

  if (value !== null && typeof value === "object") {
    const next = descend("serializeValue", depth);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (POLLUTION_KEYS.has(k)) continue;
      out[k] = serializeAt(v, next);
    }
    return out;
  }

  return value;
};

/** Serialize a value to a plain JSON-safe object, preserving Map/Set/Date/undefined. */
export const serializeValue = (value: unknown): unknown => serializeAt(value, 0);

/**
 * Structural equality over `serializeValue` canonical forms: the one FR-009
 * losslessness verdict shared by the event-record and checkpoint codecs. NaN
 * equals NaN (JSON would turn it into `null`, a mutation the check must catch);
 * -0 equals 0 (the accepted JSON coercion). Iterative, so total at any depth.
 */
export const deepJsonEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  const pending: Array<readonly [unknown, unknown]> = [[a, b]];
  while (pending.length > 0) {
    const entry = pending.pop()!;
    const x = entry[0];
    const y = entry[1];
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") {
      if (!(Number.isNaN(x) && Number.isNaN(y))) return false;
      continue;
    }
    if (Array.isArray(x) && Array.isArray(y)) {
      if (x.length !== y.length) return false;
      for (let i = 0; i < x.length; i++) {
        pending.push([x[i], y[i]]);
      }
      continue;
    }
    if (
      typeof x === "object" && x !== null && typeof y === "object" && y !== null &&
      !Array.isArray(x) && !Array.isArray(y)
    ) {
      const kx = Object.keys(x);
      const ky = Object.keys(y);
      if (kx.length !== ky.length) return false;
      const xRec = x as Record<string, unknown>;
      const yRec = y as Record<string, unknown>;
      for (const key of kx) {
        if (!Object.prototype.hasOwnProperty.call(y, key)) return false;
        pending.push([xRec[key], yRec[key]]);
      }
      continue;
    }
    return false;
  }
  return true;
};

const deserializeDate = (raw: string): Date => {
  const d = new Date(raw);
  if (isNaN(d.getTime())) {
    throw new Error(`deserializeValue: invalid date string "${raw}"`);
  }
  return d;
};

const deserializeMap = (entries: Array<[unknown, unknown]>, next: number): Map<unknown, unknown> => {
  const map = new Map<unknown, unknown>();
  for (const [k, v] of entries) {
    map.set(deserializeAt(k, next), deserializeAt(v, next));
  }
  return map;
};

const deserializeSet = (items: unknown[], next: number): Set<unknown> => {
  const set = new Set<unknown>();
  for (const item of items) {
    set.add(deserializeAt(item, next));
  }
  return set;
};

const deserializePlainObject = (obj: Record<string, unknown>, next: number): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (POLLUTION_KEYS.has(k)) continue;
    out[k] = deserializeAt(v, next);
  }
  return out;
};

// A tagged Map/Set/Date/undefined when it carries a well-formed tag, else a
// plain object; a tag object costs a hop like any container.
const deserializeObjectAt = (obj: Record<string, unknown>, depth: number): unknown => {
  const next = descend("deserializeValue", depth);

  if (UNDEFINED_TAG in obj && obj[UNDEFINED_TAG] === true) return undefined;
  if (DATE_TAG in obj && typeof obj[DATE_TAG] === "string") return deserializeDate(obj[DATE_TAG]);
  if (MAP_TAG in obj && Array.isArray(obj[MAP_TAG])) {
    return deserializeMap(obj[MAP_TAG] as Array<[unknown, unknown]>, next);
  }
  if (SET_TAG in obj && Array.isArray(obj[SET_TAG])) {
    return deserializeSet(obj[SET_TAG] as unknown[], next);
  }
  return deserializePlainObject(obj, next);
};

const deserializeAt = (value: unknown, depth: number): unknown => {
  if (value === null || value === undefined) return value;

  if (Array.isArray(value)) {
    const next = descend("deserializeValue", depth);
    return value.map((item) => deserializeAt(item, next));
  }

  if (typeof value === "object") return deserializeObjectAt(value as Record<string, unknown>, depth);

  return value;
};

/** Deserialize a value produced by serializeValue, restoring Map/Set/Date/undefined. */
export const deserializeValue = (value: unknown): unknown => deserializeAt(value, 0);
/** What the streaming replacer remembers about the containers it has passed. */
interface StreamingWalk {
  /** Depth of each container's children, counted as `serializeAt` counts it. */
  readonly childDepth: WeakMap<object, number>;
  /** Containers the replacer built (tag wrappers, payload arrays, Map entry pairs). */
  readonly built: WeakSet<object>;
  /** What an own `toJSON` returned for a copy: `serializeValue` leaves it to plain JSON. */
  readonly opaque: WeakSet<object>;
}

/** A tag wrapper and its payload containers, which cost no hop of their own. */
const tagged = <W extends object>(walk: StreamingWalk, wrapper: W, parts: readonly object[], depth: number): W => {
  for (const part of [wrapper, ...parts]) {
    walk.built.add(part);
    walk.childDepth.set(part, depth);
  }
  return wrapper;
};

/**
 * JSON.stringify would unbox a boxed primitive or call an object's `toJSON`;
 * `serializeAt` instead copies own enumerable entries, minus pollution keys,
 * and JSON.stringify then applies the copy's own `toJSON` if it has one.
 */
const ownEntriesCopy = (walk: StreamingWalk, raw: object, key: string, depth: number): unknown => {
  const copy: Record<string, unknown> = Object.fromEntries(
    Object.entries(raw).filter(([k]) => !POLLUTION_KEYS.has(k)),
  );
  const ownToJson = copy["toJSON"];
  if (typeof ownToJson !== "function") {
    walk.childDepth.set(copy, depth);
    return copy;
  }
  const result: unknown = ownToJson.call(copy, key);
  if (result !== null && typeof result === "object") walk.opaque.add(result);
  return result;
};

const isBoxedPrimitive = (raw: object): boolean =>
  raw instanceof Number || raw instanceof String || raw instanceof Boolean || raw instanceof BigInt;

/**
 * A JSON.stringify replacer that emits `serializeValue`'s grammar while
 * stringify walks the original value. It reads the raw holder value, because
 * what stringify passes in has already been unboxed or `toJSON`-transformed.
 */
const streamingReplacer = () => {
  const walk: StreamingWalk = { childDepth: new WeakMap(), built: new WeakSet(), opaque: new WeakSet() };
  return function (this: object, key: string, transformed: unknown): unknown {
    if (walk.opaque.has(this)) {
      if (transformed !== null && typeof transformed === "object") walk.opaque.add(transformed);
      return transformed;
    }
    if (Array.isArray(this)) {
      // A hole: `serializeAt`'s `map` keeps it, and stringify writes it as null.
      if (!Object.prototype.hasOwnProperty.call(this, key)) return undefined;
    } else if (!walk.built.has(this) && POLLUTION_KEYS.has(key)) {
      return undefined;
    }
    const raw: unknown = (this as Record<string, unknown>)[key];
    if (raw === undefined) return { [UNDEFINED_TAG]: true } satisfies SerializedUndefined;
    if (raw === null || typeof raw !== "object") return transformed;
    if (walk.built.has(raw)) return raw;
    const next = descend("serializeValue", walk.childDepth.get(this) ?? 0);
    if (raw instanceof Date) return { [DATE_TAG]: raw.toISOString() } satisfies SerializedDate;
    if (raw instanceof Map) {
      const entries: Array<[unknown, unknown]> = [...raw.entries()];
      return tagged(walk, { [MAP_TAG]: entries } satisfies SerializedMap, [entries, ...entries], next);
    }
    if (raw instanceof Set) {
      const items: unknown[] = [...raw.values()];
      return tagged(walk, { [SET_TAG]: items } satisfies SerializedSet, [items], next);
    }
    walk.childDepth.set(raw, next);
    if (Array.isArray(raw) || (transformed === raw && !isBoxedPrimitive(raw))) return raw;
    return ownEntriesCopy(walk, raw, key, next);
  };
};

/**
 * Serialize the supported, pre-scanned value domain to JSON bytes, exactly
 * `JSON.stringify(serializeValue(value))` (serialize-streaming-parity.test.ts),
 * streamed so a large value is never held twice. Persistence boundaries apply
 * their losslessness gate first.
 */
export const toJson = (value: unknown): string => JSON.stringify(value, streamingReplacer());

/**
 * Deserialize JSON emitted by `toJson`. Plain objects using a reserved tag key
 * decode as the tagged value, so the round-trip is not an identity for them.
 * Throws on malformed JSON or tagged values.
 */
export const fromJson = (json: string): unknown =>
  deserializeValue(JSON.parse(json));

/** Safe variant of `fromJson` — returns a Result instead of throwing on malformed input. */
export const tryFromJson = (json: string): Result<unknown, Error> =>
  tryCatch(() => deserializeValue(JSON.parse(json)));

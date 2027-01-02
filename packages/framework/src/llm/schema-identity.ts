import { z } from "zod";
import { stableHash } from "../shared/hash.js";

// Schemas are identified from their Zod definition, not from rendered JSON
// Schema: rendering runs author code (a computed default differs per process)
// and throws on legal schemas (a bigint default, a computed catch), which would
// hide every other field.

/** Keys of a Zod definition that are skipped: messages, control flow and refinement metadata; an enum's `entries` are read as its options below. */
const IGNORED_KEYS: ReadonlySet<string> = new Set(["error", "abort", "when", "params", "path", "entries"]);

/**
 * Only their presence counts, and they are never read: reading one runs the
 * author's factory. A stored output already holds the value that was filled in.
 */
const FILLED_IN_KEYS: ReadonlySet<string> = new Set(["defaultValue", "catchValue"]);

// Generous for a hand-written schema. Only a getter that builds new schemas
// without end reaches it; parts found after it, breadth first, count as `unread`.
const MAX_OBJECTS = 10_000;

const isSchema = (value: object): value is z.ZodType => "_zod" in value;

/** Author code behind a getter may throw; then only this part is unreadable. */
const readable = (read: () => unknown): unknown => {
  try {
    return read();
  } catch { // unread-failure: the part is marked unreadable, which the hash records
    return "unreadable";
  }
};

/** One named part of an object: its values in order, or as a set when order carries no meaning. */
interface Field {
  readonly key: string;
  readonly values: readonly unknown[];
  readonly unordered: boolean;
}

const field = (key: string, value: unknown): Field => ({ key, values: [value], unordered: false });

const valueAt = (record: object, key: string): unknown => readable(() => Reflect.get(record, key));

/** Plain data, such as an object's shape: every key is the author's and counts. */
const recordFields = (record: object): readonly Field[] =>
  Object.keys(record).sort().map((key) => field(key, valueAt(record, key)));

/** Checks run in turn: `.trim().min(3)` and `.min(3).trim()` accept different strings. */
const rewritesValue = (check: unknown): boolean =>
  typeof check === "object" && check !== null && isSchema(check) && Reflect.get(check._zod.def, "check") === "overwrite";

/** A schema, or a check on one: both hold their definition in `_zod.def`. */
const definitionFields = (schema: z.ZodType, annotated: boolean): readonly Field[] => {
  const def: object = schema._zod.def;
  const annotations = annotated ? z.globalRegistry.get(schema) : undefined;
  return [
    ...Object.keys(def).filter((key) => !IGNORED_KEYS.has(key)).sort().map((key): Field => {
      if (FILLED_IN_KEYS.has(key)) return field(key, "present");
      const value = valueAt(def, key);
      if (key === "checks" && Array.isArray(value)) return { key, values: value, unordered: !value.some(rewritesValue) };
      return key === "values" && Array.isArray(value) ? { key, values: value, unordered: true } : field(key, value);
    }),
    ...("getter" in def && typeof def.getter === "function" ? [field("lazy", readable(def.getter as () => unknown))] : []),
    ...("entries" in def && typeof def.entries === "object" && def.entries !== null
      ? [{ key: "options", values: Object.values(def.entries), unordered: true }]
      : []),
    ...(annotations === undefined ? [] : [field("annotations", annotations)]),
  ];
};

/** A value that holds no parts, tagged by type so `1`, `"1"` and `1n` differ; `undefined` for one that does. */
const leafOf = (value: unknown): string | undefined => {
  if (typeof value === "function") return "code";
  if (typeof value !== "object" || value === null) return `${typeof value}:${String(value)}`;
  if (value instanceof RegExp) return `regex:${String(value)}`;
  return value instanceof Date ? `date:${value.getTime()}` : undefined;
};

interface Part {
  readonly kind: "list" | "schema" | "record";
  readonly fields: readonly Field[];
}

/** The values of a part that are parts themselves. */
const childrenOf = ({ fields }: Part): readonly object[] =>
  fields.flatMap(({ values }) => values)
    .filter((value): value is object => typeof value === "object" && value !== null && leafOf(value) === undefined);

const partOf = (value: object, annotated: boolean): Part => {
  if (Array.isArray(value) || value instanceof Set) {
    return { kind: "list", fields: [{ key: "items", values: [...value], unordered: false }] };
  }
  return isSchema(value)
    ? { kind: "schema", fields: definitionFields(value, annotated) }
    : { kind: "record", fields: recordFields(value) };
};

/** Every object reachable from the schema, breadth first, each read once. */
const partsOf = (root: z.ZodType, annotated: boolean): ReadonlyMap<object, Part> => {
  const parts = new Map<object, Part>();
  // A Map visits entries added while it is iterated, so `found` is also the queue.
  const found = new Set<object>([root]);
  for (const value of found) {
    const part = partOf(value, annotated);
    parts.set(value, part);
    for (const child of childrenOf(part)) {
      if (found.size < MAX_OBJECTS) found.add(child);
    }
  }
  return parts;
};

type Names = ReadonlyMap<object, string>;

/** Name a part by its own content and its children's names. */
const nameOf = ({ kind, fields }: Part, names: Names): string =>
  stableHash([kind, fields.map(({ key, values, unordered }) => {
    const parts = values.map((value) => leafOf(value) ?? names.get(value as object) ?? "unread");
    return [key, unordered ? [...new Set(parts)].sort() : parts];
  })]);

/** Name, children first, every part that leads to no cycle. */
const nameAcyclic = (parts: ReadonlyMap<object, Part>): Names => {
  const parents = new Map<object, object[]>();
  const waitingFor = new Map<object, number>();
  for (const [value, part] of parts) {
    const children = [...new Set(childrenOf(part))].filter((child) => parts.has(child));
    waitingFor.set(value, children.length);
    for (const child of children) {
      const known = parents.get(child);
      if (known === undefined) parents.set(child, [value]);
      else known.push(value);
    }
  }
  const names = new Map<object, string>();
  // An array visits elements pushed while it is iterated, so `ready` is a queue.
  const ready = [...parts.keys()].filter((value) => waitingFor.get(value) === 0);
  for (const value of ready) {
    names.set(value, nameOf(parts.get(value) as Part, names));
    for (const parent of parents.get(value) ?? []) {
      const left = (waitingFor.get(parent) ?? 0) - 1;
      waitingFor.set(parent, left);
      if (left === 0) ready.push(parent);
    }
  }
  return names;
};

/**
 * Hash a schema's structure. Whether equal parts are one shared object or
 * several does not show. Parts that lead into a cycle have no children-first
 * order: they start alike and are renamed until a round tells no more of them
 * apart. That last renaming is hashed too, so two recursive schemas are equal
 * only if they settled alike.
 */
const structureHash = (root: z.ZodType, annotated: boolean): string => {
  const parts = partsOf(root, annotated);
  const settled = nameAcyclic(parts);
  const cyclic = [...parts].filter(([value]) => !settled.has(value));

  let names = new Map(cyclic.map(([value]) => [value, "cyclic"]));
  for (let apart = 0; ;) {
    const known: Names = new Map([...settled, ...names]);
    const next = new Map(cyclic.map(([value, part]) => [value, nameOf(part, known)]));
    const nowApart = new Set(next.values()).size;
    if (nowApart <= apart) {
      const renaming = new Set([...names].map(([value, name]) => `${name}>${next.get(value)}`));
      return settled.get(root) ?? stableHash([next.get(root), [...renaming].sort()]);
    }
    apart = nowApart;
    names = next;
  }
};

// Zod schemas are immutable, so a schema object's hashes never change.
const memoised = (hash: (schema: z.ZodType) => string): ((schema: z.ZodType) => string) => {
  const known = new WeakMap<z.ZodType, string>();
  return (schema) => {
    const value = known.get(schema) ?? hash(schema);
    known.set(schema, value);
    return value;
  };
};

/**
 * Hash of a schema's types and constraints. Descriptions and field order do
 * not count, so rewording one never blocks a resume. Invisible: the code of a
 * refinement or transform, the value of any default or catch, and the class of
 * a `z.instanceof`, which Zod drops from the schema once it is described.
 */
export const schemaShapeHash = memoised((schema) => structureHash(schema, false));

/** The shape plus the annotations a provider passes on to the model. */
export const schemaContractHash = memoised((schema) => structureHash(schema, true));

/**
 * A schema's structure with each `z.enum`'s options kept literal and
 * everything else as a stable tree. Used to prove that one schema is a
 * superset of another only because an enum gained options (#238).
 */
export type WidenableSchema =
  | { readonly t: "leaf"; readonly v: string }
  | { readonly t: "enum"; readonly v: readonly string[] }
  | {
      readonly t: "part";
      readonly kind: "list" | "schema" | "record";
      readonly fields: readonly WidenableField[];
    };

export type WidenableField = {
  readonly key: string;
  readonly unordered: boolean;
  readonly values: readonly WidenableSchema[];
};

/**
 * Encode a schema for enum-widening comparison, or `undefined` when a part is
 * cyclic or unreadable: no proof is safer than a wrong one. An enum schema is
 * encoded as its literal option set, sorted and unique; every other schema keeps
 * the structure `schemaShapeHash` hashes, but with children as trees.
 */
interface WidenableState {
  readonly ancestors: Set<object>;
  remaining: number;
}

function encodeWidenableValue(state: WidenableState, value: unknown): WidenableSchema | undefined {
  const leaf = leafOf(value);
  if (leaf !== undefined) return { t: "leaf", v: leaf };
  const object = value as object;
  if (state.ancestors.has(object) || state.remaining-- <= 0) return undefined;
  state.ancestors.add(object);
  const encoded = isSchema(object) ? encodeWidenableSchema(state, object) : encodeWidenablePart(state, partOf(object, false));
  state.ancestors.delete(object);
  return encoded;
}

function encodeWidenableFields(state: WidenableState, fields: readonly Field[]): readonly WidenableField[] | undefined {
  const encoded: WidenableField[] = [];
  for (const { key, values, unordered } of fields) {
    const encodedValues: WidenableSchema[] = [];
    for (const value of values) {
      const child = encodeWidenableValue(state, value);
      if (child === undefined) return undefined;
      encodedValues.push(child);
    }
    encoded.push({ key, unordered, values: encodedValues });
  }
  return encoded;
}

function encodeWidenablePart(state: WidenableState, part: Part): WidenableSchema | undefined {
  const fields = encodeWidenableFields(state, part.fields);
  return fields === undefined ? undefined : { t: "part", kind: part.kind, fields };
}

function encodeWidenableSchema(state: WidenableState, schema: z.ZodType): WidenableSchema | undefined {
  const def = schema._zod.def;
  if (def.type === "enum" && "entries" in def && typeof def.entries === "object" && def.entries !== null) {
    const options: string[] = [];
    for (const entry of Object.values(def.entries)) {
      const leaf = leafOf(entry);
      if (leaf === undefined) return undefined;
      options.push(leaf);
    }
    return { t: "enum", v: [...new Set(options)].sort() };
  }
  return encodeWidenablePart(state, partOf(schema, false));
}

/** Encode a schema for enum-widening comparison, or `undefined` when a part is cyclic or unreadable. */
const encodeWidenable = (root: z.ZodType): WidenableSchema | undefined => {
  try {
    return encodeWidenableValue({ ancestors: new Set<object>(), remaining: MAX_OBJECTS }, root);
  } catch {
    // unread-failure: an unencodable schema cannot prove widening, so the change keeps refusing
    return undefined;
  }
};

const widenableMemo = new WeakMap<z.ZodType, WidenableSchema | null>();

/** The widening tree of `schema`, or `null` when it cannot be encoded (a cycle, a hostile getter). */
export const schemaWidenable = (schema: z.ZodType): WidenableSchema | null => {
  const known = widenableMemo.get(schema);
  if (known !== undefined) return known;
  const encoded = encodeWidenable(schema) ?? null;
  widenableMemo.set(schema, encoded);
  return encoded;
};

const sameWidenable = (stored: WidenableSchema, live: WidenableSchema): boolean => {
  if (stored.t !== live.t) return false;
  if (stored.t === "leaf" && live.t === "leaf") return stored.v === live.v;
  if (stored.t === "enum" && live.t === "enum") {
    const liveOptions = new Set(live.v);
    return stored.v.every((option) => liveOptions.has(option));
  }
  if (stored.t === "part" && live.t === "part") {
    if (stored.kind !== live.kind || stored.fields.length !== live.fields.length) return false;
    return stored.fields.every((field, index) => {
      const other = live.fields[index];
      return other !== undefined && field.key === other.key && field.unordered === other.unordered &&
        field.values.length === other.values.length &&
        field.values.every((value, valueIndex) => {
          const otherValue = other.values[valueIndex];
          return otherValue !== undefined && sameWidenable(value, otherValue);
        });
    });
  }
  return false;
};

/**
 * Whether `live` accepts every value `stored` accepted by an enum-only
 * widening: every difference is an `enum` whose option set grew, and all other
 * structure and constraints are identical.
 */
export const isEnumWidening = (stored: WidenableSchema | null, live: WidenableSchema | null): boolean =>
  stored !== null && live !== null && sameWidenable(stored, live);

import { z } from "zod";
import { stableHash } from "../shared/hash.js";

// Schemas are identified from their Zod definition, not from rendered JSON
// Schema: rendering runs author code (a computed default differs per process)
// and throws on legal schemas (a bigint default, a computed catch), which would
// hide every other field.

/** Keys of a Zod definition that are skipped: messages, control flow and refinement metadata; an enum's `entries` are read as its options below. */
const IGNORED_KEYS: ReadonlySet<string> = new Set(["error", "abort", "when", "params", "path", "entries"]);

/**
 * Only their presence counts. They may be computed per process, and a stored
 * output already holds the value that was filled in.
 */
const FILLED_IN_KEYS: ReadonlySet<string> = new Set(["defaultValue", "catchValue"]);

/** Order carries no meaning here, so reordering is not a change. */
const UNORDERED_KEYS: ReadonlySet<string> = new Set(["checks", "values"]);

// A getter may build a new schema on every read, so a recursive schema need not
// repeat an object. Both limits are far above a hand-written schema.
const MAX_DEPTH = 100;
const MAX_VISITS = 20_000;

const isSchema = (value: object): value is z.ZodType => "_zod" in value;

/** Author code behind a getter may throw; then only this part is unreadable. */
const readable = (read: () => unknown): unknown => {
  try {
    return read();
  } catch {
    return "unreadable";
  }
};

/** Describe a schema as plain data; `annotated` adds what a model reads: descriptions, titles, examples. */
const describeSchema = (root: z.ZodType, annotated: boolean): unknown => {
  let visits = 0;

  const describe = (value: unknown, ancestors: readonly object[]): unknown => {
    if (typeof value === "function") return "code";
    // Tagged by type, so `1`, `"1"` and `1n` differ.
    if (typeof value !== "object" || value === null) return `${typeof value}:${String(value)}`;
    if (value instanceof RegExp) return `regex:${String(value)}`;
    if (value instanceof Date) return `date:${value.getTime()}`;

    const seen = ancestors.indexOf(value);
    if (seen !== -1) return { recursion: ancestors.length - seen };
    visits += 1;
    if (ancestors.length >= MAX_DEPTH || visits > MAX_VISITS) return "truncated";

    const within = [...ancestors, value];
    if (Array.isArray(value) || value instanceof Set) return [...value].map((item) => describe(item, within));
    return isSchema(value) ? describeDefinition(value, within) : describeEntries(value, within);
  };

  const describeKey = (record: object, key: string, within: readonly object[]): unknown =>
    describe(readable(() => Reflect.get(record, key)), within);

  /** Plain data, such as an object's shape: every key is the author's and counts. */
  const describeEntries = (record: object, within: readonly object[]): unknown =>
    Object.keys(record).sort().map((key) => [key, describeKey(record, key, within)]);

  /** A schema, or a check on one: both hold their definition in `_zod.def`. */
  const describeDefinition = (schema: z.ZodType, within: readonly object[]): unknown => {
    const def: object = schema._zod.def;
    const described = Object.keys(def).filter((key) => !IGNORED_KEYS.has(key)).sort().map((key) => {
      if (FILLED_IN_KEYS.has(key)) return [key, "present"];
      const value = describeKey(def, key, within);
      return [key, UNORDERED_KEYS.has(key) && Array.isArray(value) ? value.map(stableHash).sort() : value];
    });
    const annotations = annotated ? z.globalRegistry.get(schema) : undefined;
    return {
      def: described,
      ...("getter" in def && typeof def.getter === "function"
        ? { lazy: describe(readable(def.getter as () => unknown), within) }
        : {}),
      ...("entries" in def && typeof def.entries === "object" && def.entries !== null
        ? { options: [...new Set(Object.values(def.entries).map((option) => describe(option, within)))].sort() }
        : {}),
      ...(annotations === undefined ? {} : { annotations: describeEntries(annotations, within) }),
    };
  };

  return describe(root, []);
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
 * Hash of the values a schema accepts and produces. Descriptions and field
 * order do not count, so rewording one never blocks a resume. The code of a
 * refinement, transform or computed default is invisible.
 */
export const schemaShapeHash = memoised((schema) => stableHash(describeSchema(schema, false)));

/** The shape plus the annotations a provider passes on to the model. */
export const schemaContractHash = memoised((schema) => stableHash(describeSchema(schema, true)));

import { match, P } from "ts-pattern";
import type { z } from "zod";

// Does every value one schema produces parse under another? Decided from the
// Zod definitions, so no author code runs except lazy and shape getters.
//
// The line is TypeScript's: a wrong type, a missing key, a possible `undefined`
// or a value outside an enum is a mismatch. What only a parse can tell
// (refinements, formats, bounds, transforms) is `unknown`.

export type SchemaFit =
  | { readonly kind: "compatible" }
  | { readonly kind: "unknown" }
  | {
      readonly kind: "incompatible";
      /** `every`: no produced value is accepted. `some`: at least one is rejected. */
      readonly rejects: "every" | "some";
      /** Object keys, `[]` for an array item and `[key]` for a record value; empty for the value itself. */
      readonly path: readonly string[];
      readonly reason: string;
    };

type Mismatch = Extract<SchemaFit, { kind: "incompatible" }>;
type Schema = z.core.$ZodType;
/** Defaults and transforms make what a schema accepts differ from what it returns. */
type Side = "input" | "output";

const COMPATIBLE: SchemaFit = { kind: "compatible" };
const UNKNOWN: SchemaFit = { kind: "unknown" };
const mismatch = (rejects: Mismatch["rejects"], reason: string): Mismatch =>
  ({ kind: "incompatible", rejects, path: [], reason });

/** Checks with the same plain data share a key; one holding code or a schema is only equal to itself. */
type CheckKey = string | object;

type ArmShape =
  | { readonly kind: "literals"; readonly values: ReadonlySet<unknown> }
  | { readonly kind: "scalar"; readonly type: "string" | "number" | "bigint" | "symbol" | "nan" | "date" }
  | { readonly kind: "object"; readonly fields: ReadonlyMap<string, Schema>; readonly extra: "strip" | "refuse" | "keep" | "check" }
  | { readonly kind: "record"; readonly value: Schema; readonly anyKey: boolean }
  | { readonly kind: "array"; readonly element: Schema }
  | { readonly kind: "tuple"; readonly items: readonly Schema[]; readonly rest: Schema | undefined }
  | { readonly kind: "collection"; readonly type: "map" | "set" }
  /** `z.unknown()`: accepts any value, and as a producer says nothing about it. */
  | { readonly kind: "anything" }
  /** A schema only a parse can judge. */
  | { readonly kind: "opaque" };

/** One alternative of a schema, with unions and optionals flattened away. */
type Arm = ArmShape & {
  /** What a value must pass on top of its type; for an output, what it is known to have passed. */
  readonly checks: ReadonlySet<CheckKey>;
  /** Some values of this type may never be produced, so none can be named as a counterexample. */
  readonly narrowed: boolean;
  /**
   * Schemas tried first. One that takes this value may return it changed
   * (coerced, or stripped of keys), so this arm's value may never be produced.
   */
  readonly after: readonly Schema[];
};

type ArmOf<K extends Arm["kind"]> = Extract<Arm, { kind: K }>;

const NO_CHECKS: ReadonlySet<CheckKey> = new Set();
const arm = (shape: ArmShape): Arm => ({ ...shape, checks: NO_CHECKS, narrowed: false, after: [] });
const triedAfter = (earlier: readonly Schema[], arms: readonly Arm[]): readonly Arm[] =>
  earlier.length === 0 ? arms : arms.map((a) => ({ ...a, after: [...a.after, ...earlier] }));
const literals = (...values: readonly unknown[]): Arm => arm({ kind: "literals", values: new Set(values) });
const OPAQUE = arm({ kind: "opaque" });
const ABSENT = literals(undefined);

// ---------------------------------------------------------------------------
// Reading a schema
// ---------------------------------------------------------------------------

type CheckDef = Readonly<Record<string, unknown>>;

const CHECK_CONTROL_KEYS: ReadonlySet<string> = new Set(["type", "error", "abort", "when", "coerce", "checks"]);

/** Text that differs whenever the data does, or `undefined` when none is sure to. */
const exactText = (value: unknown): string | undefined => {
  if (value instanceof Date) return `date:${value.getTime()}`;
  if (value instanceof RegExp) return `regexp:${String(value)}`;
  if (Array.isArray(value)) {
    const items = value.map(exactText);
    return items.includes(undefined) ? undefined : `[${items.map((item) => JSON.stringify(item)).join()}]`;
  }
  return (typeof value === "object" && value !== null) || typeof value === "function" || typeof value === "symbol"
    ? undefined
    : `${typeof value}:${String(value)}`;
};

const checkKey = (def: CheckDef, owner: object): CheckKey => {
  const data = Object.entries(def)
    .filter(([key]) => !CHECK_CONTROL_KEYS.has(key))
    .map(([key, value]) => [key, exactText(value)] as const);
  return data.some(([, text]) => text === undefined) ? owner : JSON.stringify(data.sort(([a], [b]) => (a < b ? -1 : 1)));
};

/**
 * A minimum length, or a maximum above zero, is taken to leave a value the
 * consumer refuses; any other check may leave only the ones it takes.
 */
const leavesPlenty = (def: CheckDef): boolean =>
  def.check === "min_length" || (def.check === "max_length" && typeof def.maximum === "number" && def.maximum > 0);

/** The checks on a schema itself, in order: a format such as `z.email()` is its own first check. */
const checksOf = (schema: Schema): readonly (readonly [CheckDef, object])[] => {
  const def = schema._zod.def as z.core.$ZodTypeDef & CheckDef;
  const own: readonly (readonly [CheckDef, object])[] = typeof def.check === "string" ? [[def, schema]] : [];
  return [...own, ...(def.checks ?? []).map((check) => [check._zod.def as unknown as CheckDef, check] as const)];
};

const withChecks = (schema: Schema, side: Side, arms: readonly Arm[]): readonly Arm[] => {
  const checks = checksOf(schema);
  if (checks.length === 0) return arms;
  // An overwrite (`.trim()`) refuses nothing, but undoes what was checked before it.
  const lastOverwrite = checks.findLastIndex(([def]) => def.check === "overwrite");
  const counted = side === "input"
    ? checks.filter(([def]) => def.check !== "overwrite")
    : checks.slice(lastOverwrite + 1);
  const keys = counted.map(([def, owner]) => checkKey(def, owner));
  const narrows = !checks.every(([def]) => leavesPlenty(def));
  return arms.map((a) => ({
    ...a,
    checks: new Set([...(side === "output" && lastOverwrite >= 0 ? [] : a.checks), ...keys]),
    narrowed: a.narrowed || narrows,
  }));
};

const isAbsentable = (arms: readonly Arm[]): boolean =>
  arms.some((a) => a.kind === "literals" && a.values.has(undefined));

const withoutUndefined = (arms: readonly Arm[]): readonly Arm[] =>
  arms.flatMap((a): readonly Arm[] => {
    if (a.kind !== "literals" || !a.values.has(undefined)) return [a];
    const values = new Set([...a.values].filter((value) => value !== undefined));
    return values.size === 0 ? [] : [{ ...a, values }];
  });

/** Arms whose schema refuses values for reasons its type does not show. */
const guardedBy = (owner: Schema, arms: readonly Arm[]): readonly Arm[] =>
  arms.map((a) => ({ ...a, checks: new Set([...a.checks, owner]), narrowed: true }));

type Defs = z.core.$ZodTypes["_zod"]["def"];
type Read = (schema: Schema, side: Side) => readonly Arm[];
type Readers = {
  readonly [T in Defs["type"]]?: (def: Extract<Defs, { type: T }>, side: Side, read: Read, schema: Schema) => readonly Arm[];
};

type CoercibleType = "string" | "number" | "bigint" | "date";

const scalar = (type: ArmOf<"scalar">["type"]) => (): readonly Arm[] => [arm({ kind: "scalar", type })];
const coercible = (type: CoercibleType) =>
  (def: { readonly coerce?: boolean | undefined }, side: Side): readonly Arm[] =>
    def.coerce === true && side === "input"
      ? [arm({ kind: "scalar", type }), OPAQUE]
      : [arm({ kind: "scalar", type })];
const enumerated = (_def: unknown, _side: Side, _read: Read, schema: Schema): readonly Arm[] =>
  [literals(...(schema._zod.values ?? []))];

/** Takes `undefined` and returns a filled-in value instead. */
const filledIn = (def: { readonly innerType: Schema }, side: Side, read: Read): readonly Arm[] => {
  const inner = read(def.innerType, side);
  return side === "input" ? [...inner, ABSENT] : withoutUndefined(inner);
};

/** Zod returns a default or caught value as it is, without running the inner schema's checks on it. */
const unchecked = (arms: readonly Arm[]): readonly Arm[] => arms.map((a) => ({ ...a, checks: NO_CHECKS }));

const extraKeys = (catchall: Schema | undefined): ArmOf<"object">["extra"] => {
  if (catchall === undefined) return "strip";
  const { type } = catchall._zod.def;
  if (type === "never") return "refuse";
  return type === "unknown" || type === "any" ? "keep" : "check";
};

const takesAnyKey = (keyType: Schema, read: Read): boolean =>
  read(keyType, "input").every((key) => key.kind === "scalar" && key.type === "string" && key.checks.size === 0);

/** A type without a reader is opaque. */
const READERS: Readers = {
  string: coercible("string"),
  number: coercible("number"),
  bigint: coercible("bigint"),
  date: coercible("date"),
  symbol: scalar("symbol"),
  nan: scalar("nan"),
  boolean: (def, side) => [literals(true, false), ...(def.coerce === true && side === "input" ? [OPAQUE] : [])],
  null: () => [literals(null)],
  undefined: () => [ABSENT],
  void: () => [ABSENT],
  never: () => [],
  any: () => [arm({ kind: "anything" })],
  unknown: () => [arm({ kind: "anything" })],
  literal: enumerated,
  enum: enumerated,
  template_literal: (_def, _side, _read, schema) => guardedBy(schema, [arm({ kind: "scalar", type: "string" })]),
  // Reading every field here keeps a throwing shape getter inside `armsOf`'s guard.
  object: (def) => [arm({ kind: "object", fields: new Map(Object.entries(def.shape)), extra: extraKeys(def.catchall) })],
  record: (def, _side, read) => [arm({ kind: "record", value: def.valueType, anyKey: takesAnyKey(def.keyType, read) })],
  array: (def) => [arm({ kind: "array", element: def.element })],
  tuple: (def) => [arm({ kind: "tuple", items: def.items, rest: def.rest ?? undefined })],
  map: () => [arm({ kind: "collection", type: "map" })],
  set: () => [arm({ kind: "collection", type: "set" })],
  union: (def, side, read, schema) => {
    const arms = def.options.flatMap((option, index) => triedAfter(def.options.slice(0, index), read(option, side)));
    // An exclusive union (z.xor) refuses a value that two options take.
    return schema._zod.traits.has("$ZodXor") ? guardedBy(schema, arms) : arms;
  },
  // An exact optional accepts a missing key but not `undefined`; both are ABSENT here, so it stays undecided.
  optional: (def, side, read, schema) => [
    ...read(def.innerType, side),
    ...triedAfter([def.innerType], schema._zod.traits.has("$ZodExactOptional") ? guardedBy(schema, [ABSENT]) : [ABSENT]),
  ],
  nullable: (def, side, read) => [...read(def.innerType, side), literals(null)],
  // Whether `undefined` gets through depends on whether the inner schema fills it in.
  nonoptional: (def, side, read, schema) => {
    const inner = read(def.innerType, side);
    if (side === "output") return withoutUndefined(inner);
    return inner.flatMap((a) => {
      if (a.kind === "anything") return guardedBy(schema, [a]);
      return isAbsentable([a]) ? [...withoutUndefined([a]), ...guardedBy(schema, [ABSENT])] : [a];
    });
  },
  default: (def, side, read) => (side === "input" ? filledIn(def, side, read) : unchecked(filledIn(def, side, read))),
  prefault: filledIn,
  catch: (def, side, read) => (side === "input" ? [arm({ kind: "anything" })] : unchecked(read(def.innerType, side))),
  readonly: (def, side, read) => read(def.innerType, side),
  // Zod keeps the first result, so a recursive schema meets itself again.
  lazy: (_def, side, read, schema) => read((schema as z.core.$ZodLazy)._zod.innerType, side),
  // The second half may still refuse an input, and only returns what the first half fed it.
  pipe: (def, side, read, schema) => guardedBy(schema, read(side === "input" ? def.in : def.out, side)),
};

/** A consumer's unguarded literals are one arm, so `z.literal("a").or(z.literal("b"))` reads like an enum. */
const mergeLiterals = (arms: readonly Arm[]): readonly Arm[] => {
  const plain = arms.filter(isPlainLiterals);
  return plain.length < 2
    ? arms
    : [...arms.filter((a) => !isPlainLiterals(a)), literals(...plain.flatMap((a) => [...a.values]))];
};

const isPlainLiterals = (a: Arm): a is ArmOf<"literals"> => a.kind === "literals" && a.checks.size === 0 && !a.narrowed;

const armsOf = (root: Schema, side: Side): readonly Arm[] => {
  const reading = new Set<Schema>();
  const read: Read = (schema, at) => {
    // A schema that is its own alternative (`z.lazy(() => self)`) has no first type to read.
    if (reading.has(schema)) return [OPAQUE];
    reading.add(schema);
    try {
      const def = (schema as z.core.$ZodTypes)._zod.def;
      const reader = READERS[def.type] as
        | ((def: Defs, side: Side, read: Read, schema: Schema) => readonly Arm[])
        | undefined;
      return reader === undefined ? [OPAQUE] : withChecks(schema, at, reader(def, at, read, schema));
    } catch {
      return [OPAQUE]; // Not a Zod 4 schema, or a getter threw; the node's own parse reports either.
    } finally {
      reading.delete(schema);
    }
  };
  const arms = read(root, side);
  return side === "input" ? mergeLiterals(arms) : arms;
};

// ---------------------------------------------------------------------------
// Comparing
// ---------------------------------------------------------------------------

const literalType = (value: unknown): string => (value === null ? "null" : typeof value);

const shown = (value: unknown): string => (typeof value === "string" ? `"${value}"` : String(value));

const SHOWN_LITERALS = 5;

const describeArm = (a: Arm): string =>
  match(a)
    .with({ kind: "literals" }, ({ values }) => [
      ...[...values].slice(0, SHOWN_LITERALS).map(shown),
      ...(values.size > SHOWN_LITERALS ? ["…"] : []),
    ].join(" | "))
    .with({ kind: P.union("scalar", "collection") }, ({ type }) => type)
    .with({ kind: P.union("anything", "opaque") }, () => "a value")
    .with({ kind: P.union("object", "record", "array", "tuple") }, ({ kind }) => kind)
    .exhaustive();

const describeArms = (arms: readonly Arm[]): string =>
  arms.length === 0 ? "nothing" : arms.map(describeArm).join(" | ");

const under = (segment: string, fit: SchemaFit): SchemaFit =>
  fit.kind === "incompatible" ? { ...fit, path: [segment, ...fit.path] } : fit;

/** At least one produced value may still be accepted: the part is absent, the collection empty, or another option fits. */
export const sometimes = (fit: SchemaFit): SchemaFit =>
  fit.kind === "incompatible" ? { ...fit, rejects: "some" } : fit;

/** Every part must fit. */
const allOf = (fits: readonly SchemaFit[]): SchemaFit =>
  fits.find((fit) => fit.kind === "incompatible" && fit.rejects === "every") ??
  fits.find((fit) => fit.kind === "incompatible") ??
  fits.find((fit) => fit.kind === "unknown") ??
  COMPATIBLE;

/** Compares the schemas inside two others. */
type FitSchemas = (from: Schema, to: Schema) => SchemaFit;

const fitArms = (nested: FitSchemas, from: readonly Arm[], to: readonly Arm[]): SchemaFit => {
  const fits = from
    .flatMap((a): readonly Arm[] => (a.kind === "literals" ? [...a.values].map((v) => ({ ...a, values: new Set([v]) })) : [a]))
    .map((a) => ({ arm: a, fit: fitOneOf(nested, a, to) }));
  if (fits.every(({ fit }) => fit.kind === "compatible")) return COMPATIBLE;
  const rejected = fits.flatMap(({ arm: a, fit }) => (fit.kind === "incompatible" ? [{ arm: a, fit }] : []));
  if (rejected.length === fits.length && rejected.every(({ fit }) => fit.rejects === "every")) {
    // `undefined` is rarely the news when the value itself is wrong too.
    return (rejected.find(({ arm: a }) => !isAbsentable([a])) ?? rejected[0]!).fit;
  }
  const proven = rejected.find(({ arm: a }) => canBeProduced(nested, a));
  return proven === undefined ? UNKNOWN : sometimes(proven.fit);
};

/** The parts every value has, so one that does not fit refuses them all. An array or a record can be empty. */
const fixedPartsOf = (a: Arm): readonly Schema[] =>
  match(a)
    .with({ kind: "object" }, ({ fields }) => [...fields.values()])
    .with({ kind: "tuple" }, ({ items }) => items)
    .with({ kind: P.union("literals", "scalar", "collection", "anything", "opaque", "array", "record") }, () => [])
    .exhaustive();

/** Past this many parts, a schema counts as narrowed: a getter can build new ones without end. */
const MAX_PARTS = 1_000;

/** Whether this arm, or a fixed part of it, is narrowed. */
const isNarrowedInside = (a: Arm, seen: Set<Schema> = new Set()): boolean =>
  a.narrowed || fixedPartsOf(a).some((part) =>
    !seen.has(part)
    && (seen.add(part).size > MAX_PARTS || armsOf(part, "output").some((inner) => isNarrowedInside(inner, seen))));

/**
 * Whether a value of this arm that is refused can be named as one the producer
 * returns. The schemas tried first see the input, so an arm that transforms a
 * part of it cannot be judged by what it returns.
 */
const canBeProduced = (nested: FitSchemas, a: Arm): boolean =>
  !a.narrowed && (a.after.length === 0 || !isNarrowedInside(a)) && a.after.every((earlier) => {
    const taken = fitOneOf(nested, { ...a, after: [] }, armsOf(earlier, "input"));
    return taken.kind === "incompatible" && taken.rejects === "every";
  });

/** A value needs one accepting alternative. */
const fitOneOf = (nested: FitSchemas, from: Arm, to: readonly Arm[]): SchemaFit => {
  const fits = to.map((a) => fitPair(nested, from, a));
  if (fits.some(({ kind }) => kind === "compatible")) return COMPATIBLE;
  if (fits.some(({ kind }) => kind === "unknown")) return UNKNOWN;
  const mismatches = fits.filter((fit): fit is Mismatch => fit.kind === "incompatible");
  const partial = mismatches.filter(({ rejects }) => rejects === "some");
  // Two alternatives that each take some values may take all of them between them.
  if (partial.length > 1) return UNKNOWN;
  // An alternative that got as far as a field says more than the list of types.
  return partial[0] ?? mismatches.find(({ path }) => path.length > 0) ?? mismatch("every", `expected ${describeArms(to)}, got ${describeArm(from)}`);
};

const fitPair = (nested: FitSchemas, from: Arm, to: Arm): SchemaFit => {
  const fit = fitTypes(nested, from, to);
  if (fit.kind === "compatible") {
    return [...to.checks].every((check) => from.checks.has(check)) ? COMPATIBLE : UNKNOWN;
  }
  return fit.kind === "incompatible" && fit.rejects === "some" && !canBeProduced(nested, from) ? UNKNOWN : fit;
};

const wrongType = (from: Arm, to: Arm): Mismatch =>
  mismatch("every", `expected ${describeArm(to)}, got ${describeArm(from)}`);

const fitTypes = (nested: FitSchemas, from: Arm, to: Arm): SchemaFit => {
  if (to.kind === "anything") return COMPATIBLE;
  if (to.kind === "opaque") return UNKNOWN;
  return match(from)
    .with({ kind: P.union("anything", "opaque") }, () => UNKNOWN)
    .with({ kind: "literals" }, (a) => (takesLiteral(a, to) ? COMPATIBLE : wrongType(from, to)))
    .with({ kind: "scalar" }, (a) => fitScalar(a, to))
    // Zod reads a Map, Set or Date as an object.
    .with({ kind: "collection" }, ({ type }) =>
      to.kind === "object" || (to.kind === "collection" && to.type === type) ? UNKNOWN : wrongType(from, to))
    .with({ kind: "array" }, (a) => fitArray(nested, a, to))
    .with({ kind: "tuple" }, (a) => (to.kind === "array" || to.kind === "tuple" ? fitTuple(nested, a, to) : wrongType(from, to)))
    .with({ kind: "object" }, (a) => {
      if (to.kind === "object") return fitObjects(nested, a, to);
      return to.kind === "record" ? fitObjectToRecord(nested, a, to) : wrongType(from, to);
    })
    .with({ kind: "record" }, (a) => {
      if (to.kind === "object") return fitRecordToObject(nested, a, to);
      if (to.kind !== "record") return wrongType(from, to);
      return a.anyKey && to.anyKey ? sometimes(under("[key]", nested(a.value, to.value))) : UNKNOWN;
    })
    .exhaustive();
};

const takesLiteral = ({ values }: ArmOf<"literals">, to: Arm): boolean =>
  [...values].every((value) =>
    (to.kind === "literals" && to.values.has(value)) || (to.kind === "scalar" && to.type === literalType(value)));

const fitScalar = (from: ArmOf<"scalar">, to: Arm): SchemaFit => {
  if (to.kind === "scalar" && to.type === from.type) return COMPATIBLE;
  if (to.kind === "literals" && [...to.values].some((value) => literalType(value) === from.type)) {
    return sometimes(wrongType(from, to));
  }
  return from.type === "date" && to.kind === "object" ? UNKNOWN : wrongType(from, to);
};

const fitArray = (nested: FitSchemas, from: ArmOf<"array">, to: Arm): SchemaFit => {
  if (to.kind === "array") return sometimes(under("[]", nested(from.element, to.element)));
  if (to.kind !== "tuple") return wrongType(from, to);
  return to.rest === undefined && from.checks.size === 0
    ? mismatch("some", `expected exactly ${to.items.length} items, got an array of any length`)
    : UNKNOWN;
};

const fitTuple = (nested: FitSchemas, from: ArmOf<"tuple">, to: ArmOf<"array"> | ArmOf<"tuple">): SchemaFit => {
  const fitItem = (item: Schema, index: number, target: Schema): SchemaFit => {
    const fit = under(`[${index}]`, nested(item, target));
    return isAbsentable(armsOf(item, "output")) ? sometimes(fit) : fit;
  };
  if (to.kind === "array") {
    return allOf([
      ...from.items.map((item, index) => fitItem(item, index, to.element)),
      ...(from.rest === undefined ? [] : [sometimes(under("[]", nested(from.rest, to.element)))]),
    ]);
  }
  const sameLength = from.items.length === to.items.length && from.rest === undefined && to.rest === undefined;
  return sameLength ? allOf(from.items.map((item, index) => fitItem(item, index, to.items[index]!))) : UNKNOWN;
};

/** Whether a produced object holds only the keys its schema declares. */
const isClosed = ({ extra }: ArmOf<"object">): boolean => extra === "strip" || extra === "refuse";

const ignoresExtraKeys = ({ extra }: ArmOf<"object">): boolean => extra === "strip" || extra === "keep";

/** A consumer's field can accept `undefined` and still require its key: `z.unknown()`, `z.string().or(z.undefined())`. */
const requiresKey = (field: Schema): boolean => field._zod.optin === undefined;

/** A producer's field whose key may be missing from what it returns. */
const mayOmitKey = (field: Schema): boolean => field._zod.optout === "optional";

/** The fit of a key that is left out; `reason` words any refusal. */
const fitMissingKey = (nested: FitSchemas, field: Schema, reason: string): SchemaFit => {
  const fit = fitArms(nested, [ABSENT], armsOf(field, "input"));
  if (fit.kind === "incompatible") return { ...fit, reason };
  return fit.kind === "compatible" && requiresKey(field) ? mismatch("every", reason) : fit;
};

const fitObjects = (nested: FitSchemas, from: ArmOf<"object">, to: ArmOf<"object">): SchemaFit => {
  const declared = [...to.fields].map(([key, field]): SchemaFit => {
    const produced = from.fields.get(key);
    if (produced === undefined && isClosed(from)) return under(key, fitMissingKey(nested, field, "required key is never produced"));
    const fit = under(key, produced === undefined ? fitArms(nested, [OPAQUE], armsOf(field, "input")) : nested(produced, field));
    // The field takes whatever is there, but a key left out is refused: undecided.
    const mayBeMissing = produced === undefined || mayOmitKey(produced);
    return fit.kind === "compatible" && mayBeMissing && requiresKey(field) ? UNKNOWN : fit;
  });
  return allOf([...declared, fitExtraKeys(from, to)]);
};

/** Keys the consumer does not declare: dropped unless it is strict or checks them. */
const fitExtraKeys = (from: ArmOf<"object">, to: ArmOf<"object">): SchemaFit => {
  if (ignoresExtraKeys(to)) return COMPATIBLE;
  const extras = [...from.fields].filter(([key]) => !to.fields.has(key));
  const open = isClosed(from) ? COMPATIBLE : UNKNOWN;
  if (to.extra === "check") return extras.length > 0 ? UNKNOWN : open;
  return allOf([
    ...extras.map(([key, field]): SchemaFit => {
      const arms = armsOf(field, "output");
      const present = withoutUndefined(arms);
      if (present.length === 0) return COMPATIBLE;
      if (present.some((a) => a.kind === "opaque") || present.every((a) => a.narrowed)) return UNKNOWN;
      const refused = under(key, mismatch("every", "the consumer is strict and does not declare this key"));
      return isAbsentable(arms) || present.some((a) => a.kind === "anything") ? sometimes(refused) : refused;
    }),
    open,
  ]);
};

const fitObjectToRecord = (nested: FitSchemas, from: ArmOf<"object">, to: ArmOf<"record">): SchemaFit => {
  if (!to.anyKey) return UNKNOWN;
  const target = armsOf(to.value, "input");
  return allOf([
    ...[...from.fields].map(([key, field]): SchemaFit => {
      const arms = armsOf(field, "output");
      const fit = under(key, fitArms(nested, withoutUndefined(arms), target));
      if (!isAbsentable(arms)) return fit;
      // A key left out is fine, but one present as `undefined` is checked like any other.
      return fit.kind === "compatible" && fitArms(nested, [ABSENT], target).kind !== "compatible" ? UNKNOWN : sometimes(fit);
    }),
    isClosed(from) ? COMPATIBLE : UNKNOWN,
  ]);
};

const fitRecordToObject = (nested: FitSchemas, from: ArmOf<"record">, to: ArmOf<"object">): SchemaFit => {
  if (!from.anyKey) return UNKNOWN;
  return allOf([
    ...[...to.fields].map(([key, field]): SchemaFit => {
      const missing = under(key, fitMissingKey(nested, field, "required key may be missing from a record"));
      return missing.kind === "incompatible"
        ? sometimes(missing)
        : allOf([missing, sometimes(under(key, nested(from.value, field)))]);
    }),
    ignoresExtraKeys(to) ? COMPATIBLE : UNKNOWN,
  ]);
};

/** A getter can build new schemas without end; past these limits the answer is `unknown`. */
const MAX_COMPARISONS = 10_000;
const MAX_DEPTH = 200;

/**
 * A compared pair. `assumes` is the depth of the outermost pair, still being
 * compared, whose fit this one takes for granted; `SETTLED` when there is none.
 */
interface Compared { readonly fit: SchemaFit; readonly assumes: number }
const SETTLED = Infinity;

/**
 * Whether every value `producer` returns is accepted by `consumer`. Total:
 * undecidable cases, and anything that is not a Zod 4 schema, are `unknown`.
 * Met again inside itself, a pair is taken to fit; answers that rest on that go
 * when it turns out not to.
 */
export const schemaFit = (producer: z.ZodType, consumer: z.ZodType): SchemaFit => {
  const compared = new Map<Schema, Map<Schema, Compared>>();
  /** Pairs that rest on one still being compared, in the order they were answered. */
  let provisional: readonly (readonly [Schema, Schema, SchemaFit])[] = [];
  let comparisons = 0;
  let depth = 0;
  let assumed = SETTLED;

  const fitSchemas = (from: Schema, to: Schema): SchemaFit => {
    const known = compared.get(from)?.get(to);
    if (known !== undefined) {
      assumed = Math.min(assumed, known.assumes);
      return known.fit;
    }
    if (++comparisons > MAX_COMPARISONS || depth >= MAX_DEPTH) return UNKNOWN;
    const answers = compared.get(from) ?? new Map<Schema, Compared>();
    compared.set(from, answers);
    answers.set(to, { fit: COMPATIBLE, assumes: depth });

    const assumedBefore = assumed;
    const restingBefore = provisional;
    assumed = SETTLED;
    provisional = [];
    depth++;
    const fit = fitArms(fitSchemas, armsOf(from, "output"), armsOf(to, "input"));
    depth--;
    // A pair may rest on itself; only one further out leaves its answer open.
    const assumes = assumed < depth ? assumed : SETTLED;

    if (fit.kind !== "compatible") {
      for (const [a, b] of provisional) compared.get(a)?.delete(b);
      provisional = [];
    } else if (assumes === SETTLED) {
      for (const [a, b, answer] of provisional) compared.get(a)?.set(b, { fit: answer, assumes });
      provisional = [];
    }
    answers.set(to, { fit, assumes });
    provisional = [...restingBefore, ...provisional, ...(assumes === SETTLED ? [] : [[from, to, fit] as const])];
    assumed = Math.min(assumedBefore, assumes);
    return fit;
  };
  return fitSchemas(producer, consumer);
};

const soleArm = (schema: z.ZodType, side: Side): Arm | undefined => {
  const arms = armsOf(schema, side);
  return arms.length === 1 ? arms[0] : undefined;
};

/** The fields of a schema that is one plain object, else `undefined`. */
export const objectFieldsOf = (schema: z.ZodType, side: Side): ReadonlyMap<string, z.ZodType> | undefined => {
  const only = soleArm(schema, side);
  return only?.kind === "object" ? (only.fields as ReadonlyMap<string, z.ZodType>) : undefined;
};

/** The item schema of a schema that returns one plain array, else `undefined`. */
export const arrayElementOf = (schema: z.ZodType): z.ZodType | undefined => {
  const only = soleArm(schema, "output");
  return only?.kind === "array" ? (only.element as z.ZodType) : undefined;
};

/** Whether the consumer's own checks (`.refine()` on the object) could still refuse a value whose parts all fit. */
export const hasOwnChecks = (schema: z.ZodType): boolean => armsOf(schema, "input").some((a) => a.checks.size > 0);

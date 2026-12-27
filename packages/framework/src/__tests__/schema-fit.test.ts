import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { z } from "zod";
import { schemaFit, type SchemaFit } from "../shared/schema-fit.js";

const verdict = (fit: SchemaFit): string => (fit.kind === "incompatible" ? `rejects ${fit.rejects}` : fit.kind);

const cases = (rows: readonly (readonly [string, z.ZodType, z.ZodType, string, string?])[]): void => {
  for (const [label, producer, consumer, expected, path] of rows) {
    it(label, () => {
      const fit = schemaFit(producer, consumer);
      expect(verdict(fit)).toBe(expected);
      if (path !== undefined) expect(fit.kind === "incompatible" ? fit.path.join(".") : undefined).toBe(path);
    });
  }
};

const refined = z.string().refine((s) => s !== "x");
const eitherOr = z.xor([z.string(), z.number()]);
const A = z.object({ k: z.literal("a"), n: z.number() });
const B = z.object({ k: z.literal("b"), s: z.string() });

describe("schemaFit — types and keys", () => {
  cases([
    ["the same object", z.object({ a: z.string() }), z.object({ a: z.string() }), "compatible"],
    ["an extra produced key is dropped", z.object({ a: z.string(), b: z.number() }), z.object({ a: z.string() }), "compatible"],
    ["a missing required key", z.object({ total: z.string() }), z.object({ amount: z.number() }), "rejects every", "amount"],
    ["a wrong nested type", z.object({ a: z.object({ b: z.string() }) }), z.object({ a: z.object({ b: z.number() }) }), "rejects every", "a.b"],
    ["an optional key into a required one", z.object({ a: z.string().optional() }), z.object({ a: z.string() }), "rejects some", "a"],
    ["null into a non-null field", z.object({ a: z.string().nullable() }), z.object({ a: z.string() }), "rejects some", "a"],
    ["a wrong array item: the empty array still fits", z.array(z.string()), z.array(z.number()), "rejects some", "[]"],
    ["a number into z.nan()", z.number(), z.nan(), "rejects every"],
    ["a tuple into an array", z.tuple([z.string(), z.number()]), z.array(z.string()), "rejects every", "[1]"],
    ["an array into a tuple", z.array(z.string()), z.tuple([z.string()]), "rejects some"],
    ["a record may lack the key", z.record(z.string(), z.number()), z.object({ a: z.number() }), "rejects some", "a"],
    ["an object into a record", z.object({ a: z.number(), b: z.string() }), z.record(z.string(), z.number()), "rejects every", "b"],
    ["an optional key into a record", z.object({ a: z.number().optional() }), z.record(z.string(), z.number()), "unknown"],
    ["a strict consumer refuses an undeclared key", z.object({ a: z.string(), b: z.string() }), z.strictObject({ a: z.string() }), "rejects every", "b"],
    ["a strict consumer and an optional extra key", z.object({ b: z.string().optional() }), z.strictObject({}), "rejects some", "b"],
    ["no key into a field that takes any value but requires its key", z.object({}), z.object({ a: z.unknown() }), "rejects every", "a"],
    ["no key into a field that takes `undefined` but requires its key", z.object({}), z.object({ a: z.string().or(z.undefined()) }), "rejects every", "a"],
    ["no key into an optional field", z.object({}), z.object({ a: z.unknown().optional() }), "compatible"],
    ["no key into a field with a default", z.object({}), z.object({ a: z.string().default("x") }), "compatible"],
    ["an optional key into a field that requires its key", z.object({ a: z.string().optional() }), z.object({ a: z.unknown() }), "unknown"],
    ["an optional key into an optional field", z.object({ a: z.string().optional() }), z.object({ a: z.unknown().optional() }), "compatible"],
    ["a record may lack a key that takes any value", z.record(z.string(), z.number()), z.object({ a: z.unknown() }), "rejects some", "a"],
    ["a loose producer may leave out a key that takes any value", z.looseObject({}), z.object({ a: z.unknown() }), "unknown"],
    ["a loose producer may carry the key", z.looseObject({}), z.object({ a: z.string() }), "unknown"],
    ["a date is an object to Zod", z.date(), z.object({}), "unknown"],
    ["an array is not", z.array(z.string()), z.object({}), "rejects every"],
    ["anything into unknown", z.object({ a: z.string() }), z.unknown(), "compatible"],
    ["unknown into a type", z.unknown(), z.string(), "unknown"],
    ["a loose producer into a strict consumer", z.looseObject({}), z.strictObject({}), "unknown"],
    ["an extra key a catchall checks", z.object({ a: z.string(), b: z.number() }), z.object({ a: z.string() }).catchall(z.string()), "unknown"],
    ["no extra key for the catchall", z.object({ a: z.string() }), z.object({ a: z.string() }).catchall(z.string()), "compatible"],
    ["a record of chosen keys into an object", z.record(z.enum(["a", "b"]), z.number()), z.object({ a: z.number() }), "unknown"],
    ["an object into a record of chosen keys", z.object({ c: z.number() }), z.record(z.enum(["a", "b"]), z.number()), "unknown"],
    ["tuples of different lengths", z.tuple([z.string(), z.string()]), z.tuple([z.string()]), "unknown"],
    ["a tuple's rest into an array", z.tuple([z.string()], z.number()), z.array(z.string()), "rejects some", "[]"],
    ["a set into a set", z.set(z.string()), z.set(z.string()), "unknown"],
    ["a set into a map", z.set(z.string()), z.map(z.string(), z.string()), "rejects every"],
    ["a map is an object to Zod", z.map(z.string(), z.string()), z.object({}), "unknown"],
  ]);
});

describe("schemaFit — unions and literals", () => {
  cases([
    ["a member into its union", A, z.discriminatedUnion("k", [A, B]), "compatible"],
    ["a union into one member", z.discriminatedUnion("k", [A, B]), A, "rejects some", "k"],
    ["a literal outside the enum", z.enum(["a", "c"]), z.enum(["a", "b"]), "rejects some"],
    ["no literal in common", z.literal("x"), z.enum(["a", "b"]), "rejects every"],
    ["any string into an enum", z.string(), z.enum(["a", "b"]), "rejects some"],
    ["a boolean into both its literals", z.boolean(), z.literal(true).or(z.literal(false)), "compatible"],
    ["an earlier option may take the value and change it", z.union([z.coerce.string(), z.date()]), z.string(), "unknown"],
    ["an earlier option may strip the key", z.union([z.object({ a: z.string() }), z.object({ a: z.string(), b: z.string() })]),
      z.strictObject({ a: z.string() }), "unknown"],
    ["an exclusive union two of whose options match", A, z.xor([A, z.looseObject({})]), "unknown"],
    ["an exclusive union none of whose options match", z.boolean(), z.xor([z.string(), z.number()]), "rejects every"],
    ["the same exclusive union", eitherOr, eitherOr, "compatible"],
    ["a value an exclusive union's options share is never produced", z.xor([z.string(), z.literal("a")]), z.string().min(1), "unknown"],
    ["an inner default leaves no undefined", z.string().default("x").optional(), z.string(), "unknown"],
    ["two consumers that split the values", z.object({ k: z.enum(["a", "b"]) }),
      z.object({ k: z.literal("a") }).or(z.object({ k: z.literal("b") })), "unknown"],
  ]);
});

describe("schemaFit — each side uses the form that crosses the edge", () => {
  cases([
    ["a produced default is always filled in", z.object({ a: z.string().default("x") }), z.object({ a: z.string() }), "compatible"],
    ["a consumer default takes a missing key", z.object({}), z.object({ a: z.string().default("x") }), "compatible"],
    ["a consumer catch takes anything", z.number(), z.string().catch("x"), "compatible"],
    ["a coerced consumer", z.string(), z.coerce.number(), "unknown"],
    ["a coerced producer returns the target type", z.coerce.number(), z.string(), "rejects every"],
    ["a transform's result", z.string().transform(Number), z.string(), "unknown"],
    ["a transform's input", z.number(), z.string().transform(Number), "rejects every"],
    ["a pipe returns its second half", z.string().transform(Number).pipe(z.number()), z.string(), "rejects every"],
    ["nonoptional removes undefined", z.string().optional().nonoptional(), z.string(), "compatible"],
  ]);
});

describe("schemaFit — what only a parse can tell never blocks", () => {
  cases([
    ["a bound", z.number(), z.number().min(1), "unknown"],
    ["the same bound on both sides", z.number().min(1), z.number().min(1), "compatible"],
    ["the same format, written twice", z.email(), z.email(), "compatible"],
    ["a refinement", z.string(), refined, "unknown"],
    ["the same refinement", refined, refined.optional(), "compatible"],
    ["another refinement with the same text", z.string().refine((s) => s !== "x"), refined, "unknown"],
    ["a default is returned without its schema's checks", z.string().min(1).default(""), z.string().min(1), "unknown"],
    ["a trim after the check it may undo", z.string().min(1).trim(), z.string().min(1), "unknown"],
    ["z.instanceof", z.date(), z.instanceof(Date), "unknown"],
    ["a regex may allow only the enum", z.string().regex(/^(a|b)$/), z.enum(["a", "b"]), "unknown"],
    ["a refinement may rule the other member out", z.union([z.string(), z.number()]).refine((v) => typeof v === "string"), z.string(), "unknown"],
    ["a refinement cannot repair a wrong type", refined, z.number(), "rejects every"],
    ["nonoptional over a type that includes undefined", z.unknown(), z.nonoptional(z.unknown()), "unknown"],
    ["checks that hold different schemas", z.object({ a: z.string() }).check(z.property("a", z.literal("x"))),
      z.object({ a: z.string() }).check(z.property("a", z.literal("y"))), "unknown"],
    ["date bounds a millisecond apart", z.date().min(new Date(0)), z.date().min(new Date(1)), "unknown"],
    ["the same date bound, written twice", z.date().min(new Date(1)), z.date().min(new Date(1)), "compatible"],
    ["the same pattern, written twice", z.string().regex(/^a/), z.string().regex(/^a/), "compatible"],
    ["patterns that differ in a flag", z.string().regex(/^a/i), z.string().regex(/^a/), "unknown"],
    ["exactOptional", z.object({ a: z.string().optional() }), z.object({ a: z.exactOptional(z.string()) }), "unknown"],
  ]);
});

describe("schemaFit — why a missing key is refused", () => {
  const reasonOf = (fit: SchemaFit) => (fit.kind === "incompatible" ? fit.reason : undefined);

  it.each([["a type", z.number()], ["any value", z.unknown()]])("names the missing key of a field that takes %s, not a type", (_takes, field) => {
    expect(reasonOf(schemaFit(z.object({}), z.object({ a: field })))).toBe("required key is never produced");
    expect(reasonOf(schemaFit(z.record(z.string(), z.number()), z.object({ a: field })))).toBe("required key may be missing from a record");
  });
});

describe("schemaFit — an option an earlier one always beats is no counterexample", () => {
  const length = z.string().transform((s) => s.length).pipe(z.number());
  cases([
    ["a transformed key", z.union([z.record(z.string(), z.string()), z.object({ a: length })]), z.record(z.string(), z.string()), "unknown"],
    ["a transformed key beside an undeclared one", z.union([z.object({ a: z.string() }), z.looseObject({ a: length, b: z.string() })]), z.strictObject({ a: z.string() }), "unknown"],
    ["a transformed item", z.union([z.array(z.string()), z.array(length)]), z.array(z.string()), "unknown"],
    ["a transformed tuple item", z.union([z.tuple([z.string()]), z.tuple([length])]), z.tuple([z.string()]), "unknown"],
    ["an option that can win still counts", z.union([z.object({ a: z.string() }), z.object({ a: z.number() })]), z.object({ a: z.string() }), "rejects some", "a"],
  ]);
});

describe("schemaFit — hostile and recursive schemas", () => {
  interface Tree { readonly value: string; readonly next?: Tree | undefined }
  const tree = (value: z.ZodType<string>): z.ZodType<Tree> => {
    const self: z.ZodType<Tree> = z.lazy(() => z.object({ value, next: self.optional() }));
    return self;
  };

  it("terminates on a recursive schema and still finds its mismatch", () => {
    expect(schemaFit(tree(z.string()), tree(z.string())).kind).toBe("compatible");
    expect(verdict(schemaFit(tree(z.string()), z.object({ value: z.number() })))).toBe("rejects every");
  });

  // `body` is the part a pair of knots compares before it meets the pair again.
  const knot = (v: z.ZodType) => {
    const self: z.ZodType = z.lazy(() => z.object({ body, v }));
    const body = z.object({ back: z.array(self) });
    return { self, body };
  };

  it("drops what rested on a pair that turned out not to fit", () => {
    const from = knot(z.string());
    const to = knot(z.number());
    const producer = z.object({ p: from.self });
    const second = z.object({ p: z.object({ body: to.body, v: z.string() }) });
    expect(schemaFit(producer, second).kind).toBe("incompatible");
    // The first option fails on `v`, after its `body` was found to fit as long as the knots do.
    expect(schemaFit(producer, z.union([z.object({ p: to.self }), second])).kind).not.toBe("compatible");
  });

  it("drops it too when another option took the mismatch in", () => {
    const twins = (v: z.ZodType) => {
      const first: z.ZodType = z.lazy(() => z.object({ others: z.array(second), v }));
      const second: z.ZodType = z.lazy(() => z.object({ others: z.array(first), v: z.string() }));
      return { first, second };
    };
    const from = twins(z.string());
    const to = twins(z.number());
    const producer = z.object({ first: z.object({ w: from.first }), second: from.second });
    const consumer = z.object({ first: z.object({ w: to.first }).or(z.object({})), second: to.second });
    expect(verdict(schemaFit(producer, consumer))).toBe("rejects some");
  });

  it("keeps what rested on a pair that does fit", () => {
    const [from, to] = [knot(z.string()).self, knot(z.string()).self];
    expect(schemaFit(z.object({ a: from, b: from }), z.object({ a: to, b: to })).kind).toBe("compatible");
  });

  it("gives up on a getter that builds new schemas without end", () => {
    const endless = (): z.ZodType => z.lazy(() => z.object({ next: endless() }));
    expect(schemaFit(endless(), endless()).kind).toBe("unknown");
    expect(schemaFit(z.union([z.string(), endless()]), z.string()).kind).toBe("unknown");
  });

  it("does not run a default factory, and treats a throwing getter as undecidable", () => {
    let runs = 0;
    const defaulted = z.object({ a: z.string().default(() => { runs++; return "x"; }) });
    schemaFit(defaulted, defaulted);
    expect(runs).toBe(0);
    expect(schemaFit(z.lazy((): z.ZodType => { throw new Error("getter"); }), z.string()).kind).toBe("unknown");
  });

  it("has no answer for a schema that is not Zod 4", () => {
    for (const other of [{ parse: (v: unknown) => v }, null, "schema"] as unknown as z.ZodType[]) {
      expect(schemaFit(other, z.string()).kind).toBe("unknown");
      expect(schemaFit(z.string(), other).kind).toBe("unknown");
    }
  });
});

// ---------------------------------------------------------------------------
// Properties: a schema is generated with a sampler of raw values for it, and
// the producer's own parse decides what it really returns.
// ---------------------------------------------------------------------------

interface Sampled { readonly schema: z.ZodType; readonly raw: fc.Arbitrary<unknown> }

const leaf: fc.Arbitrary<Sampled> = fc.constantFrom<Sampled>(
  { schema: z.string(), raw: fc.constantFrom("", "a", "b", "zz") },
  { schema: z.string().min(1), raw: fc.constantFrom("a", "b", "zz") },
  { schema: z.string().regex(/^[ab]$/), raw: fc.constantFrom("a", "b") },
  { schema: z.number(), raw: fc.constantFrom(-1, 0, 1.5) },
  { schema: z.number().int().min(0), raw: fc.constantFrom(0, 3) },
  { schema: z.boolean(), raw: fc.boolean() },
  { schema: z.null(), raw: fc.constant(null) },
  { schema: z.enum(["a", "b"]), raw: fc.constantFrom("a", "b") },
  { schema: z.literal("a"), raw: fc.constant("a") },
  { schema: z.date(), raw: fc.constant(new Date(0)) },
  { schema: z.unknown(), raw: fc.constantFrom<unknown>("a", 1, null, undefined, {}) },
  { schema: z.string().or(z.undefined()), raw: fc.constantFrom("", "a", "b", "zz", undefined) },
  { schema: z.string().transform((s) => s.length), raw: fc.constantFrom("", "a") },
  { schema: z.coerce.string(), raw: fc.constantFrom<unknown>(1, "a") },
  { schema: z.string().default("x"), raw: fc.constantFrom("a", "zz", undefined) },
  { schema: z.string().min(1).default(""), raw: fc.constantFrom("a", "zz", undefined) },
  { schema: z.string().prefault("x"), raw: fc.constantFrom("a", "zz", undefined) },
  { schema: z.string().optional().default("x"), raw: fc.constantFrom("a", "zz", undefined) },
  { schema: z.number().default(0).nullable(), raw: fc.constantFrom(1, null, undefined) },
  { schema: z.enum(["a", "b"]).catch("b"), raw: fc.constantFrom<unknown>("a", 1, undefined) },
  { schema: z.string().min(1).catch(""), raw: fc.constantFrom<unknown>("a", "zz", 1) },
  { schema: z.string().min(1).trim(), raw: fc.constantFrom(" ", "a ") },
  { schema: z.string().transform((s) => s.length).pipe(z.number().max(1)), raw: fc.constantFrom("", "a") },
);

const sampled = fc.letrec<{ node: Sampled; leaf: Sampled }>((tie) => ({
  leaf,
  node: fc.oneof({ maxDepth: 3, withCrossShrink: true },
    tie("leaf"),
    tie("node").map(({ schema, raw }) => ({ schema: schema.optional(), raw: fc.oneof(raw, fc.constant(undefined)) })),
    tie("node").map(({ schema, raw }) => ({ schema: schema.nullable(), raw: fc.oneof(raw, fc.constant(null)) })),
    tie("node").map(({ schema, raw }) => ({ schema: z.nonoptional(schema), raw })),
    tie("node").map(({ schema, raw }) => ({ schema: z.array(schema), raw: fc.array(raw, { maxLength: 3 }) })),
    tie("node").map(({ schema, raw }) => ({ schema: z.record(z.string(), schema), raw: fc.dictionary(fc.constantFrom("a", "b"), raw) })),
    fc.tuple(tie("node"), tie("node")).map(([l, r]) => ({ schema: z.union([l.schema, r.schema]), raw: fc.oneof(l.raw, r.raw) })),
    fc.tuple(tie("node"), tie("node")).map(([l, r]) => ({ schema: z.tuple([l.schema, r.schema]), raw: fc.tuple(l.raw, r.raw) })),
    fc.tuple(tie("node"), fc.option(tie("node"), { nil: undefined }), fc.constantFrom(z.object, z.strictObject, z.looseObject))
      .map(([a, b, build]) => {
        const keys = { a: a.raw, ...(b === undefined ? {} : { b: b.raw }) };
        return {
          schema: build({ a: a.schema, ...(b === undefined ? {} : { b: b.schema }) }) as z.ZodType,
          raw: fc.oneof(fc.record(keys), fc.record(keys, { requiredKeys: [] })),
        };
      }),
  ),
})).node;

const outputsOf = async ({ schema, raw }: Sampled, count: number, seed: number): Promise<readonly unknown[]> =>
  (await fc.sample(raw, { numRuns: count, seed })).flatMap((value) => {
    const parsed = schema.safeParse(value);
    return parsed.success ? [parsed.data] : [];
  });

/** The first draw with a `wanted` output, or none: what is wanted can be rare, so each draw is ten times the last. */
const outputsWith = async (sampled: Sampled, seed: number, wanted: (output: unknown) => boolean): Promise<readonly unknown[]> => {
  for (const count of [20, 200, 2000]) {
    const outputs = await outputsOf(sampled, count, seed);
    if (outputs.some(wanted)) return outputs;
  }
  return [];
};

const RUNS = 1000;

describe("schemaFit — properties", () => {
  it("incompatible: the consumer really refuses a value the producer returns", async () => {
    let seen = 0;
    await fc.assert(fc.property(sampled, sampled, fc.integer(), async (producer, consumer, seed) => {
      const fit = schemaFit(producer.schema, consumer.schema);
      if (fit.kind !== "incompatible") return;
      seen++;
      const isRefused = (value: unknown): boolean => !consumer.schema.safeParse(value).success;
      if (fit.rejects === "every") {
        // Few raw values may parse.
        const outputs = await outputsWith(producer, seed, () => true);
        expect(outputs.length).toBeGreaterThan(0);
        expect(outputs.every(isRefused)).toBe(true);
        return;
      }
      // A counterexample can be rare in a deep union.
      expect((await outputsWith(producer, seed, isRefused)).length).toBeGreaterThan(0);
    }), { numRuns: RUNS });
    expect(seen).toBeGreaterThan(200);
  });

  it("compatible: the consumer accepts every value the producer returns", async () => {
    let seen = 0;
    const pair = fc.oneof(fc.tuple(sampled, sampled), sampled.map((s): [Sampled, Sampled] => [s, s]));
    await fc.assert(fc.property(pair, fc.integer(), async ([producer, consumer], seed) => {
      if (schemaFit(producer.schema, consumer.schema).kind !== "compatible") return;
      seen++;
      for (const value of await outputsOf(producer, 50, seed)) expect(consumer.schema.safeParse(value).success).toBe(true);
    }), { numRuns: RUNS });
    expect(seen).toBeGreaterThan(200);
  });
});

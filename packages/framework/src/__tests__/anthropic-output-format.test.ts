import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { z } from "zod";
import { anthropicOutputFormat } from "../llm/anthropic-output-format.js";
import { zodToJsonSchema, zodToWrittenSchema } from "../llm/zod-schema.js";

const formatOf = (schema: z.ZodType) => anthropicOutputFormat(zodToWrittenSchema(schema))?.schema;

/** The translated schema of one field, for the tests that are about a field. */
const fieldOf = (field: z.ZodType) => {
  const properties = formatOf(z.object({ field }))?.properties;
  return (properties as Record<string, unknown> | undefined)?.field;
};

describe("anthropicOutputFormat", () => {
  it.each<[string, z.ZodType, unknown]>([
    ["a string", z.string(), { type: "string" }],
    ["an enum", z.enum(["a", "b"]), { type: "string", enum: ["a", "b"] }],
    ["a literal", z.literal("x"), { type: "string", const: "x" }],
    ["literals of two types", z.literal(["a", 1]), { enum: ["a", 1] }],
    ["null", z.null(), { type: "null" }],
    ["a nullable string", z.string().nullable(), { type: ["string", "null"] }],
    ["a nullable enum", z.enum(["a"]).nullable(), { anyOf: [{ type: "string", enum: ["a"] }, { type: "null" }] }],
    ["an integer, without Zod's safe range", z.int(), { type: "integer" }],
    ["a named format", z.url(), { type: "string", format: "uri" }],
    ["a non-empty array", z.array(z.string()).min(1), { type: "array", items: { type: "string" }, minItems: 1 }],
    ["a default", z.string().default("x"), { type: "string", default: "x" }],
    ["an empty object", z.object({}), { type: "object", properties: {}, additionalProperties: false }],
  ])("expresses %s", (_, field, expected) => {
    expect(fieldOf(field)).toEqual(expected);
  });

  it.each<[string, z.ZodType, unknown]>([
    ["a numeric range", z.number().min(1).max(5), { type: "number", description: "Constraints: minimum: 1, maximum: 5" }],
    [
      "a length, after the author's description",
      z.string().max(3).describe("Country code"),
      { type: "string", description: "Country code\nConstraints: maxLength: 3" },
    ],
    [
      "an array length",
      z.array(z.string()).min(2).max(4),
      { type: "array", items: { type: "string" }, description: "Constraints: minItems: 2, maxItems: 4" },
    ],
    ["a pattern", z.string().regex(/^a+$/), { type: "string", description: 'Constraints: pattern: "^a+$"' }],
    ["a keyword of the author's own", z.string().meta({ tone: "warm" }), { type: "string", description: 'Constraints: tone: "warm"' }],
  ])("tells the model about %s, which the API does not enforce", (_, field, expected) => {
    expect(fieldOf(field)).toEqual(expected);
  });

  // Zod reads the input, so asking for the output type would fail every answer.
  it.each<[string, z.ZodType, unknown]>([
    ["stringbool", z.stringbool(), { type: "string" }],
    ["a transform", z.string().transform((text) => text.length), { type: "string" }],
    ["a pipe to another type", z.string().transform(Number).pipe(z.number()), { type: "string" }],
    ["a default before a transform", z.string().default("x").transform(Number), { type: "string", default: "x" }],
  ])("asks for the input of %s", (_, field, expected) => {
    expect(fieldOf(field)).toEqual(expected);
  });

  it("asks for every field with a default, and closes nested objects", () => {
    const field = z.object({
      a: z.string().default("x"),
      b: z.string().optional(),
      c: z.string(),
      d: z.string().default("x").optional(),
      e: z.string().transform((text): string | undefined => text).pipe(z.string().optional()),
    });
    expect(fieldOf(field)).toMatchObject({ required: ["a", "c", "e"], additionalProperties: false });
  });

  it("enforces a date-time, and says which zone Zod wants", () => {
    expect(fieldOf(z.iso.datetime())).toEqual({
      type: "string",
      format: "date-time",
      description: expect.stringMatching(/^Constraints: pattern: .*\(\?:Z\)/),
    });
  });

  // The API's `time` and `date-time` have a zone, which these must not have.
  it.each([
    ["a time", z.iso.time()],
    ["a local date-time", z.iso.datetime({ local: true })],
  ])("does not enforce %s", (_, field) => {
    expect(fieldOf(field)).toEqual({ type: "string", description: expect.stringContaining("pattern") });
  });

  it("offers the variants of a discriminated union as anyOf", () => {
    const variant = (kind: string) => z.object({ kind: z.literal(kind) });
    const rendered = (kind: string) => ({
      type: "object",
      properties: { kind: { type: "string", const: kind } },
      required: ["kind"],
      additionalProperties: false,
    });
    expect(formatOf(z.discriminatedUnion("kind", [variant("a"), variant("b")]))).toEqual({ anyOf: [rendered("a"), rendered("b")] });
  });

  interface Tree { readonly children: readonly Tree[] }
  const Tree: z.ZodType<Tree> = z.lazy(() => z.object({ children: z.array(Tree) }));

  const inexpressible: readonly [string, z.ZodType][] = [
    ["an untyped value", z.unknown()],
    ["a date", z.date()],
    ["a record", z.record(z.string(), z.number())],
    ["an object with open keys", z.looseObject({ a: z.string() })],
    ["an object with a catchall", z.object({ a: z.string() }).catchall(z.number())],
    ["a tuple", z.tuple([z.string(), z.number()])],
    ["a tuple with a rest", z.tuple([z.string()], z.number())],
    ["a recursive type", Tree],
    ["a value that cannot exist", z.never()],
  ];

  it.each(inexpressible)("does not express %s, at any depth", (_, schema) => {
    expect(formatOf(schema)).toBeUndefined();
    expect(fieldOf(schema)).toBeUndefined();
    expect(fieldOf(z.array(schema))).toBeUndefined();
    expect(fieldOf(z.union([z.string(), schema]))).toBeUndefined();
  });

  it.each<[string, Record<string, unknown>]>([
    ["an enum of objects", { enum: [{ a: 1 }] }],
    ["a const list", { const: [1] }],
    ["a type list with an object", { type: ["object", "null"] }],
    ["a union beside a type", { type: "string", anyOf: [{ type: "string" }] }],
    ["two unions", { anyOf: [{ type: "string" }], oneOf: [{ type: "null" }] }],
    ["an array without items", { type: "array" }],
    ["an object that does not close its keys", { type: "object", properties: {} }],
  ])("does not express %s", (_, jsonSchema) => {
    expect(anthropicOutputFormat(jsonSchema)).toBeUndefined();
  });

  // A Zod schema together with a value that it accepts.
  interface Case { readonly schema: z.ZodType; readonly value: unknown }
  const key = fc.constantFrom("a", "b", "c", "items", "type", "$ref", "not", "minimum");
  const { node } = fc.letrec<{ node: Case }>((tie) => ({
    node: fc.oneof(
      { maxDepth: 4, withCrossShrink: true },
      fc.string({ maxLength: 5 }).map((value): Case => ({ schema: z.string().max(5), value })),
      fc.integer({ min: 0, max: 9 }).map((value): Case => ({ schema: z.int().min(0).max(9), value })),
      fc.constantFrom("x", "y").map((value): Case => ({ schema: z.enum(["x", "y"]), value })),
      fc.boolean().map((value): Case => ({ schema: z.boolean(), value })),
      tie("node").map(({ schema, value }): Case => ({ schema: schema.default(value), value })),
      tie("node").chain(({ schema, value }) =>
        fc.array(fc.constant(value), { maxLength: 3 }).map((values): Case => ({ schema: z.array(schema).max(3), value: values }))),
      fc.tuple(tie("node"), fc.boolean()).map(([{ schema, value }, isNull]): Case => ({ schema: schema.nullable(), value: isNull ? null : value })),
      fc.tuple(tie("node"), tie("node")).map(([left, right]): Case => ({ schema: z.union([left.schema, right.schema]), value: right.value })),
      fc.tuple(fc.dictionary(key, fc.tuple(tie("node"), fc.boolean()), { maxKeys: 4 }), fc.constantFrom(z.object, z.strictObject)).map(([fields, object]): Case => ({
        schema: object(Object.fromEntries(Object.entries(fields).map(([name, [{ schema }, optional]]) => [name, optional ? schema.optional() : schema]))),
        value: Object.fromEntries(Object.entries(fields).filter(([, [, optional]]) => !optional).map(([name, [{ value }]]) => [name, value])),
      })),
    ),
  }));

  it("never rules out a value that the author's schema accepts", async () => {
    await fc.assert(
      fc.property(node, ({ schema, value }) => {
        expect(schema.safeParse(value).success).toBe(true);
        const format = formatOf(schema);
        if (format === undefined) throw new Error("every generated schema is expressible");
        expect(z.fromJSONSchema(format as Parameters<typeof z.fromJSONSchema>[0]).safeParse(value).success).toBe(true);
      }),
    );
  });

  it("keeps the key order of a strict object, which a prompt cache matches", () => {
    const schema = z.strictObject({ a: z.string().default("x") });
    expect(Object.keys(zodToWrittenSchema(schema))).toEqual(Object.keys(zodToJsonSchema(schema)));
  });

  it("asks for the same as Zod's output when the schema converts nothing", async () => {
    await fc.assert(
      fc.property(node, ({ schema }) => {
        expect(JSON.stringify(zodToWrittenSchema(schema))).toBe(JSON.stringify(zodToJsonSchema(schema)));
      }),
    );
  });

  it("leaves an already translated schema as it is", async () => {
    await fc.assert(
      fc.property(node, ({ schema }) => {
        const format = formatOf(schema);
        expect(format).toBeDefined();
        expect(anthropicOutputFormat(format ?? {})?.schema).toEqual(format);
      }),
    );
  });
});

import { afterEach, describe, it, expect } from "bun:test";
import { z } from "zod";
import {
  zodToJsonSchema,
  objectSchemaKeys,
  objectSchemaRequiredKeys,
  withAdditionalPropertiesFalse,
} from "../llm/zod-schema.js";
import { __resetFrameworkLogger, setFrameworkLogger } from "../logger.js";

afterEach(() => __resetFrameworkLogger());

describe("zodToJsonSchema", () => {
  it("strips $schema key from output", () => {
    const schema = z.object({ name: z.string() });
    const result = zodToJsonSchema(schema);
    expect(result).not.toHaveProperty("$schema");
  });

  it("preserves basic object schema structure", () => {
    const schema = z.object({ name: z.string(), age: z.number() });
    const result = zodToJsonSchema(schema);
    expect(result.type).toBe("object");
    expect((result.properties as any).name).toEqual({ type: "string" });
    expect((result.properties as any).age).toEqual({ type: "number" });
  });

  it("handles nested object schemas", () => {
    const schema = z.object({
      user: z.object({ id: z.number(), email: z.string() }),
    });
    const result = zodToJsonSchema(schema);
    const user = (result.properties as any).user;
    expect(user.type).toBe("object");
    expect(user.properties.id).toEqual({ type: "number" });
  });

  it("handles enum schemas", () => {
    const schema = z.object({ status: z.enum(["active", "inactive"]) });
    const result = zodToJsonSchema(schema);
    const status = (result.properties as any).status;
    expect(status.enum ?? status.anyOf).toBeDefined();
  });

  it("handles optional fields", () => {
    const schema = z.object({ name: z.string(), bio: z.string().optional() });
    const result = zodToJsonSchema(schema);
    // required should include name but not bio
    const required = result.required as string[] | undefined;
    if (required) {
      expect(required).toContain("name");
      expect(required).not.toContain("bio");
    }
  });

  it("handles array schemas", () => {
    const schema = z.object({ tags: z.array(z.string()) });
    const result = zodToJsonSchema(schema);
    const tags = (result.properties as any).tags;
    expect(tags.type).toBe("array");
  });
});

describe("object schema introspection failure", () => {
  it("returns null even when the diagnostic logger throws", () => {
    setFrameworkLogger({
      debug() { throw new Error("logger transport failed"); },
      info() {},
      warn() {},
      error() {},
    });
    const schemaLike = { parse() {} };

    expect(objectSchemaKeys(schemaLike)).toBeNull();
    expect(objectSchemaRequiredKeys(schemaLike)).toBeNull();
  });
});

describe("zodToJsonSchema — unrepresentable types (peterstorm/fugue#36, related)", () => {
  it("z.date() renders as an open schema instead of throwing — at ANY nesting depth", () => {
    const schema = z.object({ d: z.date(), rows: z.array(z.object({ at: z.date() })) });
    const result = zodToJsonSchema(schema); // used to throw "Date cannot be represented in JSON Schema"
    expect((result.properties as any).d).toEqual({});
    const items = (result.properties as any).rows.items as { properties: Record<string, unknown> };
    expect(items.properties.at).toEqual({});
  });

  it("objectSchemaKeys still introspects schemas with z.date() columns (no more 'unverifiable')", () => {
    const schema = z.object({ a: z.string(), d: z.date() });
    expect(objectSchemaKeys(schema)).toEqual(["a", "d"]);
    expect(objectSchemaRequiredKeys(schema)).toEqual(["a", "d"]);
  });

  it("schemas without unrepresentable types are rendered exactly as before", () => {
    const schema = z.object({ name: z.string(), n: z.number(), b: z.boolean() });
    const result = zodToJsonSchema(schema);
    expect(result.type).toBe("object");
    expect((result.properties as any).name).toEqual({ type: "string" });
    expect((result.properties as any).n).toEqual({ type: "number" });
    expect((result.properties as any).b).toEqual({ type: "boolean" });
  });
});

/** Every `type: "object"` node reachable through the schema, with its path. */
const objectNodes = (node: unknown, path = "$"): Array<{ path: string; node: Record<string, unknown> }> => {
  if (node === null || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap((item, i) => objectNodes(item, `${path}[${i}]`));
  const record = node as Record<string, unknown>;
  const self = record.type === "object" ? [{ path, node: record }] : [];
  return [...self, ...Object.entries(record).flatMap(([k, v]) => objectNodes(v, `${path}.${k}`))];
};

const leaf = (name: string) => ({ type: "object", properties: { [name]: { type: "string" } } });

describe("withAdditionalPropertiesFalse (Azure strict structured output)", () => {
  // One object reachable through each recursion arm.
  const schema = {
    type: "object",
    properties: {
      nested: leaf("viaProperties"),
      list: { type: "array", items: leaf("viaItems") },
      any: { anyOf: [leaf("viaAnyOf"), { type: "null" }] },
      one: { oneOf: [leaf("viaOneOf")] },
      all: { allOf: [leaf("viaAllOf")] },
      ref: { $ref: "#/$defs/Def" },
    },
    $defs: { Def: leaf("viaDefs") },
    definitions: { Legacy: leaf("viaDefinitions") },
  };

  it("closes every object reached through properties, items, anyOf/oneOf/allOf, $defs and definitions", () => {
    const closed = withAdditionalPropertiesFalse(schema);
    const objects = objectNodes(closed);
    expect(objects).toHaveLength(8); // the root plus one per arm
    for (const { path, node } of objects) {
      expect({ path, additionalProperties: node.additionalProperties }).toEqual({ path, additionalProperties: false });
    }
  });

  it("does not mutate its input", () => {
    const before = JSON.stringify(schema);
    withAdditionalPropertiesFalse(schema);
    expect(JSON.stringify(schema)).toBe(before);
    expect(objectNodes(schema).every(({ node }) => !("additionalProperties" in node))).toBe(true);
  });

  it("closes every object of a rendered Zod schema with nesting, arrays, unions and optionals", () => {
    const zodSchema = z.object({
      a: z.object({ b: z.string() }),
      list: z.array(z.object({ c: z.number() })),
      union: z.union([z.object({ d: z.string() }), z.object({ e: z.boolean() })]),
      maybe: z.object({ f: z.string() }).optional(),
    });
    const objects = objectNodes(withAdditionalPropertiesFalse(zodToJsonSchema(zodSchema)));
    expect(objects.length).toBeGreaterThanOrEqual(6);
    for (const { path, node } of objects) {
      expect({ path, additionalProperties: node.additionalProperties }).toEqual({ path, additionalProperties: false });
    }
  });
});

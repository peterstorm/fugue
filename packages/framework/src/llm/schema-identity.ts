import { z } from "zod";
import { stableHash } from "../shared/hash.js";
import { zodToJsonSchema } from "./zod-schema.js";

/** Stands in for the hash of a schema that JSON Schema rendering throws on. */
const UNRENDERABLE_SCHEMA = "unrenderable";

/** Zod types whose JSON Schema already tells them apart; any other type is tagged by name. */
const RENDERED_TYPES: ReadonlySet<string> = new Set([
  "string", "number", "int", "boolean", "null", "object", "array", "tuple", "union", "intersection",
  "record", "enum", "literal", "template_literal", "optional", "nullable", "nonoptional", "default",
  "prefault", "readonly", "lazy", "pipe", "any", "unknown", "never",
]);

const ANNOTATIONS = ["description", "title", "examples", "deprecated"] as const;

const sortedUnion = (existing: unknown, added: readonly string[]): readonly string[] =>
  [...new Set([...(Array.isArray(existing) ? existing.map(String) : []), ...added])].sort();

type OverrideContext = Parameters<NonNullable<NonNullable<Parameters<typeof z.toJSONSchema>[1]>["override"]>>[0];

/**
 * Reduce one rendered schema to what a stored value must satisfy: annotations
 * go, declaration order goes, and constraints JSON Schema cannot express
 * (dates, refinements, transforms) are tagged by kind. A refinement's body is
 * invisible, so editing one is not detected. Zod's `override` contract is to
 * mutate the object it hands over.
 */
const normalise = ({ zodSchema, jsonSchema }: OverrideContext): void => {
  const json = jsonSchema as Record<string, unknown>;
  for (const key of ANNOTATIONS) delete json[key];
  for (const key of ["required", "enum"] as const) {
    const values = json[key];
    if (Array.isArray(values)) json[key] = [...values].sort();
  }
  const { type, checks } = zodSchema._zod.def;
  if (!RENDERED_TYPES.has(type)) json["x-type"] = sortedUnion(json["x-type"], [type]);
  if (checks !== undefined && checks.length > 0) {
    json["x-checks"] = sortedUnion(json["x-checks"], checks.map((check) => check._zod.def.check));
  }
};

// Zod schemas are immutable, so a schema object's hashes never change.
const memoised = (hash: (schema: z.ZodType) => string): ((schema: z.ZodType) => string) => {
  const known = new WeakMap<z.ZodType, string>();
  return (schema) => {
    const hit = known.get(schema);
    if (hit !== undefined) return hit;
    let value: string;
    try {
      value = hash(schema);
    } catch {
      value = UNRENDERABLE_SCHEMA;
    }
    known.set(schema, value);
    return value;
  };
};

/**
 * Hash of the values a schema accepts and produces. Descriptions and field
 * order do not count, so rewording one never blocks a resume.
 */
export const schemaShapeHash = memoised((schema) =>
  stableHash((["input", "output"] as const).map((io) =>
    z.toJSONSchema(schema, { unrepresentable: "any", io, override: normalise }))));

/** Hash of the JSON Schema sent to a provider, descriptions included. */
export const schemaContractHash = memoised((schema) => stableHash(zodToJsonSchema(schema)));

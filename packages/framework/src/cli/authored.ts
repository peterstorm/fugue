// AuthoredDag: the DAG description an author (human or LLM) writes before code
// exists, carrying intent `DescribedDag` cannot (per-node purpose, field-level
// output specs, routing cases as data). `fugue new --from` turns it into code
// deterministically; `fugue compose` lets an LLM edit only this JSON.
//
// The schema is closed: field types are a fixed union and routing predicates
// are `{ field, equals }` on an enum, with no expression language. The branded
// `AuthoredDag` is produced only by the parse entry points, so a value that
// exists has passed every refinement and is buildable.

import { match, P } from "ts-pattern";
import { z } from "zod";
import { ID_MAX_LENGTH } from "../types/ids.js";
import { FAN_ESTIMATORS } from "../types/fan-scheduling.js";
import { safeErrorMessage } from "../types/safe-error.js";
import {
  FUGUE_BODY_MARKER,
  IDENT,
  JS_RESERVED_WORDS,
  RESERVED_IDENTIFIERS,
  SINGLE_LINE,
  TEMPLATE_OPEN,
  camelCase,
  childLocalName,
  dagLevelIdentifiers,
  generatedIdentifiersFor,
  parseKebab,
  parseKebabIdent,
  type KebabIdent,
} from "./identifiers.js";
import type { Shape } from "./new-templates.js";
import { CONFIDENCE_BUCKET, CONFIDENCE_FIELD } from "./vocabulary.js";

type DeepReadonly<T> =
  T extends string | number | boolean | bigint | symbol | null | undefined ? T
    : T extends (...args: never[]) => unknown ? T
      : T extends readonly unknown[] ? { readonly [Key in keyof T]: DeepReadonly<T[Key]> }
        : T extends object ? { readonly [Key in keyof T]: DeepReadonly<T[Key]> }
          : T;

/**
 * Keeps recursive Zod parsing and freezing below the call-stack ceiling.
 * Cycles (programmatic input only) are refused at the same boundary.
 */
const MAX_AUTHORED_VALUE_DEPTH = 64;

type AuthoredValueWalk =
  | { readonly kind: "enter"; readonly value: unknown; readonly depth: number }
  | { readonly kind: "leave"; readonly value: object };

const authoredValueProblem = (raw: unknown): string | undefined => {
  const active = new WeakSet<object>();
  const pending: AuthoredValueWalk[] = [{ kind: "enter", value: raw, depth: 0 }];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (current.kind === "leave") {
      active.delete(current.value);
      continue;
    }
    if (typeof current.value !== "object" || current.value === null) continue;
    if (current.depth > MAX_AUTHORED_VALUE_DEPTH) {
      return `authored DAG exceeds the maximum supported value depth of ${MAX_AUTHORED_VALUE_DEPTH}`;
    }
    if (active.has(current.value)) return "authored DAG must be an acyclic JSON value";
    active.add(current.value);
    pending.push({ kind: "leave", value: current.value });
    for (const key of Object.keys(current.value)) {
      pending.push({
        kind: "enter",
        value: (current.value as Record<string, unknown>)[key],
        depth: current.depth + 1,
      });
    }
  }
  return undefined;
};

// ---------------------------------------------------------------------------
// Field / schema specs (closed vocabulary)
// ---------------------------------------------------------------------------

// `__proto__` as an object-literal key is a prototype setter, not a property:
// the field would silently vanish from every generated literal while passing
// the gauntlet. There is no safe emission for it.
const FORBIDDEN_FIELD_NAMES: ReadonlySet<string> = new Set(["__proto__"]);
// The free-text refinements below are the schema layer; codegen's comment() /
// promptText() scrubs with the matchers from `identifiers.ts` are the
// defense-in-depth layer (see the rationale there).
const NO_TEMPLATE_OPEN = {
  check: (s: string): boolean => !TEMPLATE_OPEN.test(s),
  message:
    "must not contain '{{' (the runtime prompt-placeholder opener — it would splice runtime input into the generated prompt)",
} as const;
const NO_FUGUE_BODY_MARKER = {
  check: (s: string): boolean => !FUGUE_BODY_MARKER.test(s),
  message:
    "must not contain '@fugue-body' (the integrity-projection marker — it would poison the structural hash of the generated module)",
} as const;

export type FieldType =
  | { readonly kind: "string" }
  | { readonly kind: "number" }
  | { readonly kind: "boolean" }
  | { readonly kind: "enum"; readonly values: readonly string[] }
  | { readonly kind: "array"; readonly element: SchemaSpec };

export interface FieldSpec {
  readonly name: string;
  readonly type: FieldType;
  readonly description?: string | undefined;
}

export interface SchemaSpec {
  readonly fields: readonly FieldSpec[];
}

/** The free-text policy every free-text surface routes through. */
const freeText = () =>
  z
    .string()
    .min(1)
    .regex(SINGLE_LINE, "must be a single line")
    .refine(NO_TEMPLATE_OPEN.check, NO_TEMPLATE_OPEN.message)
    .refine(NO_FUGUE_BODY_MARKER.check, NO_FUGUE_BODY_MARKER.message);

const enumValue = freeText();

// Recursive (arrays of objects); data-only, never executable schema source.
const FieldTypeSchema: z.ZodType<FieldType, FieldType> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("string") }).strict(),
    z.object({ kind: z.literal("number") }).strict(),
    z.object({ kind: z.literal("boolean") }).strict(),
    z.object({ kind: z.literal("enum"), values: z.array(enumValue).min(2).readonly() }).strict(),
    z.object({ kind: z.literal("array"), element: SchemaSpecSchema }).strict(),
  ]),
);

const FieldSpecSchema: z.ZodType<FieldSpec, FieldSpec> = z
  .object({
    name: z
      .string()
      .regex(IDENT, "field name must be a JS identifier")
      .refine((n) => !FORBIDDEN_FIELD_NAMES.has(n), {
        message: "field name '__proto__' is not allowed (object-literal prototype setter — it cannot be emitted as a schema key)",
      }),
    type: FieldTypeSchema,
    description: freeText().optional(),
  })
  .strict()
  .superRefine((f, ctx) => {
    if (f.type.kind !== "enum") return;
    const seen = new Set<string>();
    for (const v of f.type.values) {
      if (seen.has(v)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `field '${f.name}': duplicate enum value '${v}'` });
      }
      seen.add(v);
    }
  });

/** One schema parser serves DAG inputs, node outputs, and recursive array elements. */
const schemaSpec = (missingMessage?: () => string): z.ZodType<SchemaSpec, SchemaSpec> =>
  z
    .object(
      { fields: z.array(FieldSpecSchema).min(1).readonly() },
      missingMessage === undefined
        ? undefined
        : { error: (issue) => (issue.input === undefined ? missingMessage() : undefined) },
    )
    .strict()
    .superRefine((spec, ctx) => {
      const seen = new Set<string>();
      for (const f of spec.fields) {
        if (seen.has(f.name)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate field name '${f.name}'` });
        }
        seen.add(f.name);
      }
    });

const SchemaSpecSchema: z.ZodType<SchemaSpec, SchemaSpec> = schemaSpec();

// ---------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------

/** A string field parsed into a branded value through its smart constructor. */
const brandedStringField = <T>(parse: (s: string) => T | null, message: string) =>
  z.string().transform((s, ctx) => {
    const parsed = parse(s);
    if (parsed === null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message });
      return z.NEVER;
    }
    return parsed;
  });

/** For ids and names that become bare identifiers. */
const kebabIdentField = (message: string) => brandedStringField(parseKebabIdent, message);

/** For values that never become bare identifiers (team, case labels). */
const kebabField = (message: string) => brandedStringField(parseKebab, message);

const kebabIdentRule = (subject: string): string =>
  `${subject} must be kebab-case starting with a letter and at most ${ID_MAX_LENGTH} characters`;

const nodeId = kebabIdentField(kebabIdentRule("node id"));
/** What this node is for — the authoring intent DescribedDag can't carry. */
const nodePurpose = freeText();

/**
 * Zod's default missing-key message names the shape but not the rule; the
 * compose repair loop feeds problems to an LLM, so state which kinds need one.
 */
const requiredOutput = schemaSpec(
  () => `output is required for ${OUTPUT_NODE_KINDS.join("/")} nodes — human-review and map nodes derive/forward output and omit it`,
);

/**
 * A node kind with a required output spec. Generic so each variant keeps its
 * literal `kind`. Human-review (forwards its predecessor) and map (collect
 * derives the schema) are separate variants without `output`.
 */
const outputNode = <K extends string>(kind: K) =>
  z
    .object({
      id: nodeId,
      kind: z.literal(kind),
      purpose: nodePurpose,
      output: requiredOutput,
    })
    .strict();

const outputNodeVariants = [
  outputNode("fetch"),
  outputNode("transform"),
  outputNode("llm"),
  outputNode("source"),
] as const;

const HumanReviewNodeSchema = z
  .object(
    {
      id: nodeId,
      kind: z.literal("human-review"),
      purpose: nodePurpose,
    },
    {
      error: (issue) => {
        if (issue.code !== "unrecognized_keys" || !issue.keys.includes("output")) return undefined;
        const rule =
          "human-review nodes must not declare output (a review gate passes through the reviewed node's schema)";
        const siblings = issue.keys.filter((k) => k !== "output");
        return siblings.length === 0
          ? rule
          : `${rule}; also unrecognized: ${siblings.map((k) => JSON.stringify(k)).join(", ")}`;
      },
    },
  )
  .strict();

const OUTPUT_NODE_KINDS = outputNodeVariants.map((variant) => variant.shape.kind.value);
const ChildNodeSchema = z.discriminatedUnion("kind", outputNodeVariants, {
  error: (issue) => issue.code === "invalid_union"
    ? "mapped child node kind must be fetch/transform/llm/source; nested maps and human-review are unsupported — gather, then review at root level (FR-F1-011)"
    : undefined,
});
export type AuthoredChildNode = DeepReadonly<z.infer<typeof ChildNodeSchema>>;

// ---------------------------------------------------------------------------
// Structure (one variant per DAG shape; mirrors the define* helpers)
// ---------------------------------------------------------------------------

// Shares the node id's lexical rule, so an unresolvable ref like "2fast" gets
// the precise lexical message rather than only the unknown-node refinement.
const nodeRef = kebabIdentField(kebabIdentRule("node reference"));

const RouterCaseSchema = z
  .object({
    label: kebabField("case label must be kebab-case"),
    /** Closed predicate: classifier output `field` equals `equals`. */
    when: z.object({ field: z.string().regex(IDENT), equals: z.string().min(1) }).strict(),
    to: nodeRef,
  })
  .strict();
export type RouterCase = DeepReadonly<z.infer<typeof RouterCaseSchema>>;

const structureSchema = (minimumLinearNodes: number) => z.discriminatedUnion("shape", [
  z.object({ shape: z.literal("linear"), order: z.array(nodeRef).min(minimumLinearNodes) }).strict(),
  z
    .object({
      shape: z.literal("fan-out"),
      source: nodeRef,
      branches: z.array(nodeRef).min(2),
      join: nodeRef.optional(),
    })
    .strict(),
  z
    .object({
      shape: z.literal("diamond"),
      source: nodeRef,
      branches: z.array(nodeRef).min(2),
      join: nodeRef,
    })
    .strict(),
  z
    .object({
      shape: z.literal("router"),
      classifier: nodeRef,
      cases: z.array(RouterCaseSchema).min(1),
      default: nodeRef,
    })
    .strict(),
  z
    .object({
      shape: z.literal("sources"),
      sources: z.array(nodeRef).min(2),
      join: nodeRef,
      assemble: nodeRef,
    })
    .strict(),
]);

const StructureSchema = structureSchema(2);
const ChildStructureSchema = structureSchema(1);
type AuthoredStructure = DeepReadonly<z.infer<typeof StructureSchema>>;

// Compile-time proof that `StructureSchema` covers exactly the canonical
// `Shape` set, in both directions (`.exhaustive()` cannot force coverage): a
// missing variant would make a shape silently un-authorable.
type _StructureCoversShapes = Exclude<Shape, AuthoredStructure["shape"]> extends never ? true : never;
type _StructureNoExtraShapes = Exclude<AuthoredStructure["shape"], Shape> extends never ? true : never;
const _structureCoversShapes: _StructureCoversShapes = true;
const _structureNoExtraShapes: _StructureNoExtraShapes = true;
void _structureCoversShapes;
void _structureNoExtraShapes;

/**
 * Node ids referenced by a structure with the role each plays, in dependency
 * order. The single structural walk: codegen derives its node order from it.
 */
export const structureRefs = (s: AuthoredStructure): ReadonlyArray<readonly [KebabIdent, string]> =>
  match(s)
    .returnType<ReadonlyArray<readonly [KebabIdent, string]>>()
    .with({ shape: "linear" }, (linear) => linear.order.map((id, i) => [id, `order[${i}]`] as const))
    .with({ shape: P.union("fan-out", "diamond") }, (fan) => [
      [fan.source, "source"] as const,
      ...fan.branches.map((id, i) => [id, `branches[${i}]`] as const),
      ...(fan.join !== undefined ? [[fan.join, "join"] as const] : []),
    ])
    .with({ shape: "router" }, (router) => [
      [router.classifier, "classifier"] as const,
      ...router.cases.map((c, i) => [c.to, `cases[${i}].to`] as const),
      [router.default, "default"] as const,
    ])
    .with({ shape: "sources" }, (sources) => [
      ...sources.sources.map((id, i) => [id, `sources[${i}]`] as const),
      [sources.join, "join"] as const,
      [sources.assemble, "assemble"] as const,
    ])
    .exhaustive();

const orderNodesByStructure = <Node extends { readonly id: KebabIdent }>(
  nodes: readonly Node[],
  structure: AuthoredStructure,
): readonly Node[] => {
  const byId = new Map(nodes.map((node) => [node.id, node] as const));
  const ordered = structureRefs(structure).flatMap(([id]) => {
    const node = byId.get(id);
    return node === undefined ? [] : [node];
  });
  return ordered.length === nodes.length ? ordered : nodes;
};

// ---------------------------------------------------------------------------
// Inline mapped children and the collect-only authored map node
// ---------------------------------------------------------------------------

function canonicalFields(spec: SchemaSpec): readonly unknown[] {
  return spec.fields
    .map((field) => ({ name: field.name, type: fieldTypeShape(field.type) }))
    .toSorted((left, right) => left.name.localeCompare(right.name));
}

function fieldTypeShape(type: FieldType): unknown {
  if (type.kind === "array") return { kind: "array", element: canonicalFields(type.element) };
  if (type.kind === "enum") return { kind: "enum", values: [...type.values].sort() };
  return type;
}

const schemaShape = (spec: SchemaSpec): string => JSON.stringify(canonicalFields(spec));

/** The terminal half of the structural walk, shared with codegen's collect config. */
export const terminalRefs = (structure: AuthoredStructure): readonly KebabIdent[] =>
  match(structure)
    .returnType<readonly KebabIdent[]>()
    .with({ shape: "linear" }, (linear) => linear.order.slice(-1))
    .with({ shape: "fan-out" }, (fanOut) => (fanOut.join === undefined ? [] : [fanOut.join]))
    .with({ shape: "diamond" }, (diamond) => [diamond.join])
    .with({ shape: "router" }, (router) => [...router.cases.map((entry) => entry.to), router.default])
    .with({ shape: "sources" }, (sources) => [sources.assemble])
    .exhaustive();

const addGraphReferenceIssues = (
  nodes: readonly { readonly id: KebabIdent }[],
  structure: AuthoredStructure,
  ctx: z.RefinementCtx,
): void => {
  const byId = new Set<KebabIdent>();
  for (const node of nodes) {
    if (byId.has(node.id)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate node id '${node.id}'` });
    }
    byId.add(node.id);
  }

  const referenced = new Map<string, number>();
  for (const [id, role] of structureRefs(structure)) {
    if (!byId.has(id)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `structure ${role} references unknown node '${id}'` });
    }
    referenced.set(id, (referenced.get(id) ?? 0) + 1);
  }
  for (const [id, count] of referenced) {
    if (count > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `node '${id}' is referenced ${count} times in the structure (each node plays exactly one role)`,
      });
    }
  }
  for (const node of nodes) {
    if (!referenced.has(node.id)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `node '${node.id}' is not referenced by the structure` });
    }
  }
};

const addSourceRoleIssues = (
  nodes: readonly { readonly id: KebabIdent; readonly kind: string }[],
  structure: AuthoredStructure,
  ctx: z.RefinementCtx,
): void => {
  const byId = new Map(nodes.map((node) => [node.id, node] as const));
  if (structure.shape === "sources") {
    for (const id of structure.sources) {
      const node = byId.get(id);
      if (node !== undefined && node.kind !== "source") {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `sources entry '${id}' must be kind "source" (got "${node.kind}")` });
      }
    }
    for (const [role, id] of [["join", structure.join], ["assemble", structure.assemble]] as const) {
      if (byId.get(id)?.kind === "source") {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${role} '${id}' must not be a source node` });
      }
    }
    return;
  }
  for (const node of nodes) {
    if (node.kind === "source") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `node '${node.id}' is kind "source" but shape is "${structure.shape}" — source nodes belong to the sources shape`,
      });
    }
  }
};

const addRouterIssues = <Node extends { readonly id: KebabIdent }>(
  nodes: readonly Node[],
  structure: AuthoredStructure,
  outputOf: (node: Node | undefined) => SchemaSpec | undefined,
  ctx: z.RefinementCtx,
): void => {
  if (structure.shape !== "router") return;
  const byId = new Map(nodes.map((node) => [node.id, node] as const));
  const classifierFields = outputOf(byId.get(structure.classifier))?.fields ?? [];
  const labels = new Set<string>();
  const predicates = new Set<string>();
  for (const [index, entry] of structure.cases.entries()) {
    const field = classifierFields.find((candidate) => candidate.name === entry.when.field);
    if (field === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `cases[${index}] predicate field '${entry.when.field}' is not a field of classifier '${structure.classifier}' output` });
    } else if (field.type.kind !== "enum") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `cases[${index}] predicate field '${entry.when.field}' must be an enum (got ${field.type.kind}) — closed routing only` });
    } else if (!field.type.values.includes(entry.when.equals)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `cases[${index}] 'equals: ${entry.when.equals}' is not a value of enum '${entry.when.field}' (${field.type.values.join(", ")})` });
    }
    if (labels.has(entry.label)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `cases[${index}] duplicate label '${entry.label}'` });
    }
    labels.add(entry.label);
    const predicate = `${entry.when.field}\u0000${entry.when.equals}`;
    if (predicates.has(predicate)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `cases[${index}] duplicate predicate {field: '${entry.when.field}', equals: '${entry.when.equals}'} — the case is unreachable` });
    }
    predicates.add(predicate);
  }
};

type IdentifierScope =
  | { readonly kind: "module"; readonly reserved: ReadonlySet<string> }
  | { readonly kind: "mapped-child" };

const addIdentifierIssues = (
  nodes: readonly Parameters<typeof generatedIdentifiersFor>[0][],
  ctx: z.RefinementCtx,
  scope: IdentifierScope,
): void => {
  const identifiers = nodes.map((node) => ({
    node,
    names: generatedIdentifiersFor(node).map((name) =>
      scope.kind === "mapped-child" ? childLocalName(name) : name),
  }));
  for (const { node, names } of identifiers) {
    if (scope.kind !== "module") continue;
    const camel = camelCase(node.id);
    if (JS_RESERVED_WORDS.has(camel)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `node id '${node.id}' is reserved (camelCases to the JS reserved word '${camel}')` });
    }
    for (const name of names) {
      if (scope.reserved.has(name)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `node id '${node.id}' is reserved (generated identifier '${name}' collides with a generated or imported identifier)` });
      }
    }
  }
  for (let leftIndex = 0; leftIndex < identifiers.length; leftIndex++) {
    for (let rightIndex = leftIndex + 1; rightIndex < identifiers.length; rightIndex++) {
      const left = identifiers[leftIndex]!;
      const right = identifiers[rightIndex]!;
      if (left.node.id === right.node.id) continue;
      const shared = left.names.filter((name) => right.names.includes(name));
      if (shared.length > 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `node ids '${left.node.id}' and '${right.node.id}' generate colliding identifier(s): ${shared.join(", ")}` });
      }
    }
  }
};

const childNodeOutputSpec = (node: AuthoredChildNode): SchemaSpec =>
  node.kind === "llm" && !node.output.fields.some((field) => field.name === "confidence")
    ? { fields: [...node.output.fields, CONFIDENCE_FIELD] }
    : node.output;

const addLlmConfidenceIssue = (
  node: { readonly id: string; readonly output: SchemaSpec },
  ctx: z.RefinementCtx,
  guidance = "",
): void => {
  const confidence = node.output.fields.find((field) => field.name === "confidence");
  if (confidence === undefined) return;
  const valid = confidence.type.kind === "enum" &&
    confidence.type.values.length === CONFIDENCE_BUCKET.length &&
    confidence.type.values.every((value, index) => value === CONFIDENCE_BUCKET[index]);
  if (!valid) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `llm node '${node.id}' output field 'confidence' must be exactly {"kind":"enum","values":${JSON.stringify(CONFIDENCE_BUCKET)}}${guidance}`,
    });
  }
};

const ChildDagSchema = z
  .object({
    id: kebabIdentField(kebabIdentRule("child DAG id")),
    nodes: z.array(ChildNodeSchema).min(1).readonly(),
    structure: ChildStructureSchema,
  })
  .strict()
  .superRefine((child, ctx) => {
    addGraphReferenceIssues(child.nodes, child.structure, ctx);
    addSourceRoleIssues(child.nodes, child.structure, ctx);
    addRouterIssues(child.nodes, child.structure, (node) => node?.output, ctx);
    addIdentifierIssues(child.nodes, ctx, { kind: "mapped-child" });
    for (const node of child.nodes) {
      if (node.kind === "llm") addLlmConfidenceIssue(node, ctx);
    }
    if (child.structure.shape === "fan-out" && child.structure.join === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "mapped child fan-out requires a join so one child output schema is statically knowable" });
    }
    const byId = new Map(child.nodes.map((node) => [node.id, node] as const));
    const terminals = terminalRefs(child.structure).flatMap((id) => {
      const node = byId.get(id);
      return node === undefined ? [] : [node];
    });
    const expected = terminals[0] === undefined ? undefined : childNodeOutputSpec(terminals[0]);
    if (expected !== undefined) {
      const expectedShape = schemaShape(expected);
      for (const terminal of terminals.slice(1)) {
        if (schemaShape(childNodeOutputSpec(terminal)) !== expectedShape) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `mapped child terminal '${terminal.id}' output must match terminal '${terminals[0]!.id}' field names and types`,
          });
        }
      }
    }
  })
  .transform((child) => ({
    ...child,
    nodes: orderNodesByStructure(child.nodes, child.structure),
  }));

export type AuthoredChildDag = DeepReadonly<z.infer<typeof ChildDagSchema>>;

export const childOutputSpec = (child: AuthoredChildDag): SchemaSpec => {
  const terminal = terminalRefs(child.structure)[0];
  const node = terminal === undefined ? undefined : child.nodes.find((candidate) => candidate.id === terminal);
  if (node === undefined) {
    throw new Error(`authored map invariant: child '${child.id}' has no terminal output`);
  }
  return childNodeOutputSpec(node);
};

const GatherSchema = z.object({
  kind: z.literal("collect"),
  field: z
    .string()
    .regex(IDENT, "gather field must be a JS identifier")
    .refine((field) => !FORBIDDEN_FIELD_NAMES.has(field), "gather field '__proto__' is not allowed"),
}).strict();

/**
 * AS-029 / AS-051: scheduling problems name the invalid value, not just the
 * rule. `safeErrorMessage` covers values with no JSON form.
 */
const renderSchedulingValue = (value: unknown): string => {
  const json = JSON.stringify(value);
  return json === undefined ? safeErrorMessage(value) : json;
};

const schedulingProblem = (field: "childConcurrency" | "estimator") => {
  const expected = field === "childConcurrency"
    ? "a positive safe integer"
    : `one of ${FAN_ESTIMATORS.join(", ")}`;
  return (issue: { readonly input?: unknown }): string =>
    `${field} must be ${expected}, got ${renderSchedulingValue(issue.input)}`;
};

/**
 * Authored fan scheduling (AD-8). The domains mirror `parseFanScheduling`; the
 * constructors in `nodes/map.ts` remain the parse authority and re-refuse
 * anything forged past this schema.
 */
const childConcurrencyField = z
  .number({ error: schedulingProblem("childConcurrency") })
  .int({ error: schedulingProblem("childConcurrency") })
  .positive({ error: schedulingProblem("childConcurrency") })
  .max(Number.MAX_SAFE_INTEGER, { error: schedulingProblem("childConcurrency") })
  .optional();
const estimatorField = z
  .enum(FAN_ESTIMATORS, { error: schedulingProblem("estimator") })
  .optional();

const MapNodeSchema = z
  .object(
    {
      id: nodeId,
      kind: z.literal("map"),
      purpose: nodePurpose,
      widthFrom: z
        .string()
        .regex(IDENT, "widthFrom must be one field reference (a JS identifier)")
        .refine((field) => !FORBIDDEN_FIELD_NAMES.has(field), "widthFrom '__proto__' is not allowed"),
      maxWidth: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      childConcurrency: childConcurrencyField,
      estimator: estimatorField,
      child: ChildDagSchema,
      gather: GatherSchema,
    },
    {
      error: (issue) =>
        issue.code === "unrecognized_keys" && issue.keys.includes("output")
          ? "map nodes must not declare output; the collect gather derives it from the child output"
          : undefined,
    },
  )
  .strict();

// Array order fixes the kind order in the `node kind must be one of …`
// message (pinned by tests).
const authoredNodeVariants = [
  outputNode("fetch"),
  outputNode("transform"),
  outputNode("llm"),
  HumanReviewNodeSchema,
  outputNode("source"),
  MapNodeSchema,
] as const;
const NODE_KINDS = authoredNodeVariants.map((variant) => variant.shape.kind.value);
const KIND_LIST = NODE_KINDS.map((kind) => JSON.stringify(kind)).join("|");
const AuthoredNodeSchema = z.discriminatedUnion("kind", authoredNodeVariants, {
  error: (issue) => issue.code === "invalid_union" ? `node kind must be one of ${KIND_LIST}` : undefined,
});
export type AuthoredNode = DeepReadonly<z.infer<typeof AuthoredNodeSchema>>;
export type AuthoredMapNode = Extract<AuthoredNode, { readonly kind: "map" }>;

export const mapOutputSpec = (node: AuthoredMapNode): SchemaSpec => ({
  fields: [{
    name: node.gather.field,
    type: { kind: "array", element: childOutputSpec(node.child) },
  }],
});

const outputSpecOf = (node: AuthoredNode | undefined): SchemaSpec | undefined => {
  if (node === undefined || node.kind === "human-review") return undefined;
  return node.kind === "map" ? mapOutputSpec(node) : node.output;
};

const directInputSpec = (
  dag: { readonly input: SchemaSpec; readonly nodes: readonly AuthoredNode[]; readonly structure: AuthoredStructure },
  id: KebabIdent,
): SchemaSpec | undefined => {
  const byId = new Map(dag.nodes.map((node) => [node.id, node] as const));
  return match(dag.structure)
    .returnType<SchemaSpec | undefined>()
    .with({ shape: "linear" }, ({ order }) => {
      const index = order.indexOf(id);
      if (index === 0) return dag.input;
      // Nearest field-producing predecessor (human-review gates are passthroughs).
      const producing = order
        .slice(0, Math.max(index, 0))
        .map((predecessorId) => outputSpecOf(byId.get(predecessorId)))
        .findLast((spec) => spec !== undefined);
      return producing ?? dag.input;
    })
    .with({ shape: P.union("fan-out", "diamond") }, (fan) => {
      if (id === fan.source) return dag.input;
      if (fan.branches.includes(id)) return outputSpecOf(byId.get(fan.source));
      return undefined;
    })
    .with({ shape: "router" }, (router) =>
      id === router.classifier ? dag.input : outputSpecOf(byId.get(router.classifier)))
    .with({ shape: "sources" }, () => undefined)
    .exhaustive();
};

/** Item schema selected by a parsed map's direct array-field reference. */
export const mapItemSpec = (
  dag: { readonly input: SchemaSpec; readonly nodes: readonly AuthoredNode[]; readonly structure: AuthoredStructure },
  node: AuthoredMapNode,
): SchemaSpec => {
  const input = directInputSpec(dag, node.id);
  const field = input?.fields.find((candidate) => candidate.name === node.widthFrom);
  if (field?.type.kind !== "array") {
    throw new Error(`authored map invariant: '${node.id}.${node.widthFrom}' is not an array input`);
  }
  return field.type.element;
};

// ---------------------------------------------------------------------------
// The AuthoredDag
// ---------------------------------------------------------------------------

/** Recursively freeze the parser-owned data graph before issuing its brand. */
const deepFreezeOwned = <T>(value: T): DeepReadonly<T> => {
  if (typeof value !== "object" || value === null) return value as DeepReadonly<T>;
  for (const key of Reflect.ownKeys(value)) {
    deepFreezeOwned((value as Record<PropertyKey, unknown>)[key]);
  }
  return Object.freeze(value) as DeepReadonly<T>;
};

const BaseAuthoredDagSchema = z
  .object({
    fugueAuthored: z.literal(1),
    name: kebabIdentField(kebabIdentRule("name")),
    team: kebabField("team must be kebab-case"),
    description: freeText(),
    input: SchemaSpecSchema,
    nodes: z.array(AuthoredNodeSchema).min(1),
    structure: StructureSchema,
  })
  .strict();

const AuthoredDagSchema = BaseAuthoredDagSchema.superRefine((dag, ctx) => {
  const moduleReserved = new Set([...RESERVED_IDENTIFIERS, ...dagLevelIdentifiers(dag.name)]);
  addIdentifierIssues(dag.nodes, ctx, { kind: "module", reserved: moduleReserved });

  const s = dag.structure;
  addGraphReferenceIssues(dag.nodes, s, ctx);
  addSourceRoleIssues(dag.nodes, s, ctx);

  // Codegen injects the CONFIDENCE_BUCKET enum when absent; an explicit field
  // must match it or it clashes with the bucketed-confidence channel.
  for (const node of dag.nodes) {
    if (node.kind === "llm") {
      addLlmConfidenceIssue(
        node,
        ctx,
        " (the framework's bucketed confidence) — or omit it and let codegen inject it",
      );
    }
  }

  // Human-review gates: linear only (matches `fugue new --review`), never first.
  for (const n of dag.nodes) {
    if (n.kind !== "human-review") continue;
    if (s.shape !== "linear") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `human-review node '${n.id}' requires shape "linear" (gate other shapes by hand with withHumanReview)` });
    } else if (s.order[0] === n.id) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `human-review node '${n.id}' cannot be the first node (it reviews a predecessor's output)` });
    }
  }

  // A human-review classifier has no output, so it reports the missing-field problem.
  addRouterIssues(dag.nodes, s, outputSpecOf, ctx);

  for (const [index, node] of dag.nodes.entries()) {
    if (node.kind !== "map") continue;
    const input = directInputSpec(dag, node.id);
    if (input === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["nodes", index, "widthFrom"],
        message: `map node '${node.id}' is in a fan-in/source role without a directly addressable input field`,
      });
      continue;
    }
    const field = input.fields.find((candidate) => candidate.name === node.widthFrom);
    if (field === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["nodes", index, "widthFrom"],
        message: `'${node.widthFrom}' is not a field of map node '${node.id}' input`,
      });
    } else if (field.type.kind !== "array") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["nodes", index, "widthFrom"],
        message: `'${node.widthFrom}' must reference an array field (got ${field.type.kind})`,
      });
    }
  }
})
  // Canonicalize node order to the structure's dependency order, so files
  // differing only in `nodes` order generate byte-identical scaffolds. After
  // the refinements every node is referenced exactly once (a bijection).
  .transform((dag) => ({
    ...dag,
    nodes: orderNodesByStructure(dag.nodes, dag.structure),
  }))
  .transform(deepFreezeOwned)
  .brand<"AuthoredDag">();

/** Branded and deeply frozen; issued only by the parse entry points. */
export type AuthoredDag = z.infer<typeof AuthoredDagSchema>;
/** The unbranded wire shape an author writes before parsing. */
export type AuthoredDagInput = z.input<typeof AuthoredDagSchema>;

// ---------------------------------------------------------------------------
// Parse entry points
// ---------------------------------------------------------------------------

type AuthoredParseResult =
  | { readonly ok: true; readonly dag: AuthoredDag }
  | { readonly ok: false; readonly problems: readonly string[] };

const issuesToProblems = (issues: readonly z.ZodIssue[]): string[] =>
  issues.map((i) => (i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message));

export const parseAuthoredDag = (raw: unknown): AuthoredParseResult => {
  try {
    const valueProblem = authoredValueProblem(raw);
    if (valueProblem !== undefined) return { ok: false, problems: [valueProblem] };
    const parsed = AuthoredDagSchema.safeParse(raw);
    if (parsed.success) return { ok: true, dag: parsed.data };
    return { ok: false, problems: issuesToProblems(parsed.error.issues) };
  } catch (cause) {
    return { ok: false, problems: [`invalid authored DAG: ${safeErrorMessage(cause)}`] };
  }
};

export const parseAuthoredDagJson = (json: string): AuthoredParseResult => {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (e) {
    return { ok: false, problems: [`invalid JSON: ${e instanceof Error ? e.message : String(e)}`] };
  }
  return parseAuthoredDag(raw);
};

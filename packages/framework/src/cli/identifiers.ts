// Generated-identifier accounting for the AuthoredDag pipeline.
//
// Owns the lexical rules, the JS reserved words and the name constructors for
// every identifier `authored-codegen` emits. The collision accounting is built
// from the same constructors, so `authored.ts` can reject collisions at parse
// time with a precise message instead of a gauntlet SyntaxError.
//
// Pure and import-free apart from `ID_MAX_LENGTH`; other cli modules depend on
// this one, never the reverse.

import { ID_MAX_LENGTH } from "../types/ids.js";

// ---------------------------------------------------------------------------
// Lexical rules
// ---------------------------------------------------------------------------

/** kebab-case: a valid DAG id / directory segment; `team` and case labels. */
export const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * KEBAB starting with a letter. Node ids and DAG names become JS identifiers,
 * and `2fast` camelCases to an invalid one.
 */
export const KEBAB_IDENT = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** A valid JS identifier, so codegen can emit dotted field access. */
export const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

// ---------------------------------------------------------------------------
// Branded lexical types: the `parse*` constructors are the only producers.
// ---------------------------------------------------------------------------

export type Kebab = string & { readonly __brand: "Kebab" };

/** A length-bounded `KEBAB_IDENT`: safe for the name constructors and DagId/NodeId. */
export type KebabIdent = string & { readonly __brand: "KebabIdent" };

export const parseKebab = (raw: string): Kebab | null =>
  KEBAB.test(raw) ? (raw as Kebab) : null;

export const parseKebabIdent = (raw: string): KebabIdent | null =>
  raw.length <= ID_MAX_LENGTH && KEBAB_IDENT.test(raw) ? (raw as KebabIdent) : null;

/**
 * The full ECMAScript LineTerminator set (`\r`, `\n`, U+2028, U+2029). All four
 * end a `//` comment, so free text codegen puts in a comment must exclude
 * exactly this set or it could break out into code position. Shared by the
 * schema rejection (`SINGLE_LINE`) and the emission-site scrub.
 */
const LINE_TERMINATOR_CLASS = "\\r\\n\\u2028\\u2029";

/** Non-empty free text with no JS line terminator. */
export const SINGLE_LINE = new RegExp(`^[^${LINE_TERMINATOR_CLASS}]+$`);

// The global matchers below are only used with `String.replace`, which ignores
// `lastIndex`, so sharing them is safe.

/** Runs of JS line terminators, for codegen's comment() scrub. */
export const LINE_TERMINATORS = new RegExp(`[${LINE_TERMINATOR_CLASS}]+`, "g");

/**
 * The `{{` prompt-placeholder opener. `interpolatePrompt` substitutes any
 * `{{field}}` matching a buildInput var, so authored text spliced into a prompt
 * body must never contain `{{` (the gauntlet never renders prompts).
 */
export const TEMPLATE_OPEN = /\{\{/;

/**
 * Scrub matcher. A lookahead keeps the second brace in scan: replacing the
 * literal pair re-creates `{{` from odd runs (`{{{x}}` → `{ {{x}}`), while
 * the lookahead scrub is idempotent.
 */
export const TEMPLATE_OPENERS = /\{(?=\{)/g;

/**
 * The integrity-marker token. `structuralProjection` collapses everything
 * between `// @fugue-body-start` and `-end` before hashing, so free text in a
 * `//` comment must never carry it: a fake START would exclude structure from
 * the hash (fail-open), a fake END would break the hash once a body is
 * implemented (fail-closed). The matchers and codegen's region delimiters all
 * derive from this one literal.
 */
export const FUGUE_BODY_TOKEN = "@fugue-body";

export const FUGUE_BODY_MARKER = new RegExp(FUGUE_BODY_TOKEN);

/**
 * Matches the token's leading `@`; the scrub replaces it with a full-width `＠`
 * (U+FF20) so the token stays legible but no longer parses as a marker.
 */
export const FUGUE_BODY_MARKERS = new RegExp(
  `${FUGUE_BODY_TOKEN[0]}(?=${FUGUE_BODY_TOKEN.slice(1)})`,
  "g",
);

// Reserved-word safety is a separate parse invariant (`JS_RESERVED_WORDS`):
// `default` is a valid `KebabIdent` but not a valid binding.
const pascalCase = (kebab: KebabIdent): string =>
  kebab
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");

export const camelCase = (kebab: KebabIdent): string => {
  const pascal = pascalCase(kebab);
  return pascal.charAt(0).toLowerCase() + pascal.slice(1);
};

/**
 * ECMAScript reserved words, plus the strict-mode set (generated modules are
 * strict, which forbids `eval`/`arguments` as bindings) and literal keywords.
 */
export const JS_RESERVED_WORDS: ReadonlySet<string> = new Set([
  "default", "case", "new", "class", "function", "return", "const", "let",
  "var", "if", "else", "for", "while", "do", "switch", "break", "continue",
  "throw", "try", "catch", "finally", "void", "typeof", "instanceof", "in",
  "of", "delete", "yield", "await", "async", "static", "super", "this",
  "null", "true", "false", "enum", "export", "import", "extends",
  "implements", "interface", "package", "private", "protected", "public",
  "with", "debugger", "eval", "arguments",
]);

// ---------------------------------------------------------------------------
// Name constructors: the single source for every identifier codegen emits.
// ---------------------------------------------------------------------------

/** `fetch-record` → FetchRecordSchema. */
export const schemaConstName = (id: KebabIdent): string => `${pascalCase(id)}Schema`;

/** `merge` → MergeFanIn. Claimed for every node, emitted only for keyed fan-in roles. */
export const fanInConstName = (id: KebabIdent): string => `${pascalCase(id)}FanIn`;

/** LLM node factory (the injectable model seam): `summarize` → `createSummarize`. */
export const llmFactoryName = (id: KebabIdent): string => `create${pascalCase(id)}`;

const nodeConstName = (id: KebabIdent): string => camelCase(id);

/** Factory enclosing an authored map's inline child declarations. */
const mapFactoryName = (id: KebabIdent): string => `create${pascalCase(id)}Map`;

/** Child-local bindings use a prefix outside KEBAB_IDENT, so authored ids cannot collide. */
const CHILD_LOCAL_PREFIX = "$child_";
export const CHILD_MODEL_NAME = "$childModel";
export const childLocalName = (generatedName: string): string =>
  `${CHILD_LOCAL_PREFIX}${generatedName}`;

/**
 * `summarize` → summarizeNode. Never bound by current codegen; claimed so an
 * llm id foo cannot collide with a sibling foo-node if it ever is.
 */
const llmNodeRefName = (id: KebabIdent): string => `${camelCase(id)}Node`;

/** The identifier a node contributes to collision accounting. */
export const nodeRefName = (id: KebabIdent, kind: AuthoredNodeKind): string => {
  if (kind === "llm") return llmNodeRefName(id);
  if (kind === "map") return mapFactoryName(id);
  return nodeConstName(id);
};

/** lead-opener → createLeadOpenerDag (llm scaffolds). */
export const dagFactoryName = (dagName: KebabIdent): string => `create${pascalCase(dagName)}Dag`;

/** lead-opener → LeadOpenerDagOpts (llm scaffolds). */
export const dagOptsInterfaceName = (dagName: KebabIdent): string => `${pascalCase(dagName)}DagOpts`;

export const INPUT_SCHEMA_NAME = "InputSchema";
export const DEFAULT_MODEL_NAME = "DEFAULT_MODEL";
/** The dag binding non-llm scaffolds declare (`const dag = define…`). */
export const DAG_CONST_NAME = "dag";
/** The `DagRegistration` const every scaffold declares and default-exports. */
export const REGISTRATION_CONST_NAME = "registration";

// ---------------------------------------------------------------------------
// Import names `buildImports` can emit, shared with the reserved accounting.
// ---------------------------------------------------------------------------

/** Node kind → framework factory import name. */
export const NODE_FACTORY_NAME = {
  fetch: "createFetchNode",
  transform: "createTransformNode",
  llm: "createLlmNode",
  "human-review": "createHumanReviewNode",
  source: "createSourceNode",
  map: "createCollectMapNode",
} as const;

export type AuthoredNodeKind = keyof typeof NODE_FACTORY_NAME;

/** DAG shape → `define*` helper; `types.ts` checks it is exhaustive over `Shape`. */
export const SHAPE_HELPER_NAME = {
  linear: "defineLinearDag",
  "fan-out": "defineFanOut",
  diamond: "defineDiamond",
  router: "defineRouter",
  sources: "defineSources",
} as const;

/**
 * Framework namespace for generated nodes (`$` is outside KEBAB_IDENT). Body
 * authors use it for `ok`, `err` and `frameworkError` without editing the
 * integrity-hashed imports.
 */
export const FRAMEWORK_NAMESPACE_NAME = "$fugue";

/**
 * Fixed-spelling imports. Emission is gated per name; reservation is
 * unconditional so a later refinement cannot collide with an accepted parse.
 */
export const FIXED_IMPORT_NAME = {
  zod: "z",
  confidence: "confidence",
  llmNodeDefType: "LlmNodeDef",
  dagRegistrationType: "DagRegistration",
} as const;

/** Identifiers the generated `dag.ts` imports or declares regardless of node ids. */
export const RESERVED_IDENTIFIERS: ReadonlySet<string> = new Set([
  DAG_CONST_NAME,
  // Claimed defensively: node bodies bind `input` parameters.
  "input",
  // The llm dag-factory's parameter; the structure expression is evaluated in
  // its scope, so a node `opts` would be shadowed and fail opaquely.
  "opts",
  REGISTRATION_CONST_NAME,
  FRAMEWORK_NAMESPACE_NAME,
  ...Object.values(FIXED_IMPORT_NAME),
  ...Object.values(NODE_FACTORY_NAME),
  ...Object.values(SHAPE_HELPER_NAME),
]);

// ---------------------------------------------------------------------------
// Collision accounting
// ---------------------------------------------------------------------------

interface IdentifierSource {
  readonly id: KebabIdent;
  readonly kind: AuthoredNodeKind;
}

/**
 * Conservative superset of identifiers codegen may emit for a node: entries
 * stay claimed even when the current kind or role does not emit them, so a
 * later refinement cannot introduce a collision the schema already accepted.
 */
export const generatedIdentifiersFor = (node: IdentifierSource): readonly string[] => [
  nodeConstName(node.id),
  ...(node.kind === "llm" ? [llmNodeRefName(node.id), llmFactoryName(node.id)] : []),
  ...(node.kind === "map" ? [mapFactoryName(node.id)] : []),
  schemaConstName(node.id),
  fanInConstName(node.id),
];

/** DAG-level identifiers, claimed unconditionally (llm-only ones included). */
export const dagLevelIdentifiers = (dagName: KebabIdent): readonly string[] => [
  INPUT_SCHEMA_NAME,
  DEFAULT_MODEL_NAME,
  dagFactoryName(dagName),
  dagOptsInterfaceName(dagName),
];

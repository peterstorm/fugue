// AuthoredDag → code. Pure string builders that emit a `dag.ts` plus one
// prompt file per LLM node, with no LLM involvement: `fugue compose` only
// edits the AuthoredDag JSON and this module is the deterministic half.
//
// Unlike the teaching templates in `new-templates.ts`, this generator emits
// fail-closed bodies and prompts derived from `purpose`. Both share the idiom
// surface: names come from `identifiers.ts`, llm-factory boilerplate from
// `new-templates.ts`.
//
// Node input schemas are derived from the topology, not authored:
//   linear    — node i consumes node i-1's output (first consumes the input)
//   fan-out/  — source consumes the input; branches consume the source;
//   diamond     the join consumes a fan-in keyed by branch ids
//   router    — classifier consumes the input; handlers consume its output
//   sources   — sources consume nothing; join consumes a fan-in keyed by
//               source ids; assemble consumes { join, $input }

import { createHash } from "node:crypto";
import { match, P } from "ts-pattern";
import { mapItemSpec, mapOutputSpec, structureRefs, terminalRefs } from "./authored.js";
import type {
  AuthoredChildDag,
  AuthoredChildNode,
  AuthoredDag,
  AuthoredMapNode,
  AuthoredNode,
  FieldType,
  SchemaSpec,
} from "./authored.js";
import {
  llmConfidenceReturn,
  llmDagFactoryOpen,
  llmFactoryPreamble,
  registration,
  type PromptFile,
  type TemplateCtx,
} from "./new-templates.js";
import {
  CHILD_MODEL_NAME,
  DAG_CONST_NAME,
  DEFAULT_MODEL_NAME,
  FIXED_IMPORT_NAME,
  FRAMEWORK_NAMESPACE_NAME,
  FUGUE_BODY_MARKERS,
  FUGUE_BODY_TOKEN,
  IDENT,
  INPUT_SCHEMA_NAME,
  LINE_TERMINATORS,
  TEMPLATE_OPENERS,
  NODE_FACTORY_NAME,
  SHAPE_HELPER_NAME,
  childLocalName,
  dagFactoryName,
  fanInConstName,
  llmFactoryName,
  nodeRefName,
  schemaConstName,
  type KebabIdent,
} from "./identifiers.js";
import { CONFIDENCE_FIELD } from "./vocabulary.js";

type LlmNode = Extract<AuthoredNode, { kind: "llm" }>;

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

const key = (name: string): string => (IDENT.test(name) ? name : JSON.stringify(name));

/**
 * Every free-text interpolation into a `//` comment goes through here: the
 * emission-site defense-in-depth behind the schema, scrubbing line terminators
 * and neutering the `@fugue-body` token (see `identifiers.ts`).
 */
const comment = (text: string): string =>
  text.replace(LINE_TERMINATORS, " ").replace(FUGUE_BODY_MARKERS, "＠");

/**
 * Every free-text interpolation into a prompt body goes through here: scrubs
 * `{{` openers (see `TEMPLATE_OPENERS`) and, since the same text also reaches
 * comments, the `@fugue-body` token.
 */
const promptText = (text: string): string =>
  text.replace(TEMPLATE_OPENERS, "{ ").replace(FUGUE_BODY_MARKERS, "＠");

function zodExpr(type: FieldType): string {
  return match(type)
    .with({ kind: "string" }, () => "z.string()")
    .with({ kind: "number" }, () => "z.number()")
    .with({ kind: "boolean" }, () => "z.boolean()")
    .with({ kind: "enum" }, (entry) => `z.enum([${entry.values.map((value) => JSON.stringify(value)).join(", ")}])`)
    .with({ kind: "array" }, (entry) => `z.array(${schemaExpr(entry.element)})`)
    .exhaustive();
}

function schemaExpr(spec: SchemaSpec, indent = ""): string {
  const fields = spec.fields
    .map((field) => `${indent}  ${key(field.name)}: ${zodExpr(field.type)},${field.description ? ` // ${comment(field.description)}` : ""}`)
    .join("\n");
  return `z.object({\n${fields}\n${indent}})`;
}

/** LLM node outputs always carry bucketed confidence. */
const withConfidence = (spec: SchemaSpec): SchemaSpec =>
  spec.fields.some((f) => f.name === "confidence")
    ? spec
    : { fields: [...spec.fields, CONFIDENCE_FIELD] };

const schemaConst = (name: string, spec: SchemaSpec): string =>
  `const ${name} = ${schemaExpr(spec)};`;

const BODY_NODE_KINDS: ReadonlySet<AuthoredNode["kind"]> = new Set([
  "fetch",
  "source",
  "transform",
]);

/**
 * Executable-body factories go through the framework namespace, so the
 * namespace import stays live after every body is replaced.
 */
const nodeFactory = (kind: AuthoredNode["kind"]): string =>
  BODY_NODE_KINDS.has(kind)
    ? `${FRAMEWORK_NAMESPACE_NAME}.${NODE_FACTORY_NAME[kind]}`
    : NODE_FACTORY_NAME[kind];

const unimplementedBody = (node: AuthoredNode): string =>
  `${FRAMEWORK_NAMESPACE_NAME}.err(${FRAMEWORK_NAMESPACE_NAME}.frameworkError.validation(${JSON.stringify(node.id)}, ${JSON.stringify(`generated body for '${node.id}' is unimplemented`)}, "body"))`;

// ---------------------------------------------------------------------------
// Per-node code
// ---------------------------------------------------------------------------

interface NodePlan {
  readonly node: AuthoredNode;
  readonly outName: string;
  /** LLM nodes get confidence injected; `null` exactly for human-review (a typed passthrough). */
  readonly outSpec: SchemaSpec | null;
  /** Input schema expression, set by wiring; null for source nodes. */
  readonly inExpr: string | null;
  readonly ref: string;
  /** Factory binding for LLM nodes; null for every other kind. */
  readonly llmFactory: string | null;
  readonly needsModel: boolean;
}

type ChildNodePlan = Omit<NodePlan, "node" | "outSpec"> & Readonly<{
  readonly node: AuthoredChildNode;
  readonly outSpec: SchemaSpec;
}>;

const purposeComment = (node: AuthoredNode): string => `// ${node.id} — ${comment(node.purpose)}`;

// ---------------------------------------------------------------------------
// Integrity: structure is machine-owned, placeholder bodies are yours
// ---------------------------------------------------------------------------

/**
 * Markers delimiting a human-owned placeholder body (fetch / source /
 * transform only) inside machine-generated code. `structuralProjection`
 * collapses each region, so the integrity hash covers the structure but not
 * the body the author is told to implement.
 *
 * Cross-repo coupling: loom's `fugue-generated-integrity` engine rule
 * (loom/engine src/linter/programmatic/fugue-generated-integrity.ts) depends
 * byte-for-byte on all four of:
 *   1. the banner line `// @fugue-integrity sha256:<64-hex>` (lowercase hex,
 *      own line, stamped by `stampGenerated`);
 *   2. a comment-only prelude: every line above the banner is blank or `//`
 *      (the rule fails closed on code above it, which would escape the hash);
 *   3. these two marker strings, exactly;
 *   4. the collapse rule: sha256 over the projection of everything after the
 *      banner line, utf-8, hex.
 * Neither repo imports the other; drift in any of the four silently breaks
 * loom's wave-gate verification.
 */
export const FUGUE_BODY_START = `// ${FUGUE_BODY_TOKEN}-start`;
export const FUGUE_BODY_END = `// ${FUGUE_BODY_TOKEN}-end`;

/**
 * Each body region collapses to one marker: region count and order stay in
 * the hash, contents are free. A body carrying the literal end marker fails
 * closed (the lazy match ends early and the tail is hashed). Wrapping edited
 * structure in fake markers is fail-open, but outside the accidental-edit
 * threat model this targets.
 */
export const structuralProjection = (body: string): string =>
  body.replace(
    new RegExp(`${FUGUE_BODY_START}[\\s\\S]*?${FUGUE_BODY_END}`, "g"),
    FUGUE_BODY_START,
  );

/**
 * Stamp generated code with the integrity contract above. Regeneration still
 * replaces implemented bodies, so overwriting a non-empty directory needs
 * `--force`.
 */
export const stampGenerated = (body: string): string => {
  const hash = createHash("sha256").update(structuralProjection(body), "utf-8").digest("hex");
  return (
    "// @generated by `fugue new --from` / `fugue compose` — regenerate structure from dag.authored.json;\n" +
    "// implement only the @fugue-body regions (structure is integrity-hashed)\n" +
    `// @fugue-integrity sha256:${hash}\n` +
    body
  );
};

// Unimplemented bodies return a node-attributed typed refusal inside the body
// markers; ids and schemas stay outside and remain hashed.

const fetchNode = (p: NodePlan): string => `${purposeComment(p.node)}
const ${p.ref} = ${nodeFactory("fetch")}({
  id: ${JSON.stringify(p.node.id)},
  inputSchema: ${p.inExpr},
  outputSchema: ${p.outName},
  ${FUGUE_BODY_START}
  // Unimplemented — replace this typed refusal with the real fetch for: ${comment(p.node.purpose)}
  fetch: async (_input) => ${unimplementedBody(p.node)},
  ${FUGUE_BODY_END}
});`;

const sourceNode = (p: NodePlan): string => `${purposeComment(p.node)}
const ${p.ref} = ${nodeFactory("source")}({
  id: ${JSON.stringify(p.node.id)},
  outputSchema: ${p.outName},
  ${FUGUE_BODY_START}
  // Unimplemented — replace this typed refusal with the real fetch for: ${comment(p.node.purpose)}
  fetch: async () => ${unimplementedBody(p.node)},
  ${FUGUE_BODY_END}
});`;

const transformNode = (p: NodePlan): string => `${purposeComment(p.node)}
const ${p.ref} = ${nodeFactory("transform")}({
  id: ${JSON.stringify(p.node.id)},
  inputSchema: ${p.inExpr},
  outputSchema: ${p.outName},
  ${FUGUE_BODY_START}
  // Unimplemented — replace this typed refusal with the real mapping for: ${comment(p.node.purpose)}
  transform: (_input) => ${unimplementedBody(p.node)},
  ${FUGUE_BODY_END}
});`;

const humanReviewNode = (p: NodePlan): string => `${purposeComment(p.node)}
// Human-review gate: the run SUSPENDS here and waits for a decision
// (approve / reject / approve-with-edit / reroute) before continuing.
const ${p.ref} = ${nodeFactory("human-review")}({
  id: ${JSON.stringify(p.node.id)},
  schema: ${p.inExpr},
  prompt: ${JSON.stringify(`Approve: ${p.node.purpose}?`)},
});`;

/** Prompt placeholders must be identifier-ish — sanitize fan-in keys. */
const placeholderName = (fieldKey: string): string => fieldKey.replace(/[^A-Za-z0-9_]/g, "_");

type LlmPromptInput = Readonly<{
  readonly source: string;
  readonly encoding: "scalar" | "json";
}>;

type LlmNodeEmissionOptions = Readonly<{
  readonly explicitReturnType?: boolean;
}>;

const llmNode = (
  p: NodePlan,
  promptName: string,
  inputs: readonly LlmPromptInput[],
  options: LlmNodeEmissionOptions = {},
): string => {
  const explicitReturnType = options.explicitReturnType ?? true;
  if (p.llmFactory === null) {
    throw new Error(`authored-codegen invariant: LLM node '${p.node.id}' has no factory binding`);
  }
  const buildInputEntries = inputs
    .map((input) => {
      const value = `input[${JSON.stringify(input.source)}]`;
      const encoded = input.encoding === "json" ? `JSON.stringify(${value})` : value;
      return `${key(placeholderName(input.source))}: ${encoded}`;
    })
    .join(", ");
  const returnType = explicitReturnType
    ? `: LlmNodeDef<z.infer<typeof ${p.inExpr}>, z.infer<typeof ${p.outName}>>`
    : "";
  return `${purposeComment(p.node)}
const ${p.llmFactory} = (
  model: string,
)${returnType} => {
  const node = ${nodeFactory("llm")}({
    id: ${JSON.stringify(p.node.id)},
    inputSchema: ${p.inExpr},
    outputSchema: ${p.outName},
    promptName: ${JSON.stringify(promptName)},
    model,
    buildInput: (input) => ({ ${buildInputEntries} }),
  });
${llmConfidenceReturn}
};`;
};

const llmPrompt = (
  dag: AuthoredDag,
  node: LlmNode,
  promptName: string,
  inputs: readonly LlmPromptInput[],
): PromptFile => {
  const vars = inputs
    .map((input) => {
      const placeholder = placeholderName(input.source);
      return `${placeholder}${input.encoding === "json" ? " (JSON)" : ""}: {{${placeholder}}}`;
    })
    .join("\n");
  const outSpec = withConfidence(node.output);
  const jsonShape = outSpec.fields
    .map((f) =>
      f.type.kind === "enum"
        ? // JSON.stringify so a quote in a value cannot garble the shape hint.
          `"${f.name}": ${f.type.values.map((v) => promptText(JSON.stringify(v))).join(" | ")}`
        : `"${f.name}": ${f.type.kind}`,
    )
    .join(", ");
  return {
    name: promptName,
    body: `You are a node in the ${dag.name} pipeline. Task: ${promptText(node.purpose)}

Input:
${vars}

Respond as JSON: { ${jsonShape} }.
Set confidence by how much signal the input carries — never use a number.
`,
  };
};

// ---------------------------------------------------------------------------
// The scaffold builder
// ---------------------------------------------------------------------------

interface AuthoredScaffold {
  readonly dagTs: string;
  readonly prompts: readonly PromptFile[];
}

interface Plans {
  readonly byId: Map<string, NodePlan>;
  readonly llmCount: number;
}

const nodeLlmCount = (node: AuthoredNode): number =>
  match(node)
    .with({ kind: "llm" }, () => 1)
    .with({ kind: "map" }, (map) =>
      map.child.nodes.filter((child) => child.kind === "llm").length)
    .otherwise(() => 0);

// `<prompt-name>.txt` is one filesystem component. Authored identifiers are
// ASCII, so string length is byte length.
const PROMPT_FILE_SUFFIX = ".txt";
const FILESYSTEM_COMPONENT_MAX_LENGTH = 255;
const PROMPT_NAME_MAX_LENGTH = FILESYSTEM_COMPONENT_MAX_LENGTH - PROMPT_FILE_SUFFIX.length;

/** Preserve readable names when possible; adapt overlong identities with full SHA-256. */
const boundedPromptName = (logicalName: string): string => {
  if (logicalName.length <= PROMPT_NAME_MAX_LENGTH) return logicalName;
  const digest = createHash("sha256").update(logicalName, "utf-8").digest("hex");
  const suffix = `~${digest}`;
  return `${logicalName.slice(0, PROMPT_NAME_MAX_LENGTH - suffix.length)}${suffix}`;
};

/** DAG name for one LLM, `<dag>-<node>` for many, then bounded for disk. */
const promptNameFor = (dag: AuthoredDag, id: string, llmCount: number): string =>
  boundedPromptName(llmCount === 1 ? dag.name : `${dag.name}-${id}`);

const childPromptNameFor = (dag: AuthoredDag, map: AuthoredMapNode, id: string): string =>
  boundedPromptName(`${dag.name}-${map.id}@${id}`);

const planNodes = (dag: AuthoredDag): Plans => {
  const byId = new Map<string, NodePlan>();
  let llmCount = 0;
  for (const node of dag.nodes) {
    const count = nodeLlmCount(node);
    llmCount += count;
    const outSpec = match(node)
      .with({ kind: "human-review" }, () => null)
      .with({ kind: "llm" }, (entry) => withConfidence(entry.output))
      .with({ kind: "map" }, (entry) => mapOutputSpec(entry))
      .otherwise((entry) => entry.output);
    byId.set(node.id, {
      node,
      outName: schemaConstName(node.id),
      outSpec,
      inExpr: null, // filled by wiring
      ref: nodeRefName(node.id, node.kind),
      llmFactory: node.kind === "llm" ? llmFactoryName(node.id) : null,
      needsModel: count > 0,
    });
  }
  return { byId, llmCount };
};

const planChildNodes = (nodes: readonly AuthoredChildNode[]): Map<string, ChildNodePlan> =>
  new Map(nodes.map((node) => [node.id, {
    node,
    outName: childLocalName(schemaConstName(node.id)),
    outSpec: node.kind === "llm" ? withConfidence(node.output) : node.output,
    inExpr: null,
    ref: childLocalName(nodeRefName(node.id, node.kind)),
    llmFactory: node.kind === "llm" ? childLocalName(llmFactoryName(node.id)) : null,
    needsModel: node.kind === "llm",
  }] as const));

const childPlanOf = (plans: Map<string, ChildNodePlan>, id: string): ChildNodePlan => {
  const found = plans.get(id);
  if (found === undefined) throw new Error(`authored map invariant: unknown child node '${id}'`);
  return found;
};

/** Fan-in schema const over a set of upstream plans (keys = node ids). */
const fanInConst = (name: string, upstream: readonly NodePlan[], extra?: readonly (readonly [string, string])[]): string => {
  const entries = [
    ...upstream.map((u) => `  ${key(u.node.id)}: ${effectiveOutName(u)},`),
    ...(extra ?? []).map(([k, v]) => `  ${key(k)}: ${v},`),
  ].join("\n");
  return `const ${name} = z.object({\n${entries}\n});`;
};

/**
 * A human-review gate's output schema is its reviewed input (`inExpr`). A null
 * `inExpr` is an internal ordering bug (asked before wiring), so it throws.
 */
const effectiveOutName = (p: NodePlan): string => {
  if (p.node.kind !== "human-review") return p.outName;
  if (p.inExpr === null) {
    throw new Error(
      `authored-codegen invariant: human-review node '${p.node.id}' reached effectiveOutName before wiring`,
    );
  }
  return p.inExpr;
};

/**
 * The per-shape wiring contract (which upstream output each node consumes and
 * how fan-ins are keyed), shared by the root DAG and mapped children. The
 * scopes differ only in the fields below.
 */
interface StructureWiringScope {
  /** The DAG name (root) or the child DAG id. */
  readonly scopeId: string;
  readonly plan: (id: string) => NodePlan;
  readonly setInput: (id: string, expression: string) => void;
  readonly nodeRefOf: (plan: NodePlan) => string;
  readonly fanInNameOf: (joinId: KebabIdent) => string;
  /** INPUT_SCHEMA_NAME (root) or the item-schema expression (child). */
  readonly rootInput: string;
  /** A mapped child fan-out requires a join; the root's is optional. */
  readonly joinRequired: boolean;
  readonly pushDecl: (decl: string) => void;
  readonly fanInComments: (
    context: "fan-out-join" | "sources-join" | "sources-assemble",
  ) => readonly string[];
  readonly routerDefaultSuffix: string;
}

/** The root scope's teaching comments per fan-in const. */
const FAN_IN_COMMENTS: Readonly<
  Record<"fan-out-join" | "sources-join" | "sources-assemble", readonly string[]>
> = {
  "fan-out-join": [
    `// The join sees every branch keyed by its node id — keys MUST equal the\n// incoming set (\`fugue lint\` enforces this).`,
  ],
  "sources-join": [
    `// Join: fan-in keyed by the source node ids (\`fugue lint\` checks the key set).`,
  ],
  "sources-assemble": [
    `// Assemble: fan-in over the join + the request via the "$input" slot.\n// Declaring "$input" is what makes \`defineSources\` add the DAG_INPUT edge.`,
  ],
};

const emitStructureWiring = (
  structure: AuthoredDag["structure"],
  scope: StructureWiringScope,
): string => {
  const { plan, setInput, nodeRefOf, fanInNameOf, rootInput, joinRequired, pushDecl, fanInComments, routerDefaultSuffix } = scope;
  return match(structure)
    .with({ shape: "linear" }, (linear) => {
      let previous = rootInput;
      for (const id of linear.order) {
        setInput(id, previous);
        previous = effectiveOutName(plan(id));
      }
      return `${SHAPE_HELPER_NAME.linear}({
  id: ${JSON.stringify(scope.scopeId)},
  nodes: [${linear.order.map((id) => nodeRefOf(plan(id))).join(", ")}],
})`;
    })
    .with({ shape: "fan-out" }, { shape: "diamond" }, (fan) => {
      setInput(fan.source, rootInput);
      const sourceOut = effectiveOutName(plan(fan.source));
      for (const id of fan.branches) setInput(id, sourceOut);
      let joinPart = "";
      if (fan.join !== undefined) {
        const fanInName = fanInNameOf(fan.join);
        for (const comment of fanInComments("fan-out-join")) pushDecl(comment);
        pushDecl(fanInConst(fanInName, fan.branches.map(plan)));
        setInput(fan.join, fanInName);
        joinPart = `\n  join: ${nodeRefOf(plan(fan.join))},`;
      } else if (joinRequired) {
        throw new Error(`authored map invariant: child '${scope.scopeId}' fan-out has no join`);
      }
      return `${SHAPE_HELPER_NAME[fan.shape]}({\n  id: ${JSON.stringify(scope.scopeId)},\n  source: ${nodeRefOf(plan(fan.source))},\n  branches: [${fan.branches.map((id) => nodeRefOf(plan(id))).join(", ")}],${joinPart}\n})`;
    })
    .with({ shape: "router" }, (router) => {
      setInput(router.classifier, rootInput);
      const classifierOut = effectiveOutName(plan(router.classifier));
      for (const entry of router.cases) setInput(entry.to, classifierOut);
      setInput(router.default, classifierOut);
      const cases = router.cases
        .map(
          (entry) => `    ${key(entry.label)}: {\n      when: (out) => (out as z.infer<typeof ${classifierOut}>).${entry.when.field} === ${JSON.stringify(entry.when.equals)},\n      to: ${nodeRefOf(plan(entry.to))},\n    },`,
        )
        .join("\n");
      return `${SHAPE_HELPER_NAME.router}({\n  id: ${JSON.stringify(scope.scopeId)},\n  classifier: ${nodeRefOf(plan(router.classifier))},\n  cases: {\n${cases}\n  },\n  default: ${nodeRefOf(plan(router.default))},${routerDefaultSuffix}\n})`;
    })
    .with({ shape: "sources" }, (sources) => {
      const joinFanIn = fanInNameOf(sources.join);
      for (const comment of fanInComments("sources-join")) pushDecl(comment);
      pushDecl(fanInConst(joinFanIn, sources.sources.map(plan)));
      setInput(sources.join, joinFanIn);
      const assembleFanIn = fanInNameOf(sources.assemble);
      for (const comment of fanInComments("sources-assemble")) pushDecl(comment);
      pushDecl(fanInConst(assembleFanIn, [plan(sources.join)], [["$input", rootInput]]));
      setInput(sources.assemble, assembleFanIn);
      return `${SHAPE_HELPER_NAME.sources}({\n  id: ${JSON.stringify(scope.scopeId)},\n  sources: [${sources.sources.map((id) => nodeRefOf(plan(id))).join(", ")}],\n  join: ${nodeRefOf(plan(sources.join))},\n  assemble: ${nodeRefOf(plan(sources.assemble))},\n})`;
    })
    .exhaustive();
};

type NodeEmission = Readonly<{
  declaration: string;
  prompts: readonly PromptFile[];
}>;

const promptless = (declaration: string): NodeEmission => ({ declaration, prompts: [] });

const indent = (value: string, spaces: number): string => {
  const prefix = " ".repeat(spaces);
  return value.split("\n").map((line) => line.length === 0 ? line : `${prefix}${line}`).join("\n");
};

const emitChildStructure = (
  child: AuthoredChildDag,
  plans: Map<string, ChildNodePlan>,
  itemSchema: SchemaSpec,
): { readonly expression: string; readonly extras: readonly string[] } => {
  const plan = (id: string): ChildNodePlan => childPlanOf(plans, id);
  const setInput = (id: string, expression: string): void => {
    plans.set(id, { ...plan(id), inExpr: expression });
  };
  const itemExpr = schemaExpr(itemSchema, "  ");
  const extras: string[] = [];
  const ref = (node: NodePlan): string => {
    if (node.node.kind !== "llm") return node.ref;
    if (node.llmFactory === null) {
      throw new Error(`authored map invariant: child LLM '${node.node.id}' has no factory binding`);
    }
    return `${node.llmFactory}(${CHILD_MODEL_NAME})`;
  };

  const expression = emitStructureWiring(child.structure, {
    scopeId: child.id,
    plan,
    setInput,
    nodeRefOf: ref,
    fanInNameOf: (joinId) => childLocalName(fanInConstName(joinId)),
    rootInput: itemExpr,
    joinRequired: true,
    pushDecl: (decl) => {
      extras.push(decl);
    },
    fanInComments: () => [],
    routerDefaultSuffix: "",
  });

  return { expression, extras };
};

const emitChildNode = (
  dag: AuthoredDag,
  map: AuthoredMapNode,
  itemSpec: SchemaSpec,
  childPlan: ChildNodePlan,
): NodeEmission =>
  match(childPlan.node)
    .returnType<NodeEmission>()
    .with({ kind: "fetch" }, () => promptless(fetchNode(childPlan)))
    .with({ kind: "source" }, () => promptless(sourceNode(childPlan)))
    .with({ kind: "transform" }, () => promptless(transformNode(childPlan)))
    .with({ kind: "llm" }, (llm) => {
      const promptName = childPromptNameFor(dag, map, llm.id);
      const inputs = llmPromptInputs(
        { input: itemSpec, nodes: map.child.nodes, structure: map.child.structure },
        childPlan,
      );
      return {
        declaration: llmNode(childPlan, promptName, inputs, { explicitReturnType: false }),
        prompts: [llmPrompt(dag, llm, promptName, inputs)],
      };
    })
    .exhaustive();

/**
 * Fan scheduling (AD-8) is emitted only when authored, so undeclared values
 * leave the module byte-identical and the defaults apply (FR-001, FR-046).
 */
const schedulingConfigLines = (node: AuthoredMapNode): readonly string[] => [
  ...(node.childConcurrency !== undefined ? [`    childConcurrency: ${node.childConcurrency},`] : []),
  ...(node.estimator !== undefined ? [`    estimator: ${JSON.stringify(node.estimator)},`] : []),
];

const emitMapNode = (
  dag: AuthoredDag,
  plan: NodePlan,
  node: AuthoredMapNode,
): NodeEmission => {
  if (plan.inExpr === null) {
    throw new Error(`authored map invariant: map node '${node.id}' reached codegen before input wiring`);
  }
  const itemSpec = mapItemSpec(dag, node);
  const plans = planChildNodes(node.child.nodes);
  // Child wiring resolves each plan's input first; the plans are read after it.
  const child = emitChildStructure(node.child, plans, itemSpec);
  const childPlans = structureRefs(node.child.structure).map(([childId]) => childPlanOf(plans, childId));
  const childNodes = childPlans.map((childPlan) => emitChildNode(dag, node, itemSpec, childPlan));
  const declarations = [
    ...childPlans.map((childPlan) => schemaConst(childPlan.outName, childPlan.outSpec)),
    ...child.extras,
    ...childNodes.map((emitted) => emitted.declaration),
  ];

  const parameter = plan.needsModel ? `${CHILD_MODEL_NAME}: string` : "";
  // The terminal's emitted schema const serves both config roles: the mapping
  // identity check (`isAuthoredCollectGather`) compares references.
  const terminalId = terminalRefs(node.child.structure)[0];
  if (terminalId === undefined) {
    throw new Error(`authored map invariant: child '${node.child.id}' has no terminal output`);
  }
  const terminalPlan = childPlanOf(plans, terminalId);
  const declaration = [
    purposeComment(node),
    `const ${plan.ref} = (${parameter}) => {`,
    ...(declarations.length === 0 ? [] : [indent(declarations.join("\n\n"), 2), ""]),
    `  return ${nodeFactory("map")}({`,
    `    id: ${JSON.stringify(node.id)},`,
    `    inputSchema: ${plan.inExpr},`,
    `    widthFrom: ${JSON.stringify(node.widthFrom)},`,
    `    maxWidth: ${node.maxWidth},`,
    ...schedulingConfigLines(node),
    `    child: ${child.expression.replace(/\n/g, "\n    ")},`,
    `    childOutputSchema: ${terminalPlan.outName},`,
    `    collectedItemSchema: ${terminalPlan.outName},`,
    `    gather: { kind: "collect", field: ${JSON.stringify(node.gather.field)} },`,
    "  });",
    "};",
  ].join("\n");
  return { declaration, prompts: childNodes.flatMap((emitted) => emitted.prompts) };
};

/** Build `dag.ts` and the prompt files from a parsed AuthoredDag. */
export const buildAuthoredScaffold = (dag: AuthoredDag): AuthoredScaffold => {
  const { byId, llmCount } = planNodes(dag);
  const plan = (id: string): NodePlan => {
    const p = byId.get(id);
    if (!p) throw new Error(`authored-codegen invariant: unknown node '${id}' (schema validation should have rejected this)`);
    return p;
  };
  const setInput = (id: string, expr: string): void => {
    byId.set(id, { ...plan(id), inExpr: expr });
  };

  // One iteration order (structure = dependency order) for every section, so
  // the bytes never depend on the `nodes` array order.
  const orderedIds = structureRefs(dag.structure).map(([id]) => id);
  const schemaDecls = [
    schemaConst(INPUT_SCHEMA_NAME, dag.input),
    ...orderedIds.flatMap((id) => {
      const p = plan(id);
      return p.outSpec ? [schemaConst(p.outName, p.outSpec)] : [];
    }),
  ];
  // Wiring resolves every node's input before any node is declared.
  const wired = wireRootStructure(dag, plan, setInput);
  const nodes = orderedIds.map((id) => emitRootNode(dag, llmCount, plan(id)));

  const dagTs = assembleDagModule(dag, llmCount > 0, {
    schemaDecls,
    extraDecls: wired.extraDecls,
    nodeDecls: nodes.map((emitted) => emitted.declaration),
    structureExpr: wired.structureExpr,
  });
  return { dagTs, prompts: nodes.flatMap((emitted) => emitted.prompts) };
};

const wireRootStructure = (
  dag: AuthoredDag,
  plan: (id: string) => NodePlan,
  setInput: (id: string, expr: string) => void,
): Readonly<{ structureExpr: string; extraDecls: readonly string[] }> => {
  const extraDecls: string[] = [];
  const structureExpr = emitStructureWiring(dag.structure, {
    scopeId: dag.name,
    plan,
    setInput,
    nodeRefOf: nodeExprRef,
    fanInNameOf: fanInConstName,
    rootInput: INPUT_SCHEMA_NAME,
    joinRequired: false,
    pushDecl: (decl) => {
      extraDecls.push(decl);
    },
    fanInComments: (context) => FAN_IN_COMMENTS[context],
    routerDefaultSuffix: " // REQUIRED",
  });
  return { structureExpr, extraDecls };
};

const emitRootNode = (dag: AuthoredDag, llmCount: number, p: NodePlan): NodeEmission =>
  match(p.node)
    .returnType<NodeEmission>()
    .with({ kind: "fetch" }, () => promptless(fetchNode(p)))
    .with({ kind: "source" }, () => promptless(sourceNode(p)))
    .with({ kind: "transform" }, () => promptless(transformNode(p)))
    .with({ kind: "human-review" }, () => promptless(humanReviewNode(p)))
    .with({ kind: "llm" }, (llm) => {
      const promptName = promptNameFor(dag, llm.id, llmCount);
      const inputs = llmPromptInputs(dag, p);
      return { declaration: llmNode(p, promptName, inputs), prompts: [llmPrompt(dag, llm, promptName, inputs)] };
    })
    .with({ kind: "map" }, (map) => emitMapNode(dag, p, map))
    .exhaustive();

const scaffoldHeader = (dag: AuthoredDag): string => `// ${dag.name} — ${comment(dag.description)}
//
// Generated deterministically from dag.authored.json (via \`fugue new --from\`
// or \`fugue compose\`). The STRUCTURE is authoritative and integrity-hashed —
// edit dag.authored.json and regenerate rather than rewiring by hand. Node
// bodies between the "@fugue-body" markers are yours to implement: untouched
// bodies fail closed, and the regions are EXCLUDED from the integrity hash, so
// filling them in is expected and safe.`;

/** The DAG binding: a model-parameterized factory when any node needs a model, else a plain const. */
const dagBinding = (dag: AuthoredDag, hasLlm: boolean, structureExpr: string): string =>
  hasLlm
    ? `${llmFactoryPreamble(dag.name)}

${llmDagFactoryOpen(dag.name)}
  ${structureExpr.replace(/\n/g, "\n  ")};`
    : `const ${DAG_CONST_NAME} = ${structureExpr};`;

type ScaffoldSections = Readonly<{
  schemaDecls: readonly string[];
  extraDecls: readonly string[];
  nodeDecls: readonly string[];
  structureExpr: string;
}>;

const assembleDagModule = (dag: AuthoredDag, hasLlm: boolean, sections: ScaffoldSections): string => {
  const ctx: TemplateCtx = {
    name: dag.name,
    team: dag.team,
    llm: hasLlm,
  };
  return [
    scaffoldHeader(dag),
    "",
    buildImports(dag, hasLlm),
    "",
    sections.schemaDecls.join("\n\n"),
    ...(sections.extraDecls.length > 0 ? ["", sections.extraDecls.join("\n")] : []),
    "",
    sections.nodeDecls.join("\n\n"),
    "",
    dagBinding(dag, hasLlm, sections.structureExpr),
    "",
    registration(ctx, hasLlm ? `${dagFactoryName(dag.name)}()` : DAG_CONST_NAME, dag.description),
  ].join("\n");
};

// ---------------------------------------------------------------------------
// Wiring helpers
// ---------------------------------------------------------------------------

/** LLM and map nodes are referenced by calling their factory; others by const. */
const nodeExprRef = (plan: NodePlan): string => {
  if (plan.node.kind === "llm") {
    if (plan.llmFactory === null) {
      throw new Error(`authored-codegen invariant: LLM node '${plan.node.id}' has no factory binding`);
    }
    return `${plan.llmFactory}(opts.model ?? ${DEFAULT_MODEL_NAME})`;
  }
  if (plan.node.kind === "map") {
    return plan.needsModel
      ? `${plan.ref}(opts.model ?? ${DEFAULT_MODEL_NAME})`
      : `${plan.ref}()`;
  }
  return plan.ref;
};

/** Fan-in objects and arrays are JSON-encoded; scalar fields stay scalar. */
const llmPromptInputs = (
  graph: {
    readonly input: SchemaSpec;
    readonly nodes: readonly AuthoredNode[];
    readonly structure: AuthoredDag["structure"];
  },
  p: NodePlan,
): readonly LlmPromptInput[] => {
  const byId = new Map(graph.nodes.map((node) => [node.id, node] as const));
  const direct = (spec: SchemaSpec): readonly LlmPromptInput[] =>
    spec.fields.map((field) => ({
      source: field.name,
      encoding: field.type.kind === "array" ? "json" : "scalar",
    }));
  const fanIn = (ids: readonly string[]): readonly LlmPromptInput[] =>
    ids.map((source) => ({ source, encoding: "json" }));
  const fieldsOf = (id: KebabIdent): readonly LlmPromptInput[] => {
    const node = byId.get(id);
    if (node === undefined || node.kind === "human-review") return [];
    return direct(node.kind === "map" ? mapOutputSpec(node) : node.output);
  };

  return match(graph.structure)
    .returnType<readonly LlmPromptInput[]>()
    .with({ shape: "linear" }, ({ order }) => {
      // Skip human-review passthroughs to the nearest field-producing predecessor.
      const producer = order
        .slice(0, Math.max(order.indexOf(p.node.id), 0))
        .findLast((id) => byId.get(id)?.kind !== "human-review");
      return producer === undefined ? direct(graph.input) : fieldsOf(producer);
    })
    .with({ shape: P.union("fan-out", "diamond") }, (fan) => {
      if (p.node.id === fan.source) return direct(graph.input);
      if (p.node.id === fan.join) return fanIn(fan.branches);
      return fieldsOf(fan.source);
    })
    .with({ shape: "router" }, (router) =>
      p.node.id === router.classifier ? direct(graph.input) : fieldsOf(router.classifier))
    .with({ shape: "sources" }, (sources) => {
      if (p.node.id === sources.join) return fanIn(sources.sources);
      if (p.node.id === sources.assemble) return fanIn([sources.join, "$input"]);
      return []; // a source node consumes nothing
    })
    .exhaustive();
};

// Every import name comes from the `identifiers.ts` catalogue, so it is
// reserved at parse time by construction.
const buildImports = (dag: AuthoredDag, hasLlm: boolean): string => {
  const hasDirectLlm = dag.nodes.some((node) => node.kind === "llm");
  const kinds = [...new Set(dag.nodes.flatMap((node) => [
    node.kind,
    ...(node.kind === "map" ? node.child.nodes.map((child) => child.kind) : []),
  ]))];
  const helpers = [...new Set([
    SHAPE_HELPER_NAME[dag.structure.shape],
    ...dag.nodes.flatMap((node) =>
      node.kind === "map" ? [SHAPE_HELPER_NAME[node.child.structure.shape]] : [],
    ),
  ])];

  const hasGeneratedBody = kinds.some((kind) => BODY_NODE_KINDS.has(kind));

  const names = [
    ...(hasLlm ? [FIXED_IMPORT_NAME.confidence] : []),
    ...kinds.filter((kind) => !BODY_NODE_KINDS.has(kind)).map((kind) => NODE_FACTORY_NAME[kind]),
    ...helpers,
  ].sort();

  return [
    `import { ${FIXED_IMPORT_NAME.zod} } from "zod";`,
    ...(hasGeneratedBody
      ? [`import * as ${FRAMEWORK_NAMESPACE_NAME} from "@fuguejs/framework";`]
      : []),
    `import {`,
    ...names.map((n) => `  ${n},`),
    `} from "@fuguejs/framework";`,
    ...(hasDirectLlm ? [`import type { ${FIXED_IMPORT_NAME.llmNodeDefType} } from "@fuguejs/framework";`] : []),
    `import type { ${FIXED_IMPORT_NAME.dagRegistrationType} } from "@fuguejs/host/contract";`,
  ].join("\n");
};

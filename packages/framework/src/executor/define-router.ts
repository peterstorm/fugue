// defineRouter — classifier-driven conditional routing. The default mode wires
// predicates plus a required `default`; exhaustive mode maps every value of an
// enum classifier directly to a target and refuses a default.
//
//             ┌─ when caseA ─→ to[caseA]
//   classifier ─ when caseB ─→ to[caseB]
//             └─ default     ─→ default
//
//   exhaustive: classifier output is z.enum([...]), cases has one key per value.

import type { z } from "zod";
import type { DagDef, Predicate } from "../types/dag.js";
import type { EvalJudgeNodeDef } from "../nodes/eval-judge.js";
import { DagDefinitionError, defineDagFromArray } from "./define-dag.js";
import { nodeId } from "../types/ids.js";
import { dagInputEdgeFor } from "./dag-input-edge.js";
import { enumValuesOf } from "../shared/zod-enum.js";

/**
 * One router case: an ergonomic `when` (wrapped as a predicate labelled by the
 * case key, version 1), or a full `whenPredicate` for explicit label, version
 * or `minConfidence`.
 */
export type RouterCase<O = unknown> =
  | {
      readonly when: (output: O) => boolean;
      readonly whenPredicate?: never;
      readonly to: DagDef["nodes"][number];
    }
  | {
      readonly whenPredicate: Predicate<O>;
      readonly when?: never;
      readonly to: DagDef["nodes"][number];
    };

/** One exhaustive case: the enum value is the case key, so no predicate is needed. */
export interface ExhaustiveRouterCase {
  readonly to: DagDef["nodes"][number];
}

/** The cases of an exhaustive router: every string literal of the classifier output. */
export type ExhaustiveRouterCases<O> = {
  readonly [K in Extract<O, string>]: ExhaustiveRouterCase;
};

interface RouterDagConfigBase<O> {
  readonly id: string;
  readonly classifier: DagDef["nodes"][number] & { readonly outputSchema: z.ZodType<O> };
  /** Explicit output node; omitted, the runtime uses the last active node. */
  readonly outputNodeId?: string;
  readonly evalJudges?: readonly EvalJudgeNodeDef[];
  readonly defaultRetryLimit?: number;
  readonly retryLimits?: Readonly<Record<string, number>>;
}

export interface DefaultRouterDagConfig<O = unknown> extends RouterDagConfigBase<O> {
  readonly cases: Readonly<Record<string, RouterCase<O>>>;
  readonly default: DagDef["nodes"][number];
  readonly exhaustive?: false | undefined;
}

export interface ExhaustiveRouterDagConfig<O = unknown> extends RouterDagConfigBase<O> {
  readonly cases: ExhaustiveRouterCases<O>;
  readonly default?: never;
  readonly exhaustive: true;
}

export type RouterDagConfig<O = unknown> = DefaultRouterDagConfig<O> | ExhaustiveRouterDagConfig<O>;

const isErgonomicCase = <O>(
  c: RouterCase<O>,
): c is Extract<RouterCase<O>, { readonly when: (output: O) => boolean }> =>
  typeof (c as { readonly when?: unknown }).when === "function";

const isFullPredicateCase = <O>(
  c: RouterCase<O>,
): c is Extract<RouterCase<O>, { readonly whenPredicate: Predicate<O> }> => {
  const wp = (c as { readonly whenPredicate?: unknown }).whenPredicate;
  return wp !== undefined && wp !== null && typeof wp === "object";
};

const caseToConditionalEdge = <O>(
  dagId: string,
  classifierId: string,
  caseKey: string,
  c: RouterCase<O>,
): { readonly from: string; readonly to: string; readonly when: Predicate<unknown> } => {
  let predicate: Predicate<unknown>;
  if (isErgonomicCase(c)) {
    const check = c.when;
    // The DAG has already parsed the classifier output against its schema as O.
    predicate = { label: caseKey, version: 1, check: (value) => check(value as O) };
  } else if (isFullPredicateCase(c)) {
    // The classifier schema proved the value is O before this predicate is called.
    predicate = c.whenPredicate as unknown as Predicate<unknown>;
  } else {
    // Unreachable by type; a cast could still land a case with neither field.
    throw new DagDefinitionError(dagId, {
      kind: "validation",
      nodeId: nodeId(classifierId),
      message: `defineRouter case '${caseKey}' has neither 'when' nor 'whenPredicate'`,
    });
  }
  return {
    from: classifierId,
    to: c.to.id as string,
    when: predicate,
  };
};

interface ExhaustiveRouterValidation {
  readonly values: readonly string[];
  readonly entries: readonly (readonly [string, ExhaustiveRouterCase])[];
}

const exhaustiveError = (
  config: { readonly id: string; readonly classifier: { readonly id: unknown } },
  message: string,
): DagDefinitionError => new DagDefinitionError(config.id, {
  kind: "validation",
  nodeId: nodeId(String(config.classifier.id)),
  message,
});

const isExhaustiveCase = (value: unknown): value is ExhaustiveRouterCase => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if ("when" in value || "whenPredicate" in value) return false;
  const to = (value as { readonly to?: { readonly id?: unknown } }).to;
  return typeof to === "object" && to !== null && typeof to.id === "string";
};

/** Check the enum coverage before any node or edge is built. */
const parseExhaustiveRouter = <O>(config: ExhaustiveRouterDagConfig<O>): ExhaustiveRouterValidation => {
  if ((config as { readonly default?: unknown }).default !== undefined) {
    throw exhaustiveError(config, "exhaustive router does not allow a default branch — every enum value needs a case");
  }
  const values = enumValuesOf(config.classifier.outputSchema);
  if (values === undefined) {
    throw exhaustiveError(config, "exhaustive router requires the classifier outputSchema to be a z.enum(...) of string values");
  }
  const entries: (readonly [string, ExhaustiveRouterCase])[] = [];
  for (const [key, raw] of Object.entries(config.cases)) {
    if (!isExhaustiveCase(raw)) {
      throw exhaustiveError(config, `exhaustive router case '${key}' must be { to: node } without when/whenPredicate`);
    }
    entries.push([key, raw]);
  }
  const keys = new Set(entries.map(([key]) => key));
  const expected = new Set(values);
  const missing = values.filter((value) => !keys.has(value));
  const unexpected = entries.map(([key]) => key).filter((key) => !expected.has(key));
  if (missing.length > 0 || unexpected.length > 0) {
    const parts = [
      ...(missing.length > 0 ? [`missing ${missing.map((v) => `'${v}'`).join(", ")}`] : []),
      ...(unexpected.length > 0 ? [`unexpected ${unexpected.map((k) => `'${k}'`).join(", ")}`] : []),
    ];
    throw exhaustiveError(config, `exhaustive router cases must cover the classifier enum: ${parts.join("; ")}`);
  }
  return { values, entries };
};

const defineExhaustiveRouter = <O>(config: ExhaustiveRouterDagConfig<O>): DagDef => {
  const classifierId = String(config.classifier.id);
  const { values, entries } = parseExhaustiveRouter(config);
  const conditionalEdges = entries.map(([caseKey, c]) => ({
    from: classifierId,
    to: String(c.to.id),
    when: { label: caseKey, version: 1, check: (value: unknown) => value === caseKey },
  }));
  const caseTargets = entries.map(([, c]) => c.to);
  return defineDagFromArray({
    id: config.id,
    nodes: [config.classifier, ...caseTargets],
    edges: [...dagInputEdgeFor(config.classifier), ...conditionalEdges],
    outputNodeId: config.outputNodeId,
    evalJudges: config.evalJudges,
    defaultRetryLimit: config.defaultRetryLimit,
    retryLimits: config.retryLimits,
    provenance: "router",
    exhaustiveRouters: { [classifierId]: values },
  });
};

const defineDefaultRouter = <O>(config: DefaultRouterDagConfig<O>): DagDef => {
  const caseEntries = Object.entries(config.cases);
  if (caseEntries.length === 0) {
    throw new DagDefinitionError(config.id, {
      kind: "validation",
      nodeId: nodeId(config.classifier.id as string),
      message: "defineRouter requires at least one case",
    });
  }

  const classifierId = config.classifier.id as string;
  const defaultId = config.default.id as string;
  const conditionalEdges = caseEntries.map(([caseKey, c]) =>
    caseToConditionalEdge(config.id, classifierId, caseKey, c),
  );
  const defaultEdge = { from: classifierId, to: defaultId, kind: "default" as const };
  const caseTargets = caseEntries.map(([, c]) => c.to);
  return defineDagFromArray({
    id: config.id,
    nodes: [config.classifier, ...caseTargets, config.default],
    edges: [...dagInputEdgeFor(config.classifier), ...conditionalEdges, defaultEdge],
    outputNodeId: config.outputNodeId,
    evalJudges: config.evalJudges,
    defaultRetryLimit: config.defaultRetryLimit,
    retryLimits: config.retryLimits,
    provenance: "router",
  });
};

/**
 * Define a router DAG.
 *
 * Default mode routes the classifier's output through predicate cases with a
 * required default fallback. Exhaustive mode (`exhaustive: true`) requires a
 * `z.enum(...)` classifier and one case for every enum value, refuses a
 * `default`, and routes each value directly to its target.
 *
 * ```ts
 * const dag = defineRouter({
 *   id: "triage",
 *   classifier: classifyTriage,
 *   exhaustive: true,
 *   cases: {
 *     billing: { to: billingHandler },
 *     support: { to: supportHandler },
 *   },
 * });
 * ```
 */
export function defineRouter<O>(config: ExhaustiveRouterDagConfig<O>): DagDef;
export function defineRouter<O>(config: DefaultRouterDagConfig<O>): DagDef;
export function defineRouter<O>(config: RouterDagConfig<O>): DagDef {
  return config.exhaustive === true
    ? defineExhaustiveRouter(config)
    : defineDefaultRouter(config);
}

// defineRouter — classifier-driven conditional routing; the required
// `default` branch makes else-totality impossible to violate.
//
//             ┌─ when caseA ─→ to[caseA]
//   classifier ─ when caseB ─→ to[caseB]
//             └─ default     ─→ default

import type { z } from "zod";
import type { DagDef, Predicate } from "../types/dag.js";
import type { EvalJudgeNodeDef } from "../nodes/eval-judge.js";
import { DagDefinitionError, defineDagFromArray } from "./define-dag.js";
import { nodeId } from "../types/ids.js";
import { dagInputEdgeFor } from "./dag-input-edge.js";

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

export interface RouterDagConfig<O = unknown> {
  readonly id: string;
  readonly classifier: DagDef["nodes"][number] & { readonly outputSchema: z.ZodType<O> };
  readonly cases: Readonly<Record<string, RouterCase<O>>>;
  readonly default: DagDef["nodes"][number];
  /** Explicit output node; omitted, the runtime uses the last active node. */
  readonly outputNodeId?: string;
  readonly evalJudges?: readonly EvalJudgeNodeDef[];
  readonly defaultRetryLimit?: number;
  readonly retryLimits?: Readonly<Record<string, number>>;
}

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

/**
 * Define a router DAG: a classifier node whose output is routed to one of
 * several case branches via predicates, with a required default fallback.
 *
 * ```ts
 * const dag = defineRouter({
 *   id: "intent-router",
 *   classifier: classifyIntent,
 *   cases: {
 *     "billing-question": {
 *       when: (out) => out.intent === "billing",
 *       to: billingHandler,
 *     },
 *     "support-question": {
 *       whenPredicate: {
 *         label: "support-route",
 *         version: 2,
 *         check: (out) => out.intent === "support",
 *         minConfidence: "medium",
 *       },
 *       to: supportHandler,
 *     },
 *   },
 *   default: fallbackHandler,
 * });
 * ```
 *
 * The case key serves as the predicate label in the ergonomic form. If you
 * change routing semantics, either switch the case to `whenPredicate` with
 * a bumped `version`, or change the case key — either approach reflects in
 * the DAG fingerprint.
 */
export const defineRouter = <O>(config: RouterDagConfig<O>): DagDef => {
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

  const defaultEdge = {
    from: classifierId,
    to: defaultId,
    kind: "default" as const,
  };

  const caseTargets = caseEntries.map(([, c]) => c.to);
  const nodes = [config.classifier, ...caseTargets, config.default];

  return defineDagFromArray({
    id: config.id,
    nodes,
    edges: [...dagInputEdgeFor(config.classifier), ...conditionalEdges, defaultEdge],
    outputNodeId: config.outputNodeId,
    evalJudges: config.evalJudges,
    defaultRetryLimit: config.defaultRetryLimit,
    retryLimits: config.retryLimits,
    provenance: "router",
  });
};

// Routing decision logic — predicate evaluation with confidence gating. Pure.

import type { EdgeDef, Predicate, PredicateResult } from "../types/dag.js";
import {
  isConditionalEdge,
  isDefaultEdge,
  isUnconditionalEdge,
} from "../types/dag.js";
import type { NodeId } from "../types/ids.js";
import type { Confidence } from "../types/confidence.js";
import { meetsConfidence } from "../types/confidence.js";
import type { RouteEvidence } from "../types/events.js";
import { safeErrorMessage } from "../types/safe-error.js";

/**
 * Evaluate a predicate against a node's output with confidence gating. `threw`
 * signals a predicate bug: callers surface `predicate-malformed` rather than
 * silently taking the default edge.
 */
export const evaluatePredicate = <T>(
  pred: Predicate<T>,
  output: T,
  confidence: Confidence | null,
): PredicateResult => {
  const base = { predicateLabel: pred.label, predicateVersion: pred.version, evaluatedConfidence: confidence };
  if (pred.minConfidence !== undefined &&
      (confidence === null || !meetsConfidence(confidence.bucket, pred.minConfidence))) {
    return { ...base, outcome: "below-min-confidence" };
  }
  try {
    return { ...base, outcome: pred.check(output, confidence) ? "matched" : "not-matched" };
  } catch (e) {
    return { ...base, outcome: "threw", message: safeErrorMessage(e) };
  }
};

const isThrew = (r: PredicateResult): r is Extract<PredicateResult, { readonly outcome: "threw" }> =>
  r.outcome === "threw";

export type Decision =
  | {
      readonly kind: "decided";
      /** Unconditional targets plus at most one branch target. */
      readonly chosenTargets: ReadonlySet<NodeId>;
      /** Guarded + default targets that did NOT fire from this source. */
      readonly prunedTargets: ReadonlySet<NodeId>;
      /** No predicate matched; the default edge fired. */
      readonly defaultTaken: boolean;
      readonly predicateResults: RouteEvidence["predicateResults"];
    }
  | {
      readonly kind: "predicate-malformed";
      readonly fromNodeId: NodeId;
      readonly message: string;
    };

/**
 * Decide which targets of one source node fire after it produces `output`.
 * Unconditional out-edges always fire; conditional ones are evaluated in
 * declaration order (every one, for evidence) and the first match wins; the
 * default fires only when none matched. `upstreamConfidence` is `null` for
 * `confidence: { mode: "none" }` sources.
 */
export const decideRoute = (
  fromNodeId: NodeId,
  output: unknown,
  outgoing: readonly EdgeDef[],
  upstreamConfidence: Confidence | null = null,
): Decision => {
  const unconditional = outgoing.filter(isUnconditionalEdge);
  const guarded = outgoing.filter(isConditionalEdge);
  const defaultEdge = outgoing.find(isDefaultEdge);

  const unconditionalTargets = unconditional.map((e) => e.to);

  if (guarded.length === 0) {
    return {
      kind: "decided",
      chosenTargets: new Set(unconditionalTargets),
      prunedTargets: new Set<NodeId>(),
      defaultTaken: false,
      predicateResults: [],
    };
  }

  const malformed = (message: string): Decision => ({ kind: "predicate-malformed", fromNodeId, message });

  // Defense-in-depth: `as` casts, deserialized payloads or dynamic DAGs can
  // bypass validateDagShape; fail as `predicate-malformed`, not a TypeError.
  for (const e of guarded) {
    const pred = e.when as { check?: unknown; label?: unknown } | null;
    if (pred === null || typeof pred !== "object") return malformed("predicate must be a non-null object");
    if (typeof pred.check !== "function") return malformed(`predicate on edge from '${fromNodeId}' is missing a 'check' function`);
    if (typeof pred.label !== "string" || pred.label.length === 0) {
      return malformed(`predicate on edge from '${fromNodeId}' is missing a 'label'`);
    }
  }

  // Each edge travels with its own result, so the match needs no index sentinel.
  const evaluated = guarded.map((edge) => ({ edge, result: evaluatePredicate(edge.when, output, upstreamConfidence) }));
  const predicateResults = evaluated.map((e) => e.result);
  const threw = predicateResults.find(isThrew);
  if (threw !== undefined) {
    return malformed(`Predicate '${threw.predicateLabel}' threw an exception: ${threw.message}`);
  }
  const matchedEdge = evaluated.find((e) => e.result.outcome === "matched")?.edge ?? null;

  if (matchedEdge !== null) {
    const pruned = new Set<NodeId>();
    for (const g of guarded) if (g.to !== matchedEdge.to) pruned.add(g.to);
    if (defaultEdge) pruned.add(defaultEdge.to);
    return {
      kind: "decided",
      chosenTargets: new Set([...unconditionalTargets, matchedEdge.to]),
      prunedTargets: pruned,
      defaultTaken: false,
      predicateResults,
    };
  }

  // Defense-in-depth again: the validator guarantees a default edge.
  if (!defaultEdge) {
    return malformed(`No default edge found for node '${fromNodeId}' when no conditional predicate matched`);
  }
  return {
    kind: "decided",
    chosenTargets: new Set([...unconditionalTargets, defaultEdge.to]),
    prunedTargets: new Set<NodeId>(guarded.map((g) => g.to)),
    defaultTaken: true,
    predicateResults,
  };
};

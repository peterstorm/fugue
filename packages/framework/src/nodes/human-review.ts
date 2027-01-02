import type { z } from "zod";
import type { NodeDef, NodeHumanReviewConfig } from "../types/node.js";
import type { DagDef } from "../types/dag.js";
import type { FrameworkError } from "../types/errors.js";
import { ok } from "../types/result.js";
import { asNonEmptyString } from "../types/non-empty-string.js";
import { asReviewWindowMs } from "../types/review-window.js";
import { createTransformNode } from "./transform.js";

/**
 * Human-in-the-loop authoring helpers (ADR-0060). A node carrying `humanReview`
 * is a gate: the DAG suspends after it completes and awaits a human decision
 * from the host's HITL engine. Gating is an aspect added to a node, not a node
 * kind, so it is not a field on the per-kind factory configs.
 */

/** The most review text a card shows; the host cuts anything longer and says so. */
export const HUMAN_REVIEW_TEXT_LIMIT = 4_000;

export interface HumanReviewConfig<O = unknown> {
  readonly prompt: string;
  /**
   * How long the review can be decided, in milliseconds; then the run ends. A
   * whole number of at least 1000. The host's own limit is used when it is
   * shorter, or when this is unset.
   */
  readonly decideWithinMs?: number;
  /**
   * What the reviewer reads instead of the output's JSON: a pure function of the
   * node's output (plain text or the Markdown subset cards and the page show).
   * Run once when the gate parks, stored with that review, so every transport,
   * the review page and `GET /runs/:runId/review` show the same text, even after
   * a deploy changes it. A throw or a non-string falls back to the JSON output.
   * The whole output stays reachable beside the text.
   */
  readonly show?: (output: O) => string;
  /**
   * Top-level output fields an `approve-with-edit` may not change (for example
   * an account manager, call date, or a flag an upstream node decided).
   */
  readonly readOnlyFields?: readonly string[];
}

/** The gate's read-only field list as stored: trimmed, non-empty, deduplicated. */
const readOnlyFieldsOf = (nodeId: string, fields: readonly string[] | undefined): Pick<NodeHumanReviewConfig, "readOnlyFields"> => {
  if (fields === undefined) return {};
  if (!Array.isArray(fields)) {
    throw new Error(`human-review readOnlyFields must be an array of top-level field names (node '${nodeId}')`);
  }
  const cleaned: string[] = [];
  for (const field of fields) {
    if (typeof field !== "string" || field.trim() === "") {
      throw new Error(`human-review readOnlyFields must contain only non-empty field names (node '${nodeId}')`);
    }
    const name = field.trim();
    if (!cleaned.includes(name)) cleaned.push(name);
  }
  return cleaned.length === 0 ? {} : { readOnlyFields: cleaned };
};

/** The deadline as a gate stores it. Throws on one that no reviewer could be held to. */
const deadlineOf = <O>(nodeId: string, { decideWithinMs }: HumanReviewConfig<O>): Pick<NodeHumanReviewConfig, "decideWithinMs"> => {
  if (decideWithinMs === undefined) return {};
  const parsed = asReviewWindowMs(decideWithinMs);
  if (parsed === undefined) {
    throw new Error(`human-review decideWithinMs must be a whole number of milliseconds, at least 1000 (node '${nodeId}'): got ${decideWithinMs}`);
  }
  return { decideWithinMs: parsed };
};

/** The node's output type, read from its `NodeDef` generic (Zod's own generic is invariant). */
type OutputOf<N> = N extends NodeDef<any, infer O, any, any, any> ? O : unknown;

/** The gate's `show` as stored: the DAG runtime hands it the output it has already validated. */
const showOf = (nodeId: string, show: ((output: never) => string) | undefined): Pick<NodeHumanReviewConfig, "show"> => {
  if (show === undefined) return {};
  if (typeof show !== "function") {
    throw new Error(`human-review show must be a function from the node's output to text (node '${nodeId}')`);
  }
  return { show: (output: unknown): string => show(output as never) };
};

/**
 * Gate any node (e.g. an LLM draft to approve before sending); the reviewer sees,
 * and may edit, its output. The sole site that parses the config into what the
 * gate stores: throws at construction on a blank prompt, an impossible deadline,
 * a non-function `show`, or when the node is already gated (re-gating would
 * silently drop the first prompt).
 */
export const withHumanReview = <N extends DagDef["nodes"][number]>(
  node: N,
  config: HumanReviewConfig<OutputOf<N>>,
): N => {
  const prompt = asNonEmptyString(config.prompt);
  if (prompt === undefined) {
    throw new Error(
      `human-review prompt must be a non-empty string (node '${node.id}'): the prompt is what the reviewer reads to decide`,
    );
  }
  if (node.humanReview !== undefined) {
    throw new Error(
      `node '${node.id}' already carries a human-review gate (prompt '${node.humanReview.prompt}'): a node can be gated at most once — re-gating would silently drop the first prompt`,
    );
  }
  return {
    ...node,
    humanReview: {
      prompt,
      ...deadlineOf(node.id, config),
      ...showOf(node.id, config.show),
      ...readOnlyFieldsOf(node.id, config.readOnlyFields),
    },
  };
};

export interface HumanReviewNodeConfig<T> extends HumanReviewConfig<T> {
  readonly id: string;
  /** Both input and output: the gate forwards the upstream output unchanged. */
  readonly schema: z.ZodType<T>;
}

/** A passthrough gate that suspends to review the upstream node's output. */
export const createHumanReviewNode = <T>(
  config: HumanReviewNodeConfig<T>,
): NodeDef<T, T, FrameworkError, readonly []> =>
  withHumanReview(
    createTransformNode({
      id: config.id,
      inputSchema: config.schema,
      outputSchema: config.schema,
      transform: (input) => ok(input),
    }),
    config,
  );

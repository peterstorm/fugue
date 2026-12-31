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

export interface HumanReviewConfig {
  readonly prompt: string;
  /**
   * How long the review can be decided, in milliseconds; then the run ends. A
   * whole number of at least 1000. The host's own limit is used when it is
   * shorter, or when this is unset.
   */
  readonly decideWithinMs?: number;
}

/** The deadline as a gate stores it. Throws on one that no reviewer could be held to. */
const deadlineOf = (nodeId: string, { decideWithinMs }: HumanReviewConfig): Pick<NodeHumanReviewConfig, "decideWithinMs"> => {
  if (decideWithinMs === undefined) return {};
  const parsed = asReviewWindowMs(decideWithinMs);
  if (parsed === undefined) {
    throw new Error(`human-review decideWithinMs must be a whole number of milliseconds, at least 1000 (node '${nodeId}'): got ${decideWithinMs}`);
  }
  return { decideWithinMs: parsed };
};

/**
 * Gate any node (e.g. an LLM draft to approve before sending); the reviewer sees,
 * and may edit, its output. The sole site that parses the config into what the
 * gate stores: throws at construction on a blank prompt or an impossible
 * deadline, or when the node is already gated (re-gating would silently drop the
 * first prompt).
 */
export const withHumanReview = <N extends DagDef["nodes"][number]>(
  node: N,
  config: HumanReviewConfig,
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
  return { ...node, humanReview: { prompt, ...deadlineOf(node.id, config) } };
};

export interface HumanReviewNodeConfig<T> extends HumanReviewConfig {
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

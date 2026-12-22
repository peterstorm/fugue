// The key a node with a declared effect receives (ADR-0118). Everything in its
// scope is the same on a retry and on a resume, so the key is too.

import { createHash } from "node:crypto";
import type { FrameworkError } from "../types/errors.js";
import type { DagId, NodeId } from "../types/ids.js";
import type { MappedChildScope } from "../types/mapped-child-scope.js";
import { type Result, err, ok } from "../types/result.js";
import { safeErrorMessage } from "../types/safe-error.js";
import type { SideEffectProfile } from "../types/side-effects.js";

export interface KeyScope {
  readonly idempotencyNamespace?: string | undefined;
  readonly dagId: DagId;
}

/**
 * The namespace of one item's child run. A child runs under its own DAG id, so
 * the parent DAG, the map node and the item index go into the namespace. The
 * execution epoch stays out: a reviewer's reroute starts a new one, and an item
 * that keeps its index must still act once. An item that moves gets a new key.
 */
export const mappedChildNamespace = (
  parent: KeyScope,
  { mapNodeId, index }: Pick<MappedChildScope, "mapNodeId" | "index">,
): string => JSON.stringify([parent.idempotencyNamespace ?? null, parent.dagId, mapNodeId, index]);

/** A digest: 64 characters that any system takes as a key, and none of the author's data. */
const scopedKey = (scope: KeyScope, nodeId: NodeId, key: string): string =>
  createHash("sha256")
    .update(JSON.stringify([scope.idempotencyNamespace ?? null, scope.dagId, nodeId, key]))
    .digest("hex");

/**
 * The node's scoped key, or `undefined` when it declares none. Without a usable
 * key the effect could happen twice unnoticed, so the node fails before it runs.
 */
export const idempotencyKeyFor = (
  scope: KeyScope,
  nodeId: NodeId,
  { idempotencyKey }: SideEffectProfile,
  input: unknown,
): Result<string | undefined, FrameworkError> => {
  const refuse = (problem: string): Result<never, FrameworkError> =>
    err({
      kind: "node-crash",
      nodeId,
      retriability: "non-retriable",
      message: `idempotencyKey of node '${nodeId}' ${problem}`,
    });
  if (idempotencyKey === undefined) return ok(undefined);
  let key: unknown;
  try {
    key = idempotencyKey(input);
  } catch (thrown) {
    return refuse(`threw: ${safeErrorMessage(thrown)}`);
  }
  return typeof key === "string" && key.trim() !== ""
    ? ok(scopedKey(scope, nodeId, key))
    : refuse("must return a non-empty string");
};

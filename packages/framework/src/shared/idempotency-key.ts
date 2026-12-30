// The key a node, or a tool that a model calls, receives for its declared effect
// (ADR-0118, ADR-0140). Its scope is the same on a retry and on a resume, so the
// key is too when the author's function returns the same string. A tool's input
// is chosen by the model and can differ.

import { createHash } from "node:crypto";
import type { FrameworkError } from "../types/errors.js";
import type { DagId, NodeId } from "../types/ids.js";
import type { MappedChildScope } from "../types/mapped-child-scope.js";
import { type Result, err, ok } from "../types/result.js";
import { safeErrorMessage } from "../types/safe-error.js";
import type { SideEffectProfile, ToolSideEffects } from "../types/side-effects.js";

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
const scopedKey = (scope: KeyScope, path: readonly string[], key: string): string =>
  createHash("sha256")
    .update(JSON.stringify([scope.idempotencyNamespace ?? null, scope.dagId, ...path, key]))
    .digest("hex");

interface Owner {
  readonly nodeId: NodeId;
  /** What the key belongs to, below the DAG; a tool's path is longer than a node's, so the two never meet. */
  readonly path: readonly string[];
  readonly label: string;
}

/**
 * The owner's scoped key, or `undefined` when it declares none. Without a usable
 * key the effect could happen twice unnoticed, so it must not be performed.
 */
const keyFor = <I>(
  scope: KeyScope,
  { nodeId, path, label }: Owner,
  idempotencyKey: ((input: I) => string) | undefined,
  input: I,
): Result<string | undefined, FrameworkError> => {
  const refuse = (problem: string): Result<never, FrameworkError> =>
    err({
      kind: "node-crash",
      nodeId,
      retriability: "non-retriable",
      message: `idempotencyKey of ${label} ${problem}`,
    });
  if (idempotencyKey === undefined) return ok(undefined);
  let key: unknown;
  try {
    key = idempotencyKey(input);
  } catch (thrown) {
    return refuse(`threw: ${safeErrorMessage(thrown)}`);
  }
  return typeof key === "string" && key.trim() !== ""
    ? ok(scopedKey(scope, path, key))
    : refuse("must return a non-empty string");
};

/** The key of a node's own effect. */
export const idempotencyKeyFor = (
  scope: KeyScope,
  nodeId: NodeId,
  { idempotencyKey }: SideEffectProfile,
  input: unknown,
): Result<string | undefined, FrameworkError> =>
  keyFor(scope, { nodeId, path: [nodeId], label: `node '${nodeId}'` }, idempotencyKey, input);

/** The key of one tool's effect, for the input the model chose. */
export const toolIdempotencyKeyFor = <I>(
  scope: KeyScope,
  nodeId: NodeId,
  tool: { readonly name: string; readonly sideEffects: ToolSideEffects<I> },
  input: I,
): Result<string | undefined, FrameworkError> =>
  keyFor(
    scope,
    { nodeId, path: [nodeId, tool.name], label: `tool '${tool.name}' in node '${nodeId}'` },
    tool.sideEffects.idempotencyKey,
    input,
  );

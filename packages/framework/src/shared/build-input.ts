// buildNodeInput — assemble a node's input value from its incoming sources.

import type { IncomingSources } from "./incoming.js";
import type { Result } from "../types/result.js";
import { ok, err } from "../types/result.js";
import type { FrameworkError } from "../types/errors.js";
import type { NodeId } from "../types/ids.js";

/**
 * Build a node's input value from its incoming sources:
 * - none: `undefined` (a source node, C0); the request arrives only via a
 *   `DAG_INPUT` edge, whose `"$input"` output is seeded at run start;
 * - exactly one (required, or a selected sole optional router edge): the bare
 *   upstream value — a one-key envelope would be pure overhead;
 * - two or more: an object keyed by `required ∪ optional`, absent optionals `undefined`.
 *
 * A missing required (or selected sole optional) source is a non-retriable
 * `node-crash`: checkpoint corruption or a framework ordering bug.
 */
export const buildNodeInput = (
  outputs: ReadonlyMap<string, unknown>,
  incoming: IncomingSources,
  nodeId: NodeId,
): Result<unknown, FrameworkError> => {
  const { required, optional } = incoming;
  const missing = (role: string, source: string): Result<never, FrameworkError> => err({
    kind: "node-crash" as const,
    nodeId,
    retriability: "non-retriable" as const,
    message: `BUG: ${role} source '${source}' has no output in the outputs map. ` +
      `This indicates checkpoint corruption or a framework ordering bug.`,
  });

  const absentRequired = required.find((dep) => !outputs.has(dep));
  if (absentRequired !== undefined) return missing("required", absentRequired);

  const sources = [...required, ...optional];
  if (sources.length === 0) return ok(undefined);
  if (sources.length === 1) {
    const source = sources[0]!;
    return outputs.has(source) ? ok(outputs.get(source)) : missing("sole optional", source);
  }
  return ok(Object.fromEntries(sources.map((source) => [source, outputs.get(source)])));
};

import { createHash } from "node:crypto";
import type { DagDef, EdgeDef } from "../types/dag.js";
import { isConditionalEdge, isDefaultEdge } from "../types/dag.js";

/**
 * Framework version stamped onto every checkpoint meta. Resume rejects when
 * the stored value differs from this — semantics of validation, retry, or
 * output coercion can change across framework releases, so resuming with an
 * older meta would mix two contracts. Bump this on any change that alters
 * how cached node outputs are interpreted.
 *
 * - "1" — initial.
 * - "2" — ADR 0017: `deps`/optionalDeps removed from NodeDef; per-node
 *   input shape derived from edges. Fingerprint payload no longer includes
 *   deps. Old checkpoints reference fields that no longer exist on
 *   reconstructed NodeDefs and can't be safely resumed.
 * - "3" — ADR 0153: `RecordedEvent` envelopes are runtime-branded; replay
 *   unwraps only minted envelopes and no longer shape-sniffs raw events.
 */
export const FRAMEWORK_VERSION = "3";

/** One edge's stable identity: endpoints, kind, and a predicate's label and version. */
export const edgeKey = (e: EdgeDef): string => {
  if (isConditionalEdge(e)) return `${e.from}->${e.to}|when:${e.when.label}:${e.when.version}`;
  if (isDefaultEdge(e)) return `${e.from}->${e.to}|default`;
  return `${e.from}->${e.to}`;
};

/** Whether a stored value has the form `dagFingerprint` gives. */
export const isDagFingerprint = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

/**
 * Stable structural hash of a DAG gating resume: node IDs and kinds, sorted
 * edges (with predicate label/version and the default marker) and the output
 * node. Topology only, and byte-stable: checkpoints written before the
 * behaviour manifest (ADR-0116) carry nothing else. `behaviour-manifest.ts`
 * covers schemas, gates, side effects, mapped children and LLM settings.
 */
export const dagFingerprint = (dag: DagDef): string => {
  const nodes = dag.nodes
    .map((n) => `${n.id}|${n.kind}`)
    .sort()
    .join("\n");
  const edges = dag.edges.map(edgeKey).sort().join("\n");
  const output = dag.outputNodeId ?? "";
  const payload = `${dag.id}\n${nodes}\n${edges}\n${output}`;
  return createHash("sha256").update(payload).digest("hex");
};

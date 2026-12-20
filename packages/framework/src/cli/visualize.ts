// fugue visualize — render a DAG file as a Mermaid flowchart. Wraps
// `runDescribe` and deliberately skips lint's `analyzeDag` checks: drawing a
// wrong-but-importable topology is often how the mistake is found.

import { match } from "ts-pattern";
import type { DescribedDag, DescribedEdge } from "../describe/index.js";
import { runDescribe } from "./describe.js";
import { LINE_TERMINATORS } from "./identifiers.js";
import { DAG_INPUT } from "../types/ids.js";
import type { LintError } from "./types.js";

type VisualizeResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly format: "mermaid";
      readonly diagram: string;
      /** `runDescribe`'s non-fatal schema-serialization warnings. */
      readonly warnings: readonly string[];
    }
  | { readonly ok: false; readonly path: string; readonly errors: readonly LintError[] };

// Mermaid node ids must avoid `:`/`$` and other specials. The encoding must be:
//   1. INJECTIVE — node ids may contain `_`, `:` and `-` (ID_PATTERN), and
//      distinct ids must map to distinct Mermaid tokens (`a:b` and a_b must
//      never merge into one node). The escape scheme below (`_` doubles as
//      the lead-in, `:`/`-` get fixed 2-char escapes, anything else a
//      `_x<hex>_` escape) is decodable left-to-right, hence injective.
//   2. NAMESPACED — the `n_` prefix keeps real ids disjoint from the reserved
//      `dag_input` / `dag_output` virtual tokens (a node literally named
//      `dag_input` must not merge with the request node).
// Rendered labels still show the original id; only the token is encoded.
const ID_CHAR_ESCAPES: ReadonlyMap<string, string> = new Map([
  ["_", "__"],
  [":", "_c"],
  ["-", "_d"],
]);
const escapeIdChar = (c: string): string =>
  ID_CHAR_ESCAPES.get(c) ?? `_x${c.charCodeAt(0).toString(16)}_`;
const safeId = (id: string): string =>
  id === DAG_INPUT ? "dag_input" : `n_${id.replace(/[^A-Za-z0-9]/g, escapeIdChar)}`;

// Labels sit inside Mermaid's double-quoted syntax: a `"` would close the
// quote and a line terminator would break the one-line statement.
const escapeLabel = (s: string): string =>
  s.replace(/"/g, "&quot;").replace(LINE_TERMINATORS, " ");

const edgeLine = (e: DescribedEdge): string => {
  const from = safeId(e.from);
  const to = safeId(e.to);
  return match(e)
    .with({ kind: "unconditional" }, () => `    ${from} --> ${to}`)
    .with(
      { kind: "conditional" },
      (c) => `    ${from} -->|"${escapeLabel(c.predicateLabel)} (v${c.predicateVersion})"| ${to}`,
    )
    .with({ kind: "default" }, () => `    ${from} -.->|default| ${to}`)
    .exhaustive();
};

/**
 * Render a `DescribedDag` as a Mermaid flowchart. Nodes are labeled
 * `id + kind` (human-review gates get a distinct shape + class), conditional
 * edges carry their predicate label/version, the `$input` virtual source is
 * rendered when any edge references it, and capabilities are annotated on
 * the title line.
 */
export const describedToMermaid = (dag: DescribedDag): string => {
  const lines: string[] = [];

  const caps = dag.capabilities.length > 0 ? ` (capabilities: ${dag.capabilities.join(", ")})` : "";
  lines.push("---", `title: "${escapeLabel(`${dag.id}${caps}`)}"`, "---");
  lines.push("flowchart TD");

  if (dag.edges.some((e) => e.from === DAG_INPUT)) {
    lines.push(`    dag_input(["$input (request)"])`);
  }

  for (const node of dag.nodes) {
    if (node.kind === "map") {
      const gather = node.mapping.gather === null
        ? "gather: custom reducer"
        : `gather: collect → ${node.mapping.gather.field}`;
      const label = escapeLabel(
        `${node.id}<br/>map<br/>width: ${node.mapping.widthFrom} × n ` +
        `(0 ≤ n ≤ ${node.mapping.maxWidth})<br/>child: ${node.mapping.childDagId}<br/>${gather}`,
      );
      lines.push(`    ${safeId(node.id)}[["${label}"]]`);
      continue;
    }
    const label = escapeLabel(`${node.id}<br/>${node.kind}`);
    // Human-review gates suspend the run — render as a hexagon and tag the class.
    lines.push(
      node.humanReview
        ? `    ${safeId(node.id)}{{"${label} [human review]"}}`
        : `    ${safeId(node.id)}["${label}"]`,
    );
  }

  for (const edge of dag.edges) {
    lines.push(edgeLine(edge));
  }

  if (dag.outputNodeId !== null) {
    lines.push(`    ${safeId(dag.outputNodeId)} --> dag_output(["output"])`);
  }

  const reviewIds = dag.nodes.filter((n) => n.humanReview).map((n) => safeId(n.id));
  if (reviewIds.length > 0) {
    lines.push(`    classDef humanReview stroke-width:3px,stroke:#c00;`);
    lines.push(`    class ${reviewIds.join(",")} humanReview;`);
  }

  return lines.join("\n");
};

/** Visualize a DAG file. Wraps `runDescribe`; failures surface identically. */
export const runVisualize = async (path: string): Promise<VisualizeResult> => {
  const described = await runDescribe(path);
  if (!described.ok) {
    return { ok: false, path: described.path, errors: described.errors };
  }
  return {
    ok: true,
    path: described.path,
    format: "mermaid",
    diagram: describedToMermaid(described.dag),
    warnings: described.warnings,
  };
};

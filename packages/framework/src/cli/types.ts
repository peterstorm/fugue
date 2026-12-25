// CLI result types: stable JSON shapes for human readers and machine
// harnesses (LLM authoring tools). Callers branch on `ok`.

import type { FrameworkError } from "../types/errors.js";
import type { NodeId } from "../types/ids.js";
import type { DescribedDag } from "../describe/index.js";
import type { Shape } from "./new-templates.js";
import { SHAPE_HELPER_NAME, type Kebab, type KebabIdent } from "./identifiers.js";

/**
 * What the edge schema check could decide, per check: a fan-in has one for each
 * source, a map more for its insides. `unknown` ones depend on something only a
 * parse can tell (a refinement, a bound, a transform) or on a schema the check
 * does not have or cannot read, such as the request's.
 */
export interface EdgeSchemaCounts {
  readonly compatible: number;
  readonly unknown: number;
}

/**
 * Lint outcome. `advisories` is always an array, and `errors` is always an
 * array on the failure arm, so consumers never branch on cardinality or presence.
 */
export type LintResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly advisories: readonly LintAdvisory[];
      readonly edgeSchemas: EdgeSchemaCounts;
    }
  | {
      readonly ok: false;
      readonly path: string;
      readonly errors: readonly LintError[];
      readonly advisories: readonly LintAdvisory[];
    };

// The indexed access below cannot catch an extra key; this alias resolves to
// `never` (a compile error) if `SHAPE_HELPER_NAME` names a non-shape.
type _NoExtraShapes = Exclude<keyof typeof SHAPE_HELPER_NAME, Shape> extends never ? true : never;
const _noExtraShapes: _NoExtraShapes = true;
void _noExtraShapes;

// Indexing by `Shape` fails to compile if `SHAPE_HELPER_NAME` misses a shape.
type ShapeHelper = (typeof SHAPE_HELPER_NAME)[Shape];

/** Non-fatal lint hint: never sets `ok: false`. */
export type LintAdvisory =
  | {
      readonly kind: "shape-helper-hint";
      readonly message: string;
      /** The constructor the manual DAG is isomorphic to. */
      readonly helper: ShapeHelper;
    }
  | {
      /**
       * A transform whose input and output schemas are the same reference AND
       * whose sole source is `DAG_INPUT` (the pre-0.2.0 request-carrier idiom).
       * Both conjuncts are required. The fix is a `DAG_INPUT` edge straight to
       * the consumer.
       */
      readonly kind: "redundant-passthrough";
      readonly message: string;
      readonly nodeId: NodeId;
    };

/** Discriminated lint error; `kind` is stable for machine consumers. */
export type LintError =
  | {
      readonly kind: "import-failed";
      readonly message: string;
      readonly stack?: string | undefined;
    }
  | {
      readonly kind: "no-default-export";
      readonly message: string;
    }
  | {
      readonly kind: "missing-dag-field";
      readonly message: string;
    }
  | {
      readonly kind: "dag-definition-error";
      readonly dagId: string;
      readonly message: string;
      readonly detail: FrameworkError;
    }
  | {
      /** A framework invariant violation: the validator should have caught it earlier. */
      readonly kind: "describe-failed";
      readonly message: string;
      readonly detail: FrameworkError;
    }
  | {
      /**
       * A fan-in node (2+ incoming edges, or a conditional/default source)
       * whose `z.object` input keys differ from its incoming node ids. The
       * runtime keys that input by source id, so the mismatch would fail at
       * runtime; lint catches it earlier.
       */
      readonly kind: "fan-in-key-mismatch";
      readonly nodeId: NodeId;
      readonly message: string;
      /** Incoming source ids with no matching schema key. */
      readonly missingKeys: readonly string[];
      /** Schema keys with no matching incoming source. */
      readonly extraKeys: readonly string[];
    }
  | {
      /**
       * A producer can return a value its consumer's `inputSchema` refuses.
       * `defineDag` already throws when every value is refused, except on
       * `DAG_INPUT` edges, whose schema only the registration knows, and on
       * boundaries inside a map. Those are always `some`: a map over no items
       * passes them.
       */
      readonly kind: "edge-schema-mismatch";
      /** The consumer, or the map node when the boundary is inside its child. */
      readonly nodeId: NodeId;
      readonly message: string;
      /** The producing node ids. */
      readonly sources: readonly NodeId[];
      /** The map nodes, outermost first, whose child DAG holds `sources`; empty when they sit beside `nodeId`. */
      readonly sourcesInside: readonly NodeId[];
      /** Where in the value; empty for the value itself. */
      readonly path: readonly string[];
      readonly rejects: "every" | "some";
    }
  | {
      /**
       * `analyzeDag` threw on an accepted DAG: an analyzer bug, surfaced so a
       * real `fan-in-key-mismatch` can never pass lint behind a crash.
       */
      readonly kind: "analyzer-failed";
      readonly message: string;
    };

/**
 * Flatten a `LintError` to one problem string for terminal outcomes, keeping
 * the `stack` / `detail` payload that a bare message would drop.
 */
export const formatLintError = (e: LintError): string => {
  const head = `${e.kind}: ${e.message}`;
  if ("stack" in e && e.stack !== undefined) return `${head}\n${e.stack}`;
  if ("detail" in e) return `${head}\ndetail: ${JSON.stringify(e.detail)}`;
  return head;
};

/**
 * One built-in capability emitted by `fugue capabilities`: `name` goes in a
 * node's `requires`, `clientType` names the value injected into `ctx[name]`.
 */
export interface CapabilityCatalogEntry {
  readonly name: string;
  readonly description: string;
  readonly clientType: string;
  readonly reference: string;
}

/**
 * Outcome of `fugue capabilities`. Always `ok: true` (static data), kept so
 * consumers branch on `ok` uniformly. Adapter-provided capabilities exist only
 * when the host wires them, so they are described via `custom`, not listed.
 */
export interface CapabilitiesResult {
  readonly ok: true;
  readonly builtin: readonly CapabilityCatalogEntry[];
  readonly custom: {
    readonly mechanism: string;
    readonly howToDeclare: string;
    readonly discover: string;
    readonly seeAlso: readonly string[];
  };
}

/** `fugue new` outcome. */
export type NewResult =
  | {
      readonly ok: true;
      /** Absolute path of the generated DAG directory. */
      readonly dir: string;
      readonly shape: Shape;
      readonly team: Kebab;
      readonly name: KebabIdent;
      readonly llm: boolean;
      /** Whether a human-review gate (ADR-0060) was scaffolded. */
      readonly review: boolean;
      /** Files written, relative to the root that contains dags/. */
      readonly files: readonly string[];
      /** Ordered, copy-pasteable follow-up commands for the author. */
      readonly nextSteps: readonly string[];
      /** Gauntlet advisories (`--from` / compose); `[]` for template scaffolds. */
      readonly advisories: readonly LintAdvisory[];
      /** Gauntlet schema-serialization warnings; `[]` for template scaffolds. */
      readonly warnings: readonly string[];
    }
  | {
      // No `warnings`/`advisories`: they describe a produced artifact, and
      // nothing was written. The asymmetry is deliberate.
      readonly ok: false;
      readonly problems: readonly string[];
    };

/**
 * Describe outcome. Runs `defineDag`'s structural validation but not the
 * `analyzeDag` checks `fugue lint` adds, so a DAG can fail lint yet describe.
 */
export type DescribeResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly dag: DescribedDag;
      /** Schema-serialization warnings; the affected schema ships as `null`. */
      readonly warnings: readonly string[];
    }
  | {
      // No `warnings`: any accumulated before a describe failure are dropped
      // with the payload, mirroring `NewResult`.
      readonly ok: false;
      readonly path: string;
      readonly errors: readonly LintError[];
    };

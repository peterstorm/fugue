// Regression guard for the golden DAG examples.
//
// Every file in `dags/` is a copy-paste-ready authoring example referenced by
// `@fuguejs/framework/docs/llm-dag-authoring.md`. This suite imports each one through the same
// `runLint` the `fugue` CLI uses, so a structurally broken example fails the
// build instead of silently rotting in the docs. (Type-level correctness —
// including `requires` validity — is covered separately by `tsc --noEmit`.)

import { describe, it, expect } from "bun:test";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { runLint } from "@fuguejs/framework";

const dagsDir = resolve(import.meta.dir, "..", "..", "dags");

const exampleFiles = readdirSync(dagsDir)
  .filter((name) => name.endsWith(".ts"))
  .sort();

/** Edges lint can decide, and those only a parse can. */
const EDGE_SCHEMAS: Readonly<Record<string, { readonly compatible: number; readonly unknown: number }>> = {
  "01-linear.ts": { compatible: 2, unknown: 0 },
  "02-fan-out.ts": { compatible: 5, unknown: 0 },
  "03-diamond.ts": { compatible: 5, unknown: 0 },
  "04-router.ts": { compatible: 4, unknown: 0 },
  "05-guardrail.ts": { compatible: 2, unknown: 0 },
  "06-http-capability.ts": { compatible: 1, unknown: 0 },
  "07-documents-capability.ts": { compatible: 1, unknown: 0 },
  "08-multi-source-join.ts": { compatible: 5, unknown: 0 },
  "09-dag-factory-seams.ts": { compatible: 4, unknown: 0 },
  "10-human-review.ts": { compatible: 3, unknown: 0 },
  "11-map.ts": { compatible: 3, unknown: 0 },
  "12-idempotency-key.ts": { compatible: 1, unknown: 0 },
  "13-llm-tools.ts": { compatible: 1, unknown: 0 },
};

describe("golden DAG examples", () => {
  it("ships exactly the documented set of examples", () => {
    expect(exampleFiles).toEqual(Object.keys(EDGE_SCHEMAS).sort());
  });

  for (const file of exampleFiles) {
    it(`${file} lints clean`, async () => {
      const result = await runLint(resolve(dagsDir, file));
      if (!result.ok) {
        // Surface the structured error so a failure is actionable, not opaque.
        throw new Error(`${file} failed to lint: ${JSON.stringify(result.errors, null, 2)}`);
      }
      expect(result.ok).toBe(true);
      expect(result.edgeSchemas).toEqual(EDGE_SCHEMAS[file]!);
    });
  }
});

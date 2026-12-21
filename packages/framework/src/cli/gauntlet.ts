// The validation gauntlet — prove an AuthoredDag through the real machinery:
// codegen → write `dag.ts` to a staging dir → import it (`defineDag`'s
// structural validation) → `fugue lint` → `fugue describe`. Shared by
// `fugue compose` and `fugue new --from`.
//
// The staging dir lives under `root` (`.fugue-compose/draft-*`, whichever
// command runs) so the generated file resolves `@fuguejs/*` through the
// project's node_modules. Cleanup is best-effort and never masks the verdict.
//
// Every import adds one un-unloadable ESM module record to the process; a
// compose session accumulates one per draft or repair round. `maxRepairs`
// bounds repairs per draft, and each refinement starts a fresh budget.

import { mkdir, mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DescribedDag } from "../describe/index.js";
import type { AuthoredDag } from "./authored.js";
import { buildAuthoredScaffold } from "./authored-codegen.js";
import { runDescribe } from "./describe.js";
import { runLint } from "./lint.js";
import type { LintError, LintResult } from "./types.js";

/**
 * Gauntlet verdict. The ok arm carries the `DescribedDag` of the generated
 * module, so consumers show what the code actually builds.
 */
export type GauntletResult =
  | {
      readonly ok: true;
      readonly described: DescribedDag;
      readonly advisories: LintResult["advisories"];
      /** `runDescribe`'s non-fatal schema-serialization warnings. */
      readonly warnings: readonly string[];
    }
  | {
      readonly ok: false;
      readonly errors: readonly LintError[];
      readonly advisories: LintResult["advisories"];
    };

/**
 * I/O collaborators, injectable for branches a real generated module makes
 * nearly unrepresentable (describe failing after lint passed, cleanup failing).
 * Production uses the defaults; `warn` defaults to stderr.
 */
export interface GauntletDeps {
  readonly lint?: typeof runLint;
  readonly describe?: typeof runDescribe;
  readonly cleanup?: typeof rm;
  readonly removeBase?: typeof rmdir;
  readonly warn?: (message: string) => void;
}

export const runGauntlet = async (
  dag: AuthoredDag,
  root: string,
  deps: GauntletDeps = {},
): Promise<GauntletResult> => {
  const lintDag = deps.lint ?? runLint;
  const describeDag = deps.describe ?? runDescribe;
  const cleanup = deps.cleanup ?? rm;
  const removeBase = deps.removeBase ?? rmdir;
  const warn = deps.warn ?? ((message: string): void => void process.stderr.write(message));
  const scaffold = buildAuthoredScaffold(dag);
  const stagingBase = join(root, ".fugue-compose");
  await mkdir(stagingBase, { recursive: true });
  const staging = await mkdtemp(join(stagingBase, "draft-"));
  try {
    const dagPath = join(staging, "dag.ts");
    await writeFile(dagPath, scaffold.dagTs, "utf-8");
    const lint = await lintDag(dagPath);
    if (!lint.ok) {
      return { ok: false, errors: lint.errors, advisories: lint.advisories };
    }
    // Re-imports a module `runLint` just imported successfully: a cache hit.
    const described = await describeDag(dagPath);
    if (!described.ok) {
      return { ok: false, errors: described.errors, advisories: lint.advisories };
    }
    return {
      ok: true,
      described: described.dag,
      advisories: lint.advisories,
      warnings: described.warnings,
    };
  } finally {
    // A throw inside `finally` would replace the verdict; warn, never throw.
    await cleanup(staging, { recursive: true, force: true }).catch((e: unknown) =>
      warn(
        `warning: failed to clean up compose staging dir ${staging}: ${e instanceof Error ? e.message : String(e)}\n`,
      ),
    );
    // Remove the empty base. ENOTEMPTY (a concurrent draft) and ENOENT (lost
    // the removal race) are expected; any other code warns.
    await removeBase(stagingBase).catch((e: unknown) => {
      const code = (e as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOTEMPTY" || code === "ENOENT") return;
      warn(
        `warning: failed to remove compose staging base ${stagingBase}: ${e instanceof Error ? e.message : String(e)}\n`,
      );
    });
  }
};

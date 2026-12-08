// The project's one lint entry (scripts/lint.ts): it resolves Loom's linter
// through package resolution from the repository, strips PI_CODING_AGENT from
// the linter's environment, and, where the linter is not installed, exits 2
// with one line naming the package and the fix.

import { afterAll, describe, expect, it } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LINTER_MISSING_EXIT, LINTER_SPECIFIER, lintEnvOf, resolveLinter } from "../lint.ts";

const ROOT = resolve(import.meta.dir, "../..");
const NOWHERE = mkdtempSync(join(tmpdir(), "lint-entry-"));
afterAll(() => rmSync(NOWHERE, { recursive: true, force: true }));

describe("scripts/lint.ts — the project's one lint entry", () => {
  it("resolves the linter from the repository by its package specifier", () => {
    const linter = resolveLinter(ROOT);
    if (!linter.ok) throw new Error(linter.error);
    expect(linter.value.endsWith("/scripts/lint-project.ts")).toBe(true);
  });

  it("answers one line naming the package and the fix where the linter is not installed", () => {
    expect(resolveLinter(NOWHERE)).toEqual({
      ok: false,
      error: `lint: the Loom linter (${LINTER_SPECIFIER}) is not installed under ${NOWHERE}; run \`bun install\` to install @peterstorm/loom`,
    });
  });

  it("run from a checkout without the linter, exits 2 with that line on stderr and nothing on stdout", () => {
    mkdirSync(join(NOWHERE, "scripts"), { recursive: true });
    copyFileSync(join(ROOT, "scripts/lint.ts"), join(NOWHERE, "scripts/lint.ts"));
    const run = Bun.spawnSync(["bun", join(NOWHERE, "scripts/lint.ts"), "--json"], { cwd: NOWHERE });
    expect({ exitCode: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() }).toEqual({
      exitCode: LINTER_MISSING_EXIT,
      stdout: "",
      stderr: `lint: the Loom linter (${LINTER_SPECIFIER}) is not installed under ${NOWHERE}; run \`bun install\` to install @peterstorm/loom\n`,
    });
  });

  it("hands the linter the caller's environment without PI_CODING_AGENT", () => {
    expect(lintEnvOf({ PI_CODING_AGENT: "1", PATH: "/bin", HOME: "/home/x" })).toEqual({ PATH: "/bin", HOME: "/home/x" });
    expect(lintEnvOf({ PATH: "/bin" })).toEqual({ PATH: "/bin" });
  });
});

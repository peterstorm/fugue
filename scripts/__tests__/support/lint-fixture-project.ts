// One lint of a throwaway project, through the project's one lint entry
// (scripts/lint.ts, what `bun run lint` runs). A lint-rule test copies the
// committed rule files it is about into the project verbatim, writes each
// fixture file at the path it stands for, and reads the CLI's JSON verdict. It
// imports nothing of the engine.

import { afterAll } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { RULES_DIR } from "../../contract-brand-families.ts";

const ROOT = resolve(import.meta.dir, "../../..");
/** The project's one lint entry: `bun run lint` runs it too. */
const LINT_ENTRY = join(ROOT, "scripts/lint.ts");

export type Violation = { readonly file: string; readonly line: number; readonly rule: string; readonly text: string };
export type Verdict = { readonly violations: readonly Violation[]; readonly errorCount: number };
export type LintRun = { readonly exitCode: number | null; readonly verdict: Verdict; readonly stderr: string };

const isRecord = (raw: unknown): raw is Record<string, unknown> => typeof raw === "object" && raw !== null;

/** One wire violation, decoded: anything else is a broken verdict, never an empty one. */
const violationOf = (raw: unknown): Violation => {
  if (!isRecord(raw) || typeof raw.file !== "string" || typeof raw.line !== "number" || !Number.isInteger(raw.line) || typeof raw.rule !== "string" || typeof raw.text !== "string") {
    throw new Error(`not a lint violation: ${JSON.stringify(raw)}`);
  }
  return { file: raw.file, line: raw.line, rule: raw.rule, text: raw.text };
};

const parseVerdict = (stdout: string): Verdict => {
  const raw: unknown = JSON.parse(stdout);
  if (!isRecord(raw) || !Array.isArray(raw.violations) || typeof raw.errorCount !== "number") throw new Error(`not a lint verdict: ${stdout}`);
  return { violations: raw.violations.map(violationOf), errorCount: raw.errorCount };
};

/**
 * Lint `fixtures` (project-relative path → file content) once, `--json`, in a
 * fresh project whose rules are the named committed files of the rules
 * directory, copied verbatim. The project is removed after the calling file's
 * tests.
 */
export const lintFixtureProject = (name: string, ruleFiles: readonly string[], fixtures: ReadonlyMap<string, string>): LintRun => {
  const project = mkdtempSync(join(tmpdir(), `${name}-`));
  afterAll(() => rmSync(project, { recursive: true, force: true }));
  mkdirSync(join(project, RULES_DIR), { recursive: true });
  for (const file of ruleFiles) copyFileSync(join(ROOT, RULES_DIR, file), join(project, RULES_DIR, file));
  for (const [path, content] of fixtures) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), content);
  }
  const run = Bun.spawnSync(["bun", LINT_ENTRY, "--tier=immediate", "--json", "--no-baseline-check", ...fixtures.keys()], { cwd: project });
  return { exitCode: run.exitCode, verdict: parseVerdict(run.stdout.toString()), stderr: run.stderr.toString() };
};

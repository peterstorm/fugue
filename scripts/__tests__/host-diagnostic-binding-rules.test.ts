// The host diagnostic binding's two lint guards (#96), tested against the
// committed files through the project's one lint entry
// (support/lint-fixture-project.ts):
//
//   - the binding's boundary in .claude/linter/rules/config.json: the binding
//     is a leaf over the domain and the framework, and the HTTP shell and the
//     adapters, whose allow lists fail closed, may import it;
//   - .claude/linter/rules/host-diagnostic-fallback-single-binding.json: no
//     module other than the binding, the domain rule's owner and the
//     capability lifecycle names `logWithoutThrowingTo`, so a second binding
//     (the one #96 moved out of hitl/) cannot come back.
//
// Fixture import lines are built by `importLine`, so the linter's text-based
// import extractor does not read this file's own test data as its imports.

import { describe, expect, it } from "bun:test";
import { lintFixtureProject } from "./support/lint-fixture-project.ts";

const RULE = "host-diagnostic-fallback-single-binding";

/** One fixture line and whether the lint must refuse it. */
type Line = { readonly text: string; readonly refused: boolean };
type Fixture = { readonly path: string; readonly lines: readonly Line[] };

/** A fixture text is one physical line: a verdict binds to it by written line number. */
const fixtureLine = (text: string, refused: boolean): Line => {
  if (text.includes("\n")) throw new Error(`a fixture text must be one line: ${JSON.stringify(text)}`);
  return { text, refused };
};

const refused = (text: string): Line => fixtureLine(text, true);
const allowed = (text: string): Line => fixtureLine(text, false);

/** `import <clause> from "<specifier>";`, assembled at run time. */
const importLine = (clause: string, specifier: string): string => ["import", clause, "from", `${JSON.stringify(specifier)};`].join(" ");

// ── The single-binding rule ──────────────────────────────────────────────────

/** Every way a module could bind the domain rule itself. */
const BINDINGS: readonly string[] = [
  importLine("{ logWithoutThrowingTo }", "../domain/diagnostic-logging.js"),
  importLine("{ logWithoutThrowingTo as bind }", "../domain/diagnostic-logging.js"),
  "  logWithoutThrowingTo,",
  `export const f = (): void => logWithoutThrowingTo(undefined, "info", "m", {}, () => 0);`,
  `export const g = (): void => rule.logWithoutThrowingTo(undefined, "info", "m", {});`,
];

/** Prose and look-alikes: none is a binding. */
const LOOK_ALIKES: readonly string[] = [
  "// `logWithoutThrowingTo` is the domain rule; this module calls the binding.",
  `export const h = (): void => logWithoutThrowing(undefined, "info", "m", {});`,
  importLine("* as rule", "../domain/diagnostic-logging.js"),
  "export const logWithoutThrowingToStderr = 1;",
  "export const myLogWithoutThrowingTo = 1;",
];

const bindingFixtureAt = (path: string, bindingsRefused: boolean): Fixture => {
  const bindingLine = bindingsRefused ? refused : allowed;
  return { path, lines: [...BINDINGS.map((text) => bindingLine(text)), ...LOOK_ALIKES.map(allowed)] };
};

/** The regression #96 closed, and an ordinary shell and domain module. */
const RULE_REFUSERS: readonly Fixture[] = [
  "packages/host/src/hitl/diagnostic-logging.ts",
  "packages/host/src/adapters/forger.ts",
  "packages/host/src/domain/forger.ts",
].map((path) => bindingFixtureAt(path, true));
/** The rule's owner, the capability lifecycle and two tests. */
const RULE_EXEMPT: readonly Fixture[] = [
  "packages/host/src/domain/diagnostic-logging.ts",
  "packages/host/src/domain/capability-manager.ts",
  "packages/host/src/hitl/__tests__/forger.ts",
  "packages/host/src/http/forger.test.ts",
].map((path) => bindingFixtureAt(path, false));

// ── The binding's boundary ───────────────────────────────────────────────────

/** The binding itself: the domain and the framework, and no shell. */
const BINDING: Fixture = {
  path: "packages/host/src/diagnostic-logging.ts",
  lines: [
    allowed(importLine("{ logWithoutThrowingTo }", "./domain/diagnostic-logging.js")),
    allowed(importLine("type { FrameworkError }", "@fuguejs/framework")),
    refused(importLine("{ createHitlRunService }", "./hitl/service.js")),
    refused(importLine("{ createRedisCheckpointer }", "./adapters/redis-checkpointer.js")),
    refused(importLine("{ errorHandler }", "./http/middleware/error-handler.js")),
    refused(importLine("{ createSupervisor }", "./supervisor/supervisor.js")),
    refused(importLine("{ startHost }", "./host.js")),
    refused(importLine("type { LogPort }", "./ports.js")),
    refused(importLine("{ readFileSync }", "node:fs")),
    refused(importLine("{ Hono }", "hono")),
  ],
};

/** The shells whose allow lists fail closed import the binding. */
const IMPORTERS: readonly Fixture[] = [
  { path: "packages/host/src/http/importer.ts", lines: [allowed(importLine("{ logWithoutThrowing }", "../diagnostic-logging.js"))] },
  { path: "packages/host/src/http/handlers/importer.ts", lines: [allowed(importLine("{ discloseAndLogFrameworkError }", "../../diagnostic-logging.js"))] },
  { path: "packages/host/src/adapters/importer.ts", lines: [allowed(importLine("{ logWithoutThrowing }", "../diagnostic-logging.js"))] },
];

/** The functional core may not import the shell binding: its allow list does not name it. */
const BOUNDARY_REFUSERS: readonly Fixture[] = [
  { path: "packages/host/src/domain/importer.ts", lines: [refused(importLine("{ logWithoutThrowing }", "../diagnostic-logging.js"))] },
];

// ── One lint, then each fixture's verdict line by line ───────────────────────

const FIXTURES: readonly Fixture[] = [...RULE_REFUSERS, ...RULE_EXEMPT, BINDING, ...IMPORTERS, ...BOUNDARY_REFUSERS];

const LINTED = lintFixtureProject(
  "host-diagnostic-binding-rules",
  ["config.json", `${RULE}.json`],
  new Map(FIXTURES.map(({ path, lines }) => [path, `${lines.map(({ text }) => text).join("\n")}\n`])),
);

/** Each line of `fixture` with whether the lint refused it under a rule `counts` accepts. */
const verdictsOf = (fixture: Fixture, counts: (rule: string) => boolean): readonly Line[] => {
  const hit = new Set(LINTED.verdict.violations.filter((v) => v.file === fixture.path && counts(v.rule)).map((v) => v.line));
  return fixture.lines.map(({ text }, i) => ({ text, refused: hit.has(i + 1) }));
};

const isRule = (rule: string): boolean => rule === RULE;
const anyRule = (): boolean => true;

describe("the host diagnostic binding's lint guards (#96)", () => {
  it("the public lint entry read every fixture: no file errored, and the lint failed", () => {
    expect({ exitCode: LINTED.exitCode, errorCount: LINTED.verdict.errorCount, stderr: LINTED.stderr }).toEqual({ exitCode: 1, errorCount: 0, stderr: "" });
  });

  describe(RULE, () => {
    it("refuses every binding of the domain rule in hitl/, in any other shell module and in the functional core, and no look-alike", () => {
      for (const fixture of RULE_REFUSERS) expect({ path: fixture.path, lines: verdictsOf(fixture, isRule) }).toEqual(fixture);
    });

    it("refuses nothing in the rule's owner, the capability lifecycle or a test", () => {
      for (const fixture of RULE_EXEMPT) expect({ path: fixture.path, lines: verdictsOf(fixture, isRule) }).toEqual(fixture);
    });

    it("exempts the binding itself, the one shell module allowed to supply the fallback channel", () => {
      expect(LINTED.verdict.violations.filter((v) => v.file === BINDING.path && v.rule === RULE)).toEqual([]);
    });
  });

  describe("the binding's import boundary", () => {
    it("lets the binding import the domain and the framework, and refuses every shell, the ports module, node: and hono", () => {
      expect({ path: BINDING.path, lines: verdictsOf(BINDING, (rule) => !isRule(rule)) }).toEqual(BINDING);
    });

    it("lets the HTTP shell and the adapters import the binding, with nothing refused", () => {
      for (const fixture of IMPORTERS) expect({ path: fixture.path, lines: verdictsOf(fixture, anyRule) }).toEqual(fixture);
    });

    it("refuses the functional core the shell binding, which its allow list does not name", () => {
      for (const fixture of BOUNDARY_REFUSERS) expect({ path: fixture.path, lines: verdictsOf(fixture, anyRule) }).toEqual(fixture);
    });
  });
});

// The contract-brand-single-minter-* lint rules (#73), tested against their
// one table, scripts/contract-brand-families.ts, which
// `bun run generate:brand-rules` renders into `.claude/linter/rules/`:
//
//   - every committed rule file of the family is its row's rendering, byte for
//     byte, and every row has its file, so a hand edit fails here;
//   - each row's owner exists and names its brands;
//   - through the linter's public entry, the command `bun run lint` runs
//     (node_modules/@peterstorm/loom/scripts/lint-project.ts), each committed
//     rule file is copied into a throwaway project beside fixture files at the
//     paths the rules name, and that project is linted once. The test reads the
//     CLI's JSON verdict and imports nothing of the engine. Per brand:
//       - every cast form is refused in a production file that is not the
//         owner: `as X`, `as unknown as X`, `<X>x`, `<X>(x)`, and, for a label,
//         the literal `as Brand<…, "X">` / `<Brand<…, "X">>x`;
//       - none is refused in the owner file, under `__tests__/` or in a `.test.ts`;
//       - a look-alike (the brand's name with a prefix or suffix), a type
//         annotation, a generic argument and the brand's own declaration are
//         not refused.
//
// A rule reads one line at a time: a cast split across lines is held by
// review, as each description says. The real tree is checked by its one gate,
// `bun run lint`.

import { afterAll, describe, expect, it } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  BRAND_FAMILIES,
  FAMILY_PREFIX,
  RULES_DIR,
  ruleFileNameOf,
  ruleFileOf,
  ruleNameOf,
  type BrandFamily,
} from "../contract-brand-families.ts";

const ROOT = resolve(import.meta.dir, "../..");
const PROJECT_RULES = join(ROOT, RULES_DIR);
const LINT_CLI = join(ROOT, "node_modules/@peterstorm/loom/scripts/lint-project.ts");

/** One rule of the family: its table row and its rule's name. */
type FamilyRule = BrandFamily & { readonly name: string };

const FAMILY: readonly FamilyRule[] = BRAND_FAMILIES.map((family) => ({ ...family, name: ruleNameOf(family) }));

// ── The fixtures: sample lines, and the non-owner files to forge in ─────────

/** A production file no rule of the family owns, in each package a brand lives in. */
const FORGERS = ["packages/host/src/adapters/forger.ts", "packages/framework/src/types/forger.ts"] as const;
const EXCLUDED_ELSEWHERE = ["packages/host/src/domain/__tests__/forger.ts", "packages/host/src/adapters/forger.test.ts"] as const;

const castsTo = (brand: string): readonly string[] => [
  `const v = x as ${brand};`,
  `const v = x as unknown as ${brand};`,
  `const v = <${brand}>x;`,
  `const v = <${brand}>(x);`,
  `const v = <${brand}><unknown>x;`,
  `const v = f(<${brand}> { a: 1 });`,
];

const brandLiteralCastsTo = (label: string): readonly string[] => [
  `const v = x as Brand<{ readonly a: string }, "${label}">;`,
  `const v = x as Brand<string, '${label}'>;`,
  `const v = <Brand<string, "${label}">>x;`,
];

const notCastsTo = (brand: string): readonly string[] => [
  `const v = x as ${brand}Like;`,
  `const v = x as Queued${brand};`,
  `const v = <${brand}Like>x;`,
  `const v = x as Brand<string, "${brand}Like">;`,
  `const v: ${brand} = parse(x);`,
  `const v = parse<${brand}>(x);`,
  `const v: Result<${brand}, E> = ok(x);`,
  `export type ${brand} = Brand<string, "${brand}">;`,
];

const refusedLinesOf = ({ brands, labels }: FamilyRule): readonly string[] => [...brands.flatMap(castsTo), ...labels.flatMap(brandLiteralCastsTo)];
const allowedLinesOf = ({ brands }: FamilyRule): readonly string[] => brands.flatMap(notCastsTo);

// ── One lint of a throwaway project, through the public CLI ──────────────────

/** Every sample line of every rule, once: each fixture file holds all of them, one per line. */
const CORPUS: readonly string[] = [...new Set(FAMILY.flatMap((rule) => [...refusedLinesOf(rule), ...allowedLinesOf(rule)]))];
const LINE_OF: ReadonlyMap<string, number> = new Map(CORPUS.map((line, i) => [line, i + 1]));
const FIXTURE_PATHS: readonly string[] = [...new Set([...FORGERS, ...EXCLUDED_ELSEWHERE, ...FAMILY.map(({ owner }) => owner)])];

type Violation = { readonly file: string; readonly line: number; readonly rule: string; readonly text: string };
type Verdict = { readonly violations: readonly Violation[]; readonly errorCount: number };

const parseVerdict = (stdout: string): Verdict => {
  const raw: unknown = JSON.parse(stdout);
  if (typeof raw !== "object" || raw === null || !("violations" in raw) || !("errorCount" in raw)) throw new Error(`not a lint verdict: ${stdout}`);
  const { violations, errorCount } = raw;
  if (!Array.isArray(violations) || typeof errorCount !== "number") throw new Error(`not a lint verdict: ${stdout}`);
  return { violations: violations as readonly Violation[], errorCount };
};

const PROJECT = mkdtempSync(join(tmpdir(), "contract-brand-rules-"));
afterAll(() => rmSync(PROJECT, { recursive: true, force: true }));

/** The family's committed rule files, verbatim, as the project's rules; the corpus at every fixture path; then `lint-project --json` over those paths. */
const lintFixtureProject = (): { readonly exitCode: number | null; readonly verdict: Verdict; readonly stderr: string } => {
  mkdirSync(join(PROJECT, RULES_DIR), { recursive: true });
  for (const family of FAMILY) copyFileSync(join(PROJECT_RULES, ruleFileNameOf(family)), join(PROJECT, RULES_DIR, ruleFileNameOf(family)));
  for (const path of FIXTURE_PATHS) {
    mkdirSync(dirname(join(PROJECT, path)), { recursive: true });
    writeFileSync(join(PROJECT, path), `${CORPUS.join("\n")}\n`);
  }
  const { PI_CODING_AGENT: _pi, ...env } = process.env;
  const run = Bun.spawnSync(["bun", LINT_CLI, "--tier=immediate", "--json", "--no-baseline-check", ...FIXTURE_PATHS], { cwd: PROJECT, env });
  return { exitCode: run.exitCode, verdict: parseVerdict(run.stdout.toString()), stderr: run.stderr.toString() };
};

const LINTED = lintFixtureProject();
const REFUSALS: ReadonlySet<string> = new Set(LINTED.verdict.violations.map(({ rule, file, line }) => `${rule} ${file}:${line}`));

/** Whether the CLI refused `line` in the fixture at `path` under `rule`. */
const refuses = (rule: FamilyRule, path: string, line: string): boolean => REFUSALS.has(`${rule.name} ${path}:${LINE_OF.get(line)}`);

// ── The family ───────────────────────────────────────────────────────────────

describe("the contract-brand-single-minter family", () => {
  it("every committed rule file of the family is its table row's rendering, byte for byte, and every row has its file", () => {
    const committed = readdirSync(PROJECT_RULES).filter((file) => file.startsWith(FAMILY_PREFIX) && file.endsWith(".json")).sort();
    expect(committed).toEqual(BRAND_FAMILIES.map(ruleFileNameOf).sort());
    for (const family of BRAND_FAMILIES) {
      const file = ruleFileNameOf(family);
      expect({ file, bytes: readFileSync(join(PROJECT_RULES, file), "utf8") }).toEqual({ file, bytes: ruleFileOf(family) });
    }
  });

  it("each row's owner is in the tree and names its brands, and its summary names the owner", () => {
    for (const rule of FAMILY) {
      expect(existsSync(join(ROOT, rule.owner))).toBe(true);
      const ownerSource = readFileSync(join(ROOT, rule.owner), "utf8");
      for (const brand of rule.brands) expect({ owner: rule.owner, brand, named: ownerSource.includes(brand) }).toEqual({ owner: rule.owner, brand, named: true });
      expect(rule.summary).toContain(rule.owner);
    }
  });

  it("the public lint entry read every fixture and every rule: no file errored, and each rule refused something", () => {
    expect({ exitCode: LINTED.exitCode, errorCount: LINTED.verdict.errorCount, stderr: LINTED.stderr }).toEqual({ exitCode: 1, errorCount: 0, stderr: "" });
    for (const v of LINTED.verdict.violations) if (v.rule.startsWith(FAMILY_PREFIX)) expect(v.text).toBe(CORPUS[v.line - 1]);
    for (const rule of FAMILY) expect({ rule: rule.name, refused: LINTED.verdict.violations.some((v) => v.rule === rule.name) }).toEqual({ rule: rule.name, refused: true });
  });
});

for (const rule of FAMILY) {
  describe(rule.name, () => {
    const refused = refusedLinesOf(rule);

    it("refuses every cast form outside the owner, in either package", () => {
      for (const path of FORGERS) for (const line of refused) expect({ path, line, refused: refuses(rule, path, line) }).toEqual({ path, line, refused: true });
    });

    it("refuses none in the owner file, under __tests__/ or in a .test.ts", () => {
      for (const path of [rule.owner, ...EXCLUDED_ELSEWHERE]) {
        for (const line of refused) expect({ path, line, refused: refuses(rule, path, line) }).toEqual({ path, line, refused: false });
      }
    });

    it("refuses no look-alike, annotation, generic argument or declaration", () => {
      for (const path of FORGERS) {
        for (const line of allowedLinesOf(rule)) expect({ path, line, refused: refuses(rule, path, line) }).toEqual({ path, line, refused: false });
      }
    });
  });
}

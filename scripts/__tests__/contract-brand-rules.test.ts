// The contract-brand-single-minter-* lint rules (#73), table-tested through the
// linter's public entry, the command `bun run lint` runs
// (node_modules/@peterstorm/loom/scripts/lint-project.ts). Each rule file is
// copied, byte for byte, into a throwaway project beside fixture files at the
// paths the rules name, and that project is linted once; the test reads the
// CLI's JSON verdict and imports nothing of the engine.
//
// Each rule file is the one statement of its rule: its owner is its one
// exclusion that is not a test exclusion, its brands are the names its
// pattern's cast alternatives list, and its Brand labels the names its
// `Brand<…, "X">` alternative lists. The matrix asserts, per brand:
//
//   - every cast form is refused in a production file that is not the owner:
//     `as X`, `as unknown as X`, `<X>x`, `<X>(x)`, and, for a brand built on the
//     contract's Brand, the literal `as Brand<…, "X">` / `<Brand<…, "X">>x`;
//   - none is refused in the owner file, under `__tests__/` or in a `.test.ts`;
//   - a look-alike (the brand's name with a prefix or suffix), a type
//     annotation, a generic argument and the brand's own declaration are not
//     refused.
//
// What the rule files cannot say is kept here: the sample lines, and the
// non-owner production files to forge in. The real tree is checked by its one
// gate, `bun run lint`.

import { afterAll, describe, expect, it } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const RULES_LAYOUT = ".claude/linter/rules";
const PROJECT_RULES = join(ROOT, RULES_LAYOUT);
const LINT_CLI = join(ROOT, "node_modules/@peterstorm/loom/scripts/lint-project.ts");
const FAMILY_PREFIX = "contract-brand-single-minter-";
/** The exclusions every rule of the family carries for the tests; its one other exclusion is its owner. */
const TEST_EXCLUSIONS = [".test.ts", "__tests__/"] as const;

// ── The rule files, parsed ───────────────────────────────────────────────────

/** One rule of the family as its file states it. */
type FamilyRule = {
  /** The rule's name: its file is `<name>.json`. */
  readonly name: string;
  /** The one production file the brands may be cast in. */
  readonly owner: string;
  /** The type names a cast to which is refused. */
  readonly brands: readonly string[];
  /** The Brand labels whose literal `Brand<…, "label">` cast is refused: empty for a brand not built on the contract's Brand. */
  readonly labels: readonly string[];
};

/** The cast alternative leading every pattern of the family: `\bas\s+(?:A|B)\b`. */
const CAST_ALTERNATIVE = /^\\bas\\s\+\(\?:([\w|]+)\)\\b/;
/** The angle-bracket alternative: `<\s*(?:A|B)\s*>`. */
const ANGLE_ALTERNATIVE = /<\\s\*\(\?:([\w|]+)\)\\s\*>/;
/** The Brand-literal alternative: `Brand<.*["'](?:A|B)["']`. */
const BRAND_LITERAL_ALTERNATIVE = /Brand<\.\*\[\\"'\]\(\?:([\w|]+)\)\[\\"'\]/;

const namesIn = (pattern: string, alternative: RegExp): readonly string[] | undefined => alternative.exec(pattern)?.[1]?.split("|");

const fieldOf = (raw: Readonly<Record<string, unknown>>, field: string, file: string): unknown => {
  if (!Object.hasOwn(raw, field)) throw new Error(`${file}: no ${field}`);
  return raw[field];
};

const parseFamilyRule = (file: string, raw: unknown): FamilyRule => {
  if (typeof raw !== "object" || raw === null) throw new Error(`${file}: not an object`);
  const record = raw as Readonly<Record<string, unknown>>;
  const [name, pattern, excludePatterns] = [fieldOf(record, "name", file), fieldOf(record, "pattern", file), fieldOf(record, "excludePatterns", file)];
  if (typeof name !== "string" || typeof pattern !== "string") throw new Error(`${file}: name and pattern are strings`);
  if (!Array.isArray(excludePatterns) || !excludePatterns.every((p): p is string => typeof p === "string")) throw new Error(`${file}: excludePatterns is a string list`);
  const owners = excludePatterns.filter((p) => !(TEST_EXCLUSIONS as readonly string[]).includes(p));
  const [owner, ...others] = owners;
  if (owner === undefined || others.length > 0) throw new Error(`${file}: exactly one owner exclusion, got ${JSON.stringify(owners)}`);
  const brands = namesIn(pattern, CAST_ALTERNATIVE);
  if (brands === undefined) throw new Error(`${file}: the pattern does not lead with the \`as\` alternative`);
  return { name, owner, brands, labels: namesIn(pattern, BRAND_LITERAL_ALTERNATIVE) ?? [] };
};

type RuleFile = { readonly file: string; readonly raw: Readonly<Record<string, unknown>>; readonly rule: FamilyRule };

const RULE_FILES: readonly RuleFile[] = readdirSync(PROJECT_RULES)
  .filter((file) => file.startsWith(FAMILY_PREFIX) && file.endsWith(".json"))
  .sort()
  .map((file) => {
    const raw = JSON.parse(readFileSync(join(PROJECT_RULES, file), "utf8")) as Readonly<Record<string, unknown>>;
    return { file, raw, rule: parseFamilyRule(file, raw) };
  });
const FAMILY: readonly FamilyRule[] = RULE_FILES.map(({ rule }) => rule);

// ── What the rule files cannot say ───────────────────────────────────────────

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

/** The family's rule files, verbatim, as the project's rules; the corpus at every fixture path; then `lint-project --json` over those paths. */
const lintFixtureProject = (): { readonly exitCode: number | null; readonly verdict: Verdict; readonly stderr: string } => {
  mkdirSync(join(PROJECT, RULES_LAYOUT), { recursive: true });
  for (const { file } of RULE_FILES) copyFileSync(join(PROJECT_RULES, file), join(PROJECT, RULES_LAYOUT, file));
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
  it("is every rule file of the prefix, each named for its file, guarding at least one brand with its owner present in the tree", () => {
    expect(FAMILY.length).toBeGreaterThan(0);
    for (const { file, rule } of RULE_FILES) {
      expect(rule.name).toBe(file.slice(0, -".json".length));
      expect(rule.brands.length).toBeGreaterThan(0);
      expect(existsSync(join(ROOT, rule.owner))).toBe(true);
      const ownerSource = readFileSync(join(ROOT, rule.owner), "utf8");
      for (const brand of rule.brands) expect({ owner: rule.owner, brand, named: ownerSource.includes(brand) }).toEqual({ owner: rule.owner, brand, named: true });
    }
  });

  it("states each rule once: the cast, angle-bracket and Brand-literal alternatives name the same brands, the tests are excluded, and the rule is enabled", () => {
    for (const { file, raw, rule } of RULE_FILES) {
      const pattern = String(raw["pattern"]);
      expect({ file, angle: namesIn(pattern, ANGLE_ALTERNATIVE) }).toEqual({ file, angle: rule.brands });
      for (const label of rule.labels) expect(rule.brands).toContain(label);
      expect(raw["excludePatterns"]).toEqual(expect.arrayContaining([...TEST_EXCLUSIONS]));
      expect([raw["kind"], raw["enabled"]]).toEqual(["regex", true]);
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

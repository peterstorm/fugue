// The contract-brand-single-minter-* lint rules (#73), table-tested through the
// Loom engine's own pieces: each rule file's pattern is judged by the engine's
// ReDoS analysis (analyzeRegex), its exclusions are parsed by the engine's
// parser, and it is run by the engine's executor, which applies the exclusions
// and tests each line as `bun run lint` does. Each row is one rule's owner and
// the brands it guards; the matrix asserts, per brand:
//
//   - every cast form is refused in a production file that is not the owner:
//     `as X`, `as unknown as X`, `<X>x`, `<X>(x)`, and, for a brand built on the
//     contract's Brand, the literal `as Brand<…, "X">` / `<Brand<…, "X">>x`;
//   - none is refused in the owner file, under `__tests__/` or in a `.test.ts`;
//   - a look-alike (the brand's name with a prefix or suffix), a type
//     annotation, a generic argument and the brand's own declaration are not
//     refused.
//
// The real tree is checked by its one gate, `bun run lint`.

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseExcludePatternListOrThrow } from "@peterstorm/loom/engine/src/linter/exclude-pattern.ts";
import { executeRules } from "@peterstorm/loom/engine/src/linter/executor.ts";
import { analyzeRegex } from "@peterstorm/loom/engine/src/linter/safety.ts";
import type { RegexRule } from "@peterstorm/loom/engine/src/linter/types.ts";

const ROOT = resolve(import.meta.dir, "../..");
const PROJECT_RULES = join(ROOT, ".claude/linter/rules");
const FAMILY_PREFIX = "contract-brand-single-minter-";

/** A regex rule file as the engine's loader reads one: an enabled regex rule, every field present. */
type RegexRuleFile = Omit<RegexRule, "source" | "excludePatterns"> & { readonly excludePatterns: readonly string[] };

const stringsIn = (value: unknown, field: string): readonly string[] => {
  if (!Array.isArray(value) || !value.every((entry): entry is string => typeof entry === "string")) throw new Error(`${field} is not a string list`);
  return value;
};

const stringIn = (value: unknown, field: string): string => {
  if (typeof value !== "string") throw new Error(`${field} is not a string`);
  return value;
};

const parseRegexRuleFile = (raw: unknown): RegexRuleFile => {
  if (typeof raw !== "object" || raw === null) throw new Error("a rule file is not an object");
  const rule: Record<string, unknown> = { ...raw };
  if (rule["kind"] !== "regex" || rule["enabled"] !== true) throw new Error("not an enabled regex rule");
  return {
    kind: "regex",
    enabled: true,
    name: stringIn(rule["name"], "name"),
    description: stringIn(rule["description"], "description"),
    extensions: stringsIn(rule["extensions"], "extensions"),
    pattern: stringIn(rule["pattern"], "pattern"),
    flags: stringIn(rule["flags"], "flags"),
    excludePatterns: stringsIn(rule["excludePatterns"], "excludePatterns"),
    fixHint: stringIn(rule["fixHint"], "fixHint"),
  };
};

type Row = {
  /** The rule's name after the family prefix: its file is `<prefix><slug>.json`. */
  readonly slug: string;
  /** The one production file the brands may be cast in. */
  readonly owner: string;
  /** The type names a cast to which is refused. */
  readonly brands: readonly string[];
  /** The Brand labels whose literal `Brand<…, "label">` cast is refused: empty for a brand not built on the contract's Brand. */
  readonly labels: readonly string[];
};

const FAMILY: readonly Row[] = [
  { slug: "admitted-run", owner: "packages/host/src/adapters/run-authority-admission.ts", brands: ["AdmittedRun"], labels: ["AdmittedRun"] },
  { slug: "bound-authority", owner: "packages/host/src/domain/bound-authority.ts", brands: ["BoundAuthority"], labels: ["BoundAuthority"] },
  {
    slug: "capability-gate",
    owner: "packages/host/src/domain/capability-gate.ts",
    brands: ["ResourceAudience", "GatedCapability"],
    labels: ["ResourceAudience", "GatedCapability"],
  },
  {
    slug: "catalog",
    owner: "packages/host/src/domain/capability-catalog.ts",
    brands: ["CapabilityScope", "CapabilityCatalog", "AdmittedCapability", "DelegatedPermissions", "BrokeredNamespaces"],
    labels: ["CapabilityScope", "CapabilityCatalog", "AdmittedCapability", "DelegatedPermissions", "BrokeredNamespaces"],
  },
  { slug: "custody-keyring", owner: "packages/host/src/domain/custody-keyring.ts", brands: ["CustodyKeyring"], labels: ["CustodyKeyring"] },
  {
    slug: "recorded-run",
    owner: "packages/host/src/hitl/adapters/run-store.ts",
    brands: ["RecordedRun", "RunRecord", "RunMetadata"],
    labels: ["RecordedRun"],
  },
  { slug: "dynamics-org-host", owner: "packages/host/src/domain/dynamics-org-host.ts", brands: ["DynamicsOrgHost"], labels: ["DynamicsOrgHost"] },
  { slug: "aadsts-code", owner: "packages/framework/src/types/aadsts-code.ts", brands: ["AadstsCode"], labels: [] },
  {
    slug: "authority-cause",
    owner: "packages/framework/src/types/errors.ts",
    brands: ["FederationRejectedCause", "CallerSafeAuthorityUnavailable", "CallerSafeAuthorityUnavailableCause"],
    labels: [],
  },
];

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

/**
 * The rule in `<prefix><slug>.json`, as the engine's loader would admit it: its
 * name is its file's, its pattern passes the ReDoS analysis (the loader and the
 * executor both refuse one that does not), and its exclusions parse.
 */
const ruleOf = (slug: string): RegexRule => {
  const file = parseRegexRuleFile(JSON.parse(readFileSync(join(PROJECT_RULES, `${FAMILY_PREFIX}${slug}.json`), "utf8")));
  if (file.name !== `${FAMILY_PREFIX}${slug}`) throw new Error(`${slug}: the rule is named ${file.name}`);
  const safety = analyzeRegex(file.pattern, file.flags);
  if (!safety.safe) throw new Error(`${file.name}: unsafe pattern: ${safety.reason}`);
  return { ...file, source: "project", excludePatterns: parseExcludePatternListOrThrow(file.excludePatterns, "excludePatterns", file.name) };
};

/** Whether `rule` refuses `line` written in `path`, by the engine's own exclusion and execution. */
const refuses = (rule: RegexRule, path: string, line: string): boolean =>
  executeRules([rule], path, line, () => undefined, ROOT).length > 0;

describe("the contract-brand-single-minter family", () => {
  it("has exactly one row here per rule file, and every rule is admissible (named for its file, pattern safe, exclusions parsed)", () => {
    const files = readdirSync(PROJECT_RULES)
      .filter((file) => file.startsWith(FAMILY_PREFIX) && file.endsWith(".json"))
      .map((file) => file.slice(FAMILY_PREFIX.length, -".json".length))
      .sort();
    expect(files).toEqual(FAMILY.map(({ slug }) => slug).sort());
    for (const { slug } of FAMILY) expect(ruleOf(slug).name).toBe(`${FAMILY_PREFIX}${slug}`);
  });
});

for (const { slug, owner, brands, labels } of FAMILY) {
  describe(`${FAMILY_PREFIX}${slug}`, () => {
    const rule = ruleOf(slug);
    const refused = [...brands.flatMap(castsTo), ...labels.flatMap(brandLiteralCastsTo)];

    it("refuses every cast form outside the owner, in either package", () => {
      for (const path of FORGERS) for (const line of refused) expect({ path, line, refused: refuses(rule, path, line) }).toEqual({ path, line, refused: true });
    });

    it("refuses none in the owner file, under __tests__/ or in a .test.ts", () => {
      for (const path of [owner, ...EXCLUDED_ELSEWHERE]) {
        for (const line of refused) expect({ path, line, refused: refuses(rule, path, line) }).toEqual({ path, line, refused: false });
      }
    });

    it("refuses no look-alike, annotation, generic argument or declaration", () => {
      for (const path of FORGERS) {
        for (const line of brands.flatMap(notCastsTo)) expect({ path, line, refused: refuses(rule, path, line) }).toEqual({ path, line, refused: false });
      }
    });
  });
}

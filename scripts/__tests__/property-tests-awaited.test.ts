import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";

// Since fast-check 5 these calls return a promise. Neither tsc nor bun:test
// reports one nobody waits for: the test passes before its property has run.

const repoRoot = resolve(import.meta.dir, "../..");

/** The lines of `source` that start a fast-check run without `await` directly before it. */
const notAwaitedIn = (source: string): readonly number[] =>
  [...source.matchAll(/(?<!\bawait\s+)\bfc\.(?:assert|sample|statistics)\s*[(<]/g)]
    .map(({ index }) => source.slice(0, index).split("\n").length);

/** Kept apart from `import`: the boundary lint reads an import written out in a string as a real one. */
const FROM_FAST_CHECK = 'from "fast-check";';

/** The ways `source` imports fast-check other than as `fc`, the name `notAwaitedIn` looks for. */
const otherImportsIn = (source: string): readonly string[] =>
  source.split("\n").filter((line) =>
    /(?:from|import\()\s*["']fast-check["']/.test(line)
    && line !== `import * as fc ${FROM_FAST_CHECK}`
    && !/\bconst fc = await import\(/.test(line));

const propertyTests = await Promise.all(
  [...new Bun.Glob("{packages,examples,scripts}/**/*.{ts,tsx}").scanSync({ cwd: repoRoot })]
    .filter((path) => !/(?:^|\/)(?:node_modules|dist)\//.test(path) && !path.endsWith("property-tests-awaited.test.ts"))
    .map(async (path) => ({ path, source: await Bun.file(resolve(repoRoot, path)).text() })),
).then((files) => files.filter(({ source }) => source.includes("fast-check")));

describe("property tests", () => {
  it("await every fast-check run", () => {
    expect(propertyTests.length).toBeGreaterThan(150);
    expect(propertyTests.flatMap(({ path, source }) => notAwaitedIn(source).map((line) => `${path}:${line}`))).toEqual([]);
  });

  it("import fast-check as fc, so the check above sees every run", () => {
    expect(propertyTests.flatMap(({ path, source }) => otherImportsIn(source).map((line) => `${path}: ${line}`))).toEqual([]);
  });

  it.each([
    ["a bare run", "fc.assert(p);", [1]],
    ["a run handed to a caller that may drop it", "\nconst run = () => fc.assert(p);", [2]],
    ["a sample", "const [v] = fc.sample(arb, 1);", [1]],
    ["an awaited run", "await fc.assert(p);", []],
    ["an awaited sample inside an expression", "(await fc.sample<string>(arb, 1))[0]", []],
  ])("the check reads %s", (_case, source, lines) => {
    expect(notAwaitedIn(source)).toEqual(lines);
  });

  it.each([
    ["import fc", false],
    ["import { assert }", false],
    ["import * as fc", true],
  ])("the import check reads %s", (clause, allowed) => {
    const line = `${clause} ${FROM_FAST_CHECK}`;
    expect(otherImportsIn(line)).toEqual(allowed ? [] : [line]);
  });
});

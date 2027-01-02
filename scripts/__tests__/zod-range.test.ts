import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";

// One range everywhere: 4.6.6 is the first zod without GHSA-mrhx-c7xc-m3w5, and a
// package that asks for another range can bring a second, vulnerable copy. The
// root's override replaces every other range here but not for our users, so it is
// held to the same one.

const RANGE = "^4.6.6";
const repoRoot = resolve(import.meta.dir, "../..");
/** Every range a manifest names for zod, in whichever dependency list or override it stands. */
const rangesIn = (manifest: string): readonly string[] =>
  [...manifest.matchAll(/"zod": "([^"]+)"/g)].flatMap(([, range]) => range ?? []);

const zodRanges = await Promise.all(
  ["package.json", ...new Bun.Glob("{packages,examples}/*/package.json").scanSync({ cwd: repoRoot })].map(async (path) => (
    { path, asked: rangesIn(await Bun.file(resolve(repoRoot, path)).text()) }
  )),
);

describe("the zod range", () => {
  it("is read from the root's override too", () => {
    const root = zodRanges.find(({ path }) => path === "package.json")?.asked ?? [];
    expect(root.length).toBeGreaterThanOrEqual(1);
    expect(root.every((range) => range === RANGE)).toBe(true);
  });

  it("is the same in every package that asks for zod", () => {
    const asking = zodRanges.filter(({ asked }) => asked.length > 0);
    expect(asking.length).toBeGreaterThan(5);
    expect(asking.filter(({ asked }) => asked.some((range) => range !== RANGE))).toEqual([]);
  });
});

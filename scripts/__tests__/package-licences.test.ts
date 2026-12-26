import { describe, expect, it } from "bun:test";
import { dirname, resolve } from "node:path";

// Apache 2.0 asks for its text to accompany what is distributed. `bun pm pack`
// takes a package's own licence file and skips a link to the root's, so each
// published package holds a copy.

const repoRoot = resolve(import.meta.dir, "../..");
const textOf = (path: string): Promise<string> => Bun.file(resolve(repoRoot, path)).text();

const manifests = await Promise.all(
  [...new Bun.Glob("packages/*/package.json").scanSync({ cwd: repoRoot })].map(async (path) => ({ dir: dirname(path), text: await textOf(path) })),
);
const published = manifests.filter(({ text }) => !text.includes('"private": true'));

describe("the licence of the published packages", () => {
  it("is asked of more than a few packages", () => {
    expect(published.length).toBeGreaterThan(5);
  });

  it.each(published.map(({ dir, text }) => [dir, text] as const))("%s names Apache 2.0 and ships its text", async (dir, text) => {
    expect(text).toContain('"license": "Apache-2.0"');
    expect(await textOf(`${dir}/LICENSE`)).toBe(await textOf("LICENSE"));
  });
});

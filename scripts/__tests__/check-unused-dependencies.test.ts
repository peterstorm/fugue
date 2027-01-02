import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkUnusedDependencies,
  externalSpecifiersOf,
  importSpecifiersOf,
  manifestOf,
  packageNameOf,
  unusedDependenciesOf,
  workspaceManifestPaths,
} from "../check-unused-dependencies.ts";

/** Builds fixture source without spelling an import-shaped literal in this test's own text. */
const line = (...parts: readonly string[]): string => parts.join(" ");

describe("packageNameOf", () => {
  it("keeps scoped names whole and drops subpaths", () => {
    expect(packageNameOf("@fuguejs/framework/bullmq")).toBe("@fuguejs/framework");
    expect(packageNameOf("@fuguejs/host")).toBe("@fuguejs/host");
    expect(packageNameOf("hono/cors")).toBe("hono");
    expect(packageNameOf("zod")).toBe("zod");
  });
});

describe("importSpecifiersOf", () => {
  it("reads static, type-only, re-export, side-effect, dynamic and require forms", () => {
    const source = [
      line("import { ok }", "from", '"@fuguejs/framework";'),
      line("import type { ZodType }", "from", '"zod";'),
      line("export *", "from", '"ts-pattern";'),
      line("import", '"side-effect";'),
      line("const load = () =>", "import", '("dynamic-pkg/sub");'),
      line("const loaded =", "requireModule", '("oracledb");'),
      line("const required =", "require", '("pg");'),
    ].join("\n");
    expect(importSpecifiersOf(source).toSorted()).toEqual([
      "@fuguejs/framework",
      "dynamic-pkg/sub",
      "oracledb",
      "pg",
      "side-effect",
      "ts-pattern",
      "zod",
    ]);
  });

  it("ignores comments, template literals and object properties named from", () => {
    const source = [
      line("// import { nope }", "from", '"commented-out";'),
      line("/* require", '("block-commented") */'),
      line("const generated = `import { x }", "from", '"@fuguejs/host";`;'),
      'const shape = { from: "not-an-import" };',
      'const real = "ok";',
    ].join("\n");
    expect(importSpecifiersOf(source)).toEqual([]);
  });

  it("drops relative, absolute and built-in specifiers from the dependency view", () => {
    const source = [
      line("import { a }", "from", '"./local.js";'),
      line("import { b }", "from", '"/absolute.js";'),
      line("import { readFile }", "from", '"node:fs";'),
      line("import { file }", "from", '"bun:test";'),
      line("import { c }", "from", '"zod";'),
    ].join("\n");
    expect(externalSpecifiersOf(source)).toEqual(["zod"]);
  });
});

describe("unusedDependenciesOf", () => {
  const framework = manifestOf(
    "packages/framework/package.json",
    JSON.stringify({
      name: "@fuguejs/framework",
      dependencies: { openai: "^6", cron: "^1" },
      peerDependencies: { bullmq: "^6", ioredis: "^6" },
      peerDependenciesMeta: { bullmq: { optional: true }, ioredis: { optional: true } },
    }),
  )!;
  const oracle = manifestOf(
    "packages/adapter-oracle/package.json",
    JSON.stringify({
      name: "@fuguejs/oracle",
      peerDependencies: { "@fuguejs/framework": "*", oracledb: "^26" },
      peerDependenciesMeta: { "@fuguejs/framework": { optional: true }, oracledb: { optional: false } },
    }),
  )!;
  const byName = new Map([
    ["@fuguejs/framework", framework],
    ["@fuguejs/oracle", oracle],
  ]);

  it("flags a declared runtime dependency that nothing imports", () => {
    const manifest = manifestOf(
      "packages/framework/package.json",
      JSON.stringify({
        name: "@fuguejs/framework",
        dependencies: { openai: "^6", cron: "^1" },
      }),
    )!;
    expect(unusedDependenciesOf(manifest, ["cron"], new Map())).toEqual([
      { manifestPath: "packages/framework/package.json", dependency: "openai" },
    ]);
  });

  it("counts a required peer of an imported workspace package", () => {
    const host = manifestOf(
      "packages/host/package.json",
      JSON.stringify({
        name: "@fuguejs/host",
        dependencies: { "@fuguejs/oracle": "workspace:*", oracledb: "^26", leftpad: "^1" },
      }),
    )!;
    const issues = unusedDependenciesOf(host, ["@fuguejs/oracle"], byName);
    expect(issues).toEqual([{ manifestPath: "packages/host/package.json", dependency: "leftpad" }]);
  });

  it("counts an optional peer only when the imported workspace subpath needs it", () => {
    const host = manifestOf(
      "packages/host/package.json",
      JSON.stringify({
        name: "@fuguejs/host",
        dependencies: { "@fuguejs/framework": "workspace:*", bullmq: "^6", ioredis: "^6" },
      }),
    )!;
    expect(unusedDependenciesOf(host, ["@fuguejs/framework/bullmq"], byName)).toEqual([]);
    expect(unusedDependenciesOf(host, ["@fuguejs/framework"], byName).map((i) => i.dependency)).toEqual([
      "bullmq",
      "ioredis",
    ]);
  });
});

describe("the repository's workspaces", () => {
  it("passes the check with every runtime dependency imported or peer-required", () => {
    const repoRoot = join(import.meta.dir, "..", "..");
    const result = checkUnusedDependencies(repoRoot);
    expect(result.errors).toEqual([]);
    expect(result.issues).toEqual([]);
    expect(workspaceManifestPaths(repoRoot).length).toBeGreaterThan(10);
  });

  it("reports a fixture package whose dependency is unused", () => {
    const fixture = mkdtempSync(join(tmpdir(), "fugue-deps-"));
    try {
      writeFileSync(
        join(fixture, "package.json"),
        JSON.stringify({ private: true, workspaces: ["packages/*"] }),
      );
      mkdirSync(join(fixture, "packages/a/src"), { recursive: true });
      writeFileSync(
        join(fixture, "packages/a/package.json"),
        JSON.stringify({ name: "@fixture/a", dependencies: { used: "^1", unused: "^1" } }),
      );
      writeFileSync(
        join(fixture, "packages/a/src/index.ts"),
        `${line("export { x }", "from", '"used";')}\n`,
      );
      const result = checkUnusedDependencies(fixture);
      expect(result.errors).toEqual([]);
      expect(result.issues).toEqual([
        { manifestPath: "packages/a/package.json", dependency: "unused" },
      ]);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});

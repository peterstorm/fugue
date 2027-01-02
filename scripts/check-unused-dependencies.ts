#!/usr/bin/env bun
/**
 * Runtime-dependency check for every workspace package.
 *
 * Reads each workspace manifest from the root `workspaces` globs, scans its
 * non-test TypeScript source for module specifiers, and fails when a declared
 * runtime dependency (`dependencies`, `optionalDependencies` or
 * `peerDependencies`) is neither imported directly nor required by an imported
 * workspace package:
 *
 *   - a non-optional peer dependency of an imported workspace package counts
 *     (e.g. `@fuguejs/host` needs `oracledb` because `@fuguejs/oracle` requires it);
 *   - any peer dependency of an imported workspace subpath counts (e.g.
 *     `@fuguejs/framework/bullmq` needs `bullmq` even though that peer is optional
 *     on the root framework entrypoint).
 *
 * Test files, docs and `node_modules` are excluded. Development dependencies
 * are not checked: `@types/*`, test runners and build tools are not runtime
 * imports of the package.
 *
 * Usage: `bun run check:dependencies`
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const SOURCE_SKIP_DIRECTORIES: ReadonlySet<string> = new Set([
  "node_modules",
  "dist",
  "docs",
  "__tests__",
]);

type Token =
  | { readonly kind: "identifier"; readonly value: string }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "punctuation"; readonly value: string };

export interface WorkspaceManifest {
  readonly manifestPath: string;
  readonly name: string | undefined;
  /** Everything the package installs for consumers: deps, optional deps and peers. */
  readonly runtimeDependencies: readonly string[];
  readonly peerDependencies: readonly string[];
  readonly optionalPeers: readonly string[];
}

export interface DependencyIssue {
  readonly manifestPath: string;
  readonly dependency: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringKeysOf = (value: unknown): readonly string[] =>
  isRecord(value) ? Object.keys(value) : [];

const optionalPeerNamesOf = (value: unknown): readonly string[] => {
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([name, meta]) =>
    isRecord(meta) && meta.optional === true ? [name] : [],
  );
};

/** Root package name of an import specifier (`@scope/pkg/sub` → `@scope/pkg`). */
export const packageNameOf = (specifier: string): string => {
  if (!specifier.startsWith("@")) return specifier.split("/")[0] ?? specifier;
  const parts = specifier.split("/");
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
};

const readStringLiteral = (source: string, start: number): readonly [string, number] => {
  const quote = source[start];
  let value = "";
  let index = start + 1;
  while (index < source.length) {
    const char = source[index]!;
    if (char === "\\") {
      value += source[index + 1] ?? "";
      index += 2;
      continue;
    }
    if (char === quote) return [value, index + 1];
    value += char;
    index += 1;
  }
  return [value, index];
};

const skipTemplateLiteral = (source: string, start: number): number => {
  let index = start + 1;
  let braceDepth = 0;
  while (index < source.length) {
    const char = source[index]!;
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (braceDepth === 0 && char === "`") return index + 1;
    if (char === "$" && source[index + 1] === "{") {
      braceDepth += 1;
      index += 2;
      continue;
    }
    if (braceDepth > 0 && char === "{") braceDepth += 1;
    if (braceDepth > 0 && char === "}") braceDepth -= 1;
    index += 1;
  }
  return index;
};

/**
 * Lexes enough TypeScript to find imports: comments and template literals are
 * skipped whole, so generated source or prose cannot look like an import.
 */
const tokensOf = (source: string): readonly Token[] => {
  const tokens: Token[] = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index]!;
    const next = source[index + 1];
    if (char === "/" && next === "/") {
      const newline = source.indexOf("\n", index + 2);
      index = newline === -1 ? source.length : newline + 1;
      continue;
    }
    if (char === "/" && next === "*") {
      const close = source.indexOf("*/", index + 2);
      index = close === -1 ? source.length : close + 2;
      continue;
    }
    if (char === '"' || char === "'") {
      const [value, end] = readStringLiteral(source, index);
      tokens.push({ kind: "string", value });
      index = end;
      continue;
    }
    if (char === "`") {
      index = skipTemplateLiteral(source, index);
      continue;
    }
    if (/[A-Za-z_$]/.test(char)) {
      let end = index + 1;
      while (end < source.length && /[A-Za-z0-9_$]/.test(source[end]!)) end += 1;
      tokens.push({ kind: "identifier", value: source.slice(index, end) });
      index = end;
      continue;
    }
    if (!/\s/.test(char)) tokens.push({ kind: "punctuation", value: char });
    index += 1;
  }
  return tokens;
};

/** Every module specifier a source file loads or type-imports. */
export const importSpecifiersOf = (source: string): readonly string[] => {
  const tokens = tokensOf(source);
  const specs = new Set<string>();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind !== "string") continue;
    const previous = tokens[index - 1];
    if (
      previous?.kind === "identifier" &&
      (previous.value === "from" || previous.value === "import")
    ) {
      specs.add(token.value);
      continue;
    }
    const beforeParen = tokens[index - 2];
    if (
      previous?.kind === "punctuation" &&
      previous.value === "(" &&
      beforeParen?.kind === "identifier" &&
      (beforeParen.value === "import" ||
        beforeParen.value === "require" ||
        beforeParen.value === "requireModule")
    ) {
      specs.add(token.value);
    }
  }
  return [...specs];
};

/** Only external module specifiers; relative paths, absolute paths and builtins are not dependencies. */
export const externalSpecifiersOf = (source: string): readonly string[] =>
  importSpecifiersOf(source).filter(
    (specifier) =>
      !specifier.startsWith(".") &&
      !specifier.startsWith("/") &&
      !specifier.startsWith("node:") &&
      !specifier.startsWith("bun:"),
  );

export const manifestOf = (manifestPath: string, text: string): WorkspaceManifest | undefined => {
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw)) return undefined;
  const peerDependencies = stringKeysOf(raw.peerDependencies);
  return {
    manifestPath,
    name: typeof raw.name === "string" ? raw.name : undefined,
    runtimeDependencies: [
      ...new Set([
        ...stringKeysOf(raw.dependencies),
        ...stringKeysOf(raw.optionalDependencies),
        ...peerDependencies,
      ]),
    ].sort(),
    peerDependencies,
    optionalPeers: optionalPeerNamesOf(raw.peerDependenciesMeta),
  };
};

const sourcesUnder = (directory: string, relative = ""): readonly string[] => {
  const entries = readdirSync(join(directory, relative), { withFileTypes: true });
  return entries.flatMap((entry) => {
    if (entry.isDirectory()) {
      return SOURCE_SKIP_DIRECTORIES.has(entry.name)
        ? []
        : sourcesUnder(directory, join(relative, entry.name));
    }
    if (!entry.name.endsWith(".ts")) return [];
    if (entry.name.endsWith(".test.ts") || entry.name.endsWith(".d.ts")) return [];
    return [join(relative, entry.name)];
  });
};

const specifiersOfWorkspace = (directory: string): readonly string[] => {
  const specs = new Set<string>();
  for (const relative of sourcesUnder(directory)) {
    const text = readFileSync(join(directory, relative), "utf8");
    for (const specifier of externalSpecifiersOf(text)) specs.add(specifier);
  }
  return [...specs];
};

/**
 * Dependencies required by a workspace's imported workspace peers. A non-optional
 * peer is always required by an imported package; an optional peer is required
 * when the importer names a subpath (its root entrypoint stays peer-light).
 */
export const workspacePeerRootsOf = (
  specifiers: readonly string[],
  manifestsByName: ReadonlyMap<string, WorkspaceManifest>,
): ReadonlySet<string> => {
  const roots = new Set<string>();
  for (const specifier of specifiers) {
    const targetName = packageNameOf(specifier);
    const target = manifestsByName.get(targetName);
    if (target === undefined) continue;
    const subpath = specifier !== targetName;
    for (const peer of target.peerDependencies) {
      if (subpath || !target.optionalPeers.includes(peer)) roots.add(peer);
    }
  }
  return roots;
};

export const unusedDependenciesOf = (
  manifest: WorkspaceManifest,
  specifiers: readonly string[],
  manifestsByName: ReadonlyMap<string, WorkspaceManifest>,
): readonly DependencyIssue[] => {
  const direct = new Set(specifiers.map(packageNameOf));
  const peerRoots = workspacePeerRootsOf(specifiers, manifestsByName);
  return manifest.runtimeDependencies
    .filter((dependency) => !direct.has(dependency) && !peerRoots.has(dependency))
    .map((dependency) => ({ manifestPath: manifest.manifestPath, dependency }));
};

export const workspaceManifestPaths = (repoRoot: string): readonly string[] => {
  const rootRaw: unknown = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  if (!isRecord(rootRaw) || !Array.isArray(rootRaw.workspaces)) return [];
  const patterns = rootRaw.workspaces.flatMap((pattern) =>
    typeof pattern === "string" ? [pattern] : [],
  );
  return patterns
    .flatMap((pattern) => [
      ...new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: repoRoot, onlyFiles: true }),
    ])
    .sort();
};

const loadManifests = (
  repoRoot: string,
  paths: readonly string[],
): { readonly manifests: readonly WorkspaceManifest[]; readonly errors: readonly string[] } => {
  const manifests: WorkspaceManifest[] = [];
  const errors: string[] = [];
  for (const manifestPath of paths) {
    const text = readFileSync(join(repoRoot, manifestPath), "utf8");
    const manifest = manifestOf(manifestPath, text);
    if (manifest === undefined) errors.push(`${manifestPath}: manifest is not a JSON object`);
    else manifests.push(manifest);
  }
  return { manifests, errors };
};

export const checkUnusedDependencies = (
  repoRoot: string,
): { readonly issues: readonly DependencyIssue[]; readonly errors: readonly string[] } => {
  const paths = workspaceManifestPaths(repoRoot);
  const loaded = loadManifests(repoRoot, paths);
  const byName = new Map<string, WorkspaceManifest>();
  for (const manifest of loaded.manifests) {
    if (manifest.name !== undefined) byName.set(manifest.name, manifest);
  }
  const issues = loaded.manifests.flatMap((manifest) => {
    const directory = join(repoRoot, dirname(manifest.manifestPath));
    return unusedDependenciesOf(manifest, specifiersOfWorkspace(directory), byName);
  });
  return { issues, errors: loaded.errors };
};

const runCli = (): number => {
  const repoRoot = resolve(import.meta.dir, "..");
  try {
    const result = checkUnusedDependencies(repoRoot);
    if (result.errors.length > 0) {
      for (const error of result.errors) console.error(`check:dependencies: ${error}`);
      return 2;
    }
    if (result.issues.length > 0) {
      console.error("✗ declared runtime dependencies with no import:");
      for (const issue of result.issues) {
        console.error(`  ${issue.manifestPath}: unused dependency "${issue.dependency}"`);
      }
      return 1;
    }
    console.log(
      `✓ checked ${workspaceManifestPaths(repoRoot).length} workspace manifests; every runtime dependency is imported`,
    );
    return 0;
  } catch (error) {
    console.error(
      `check:dependencies failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 2;
  }
};

if (import.meta.main) process.exit(runCli());

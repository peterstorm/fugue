/**
 * Source-boundary checker over every .ts file (excluding .d.ts) under
 * packages/framework/src/. Enforces:
 *   - the per-directory forbidden imports in RULES (each carries its reason);
 *   - the file backend's exact Node built-in allow-list (FR-041);
 *   - file/** never calls the public `frameworkError.cacheError` directly
 *     (`file/boundary-error.ts` is the sole bridge);
 *   - the `__brand*Unchecked` id casts are imported only by whitelisted modules.
 *
 * Import restrictions recognize static ESM/CommonJS forms; the two audits use
 * the TypeScript AST and imported bindings, so comments, strings and renamed
 * imports cannot create a false pass or a substring false positive.
 * The gate runs in `__tests__/boundary-imports.test.ts` (SC-006).
 *
 * It parses with TypeScript 6: TypeScript 7 has no parser that runs under Bun.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, normalize, relative } from "node:path";
import ts from "@typescript/typescript6";

export interface Violation {
  readonly file: string;
  readonly line: number;
  /** Imported module or source expression that crossed the boundary. */
  readonly importSpecifier: string;
  /** Human-readable boundary rationale and remediation guidance. */
  readonly reason: string;
}

interface CheckResult {
  violations: Violation[];
}

interface BoundaryRule {
  /** Directory prefixes, exact relative `.ts` paths, or single-`*` patterns. */
  scope: string[];
  /** Exact-path exclusions from `scope`. */
  scopeExcludes?: string[];
  /** Forbidden module specifiers (prefix match; see `isForbiddenSpecifier`). */
  forbiddenModules: string[];
  reason?: string;
}

const RULES: BoundaryRule[] = [
  {
    scope: ["state-machine"],
    forbiddenModules: ["bullmq", "ioredis", "queue-bullmq"],
    reason: "state-machine/ is the kernel; transport adapters belong outside it.",
  },
  {
    scope: ["dag-runtime"],
    forbiddenModules: ["bullmq", "ioredis", "queue-bullmq"],
    reason: "dag-runtime/ is transport-agnostic; durable backends are wired by the shell.",
  },
  {
    scope: [
      "state-machine",
      "dag-runtime",
    ],
    scopeExcludes: [
      // The imperative shell:
      "dag-runtime/executor.ts",
      "dag-runtime/run-dag-stateful.ts",
      "dag-runtime/run-telemetry.ts",
      "dag-runtime/node-span.ts",
      "dag-runtime/eval-judges.ts",
      "dag-runtime/freshness-emission.ts",
      "dag-runtime/human-emission.ts",
      "dag-runtime/route-emission.ts",
    ],
    forbiddenModules: ["@opentelemetry/"],
    reason: "Pure-core modules must not depend on OTel; tracing belongs to the imperative shell. Add new shell files to scopeExcludes.",
  },
  {
    scope: ["scheduler"],
    forbiddenModules: ["bullmq", "ioredis", "queue-bullmq"],
    reason:
      "scheduler/** must remain transport-agnostic — durable backends are wired by callers.",
  },
  // The file backend is a zero-dependency durable-runtime port
  // (FR-041/FR-042/FR-043); the wildcard covers every future `file-*.test.ts`.
  {
    scope: [
      "file",
      "file.ts",
      "__tests__/file-*.test.ts",
    ],
    forbiddenModules: [
      "bullmq",
      "ioredis",
      "queue-bullmq",
    ],
    reason:
      "file/ and src/file.ts are the zero-dependency filesystem backend — broker imports are forbidden (FR-041/FR-043), bare or relative at any depth.",
  },
  {
    scope: ["dag-runtime"],
    forbiddenModules: ["../executor"],
    reason:
      "dag-runtime/** must not import from executor/** — executor wraps dag-runtime, not the other way. Use shared/ for pure utilities consumed by both.",
  },
  {
    scope: ["types"],
    scopeExcludes: [
      // Governed by its own narrower rule below.
      "types/index.ts",
    ],
    forbiddenModules: ["../dag-runtime", "../shared", "../executor"],
    reason:
      "types/** is the pure type layer — must not import runtime or utility modules. Move logic to dag-runtime/ or shared/ instead.",
  },
  // shared/ is consumed by both executor and dag-runtime; telemetry plumbing
  // here would re-introduce the cycle.
  {
    scope: ["shared"],
    forbiddenModules: [
      "@opentelemetry/",
      "../observer",
      "../tracing",
    ],
    reason:
      "shared/** must not import OTel, observer/**, or tracing/**. Telemetry-aware helpers belong in dag-runtime/ (the only consumer). NoopObserver now lives in types/observer.ts so shared/ no longer needs the exemption.",
  },
  // The types barrel re-exports `computeJsonPatch` from shared/, so it may
  // import `../shared`. One rule per file, so a violation is reported once.
  {
    scope: ["types/index.ts"],
    forbiddenModules: ["../dag-runtime", "../executor"],
    reason:
      "types/index.ts is a lower layer; it must not import from dag-runtime/ or executor/. Pure utilities belong in shared/.",
  },
  // ioredis anti-leak; the Redis adapter files themselves are exempt.
  {
    scope: ["index.ts", "advanced.ts", "testing.ts", "cache", "checkpoint"],
    scopeExcludes: [
      "cache/redis-cache.ts",
      "checkpoint/redis-checkpointer.ts",
      "checkpoint/redis-freshness-index.ts",
    ],
    forbiddenModules: ["ioredis"],
    reason:
      "ioredis is reachable only from the `/redis` and `/bullmq` subpath barrels. The main barrel and intermediate cache/, checkpoint/ barrels must stay Redis-free so default-bundle consumers do not pay for it.",
  },
];

/** Production file-backend scope governed by FR-041's exact Node built-in allow-list. */
const FILE_BACKEND_SCOPE = ["file", "file.ts"] as const;
const FILE_IMPLEMENTATION_SCOPE = ["file"] as const;
const FILE_CACHE_ERROR_BRIDGE = "file/boundary-error.ts";
const FILE_BACKEND_NODE_BUILTINS: readonly string[] = ["node:fs", "node:crypto", "node:path"];
const NODE_SCHEME = "node:";

const isAllowedFileBuiltin = (canonical: string): boolean =>
  FILE_BACKEND_NODE_BUILTINS.includes(canonical);

/**
 * Scheme-free built-in names, so `node:fs` and bare `fs` (and subpaths) are
 * classified alike. Any `node:` spelling counts as a built-in even when this
 * runtime does not list it, so a new built-in cannot bypass deny-by-default.
 */
const NODE_BUILTIN_NAMES = new Set(
  builtinModules.map((specifier) =>
    specifier.startsWith(NODE_SCHEME) ? specifier.slice(NODE_SCHEME.length) : specifier
  ),
);

interface NormalizedNodeBuiltin {
  readonly canonical: string;
  readonly usesCanonicalSpelling: boolean;
}

const normalizeNodeBuiltin = (specifier: string): NormalizedNodeBuiltin | null => {
  const usesCanonicalSpelling = specifier.startsWith(NODE_SCHEME);
  const bareName = usesCanonicalSpelling
    ? specifier.slice(NODE_SCHEME.length)
    : specifier;
  if (!usesCanonicalSpelling && !NODE_BUILTIN_NAMES.has(bareName)) return null;
  return { canonical: `${NODE_SCHEME}${bareName}`, usesCanonicalSpelling };
};

/**
 * FR-041: allowed built-ins must use canonical `node:` spelling (bare forms
 * get a direct replacement); every other built-in and subpath is rejected in
 * either spelling, avoiding environment-dependent package-vs-core resolution.
 */
const fileNodeBuiltinReason = (
  specifier: string,
  builtin: NormalizedNodeBuiltin,
): string => {
  const allowList = FILE_BACKEND_NODE_BUILTINS.join(", ");
  if (!builtin.usesCanonicalSpelling && isAllowedFileBuiltin(builtin.canonical)) {
    return `FR-041 requires canonical Node built-in spelling in file/ and src/file.ts; replace "${specifier}" with "${builtin.canonical}". Only the exact canonical specifiers ${allowList} are allowed.`;
  }

  const normalized = builtin.canonical === specifier
    ? ""
    : ` (normalized as "${builtin.canonical}")`;
  return `FR-041 forbids Node built-in "${specifier}"${normalized} in file/ and src/file.ts; only the exact canonical specifiers ${allowList} are allowed (built-in subpaths are not approved). Move that capability outside the dependency-free file backend or use an existing framework-relative port.`;
};

/** True when `relPath` matches a directory, exact file, or one-star pattern. */
function inScope(relPath: string, scope: readonly string[]): boolean {
  return scope.some((entry) => {
    const wildcard = entry.indexOf("*");
    if (wildcard !== -1) {
      // RULES are source constants. Fail closed for malformed multi-star
      // entries rather than granting a broader-than-reviewed match.
      if (entry.indexOf("*", wildcard + 1) !== -1) return false;
      return relPath.startsWith(entry.slice(0, wildcard)) &&
        relPath.endsWith(entry.slice(wildcard + 1));
    }
    if (entry.endsWith(".ts")) return relPath === entry;
    return relPath.startsWith(entry + "/");
  });
}

function walkTs(dir: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      result.push(...walkTs(full));
    } else if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) {
      result.push(full);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Import extraction — regex-based
// ---------------------------------------------------------------------------

// `import … from "x"`, `import type … from "x"`, `import("x")`
const IMPORT_RE =
  /(?:import\s+(?:type\s+)?[^'"]*from\s+|import\s*\()['"]([^'"]+)['"]/g;

// Side-effect `import "x"` (no `from` clause)
const SIDE_EFFECT_IMPORT_RE = /\bimport\s+['"]([^'"]+)['"]/g;

// `export { … } from "x"`, `export type { … } from "x"`, `export * [as ns] from "x"`
const EXPORT_FROM_RE =
  /export\s+(?:type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/g;

const REQUIRE_RE = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

function extractImports(source: string): Array<{ specifier: string; line: number }> {
  const results: Array<{ specifier: string; line: number }> = [];

  function collectMatches(re: RegExp): void {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(source)) !== null) {
      const specifier = match[1];
      if (specifier === undefined) throw new Error(`${re} matched an import without its specifier`);
      const before = source.slice(0, match.index);
      const line = before.split("\n").length;
      results.push({ specifier, line });
    }
  }

  collectMatches(IMPORT_RE);
  collectMatches(SIDE_EFFECT_IMPORT_RE);
  collectMatches(EXPORT_FROM_RE);
  collectMatches(REQUIRE_RE);

  return results;
}

// ---------------------------------------------------------------------------
// File cache-error vocabulary audit — AST + imported-binding aware
// ---------------------------------------------------------------------------

interface FrameworkErrorImports {
  readonly namedBindings: ReadonlySet<string>;
  readonly namespaceBindings: ReadonlySet<string>;
}

const parseSource = (source: string, relPath: string): ts.SourceFile =>
  ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

/**
 * Local names that can denote the public `frameworkError` value: named
 * imports through aliases, plus namespace imports (`errors.frameworkError`).
 */
const frameworkErrorImports = (sourceFile: ts.SourceFile): FrameworkErrorImports => {
  const namedBindings = new Set<string>();
  const namespaceBindings = new Set<string>();

  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined) continue;

    if (ts.isNamespaceImport(bindings)) {
      namespaceBindings.add(bindings.name.text);
      continue;
    }

    for (const element of bindings.elements) {
      const importedName = element.propertyName?.text ?? element.name.text;
      if (importedName === "frameworkError") namedBindings.add(element.name.text);
    }
  }

  return { namedBindings, namespaceBindings };
};

/** Strip syntax-only wrappers without changing the expression being audited. */
const unwrapExpression = (expression: ts.Expression): ts.Expression => {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
};

interface StaticMember {
  readonly owner: ts.Expression;
  readonly name: string;
}

/** Read dot or literal-bracket access (`x.y` / `x["y"]`) uniformly. */
const staticMember = (expression: ts.Expression): StaticMember | null => {
  const unwrapped = unwrapExpression(expression);
  if (ts.isPropertyAccessExpression(unwrapped)) {
    return { owner: unwrapExpression(unwrapped.expression), name: unwrapped.name.text };
  }
  if (ts.isElementAccessExpression(unwrapped)) {
    const argument = unwrapped.argumentExpression;
    if (argument !== undefined && (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument))) {
      return { owner: unwrapExpression(unwrapped.expression), name: argument.text };
    }
  }
  return null;
};

const isImportedFrameworkError = (
  expression: ts.Expression,
  imports: FrameworkErrorImports,
): boolean => {
  const unwrapped = unwrapExpression(expression);
  if (ts.isIdentifier(unwrapped)) return imports.namedBindings.has(unwrapped.text);

  const member = staticMember(unwrapped);
  return member !== null &&
    member.name === "frameworkError" &&
    ts.isIdentifier(member.owner) &&
    imports.namespaceBindings.has(member.owner.text);
};

// ---------------------------------------------------------------------------
// Unchecked-brand import audit — the `__brand*Unchecked` trusted-caller gate
// ---------------------------------------------------------------------------

/**
 * The zero-validation casts from `types/ids.ts`. They bypass `ID_PATTERN`, so
 * ADR-0080 requires their import surface to be boundary-enforced, not
 * convention-gated by the `__` prefix.
 */
const UNCHECKED_BRAND_NAMES: ReadonlySet<string> = new Set([
  "__brandRunIdUnchecked",
  "__brandNodeIdUnchecked",
  "__brandDagIdUnchecked",
]);

/**
 * The importers trusted with the casts: profiled deserialization paths whose
 * id provenance is already guaranteed, and the tests pinning bypass behavior.
 * A new importer must justify its provenance here. `checkpoint/checkpointer.ts`
 * holds the shared record grammar; it does not re-derive the `DagId` pattern
 * at read time, which would newly reject stored values.
 */
const UNCHECKED_BRAND_WHITELIST: ReadonlySet<string> = new Set([
  "checkpoint/checkpointer.ts",
  "checkpoint/redis-checkpointer.ts",
  "file/checkpointer-codec.ts",
  "__tests__/file-boundary.test.ts",
  "__tests__/_file-checkpointer-fixtures.ts",
]);

/**
 * Flag named imports of the unchecked id casts from `types/ids.ts` (any
 * relative spelling, resolved against the importing file).
 */
export const findUncheckedBrandImports = (
  source: string,
  relPath: string,
): readonly Violation[] => {
  if (UNCHECKED_BRAND_WHITELIST.has(relPath)) return [];

  const sourceFile = parseSource(source, relPath);
  const violations: Violation[] = [];

  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const moduleSpecifier = statement.moduleSpecifier;
    if (
      !ts.isStringLiteral(moduleSpecifier) &&
      !ts.isNoSubstitutionTemplateLiteral(moduleSpecifier)
    ) {
      continue;
    }
    const specifier = moduleSpecifier.text;
    if (!specifier.startsWith("./") && !specifier.startsWith("../")) continue;
    const resolved = normalize(join(dirname(relPath), specifier))
      .replaceAll("\\", "/")
      .replace(/\.(js|ts)$/, "");
    if (resolved !== "types/ids") continue;

    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    const offending = bindings.elements.filter((element) =>
      UNCHECKED_BRAND_NAMES.has(element.propertyName?.text ?? element.name.text),
    );
    if (offending.length === 0) continue;

    const { line } = sourceFile.getLineAndCharacterOfPosition(
      statement.getStart(sourceFile),
    );
    violations.push({
      file: relPath,
      line: line + 1,
      importSpecifier: offending
        .map((element) => element.propertyName?.text ?? element.name.text)
        .join(", "),
      reason:
        `the __brand*Unchecked casts bypass all ID_PATTERN validation; only the whitelisted importers (${[...UNCHECKED_BRAND_WHITELIST].join(", ")}) may import them — trusted provenance must be boundary-enforced, never a naming convention`,
    });
  }

  return violations;
};

/**
 * Find calls to the public, string-typed cache-error constructor in a
 * file-backend implementation (`file/boundary-error.ts` excepted): the member
 * call (`frameworkError.cacheError(…)`, `ns.frameworkError.cacheError(…)`) and
 * calls through local aliases (`const { cacheError } = frameworkError`,
 * `const cacheError = frameworkError.cacheError`).
 */
const findFileCacheErrorBypasses = (
  source: string,
  relPath: string,
): readonly Violation[] => {
  if (!inScope(relPath, FILE_IMPLEMENTATION_SCOPE) || relPath === FILE_CACHE_ERROR_BRIDGE) {
    return [];
  }

  const sourceFile = parseSource(source, relPath);
  const imports = frameworkErrorImports(sourceFile);
  if (imports.namedBindings.size === 0 && imports.namespaceBindings.size === 0) return [];

  const localCacheErrorBindings = new Set<string>();
  const collectLocalCacheErrorBindings = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer !== undefined &&
      ts.isIdentifier(node.name)
    ) {
      const member = staticMember(unwrapExpression(node.initializer));
      if (
        member !== null &&
        member.name === "cacheError" &&
        isImportedFrameworkError(member.owner, imports)
      ) {
        localCacheErrorBindings.add(node.name.text);
      }
    }
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer !== undefined &&
      ts.isObjectBindingPattern(node.name)
    ) {
      const initial = unwrapExpression(node.initializer);
      const isFactoryValue =
        ts.isIdentifier(initial) &&
        (imports.namedBindings.has(initial.text) ||
          imports.namespaceBindings.has(initial.text));
      if (isFactoryValue) {
        for (const element of node.name.elements) {
          if (ts.isIdentifier(element.name) && element.name.text === "cacheError") {
            localCacheErrorBindings.add(element.name.text);
          }
        }
      }
    }
    ts.forEachChild(node, collectLocalCacheErrorBindings);
  };
  collectLocalCacheErrorBindings(sourceFile);

  const violations: Violation[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const called = unwrapExpression(node.expression);
      if (ts.isIdentifier(called) && localCacheErrorBindings.has(called.text)) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        violations.push({
          file: relPath,
          line: line + 1,
          importSpecifier: "frameworkError.cacheError (destructured local binding)",
          reason:
            "file/** must construct cache failures through fileCacheError/fileOperationError from ./boundary-error.js so operation names remain inside the closed FileOperation vocabulary; a local binding derived from the imported frameworkError reaches the same public string-typed factory — only file/boundary-error.ts may bridge it.",
        });
      }
      const calledMember = staticMember(node.expression);
      if (
        calledMember !== null &&
        calledMember.name === "cacheError" &&
        isImportedFrameworkError(calledMember.owner, imports)
      ) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        violations.push({
          file: relPath,
          line: line + 1,
          importSpecifier: "frameworkError.cacheError",
          reason:
            "file/** must construct cache failures through fileCacheError/fileOperationError from ./boundary-error.js so operation names remain inside the closed FileOperation vocabulary; only file/boundary-error.ts may bridge to the public string-typed frameworkError.cacheError factory.",
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return violations;
};

// ---------------------------------------------------------------------------
// Forbidden-specifier matching
// ---------------------------------------------------------------------------

/**
 * Bare specifiers: trailing-slash entries are namespace prefixes
 * (`@opentelemetry/`), others match exact + child (`bullmq` and its subpaths).
 * Relative specifiers are resolved against the importing file and the
 * resolved path's segments tested, so no number of `../` hops can reach a
 * forbidden module (segments above `srcDir` are checked too).
 */
function isForbiddenSpecifier(
  specifier: string,
  relPath: string,
  forbiddenModules: readonly string[],
): boolean {
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const resolved = normalize(join(dirname(relPath), specifier)).replaceAll("\\", "/");
    return forbiddenModules.some((mod) => {
      // `"../queue-bullmq"` and `"queue-bullmq"` both name segment `queue-bullmq`.
      const segment = mod.replace(/^(?:\.\.?\/)+/, "").replace(/\/$/, "");
      return resolved.split("/").includes(segment);
    });
  }
  return forbiddenModules.some(
    (mod) =>
      mod.endsWith("/")
        ? specifier === mod.slice(0, -1) || specifier.startsWith(mod)
        : specifier === mod || specifier.startsWith(mod + "/"),
  );
}

// ---------------------------------------------------------------------------
// Core check function
// ---------------------------------------------------------------------------

// A file-backend import of a Node built-in outside the closed allow-list (INV-1).
const nodeBuiltinViolation = (
  specifier: string,
  relPath: string,
  line: number,
): Violation | null => {
  const nodeBuiltin = normalizeNodeBuiltin(specifier);
  if (
    nodeBuiltin === null ||
    (nodeBuiltin.usesCanonicalSpelling && isAllowedFileBuiltin(nodeBuiltin.canonical))
  ) {
    return null;
  }
  return {
    file: relPath,
    line,
    importSpecifier: specifier,
    reason: fileNodeBuiltinReason(specifier, nodeBuiltin),
  };
};

const importViolations = (
  specifier: string,
  relPath: string,
  line: number,
  applicableRules: readonly BoundaryRule[],
  isFileBackendSource: boolean,
): Violation[] => {
  const violations: Violation[] = [];
  const builtin = isFileBackendSource ? nodeBuiltinViolation(specifier, relPath, line) : null;
  if (builtin !== null) violations.push(builtin);

  for (const rule of applicableRules) {
    if (isForbiddenSpecifier(specifier, relPath, rule.forbiddenModules)) {
      violations.push({
        file: relPath,
        line,
        importSpecifier: specifier,
        reason: rule.reason ?? `Import ${specifier} is forbidden by this module boundary.`,
      });
    }
  }
  return violations;
};

const checkFile = (srcDir: string, file: string): readonly Violation[] => {
  const relPath = relative(srcDir, file);

  const applicableRules = RULES.filter(
    (rule) => inScope(relPath, rule.scope) && !rule.scopeExcludes?.includes(relPath),
  );

  const source = readFileSync(file, "utf-8");

  if (applicableRules.length === 0) return findUncheckedBrandImports(source, relPath);

  const isFileBackendSource = inScope(relPath, FILE_BACKEND_SCOPE);
  return [
    ...findFileCacheErrorBypasses(source, relPath),
    ...findUncheckedBrandImports(source, relPath),
    ...extractImports(source).flatMap(({ specifier, line }) =>
      importViolations(specifier, relPath, line, applicableRules, isFileBackendSource),
    ),
  ];
};

export function checkImports(srcDir: string): CheckResult {
  const violations = walkTs(srcDir).flatMap((file) => checkFile(srcDir, file));
  return { violations };
}


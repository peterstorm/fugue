// The project's one lint entry: `bun run lint` runs it, and so does
// scripts/__tests__/contract-brand-rules.test.ts. It resolves Loom's
// whole-project linter through package resolution from this repository (the
// package declares no exports, so its script is a plain subpath), runs it in
// the caller's working directory with the caller's arguments and without
// PI_CODING_AGENT in its environment, and exits with the linter's code. A
// linter that does not resolve exits 2 with one line naming the package and
// the fix, never a stack trace from a path that is not there.

import { resolve } from "node:path";

type Result<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };

/** The linter, as a module specifier: resolved, never spelled as a node_modules path. */
export const LINTER_SPECIFIER = "@peterstorm/loom/scripts/lint-project.ts";

/** The repository the linter resolves from, whatever directory the lint runs in. */
const REPO_ROOT = resolve(import.meta.dir, "..");

/** Exit code for a linter that is not installed: apart from the linter's own 0 (clean) and 1 (violations). */
export const LINTER_MISSING_EXIT = 2;

/** The linter's path as resolved from `from`, or the one-line message saying it is not installed. */
export const resolveLinter = (from: string): Result<string, string> => {
  try {
    return { ok: true, value: Bun.resolveSync(LINTER_SPECIFIER, from) };
  } catch {
    return {
      ok: false,
      error: `lint: the Loom linter (${LINTER_SPECIFIER}) is not installed under ${from}; run \`bun install\` to install @peterstorm/loom`,
    };
  }
};

/** The linter's environment: the caller's, without PI_CODING_AGENT. */
export const lintEnvOf = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const { PI_CODING_AGENT: _pi, ...rest } = env;
  return rest;
};

if (import.meta.main) {
  const linter = resolveLinter(REPO_ROOT);
  if (!linter.ok) {
    console.error(linter.error);
    process.exit(LINTER_MISSING_EXIT);
  }
  const run = Bun.spawnSync(["bun", linter.value, ...process.argv.slice(2)], {
    env: lintEnvOf(process.env),
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  process.exit(run.exitCode ?? 1);
}

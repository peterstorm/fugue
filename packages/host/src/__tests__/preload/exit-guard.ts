/**
 * Test-run exit guard, preloaded by `packages/host/bunfig.toml` into every
 * `bun test` run in this package.
 *
 * Every test file shares ONE `bun test` process. A real process exit reached
 * from any test, directly or through a production module that exits on a
 * signal or crash event, ends that shared run early with whatever code it was
 * handed: an exit 0 after half the files hides every failure the unrun half
 * would have reported, with no pass/fail summary. That happened: a late
 * graceful-shutdown exit in the signal handlers, reached after its test had
 * restored a monkeypatched exit, cut the combined run off after about 19 lines
 * of output, exit 0.
 *
 * The guard replaces the process's exit with one that throws. A synchronous
 * call fails the test that made it; a call from a timer or a late promise
 * becomes an unhandled error that bun reports, failing the run with its
 * summary intact. Production code reaches exit only through an injected seam
 * (`ProcessSignalPort`, the thin-init and supervisor `exit` deps), which tests
 * fake, so nothing legitimate trips it.
 *
 * Child processes a test spawns (`bun run <harness>.ts`) do not load this
 * preload: it is scoped to `[test]` in bunfig.toml, so a harness may still exit.
 */

/**
 * Set once the guard is installed. `exit-guard.test.ts` reads it by the same
 * registry key WITHOUT importing this module (an import would install the guard
 * and let a missing preload pass unnoticed).
 */
const EXIT_GUARD_INSTALLED = Symbol.for("fugue.host.test-exit-guard");

const refuseExit = (code?: number | string | null): never => {
  throw new Error(
    `process exit(${String(code)}) called inside the shared bun test run: it would end every ` +
      "test file's run early and hide their results. Inject an exit seam (a fake ProcessSignalPort " +
      "or an `exit` dep) instead of reaching the real process.",
  );
};

process.exit = refuseExit;
Object.defineProperty(globalThis, EXIT_GUARD_INSTALLED, { value: true });

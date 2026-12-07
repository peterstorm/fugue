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
 * The guard replaces the process's exit with one that records the call and
 * throws. The throw alone is not a failure signal: signal and shutdown handlers
 * catch and log, and a refusal thrown inside such a try/catch or a promise
 * .catch would be logged and dropped while the run went on green. So every
 * refusal is also recorded, and the guard's own afterEach and afterAll hooks
 * (a preload's hooks apply to every test file) fail the run on any recorded
 * refusal, caught or not: the test during which it happened fails, and one
 * after the file's last test fails the file's afterAll. Production
 * code reaches exit only through an injected seam (`ProcessSignalPort`, the
 * thin-init and supervisor `exit` deps), which tests fake, so nothing
 * legitimate trips it.
 *
 * A test that calls exit on purpose (`exit-guard.test.ts`) takes its own
 * refusals through the acknowledge hook below, so they do not fail it.
 *
 * Child processes a test spawns (`bun run <harness>.ts`) do not load this
 * preload: it is scoped to `[test]` in bunfig.toml, so a harness may still exit.
 */

import { afterAll, afterEach } from "bun:test";

/**
 * Set once the guard is installed. `exit-guard.test.ts` reads it by the same
 * registry key WITHOUT importing this module (an import would install the guard
 * and let a missing preload pass unnoticed).
 */
const EXIT_GUARD_INSTALLED = Symbol.for("fugue.host.test-exit-guard");

/** The acknowledge hook's registry key: a function that takes every unreported refusal. */
const EXIT_GUARD_ACKNOWLEDGE = Symbol.for("fugue.host.test-exit-guard.acknowledge");

/**
 * Every refused exit code not yet reported or acknowledged, in call order. The
 * guard's one piece of mutable state: the refusal happens inside arbitrary code
 * and is reported later by a hook, so it has to outlive the call that made it.
 */
const unreported: string[] = [];

/** Take (and clear) every unreported refusal. */
const takeUnreported = (): readonly string[] => unreported.splice(0);

const refuseExit = (code?: number | string | null): never => {
  unreported.push(String(code));
  throw new Error(
    `process exit(${String(code)}) called inside the shared bun test run: it would end every ` +
      "test file's run early and hide their results. Inject an exit seam (a fake ProcessSignalPort " +
      "or an `exit` dep) instead of reaching the real process.",
  );
};

/** Fail the hook that runs this when any refusal is unreported, naming each code even if a catch swallowed it. */
const failOnUnreported = (when: string) => (): void => {
  const refused = takeUnreported();
  if (refused.length === 0) return;
  throw new Error(
    `${refused.map((code) => `process exit(${code}) was refused`).join("; ")} ${when}. A refusal fails the ` +
      "run even when a try/catch or a promise .catch swallowed its throw: inject an exit seam (a fake " +
      "ProcessSignalPort or an `exit` dep) instead of reaching the real process.",
  );
};

process.exit = refuseExit;
Object.defineProperty(globalThis, EXIT_GUARD_INSTALLED, { value: true });
Object.defineProperty(globalThis, EXIT_GUARD_ACKNOWLEDGE, { value: takeUnreported });

afterEach(failOnUnreported("during this test"));
afterAll(failOnUnreported("after the file's last test"));

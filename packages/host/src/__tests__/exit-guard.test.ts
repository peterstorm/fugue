/**
 * The test-run exit guard (`preload/exit-guard.ts`) is installed, and a real
 * process exit inside the shared run throws instead of ending it.
 *
 * The preload is read by its global registry key, never imported: importing it
 * would install the guard here and let a bunfig.toml that lost its preload pass.
 * Without the guard the exit is never attempted, so this file cannot itself end
 * the run it is checking.
 */

import { describe, it, expect } from "bun:test";

const EXIT_GUARD_INSTALLED = Symbol.for("fugue.host.test-exit-guard");

const guardInstalled = (): boolean =>
  Object.getOwnPropertyDescriptor(globalThis, EXIT_GUARD_INSTALLED)?.value === true;

describe("test-run exit guard", () => {
  it("is preloaded into every bun test run in this package (bunfig.toml [test] preload)", () => {
    if (!guardInstalled()) {
      throw new Error(
        "the test-run exit guard is not preloaded: run `bun test` from packages/host so its bunfig.toml " +
          "applies, and keep `preload` in its [test] section",
      );
    }
  });

  it.skipIf(!guardInstalled())("turns a real process exit into a thrown error naming the hazard", () => {
    expect(() => process.exit(0)).toThrow(/shared bun test run/);
    expect(() => process.exit(1)).toThrow(/shared bun test run/);
  });
});

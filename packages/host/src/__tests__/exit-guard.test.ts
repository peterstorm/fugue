/**
 * The test-run exit guard (`preload/exit-guard.ts`) is installed, a real
 * process exit inside the shared run throws instead of ending it, and a refusal
 * that some catch swallows still fails the run.
 *
 * The preload is read by its global registry keys, never imported: importing it
 * would install the guard here and let a bunfig.toml that lost its preload pass.
 * Without the guard the exit is never attempted, so this file cannot itself end
 * the run it is checking.
 */

import { describe, it, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const EXIT_GUARD_INSTALLED = Symbol.for("fugue.host.test-exit-guard");
const EXIT_GUARD_ACKNOWLEDGE = Symbol.for("fugue.host.test-exit-guard.acknowledge");

/** The preload itself, by path: a child `bun test` run loads it with `--preload`. */
const GUARD_PATH = join(__dirname, "preload", "exit-guard.ts");

const guardInstalled = (): boolean =>
  Object.getOwnPropertyDescriptor(globalThis, EXIT_GUARD_INSTALLED)?.value === true;

/**
 * Take the refusals this test caused on purpose, so the guard's afterEach does
 * not fail the test for them: the codes, in call order.
 */
const acknowledgeRefusals = (): unknown => {
  const acknowledge: unknown = Object.getOwnPropertyDescriptor(globalThis, EXIT_GUARD_ACKNOWLEDGE)?.value;
  if (typeof acknowledge !== "function") throw new Error("the exit guard exposes no acknowledge hook");
  const refused: unknown = acknowledge();
  return refused;
};

/** Run `source` as the only test file of a child `bun test` run under the guard: its exit code and output. */
const childRun = async (source: string): Promise<{ readonly exitCode: number; readonly output: string }> => {
  const dir = mkdtempSync(join(tmpdir(), "fugue-exit-guard-"));
  try {
    const file = join(dir, "swallowed-exit.test.ts");
    writeFileSync(file, source);
    const child = Bun.spawn([process.execPath, "test", "--preload", GUARD_PATH, file], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { exitCode, output: `${stdout}${stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("test-run exit guard", () => {
  it("is preloaded into every bun test run in this package (bunfig.toml [test] preload)", () => {
    if (!guardInstalled()) {
      throw new Error(
        "the test-run exit guard is not preloaded: run `bun test` from packages/host so its bunfig.toml " +
          "applies, and keep `preload` in its [test] section",
      );
    }
  });

  it.skipIf(!guardInstalled())("turns a real process exit into a thrown error naming the hazard, and records each refusal", () => {
    expect(() => process.exit(0)).toThrow(/shared bun test run/);
    expect(() => process.exit(1)).toThrow(/shared bun test run/);
    expect(acknowledgeRefusals()).toEqual(["0", "1"]);
  });

  it("fails the run when a refused exit is swallowed by a try/catch", async () => {
    const { exitCode, output } = await childRun(
      [
        'import { it } from "bun:test";',
        'it("swallows a guarded exit", () => {',
        "  try { process.exit(7); } catch { /* swallowed */ }",
        "});",
      ].join("\n"),
    );
    expect(exitCode).not.toBe(0);
    expect(output).toContain("process exit(7) was refused");
    expect(output).toContain("1 fail");
  });

  it("fails the run when a refused exit is swallowed by a promise .catch", async () => {
    const { exitCode, output } = await childRun(
      [
        'import { it } from "bun:test";',
        'it("swallows a guarded exit in a promise chain", async () => {',
        "  await Promise.resolve().then(() => process.exit(8)).catch(() => undefined);",
        "});",
      ].join("\n"),
    );
    expect(exitCode).not.toBe(0);
    expect(output).toContain("process exit(8) was refused");
  });

  it("fails the run when a refused exit is swallowed after the file's last test (a file-level afterAll)", async () => {
    const { exitCode, output } = await childRun(
      [
        'import { it, afterAll } from "bun:test";',
        'it("passes", () => {});',
        "afterAll(() => { try { process.exit(9); } catch { /* swallowed */ } });",
      ].join("\n"),
    );
    expect(exitCode).not.toBe(0);
    expect(output).toContain("process exit(9) was refused");
  });

  it("leaves a run with no exit call green", async () => {
    const { exitCode, output } = await childRun(['import { it } from "bun:test";', 'it("passes", () => {});'].join("\n"));
    expect([exitCode, output]).toEqual([0, expect.stringContaining("1 pass")]);
  });
});

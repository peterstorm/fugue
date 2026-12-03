/**
 * Standalone harness — NOT a `*.test.ts`, so the test glob never auto-runs it.
 * `bun-init-process-adapter.test.ts` runs it in its OWN process: the reaper's
 * `waitpid(-1)` collects ANY exited child of its process, so forcing it inside
 * the shared test runner could steal another test's subprocess. No PID namespace
 * is needed — the race is between two waiters in one parent, not about PID 1.
 *
 * Forces the reaper/owner race DETERMINISTICALLY, both ways the supervisor can
 * die (exit code, signal): spawn the supervisor through the REAL adapter, then
 * block the JS thread until the child is a zombie. Bun's own per-pid wait runs
 * from the event loop, so it cannot run while the thread is blocked. The REAL
 * FFI reaper then collects the Bun-owned pid, which is exactly the losing
 * interleaving the PID-namespace harness hits ~1 run in 60 under load. Before
 * the fix, `exited` rejected with ECHILD; now it must resolve the real code.
 *
 * Linux-only (reads `/proc/<pid>/stat` to see the zombie). Emits `RESULT …` lines.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBunInitProcessAdapter } from "../../../supervisor/lifecycle/bun-init-process-adapter.js";
import type { LogPort } from "../../../ports.js";

const dir = mkdtempSync(join(tmpdir(), "thininit-owned-exit-"));
const exit7 = join(dir, "exit7.ts");
const sigterm = join(dir, "sigterm.ts");
writeFileSync(exit7, "process.exit(7);\n");
writeFileSync(sigterm, `process.kill(process.pid, "SIGTERM");\nawait Bun.sleep(60000);\n`);

let reaperCollected = 0;
const logger: LogPort = {
  info: (msg) => {
    if (msg.includes("collected by the PID-1 reaper")) reaperCollected += 1;
  },
  warn: () => {},
  error: (msg, data) => console.error(msg, JSON.stringify(data)),
};

const isZombie = (pid: number): boolean => {
  try {
    return /^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false; // not yet visible / already gone — keep polling until the deadline
  }
};

/** Block the JS THREAD (not just this task) until `pid` has exited but is unreaped. */
const blockUntilZombie = (pid: number): void => {
  const deadline = Date.now() + 15_000;
  while (!isZombie(pid)) {
    if (Date.now() > deadline) throw new Error(`pid ${pid} never became a zombie`);
    Bun.sleepSync(2); // synchronous: Bun's event-loop wait for the child cannot run meanwhile
  }
};

const forceReaperWin = async (entry: string): Promise<string> => {
  let pid: number | undefined;
  const adapter = createBunInitProcessAdapter(
    {
      supervisorEntry: entry,
      spawn: (command, options) => {
        const proc = Bun.spawn([...command], options);
        pid = proc.pid;
        return proc;
      },
    },
    logger,
  );
  const { exited } = adapter.spawnSupervisor();
  if (pid === undefined) return "no-pid";
  blockUntilZombie(pid);
  adapter.reapZombies(); // the REAL waitpid(-1) collects the Bun-owned supervisor first
  return exited.then(
    (code) => String(code),
    (error: unknown) => `rejected:${error instanceof Error ? error.message : String(error)}`,
  );
};

const main = async (): Promise<void> => {
  try {
    console.info("RESULT exit=" + (await forceReaperWin(exit7)));
    console.info("RESULT signal-exit=" + (await forceReaperWin(sigterm)));
    console.info("RESULT reaper-collected=" + reaperCollected);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

void main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error("RESULT harness-error=" + (error instanceof Error ? error.message : String(error)));
    process.exit(1);
  },
);
